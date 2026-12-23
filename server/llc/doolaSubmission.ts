/**
 * Doola filing lifecycle — the bill-first flow.
 *
 * Unlike the Whop path (submit → wholesale checkout → ops pays → provider
 * files), Doola charges the partner AT SUBMISSION. So a Doola registration
 * holds at payment_required with ZERO provider interaction until the client's
 * retail payment is confirmed; `fileDoolaRegistration` then performs the
 * actual filing (create customer → create company) exactly once. From there,
 * webhooks and the poller drive status through `refreshDoolaRegistrationStatus`.
 */
import { randomUUID } from "node:crypto";
import {
  createSubmissionAttempt,
  countSubmissionAttempts,
  finishSubmissionAttempt,
  getLlcRegistrationById,
  transitionLlcStatus,
  updateLlcRegistrationProviderFields,
  UNCERTAIN_ERROR_PREFIX,
} from "./store";
import {
  DoolaApiError,
  DoolaConfigurationError,
  createDoolaCompany,
  createDoolaCustomer,
  deriveDoolaIndustry,
  doolaErrorDetail,
  extractDoolaFiledName,
  getDoolaDocumentDownload,
  getDoolaEnvironment,
  listDoolaDocuments,
  normalizeDoolaCompanyStatus,
  retrieveDoolaCompany,
  type DoolaCompany,
} from "./doola";
import { isFormationStatusRegression } from "./whop";
import {
  mirrorFormationDocuments,
  replaceOpsDocumentContent,
  setDocumentReleased,
  uploadOpsDocument,
} from "./documents";
import {
  clientEmailProblemAlert,
  filedNameCorrectionAlert,
  sendOpsAlert,
  statusChangeAlert,
  submissionProblemAlert,
} from "../ops/notify";
import { sendDocumentsReleasedEmail, sendFormationCompleteEmail } from "./clientEmails";
import { buildClientOperatingAgreementPdf, demoStateName } from "./demo";
import { isTestRegistration } from "./demoMarker";
import { sendOpsAlertWithin } from "./opsAlertClaim";
import { llcDocuments, llcEmailLog } from "../../drizzle/schema";
import { getDb } from "../db";
import { and, eq, isNull } from "drizzle-orm";
import type { LlcStatus } from "../../shared/llc";
import {
  listRequiredActionsForRegistration,
  syncDoolaRequiredActionsForCompany,
  syncSignatureRequirementFallback,
} from "./requiredActions";
import {
  addressPlanForRow,
  addressPlanIssueCodes,
  withAddressChoiceEvidence,
} from "./addressChoices";

/** llc_email_log claim type for the address-choice hold alert (one per order). */
export const OPS_ADDRESS_HOLD_ALERT_TYPE = "ops_address_choice_hold";

/** llc_email_log claim type prefix for a filing-problem alert: one per order and error type per window. */
export const OPS_FILING_PROBLEM_ALERT_TYPE = "ops_filing_problem";
export const OPS_FILING_PROBLEM_ALERT_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * True when the provider refused this order's last filing for a reason a
 * retry cannot fix (a validation error: retryable off, not transport-
 * uncertain, not our own configuration). Such an order is never re-filed by
 * the payment webhooks, the client's return from checkout, the payment sweep,
 * Mark paid or an address confirmation; only an explicit ops retry from the
 * orders page (llcOps.retryFiling) does that, after a correction (2026-10-29,
 * ported from Her First Order's PR #397: HFO's order #32 was re-filed 62
 * times by its payment sweep, each one the same 400 and the same page to the
 * owner). Retryable failures and uncertain ones (the watchdog's recovered
 * interruption) keep re-filing automatically under their idempotency key.
 * whopRetailWebhook.ts's payment sweep mirrors this rule in SQL.
 *
 * This is the one rule for re-filing. It replaces this app's earlier bound
 * in the Whop payment replay (which resumed only an unstarted, payment_required
 * filing and so never re-filed any failure, retryable or not) instead of
 * stacking on top of it.
 */
export function filingHeldForOpsRetry(registration: {
  status: string;
  retryable: boolean;
  lastErrorType: string | null;
}): boolean {
  return (
    registration.status === "failed" &&
    !registration.retryable &&
    Boolean(registration.lastErrorType) &&
    !registration.lastErrorType!.startsWith(UNCERTAIN_ERROR_PREFIX) &&
    registration.lastErrorType !== "provider_configuration"
  );
}

/**
 * Send-once doorbell for the address-choice hold (2026-10-14), the same claim
 * the checkout-ready alert uses (submission.ts): the unique
 * (registrationId, emailType) row in llc_email_log is inserted BEFORE
 * sending, a duplicate means ops already heard, and the claim is released
 * when no channel delivered so the next pass rings once more. Without a
 * database there is nothing to claim against, so the alert goes out.
 */
async function sendAddressHoldAlertOnce(
  registrationId: number,
  alert: ReturnType<typeof submissionProblemAlert>,
): Promise<"sent" | "skipped" | "failed"> {
  const db = await getDb();
  if (!db) return (await sendOpsAlert(alert).catch(() => false)) ? "sent" : "failed";
  try {
    await db
      .insert(llcEmailLog)
      .values({ registrationId, emailType: OPS_ADDRESS_HOLD_ALERT_TYPE });
  } catch (error) {
    if (error instanceof Error && /duplicate|ER_DUP/i.test(error.message)) return "skipped";
    throw error;
  }
  const delivered = await sendOpsAlert(alert).catch(() => false);
  if (delivered) return "sent";
  await db
    .delete(llcEmailLog)
    .where(
      and(
        eq(llcEmailLog.registrationId, registrationId),
        eq(llcEmailLog.emailType, OPS_ADDRESS_HOLD_ALERT_TYPE),
      ),
    )
    .catch(() => {});
  return "failed";
}

/**
 * File a paid Doola registration. Idempotent and single-flight: the
 * payment_required → submitting transition is the lock, the stored
 * submissionKey drives Doola's Idempotency-Key replay (an ops retry reuses
 * it), and stored doolaCustomerId/doolaCompanyId are never re-created. A
 * filing the provider refused is held for ops (filingHeldForOpsRetry) unless
 * `opsRetry` is set; an activity with no filing industry is parked before
 * any provider call.
 */
export async function fileDoolaRegistration(params: {
  userId: number;
  registrationId: number;
  /** An explicit ops retry from the orders page (llcOps.retryFiling), the only caller that re-files a held order. */
  opsRetry?: boolean;
}): Promise<
  | { outcome: "filed"; doolaCompanyId: string }
  | { outcome: "already_filed"; doolaCompanyId: string }
  | { outcome: "not_ready"; reason: string }
  | { outcome: "held"; reason: string }
  | { outcome: "failed"; message: string; providerDetail: string | null }
> {
  const bundle = await getLlcRegistrationById(params.userId, params.registrationId);
  if (!bundle) return { outcome: "not_ready", reason: "Registration not found" };
  const registration = bundle.registration;

  if (registration.isTest) {
    return { outcome: "not_ready", reason: "Test filings never reach the provider" };
  }
  if (registration.provider !== "doola") {
    return { outcome: "not_ready", reason: "Not a Doola registration" };
  }
  if (registration.doolaCompanyId) {
    return { outcome: "already_filed", doolaCompanyId: registration.doolaCompanyId };
  }
  if (!registration.retailPaidAt) {
    return { outcome: "not_ready", reason: "Retail payment has not been confirmed" };
  }
  // Rejected-filing hold, before the lock and any provider call: the payment
  // webhooks, the client's return from checkout, the payment sweep, Mark paid
  // and an address confirmation all land here, and none of them may resend a
  // filing the provider already refused. Nothing changes on the row and
  // nothing is sent: ops heard when it was refused.
  if (!params.opsRetry && filingHeldForOpsRetry(registration)) {
    return {
      outcome: "held",
      reason: "The provider refused this filing; it re-files only from an ops retry after a correction",
    };
  }

  // Environment fence: a row stamped for one environment must never file
  // against the other (e.g. a sandbox-era test order after the production
  // cutover). Resolved BEFORE the lock so a mismatch changes nothing.
  let environment: ReturnType<typeof getDoolaEnvironment>;
  try {
    environment = getDoolaEnvironment();
  } catch {
    return { outcome: "not_ready", reason: "The filing service is not configured" };
  }
  if (registration.doolaEnv && registration.doolaEnv !== environment) {
    // Once a day per order: every payment pass re-enters here.
    await sendOpsAlertWithin({
      registrationId: params.registrationId,
      emailType: `${OPS_FILING_PROBLEM_ALERT_TYPE}:environment_mismatch`,
      windowMs: OPS_FILING_PROBLEM_ALERT_WINDOW_MS,
      alert: submissionProblemAlert({
        registrationId: params.registrationId,
        legalName: `${registration.legalName ?? "Unknown"} ${registration.entitySuffix}`,
        errorType: "environment_mismatch",
        provider: "doola",
        message: `Filing refused: this order was created against the ${registration.doolaEnv} environment but the app is now configured for ${environment}. If it is a leftover test order, delete or ignore it; it will never file automatically.`,
        uncertain: true,
      }),
    });
    return {
      outcome: "not_ready",
      reason: "This order belongs to a different filing environment",
    };
  }

  // Address-choice gate (2026-10-14), BEFORE the lock and any provider call:
  // an order whose choices cannot be filed is held, not filed. That covers an
  // order placed before the fix with the old "registered agent" switch on and
  // nothing acknowledged (it would otherwise file the agent's office as the
  // client's principal place of business, the case the owner asked us to
  // end), an opt-in where the state refuses it, and the client's own address
  // without a full street address. The client sees a card on the status page
  // to choose; once saved, the filing starts. Nothing changes on the row here.
  const addressPlan = addressPlanForRow(registration);
  if (addressPlan.issues.length > 0) {
    // Once per order: the payment webhook, Mark paid and client retries can
    // each re-enter here for a paid order not yet filed, so a plain send
    // would ring ops on every pass until the client confirms (the
    // 2026-09-05 pattern).
    await sendAddressHoldAlertOnce(
      params.registrationId,
      submissionProblemAlert({
        registrationId: params.registrationId,
        legalName: `${registration.legalName ?? "Unknown"} ${registration.entitySuffix}`,
        errorType: "address_choice_needed",
        message: `Filing held before any provider call: the address choices cannot be sent (${addressPlanIssueCodes(addressPlan)}). The client is asked on the status page to choose the business address and where mail goes; the filing starts by itself once they save. Nothing to retry until then.`,
        uncertain: false,
        provider: "doola",
      }),
    ).catch(() => {});
    return {
      outcome: "not_ready",
      reason: "The business address and mail choices need to be confirmed first",
    };
  }

  // Industry gate (2026-10-29), before the lock and any provider call: since
  // 2026-10-27 the provider refuses a create without an industry (HFO's order
  // #32 was refused that way). An activity with no label on the provider's
  // list (deriveDoolaIndustry: the wizard's own label, else
  // server/llc/industryMap.ts) is parked for ops in action_required, where no
  // automatic path files it, and never sent. Ops fix the mapping or the
  // order's activity, then press Retry filing. This one gate replaces the
  // copies the Stripe and Whop payment handlers each carried, so Mark paid,
  // an address confirmation and a client retry are covered too.
  if (!deriveDoolaIndustry(registration)) {
    await transitionLlcStatus({
      userId: params.userId,
      registrationId: params.registrationId,
      toStatus: "action_required",
      source: "system",
      note: "Held before filing: the business activity has no filing industry yet",
      expectedStatuses: ["payment_required", "failed"],
      updates: {
        lastErrorType: "industry_unmappable",
        lastErrorMessage:
          "Our team is confirming one detail of your filing. Nothing further is needed from you right now.",
        retryable: false,
      },
    }).catch(() => {});
    await sendOpsAlertWithin({
      registrationId: params.registrationId,
      emailType: `${OPS_FILING_PROBLEM_ALERT_TYPE}:industry_unmappable`,
      windowMs: OPS_FILING_PROBLEM_ALERT_WINDOW_MS,
      alert: submissionProblemAlert({
        registrationId: params.registrationId,
        legalName: `${registration.legalName ?? "Unknown"} ${registration.entitySuffix}`,
        errorType: "industry_unmappable",
        provider: "doola",
        message: `Filing held before any provider call: the business activity (${registration.businessType ?? "?"} / ${registration.industryGroup ?? "?"} / ${registration.industryType ?? "?"}) has no doola industry label, and doola refuses a filing without one. Add the activity to server/llc/industryMap.ts or correct the order's activity, then press Retry filing on the orders page.`,
        uncertain: false,
      }),
    });
    return {
      outcome: "held",
      reason: "The business activity has no filing industry yet",
    };
  }

  // Single-flight lock: only one caller wins payment_required → submitting.
  // The environment stamp rides the same write, so a row is fenced from the
  // moment it first heads toward a provider. So does the evidence of which
  // address modes and acknowledgment versions are being sent (no address
  // text). An ops retry may also take an order parked in action_required.
  const lock = await transitionLlcStatus({
    userId: params.userId,
    registrationId: params.registrationId,
    toStatus: "submitting",
    source: "system",
    note: params.opsRetry
      ? "Filing with the formation service (ops retry after review)"
      : "Filing with the formation service (retail payment confirmed)",
    expectedStatuses: params.opsRetry
      ? ["payment_required", "failed", "action_required"]
      : ["payment_required", "failed"],
    updates: {
      lastErrorType: null,
      lastErrorMessage: null,
      retryable: false,
      doolaEnv: environment,
      addressChoiceEvidence: withAddressChoiceEvidence(registration, "sent"),
    },
  });
  if (!lock.changed) {
    return { outcome: "not_ready", reason: "The filing is already in progress" };
  }

  const submissionKey = lock.registration.submissionKey ?? randomUUID().replaceAll("-", "");
  if (!lock.registration.submissionKey) {
    await updateLlcRegistrationProviderFields(params.userId, params.registrationId, {
      submissionKey,
    });
  }

  const attemptNumber = (await countSubmissionAttempts(params.registrationId)) + 1;
  const attemptId = await createSubmissionAttempt({
    registrationId: params.registrationId,
    attemptNumber,
    submissionKey,
    phase: "llc_registration",
  });

  try {
    let doolaCustomerId = lock.registration.doolaCustomerId;
    if (!doolaCustomerId) {
      const customer = await createDoolaCustomer({
        registration: lock.registration,
        founders: bundle.founders,
        idempotencyKey: `${submissionKey}-customer`,
      });
      doolaCustomerId = customer.doolaCustomerId;
      await updateLlcRegistrationProviderFields(params.userId, params.registrationId, {
        doolaCustomerId,
      });
    }

    const company = await createDoolaCompany({
      registration: lock.registration,
      founders: bundle.founders,
      doolaCustomerId,
      idempotencyKey: `${submissionKey}-company`,
    });
    const doolaCompanyId =
      typeof company.doolaCompanyId === "string" ? company.doolaCompanyId : null;
    if (!doolaCompanyId) {
      throw new DoolaApiError({
        message: "The filing service returned no company id.",
        httpStatus: null,
        code: "E_MALFORMED_RESPONSE",
        retryable: false,
      });
    }

    const normalized = normalizeDoolaCompanyStatus(company);
    await updateLlcRegistrationProviderFields(params.userId, params.registrationId, {
      doolaCompanyId,
      providerStatus: normalized.snapshot,
      lastProviderSyncAt: new Date(),
      submittedAt: new Date(),
    });
    await finishSubmissionAttempt({
      attemptId,
      outcome: "succeeded",
      httpStatus: 201,
      providerObjectId: doolaCompanyId,
    });
    await transitionLlcStatus({
      userId: params.userId,
      registrationId: params.registrationId,
      toStatus: "processing",
      source: "system",
      note: "The formation service accepted the filing",
      expectedStatuses: ["submitting"],
      updates: { lastErrorType: null, lastErrorMessage: null, retryable: false, providerErrorDetail: null },
    });
    return { outcome: "filed", doolaCompanyId };
  } catch (error) {
    const isConfig = error instanceof DoolaConfigurationError;
    const api = error instanceof DoolaApiError ? error : null;
    const retryable = Boolean(api?.retryable) && !isConfig;
    // Transport-uncertain outcomes (timeout/network drop mid-create, a
    // malformed create response, or any unexpected throw) may have created
    // the company provider-side even though we never saw the id. The
    // uncertain_ prefix freezes client EDITS (which would rotate the
    // idempotency key and defeat replay dedupe) while plain retries stay
    // safe — they replay the SAME stored submissionKey.
    const uncertainOutcome =
      !isConfig &&
      (api === null ||
        api.code === "E_TIMEOUT" ||
        api.code === "E_NETWORK" ||
        api.code === "E_MALFORMED_RESPONSE");
    const errorType = isConfig
      ? "provider_configuration"
      : `${uncertainOutcome ? UNCERTAIN_ERROR_PREFIX : ""}${(api?.code ?? "provider_failure").toLowerCase()}`;
    // Which field or rule the provider refused, ops-only (codes, no values).
    // Before 2026-10-29 this reached only the server log.
    const providerDetail = api ? doolaErrorDetail(api) : null;

    await finishSubmissionAttempt({
      attemptId,
      outcome: retryable ? "retryable_failure" : "action_required",
      httpStatus: api?.httpStatus ?? undefined,
      errorType,
      safeMessage: "The filing could not be submitted.",
      retryable,
    }).catch(() => {});

    await transitionLlcStatus({
      userId: params.userId,
      registrationId: params.registrationId,
      toStatus: "failed",
      source: "system",
      note: "The formation service rejected or could not accept the filing",
      expectedStatuses: ["submitting"],
      updates: {
        lastErrorType: errorType,
        lastErrorMessage:
          "Your filing needs a quick review by our team. Nothing further is needed from you right now.",
        retryable,
        providerErrorDetail: providerDetail,
      },
    }).catch(() => {});

    // At most once per order and error type per 24 hours: the same failure
    // repeating (a retryable outage, an ops retry before the fix) pages once.
    await sendOpsAlertWithin({
      registrationId: params.registrationId,
      emailType: `${OPS_FILING_PROBLEM_ALERT_TYPE}:${errorType}`,
      windowMs: OPS_FILING_PROBLEM_ALERT_WINDOW_MS,
      alert: submissionProblemAlert({
        registrationId: params.registrationId,
        legalName: `${registration.legalName ?? "Unknown"} ${registration.entitySuffix}`,
        errorType,
        provider: "doola",
        providerDetail,
        message: uncertainOutcome
          ? "Doola filing outcome is UNCERTAIN after retail payment (the request may have landed provider-side). Retry filing on the orders page is safe — it replays the same idempotency key. Do NOT edit the order first."
          : retryable
            ? "Doola filing failed AFTER retail payment was collected (a temporary provider error). It re-files by itself on the next payment pass, or press Retry filing on the orders page."
            : "Doola REFUSED the filing AFTER retail payment was collected. It will not re-file by itself: correct what the provider names, then press Retry filing on the orders page.",
        uncertain: uncertainOutcome,
      }),
    });

    return { outcome: "failed", message: "The filing could not be submitted.", providerDetail };
  }
}

const REFRESHABLE: LlcStatus[] = ["payment_required", "processing", "action_required", "submitting"];

/**
 * Pull current state from Doola, enrich document download URLs (Doola issues
 * them per document with ~1h validity), mirror new documents into the vault
 * (auto-released same sweep, provider OA copies excepted), and advance the
 * local status under the monotonic guard. Used by the poller, manual
 * refresh, and webhook processing.
 */
export async function refreshDoolaRegistrationStatus(params: {
  userId: number;
  registrationId: number;
}): Promise<{ refreshed: boolean; changed: boolean }> {
  const bundle = await getLlcRegistrationById(params.userId, params.registrationId);
  if (!bundle) return { refreshed: false, changed: false };
  const registration = bundle.registration;
  if (registration.isTest || registration.provider !== "doola" || !registration.doolaCompanyId) {
    return { refreshed: false, changed: false };
  }
  // Environment fence: a company created in the other environment does not
  // exist here — asking would 404 on every sweep forever. Rows without a
  // stamp (pre-fence history) still refresh normally.
  if (registration.doolaEnv) {
    try {
      if (registration.doolaEnv !== getDoolaEnvironment()) {
        return { refreshed: false, changed: false };
      }
    } catch {
      return { refreshed: false, changed: false };
    }
  }

  const company = await retrieveDoolaCompany(registration.doolaCompanyId);

  // Enrich each known document with a fresh short-lived download URL so the
  // shared mirror can fetch bytes; failures skip that document this sweep.
  let documents = await listDoolaDocuments(registration.doolaCompanyId).catch(() => []);
  documents = await Promise.all(
    documents.slice(0, 20).map(async (document) => {
      if (!document.id || document.downloadUrl) return document;
      try {
        const withUrl = await getDoolaDocumentDownload(
          registration.doolaCompanyId as string,
          document.id,
        );
        return { ...document, downloadUrl: withUrl.downloadUrl };
      } catch {
        return document;
      }
    }),
  );

  const normalized = normalizeDoolaCompanyStatus(company, documents);

  // Required Actions are first-class blockers. The per-company list preserves
  // closed history, while the company snapshot fallback covers older SS-4
  // requirements that Doola did not backfill into the new Required Actions API.
  const requiredActionRegistration = {
    id: registration.id,
    userId: registration.userId,
    status: registration.status,
    legalName: registration.legalName,
    entitySuffix: registration.entitySuffix,
    doolaCompanyId: registration.doolaCompanyId,
  };
  await syncDoolaRequiredActionsForCompany({
    registration: requiredActionRegistration,
  }).catch(() => ({ synced: 0 }));
  await syncSignatureRequirementFallback({
    registration: requiredActionRegistration,
    company,
  }).catch(() => {});

  // NAME OF RECORD (live incident 2026-08-14): the provider resolves name
  // availability with the client, so once the state stamp exists ITS record
  // is the registered name — order #270003 applied as "Faith Properties" but
  // the state registered "Properties by Faith", and the branded operating
  // agreement went out under the stale name. Sync BEFORE the status
  // transition below so the completion email and the generated agreement
  // both read the corrected registration row. Best-effort: a sync failure
  // never blocks the refresh.
  await syncFiledCompanyName({
    userId: params.userId,
    registrationId: params.registrationId,
    company,
    stateRegistered: normalized.snapshot.state_registered === true,
  }).catch(() => ({ changed: false }));

  await updateLlcRegistrationProviderFields(params.userId, params.registrationId, {
    providerStatus: normalized.snapshot,
    lastProviderSyncAt: new Date(),
    ...(normalized.ein ? { ein: normalized.ein } : {}),
  });

  await mirrorFormationDocuments({
    userId: params.userId,
    registrationId: params.registrationId,
    snapshot: normalized.snapshot,
  }).catch(() => ({ mirrored: 0, skipped: 0 }));

  // AUTO-RELEASE (operator decision 2026-08-06): document release is
  // automatic — the manual ops gate once left a completed order's EIN letter
  // and operating agreement held and invisible while the completion email
  // was already out. Runs on EVERY refresh over held rows, so pre-decision
  // orders heal on their first poll after deploy. Provider OA copies stay
  // locked forever (see isAutoReleasableHeldDocument).
  await autoReleaseFormationDocuments({
    userId: params.userId,
    registrationId: params.registrationId,
  }).catch(() => ({ released: 0 }));

  const nextStatus = normalized.localStatus;
  const currentStatus = registration.status as LlcStatus;
  if (
    !nextStatus ||
    nextStatus === currentStatus ||
    !REFRESHABLE.includes(currentStatus) ||
    isFormationStatusRegression(currentStatus, nextStatus)
  ) {
    return { refreshed: true, changed: false };
  }
  // The provider calls a filing "in progress" while it still waits on the
  // client. Moving it to processing here undid the Required Actions sync on
  // every sweep, with an ops alert each time (BuildMyLLC, 2026-12-22).
  if (currentStatus === "action_required" && nextStatus === "processing") {
    const actions = await listRequiredActionsForRegistration(params.registrationId);
    if (actions.some((action) => action.open)) return { refreshed: true, changed: false };
  }

  const transition = await transitionLlcStatus({
    userId: params.userId,
    registrationId: params.registrationId,
    toStatus: nextStatus,
    source: "system",
    note: normalized.note,
    expectedStatuses: [currentStatus],
    updates:
      nextStatus === "completed" || nextStatus === "processing"
        ? { lastErrorType: null, lastErrorMessage: null, retryable: false }
        : {},
  });
  if (!transition.changed) return { refreshed: true, changed: false };

  if (nextStatus === "completed") {
    // Outcome-aware send (live incident 2026-08-17: two completed filings'
    // clients were never emailed and nobody knew): a failed or
    // recipient-less send raises an ops alert instead of vanishing. The
    // completion-rescue sweep on the poll heartbeat retries failed sends
    // automatically; the alert is so ops knows a client is uninformed NOW.
    void sendFormationCompleteEmail({
      userId: params.userId,
      registrationId: params.registrationId,
    })
      .then((outcome) => {
        if (outcome !== "failed" && outcome !== "skipped_no_email") return;
        return sendOpsAlert(
          clientEmailProblemAlert({
            registrationId: params.registrationId,
            legalName: `${registration.legalName ?? "Unknown"} ${registration.entitySuffix}`,
            emailType: "formation_complete",
            outcome,
          }),
        ).then(() => undefined);
      })
      .catch(() => {});
    // WHITE-LABEL: the provider's generated operating agreement names the
    // provider's own legal entity in its organizer block — it must never be
    // released. Generate OUR branded agreement from the filing's own data
    // (released immediately) and flag the provider copy so it stays locked.
    void attachClientOperatingAgreement({
      userId: params.userId,
      registrationId: params.registrationId,
    }).catch((error) => {
      console.error("[Doola] client OA generation failed", {
        registrationId: params.registrationId,
        error: error instanceof Error ? error.name : "UnknownError",
      });
    });
  }
  await sendOpsAlert(
    statusChangeAlert({
      registrationId: params.registrationId,
      legalName: `${registration.legalName ?? "Unknown"} ${registration.entitySuffix}`,
      fromStatus: currentStatus,
      toStatus: nextStatus,
      note: normalized.note,
      snapshot: normalized.snapshot,
    }),
  ).catch(() => {});

  return { refreshed: true, changed: true };
}

/**
 * Can this HELD document auto-release? (operator decision 2026-08-06)
 *
 * NEVER: the provider's own operating agreement — it names the provider's
 * legal entity in its organizer block. That class is exactly what
 * flagProviderOperatingAgreementCopies labels (documentType
 * "operating_agreement" + source "provider"), so the structural match is
 * checked alongside the label: a provider OA mirrored moments ago, before
 * the completion-time flagging pass, must still stay locked.
 *
 * NEVER: a document ops MANUALLY unreleased. That write stamps opsHeldAt
 * (see setDocumentReleased), and the hold is durable — the sweep would
 * otherwise re-release it on the very next poll, so ops could never win an
 * argument with the robot. Redundant with the isNull(opsHeldAt) clause in
 * the sweep's own query, deliberately: the hold holds even if a future
 * caller hands this predicate an unfiltered row.
 *
 * YES: every other provider-mirrored document (articles, EIN letter, RA
 * mail, …) and our own branded operating agreement (source "ops_upload",
 * attached by attachClientOperatingAgreement under the
 * 'operating_agreement:ops_upload' dedupe key).
 */
export function isAutoReleasableHeldDocument(document: {
  source: string | null;
  documentType: string | null;
  label: string | null;
  opsHeldAt?: Date | null;
}): boolean {
  // A manual ops unrelease outranks everything else about the row.
  if (document.opsHeldAt) return false;
  // Any do-not-release marker (flagProviderOperatingAgreementCopies, or an
  // ops-applied label) locks the row regardless of source.
  if (document.label && /provider copy|do not release/i.test(document.label)) {
    return false;
  }
  if (document.source === "provider") {
    return document.documentType !== "operating_agreement";
  }
  return (
    document.source === "ops_upload" &&
    document.documentType === "operating_agreement"
  );
}

/**
 * Auto-release sweep: release every held releasable document for the
 * registration using the same store-level operation as the manual ops
 * release (setDocumentReleased), then notify — client email first-class
 * (batched + send-once inside the sender), plus a one-line ops alert.
 * Test/demo registrations never release or email.
 *
 * Rows ops manually unreleased are excluded by the query itself
 * (isNull(opsHeldAt)) so the sweep can neither re-release them nor clear
 * their hold.
 */
export async function autoReleaseFormationDocuments(params: {
  userId: number;
  registrationId: number;
}): Promise<{ released: number }> {
  const bundle = await getLlcRegistrationById(params.userId, params.registrationId);
  if (!bundle) return { released: 0 };
  if (isTestRegistration(bundle.registration)) return { released: 0 };

  const db = await getDb();
  if (!db) return { released: 0 };
  const held = await db
    .select({
      id: llcDocuments.id,
      source: llcDocuments.source,
      documentType: llcDocuments.documentType,
      label: llcDocuments.label,
      opsHeldAt: llcDocuments.opsHeldAt,
    })
    .from(llcDocuments)
    .where(
      and(
        eq(llcDocuments.registrationId, params.registrationId),
        isNull(llcDocuments.releasedAt),
        // Durable ops hold: never re-release what ops deliberately pulled.
        isNull(llcDocuments.opsHeldAt),
      ),
    );

  const releasable = held.filter(isAutoReleasableHeldDocument);
  let released = 0;
  for (const document of releasable) {
    await setDocumentReleased(document.id, true);
    released += 1;
  }
  if (released === 0) return { released };

  // Ordering: every release above has committed before either notification
  // fires, so the email's document list can never precede visibility.
  void sendDocumentsReleasedEmail({
    userId: params.userId,
    registrationId: params.registrationId,
  }).catch(() => {});
  await sendOpsAlert({
    subject: `Documents auto-released (order #${params.registrationId})`,
    lines: [
      `Auto-released ${released} document(s) for order #${params.registrationId} — provider OA copies remain locked.`,
    ],
  }).catch(() => {});

  return { released };
}

/**
 * Attach the company's client-facing operating agreement (generated from the
 * filing's own data, no provider branding, released immediately — operator
 * decision 2026-08-06) and mark the provider's mirrored agreement as an
 * internal copy that never releases.
 */
export async function attachClientOperatingAgreement(params: {
  userId: number;
  registrationId: number;
}): Promise<void> {
  const bundle = await getLlcRegistrationById(params.userId, params.registrationId);
  if (!bundle) return;
  const registration = bundle.registration;
  if (registration.isTest) return;

  const existing = await listOpsDocumentTypes(params.registrationId);
  if (!existing.has("operating_agreement:ops_upload")) {
    const companyName = `${registration.legalName ?? "Your Company"} ${registration.entitySuffix}`;
    const pdf = buildClientOperatingAgreementPdf({
      companyName,
      stateName: demoStateName(registration.formationState),
      effectiveDate: new Date(),
      members: bundle.founders.map((founder) => ({
        name: `${founder.firstName ?? ""} ${founder.lastName ?? ""}`.trim() || "Member of Record",
        ownershipPercent: (founder.ownershipBasisPoints ?? 0) / 100,
      })),
    });
    await uploadOpsDocument({
      registrationId: params.registrationId,
      ownerUserId: params.userId,
      name: "Operating Agreement",
      label: "Operating Agreement",
      documentType: "operating_agreement",
      dataBase64: pdf.toString("base64"),
      mimeType: "application/pdf",
      // Auto-release policy (2026-08-06): the branded client OA goes straight
      // to the vault — holding it once stranded a completed order's documents.
      release: true,
    });
  }

  await flagProviderOperatingAgreementCopies(params.registrationId);
}

async function listOpsDocumentTypes(registrationId: number): Promise<Set<string>> {
  const db = await getDb();
  if (!db) return new Set();
  const rows = await db
    .select({ documentType: llcDocuments.documentType, source: llcDocuments.source })
    .from(llcDocuments)
    .where(eq(llcDocuments.registrationId, registrationId));
  return new Set(rows.map((row) => `${row.documentType}:${row.source}`));
}

/** Provider-mirrored operating agreements get an unmistakable review label. */
async function flagProviderOperatingAgreementCopies(registrationId: number): Promise<void> {
  const db = await getDb();
  if (!db) return;
  await db
    .update(llcDocuments)
    .set({ label: "Operating agreement — PROVIDER COPY, do not release" })
    .where(
      and(
        eq(llcDocuments.registrationId, registrationId),
        eq(llcDocuments.documentType, "operating_agreement"),
        eq(llcDocuments.source, "provider"),
      ),
    );
}

// ─── Registered-name reconciliation (live incident 2026-08-14) ───────────────

/**
 * Longest-match-first so "Limited Liability Company" is recognized before the
 * bare "LLC" inside it, and "L.L.C." before "L.L.C".
 */
const ENTITY_SUFFIX_VARIANTS = [
  "Limited Liability Company",
  "L.L.C.",
  "L.L.C",
  "LLC",
] as const;

type EntitySuffix = (typeof ENTITY_SUFFIX_VARIANTS)[number];

/** Case-, punctuation-, and whitespace-insensitive company-name identity. */
export function canonicalCompanyName(value: string): string {
  return value
    .toLowerCase()
    .replace(/[.,]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Split a provider-recorded name into (base, enum-canonical suffix). When the
 * provider stores the entity ending separately (nameOptions), the name is the
 * base as-is; otherwise any recognized ending — optionally comma-separated,
 * as in "Royal Haven Stays, LLC" — is stripped off the tail. A name with no
 * recognizable ending keeps the registration's current suffix so the display
 * form `${base} ${suffix}` stays well-formed either way.
 */
export function splitFiledCompanyName(
  name: string,
  entityEnding: string | null,
  fallbackSuffix: EntitySuffix,
): { base: string; suffix: EntitySuffix } {
  if (entityEnding) {
    const trimmed = entityEnding.trim();
    // Exact enum value first; otherwise a canonical match resolved in
    // STANDARD-FORM priority ("llc." → "LLC", not the dotted variants that
    // canonicalize identically).
    const exact = ENTITY_SUFFIX_VARIANTS.find((variant) => variant === trimmed);
    const canonical = canonicalCompanyName(trimmed);
    const suffix =
      exact ??
      (["LLC", "L.L.C.", "L.L.C", "Limited Liability Company"] as const).find(
        (variant) => canonicalCompanyName(variant) === canonical,
      );
    return { base: name.trim(), suffix: suffix ?? fallbackSuffix };
  }
  for (const variant of ENTITY_SUFFIX_VARIANTS) {
    const pattern = new RegExp(
      `[,\\s]+${variant.replace(/\./g, "\\.")}\\.?$`,
      "i",
    );
    if (pattern.test(name)) {
      return { base: name.replace(pattern, "").trim(), suffix: variant };
    }
  }
  return { base: name.trim(), suffix: fallbackSuffix };
}

/**
 * Reconcile OUR name of record with the name the state actually registered.
 *
 * The wizard's name field is client free-text — sometimes a candidate list
 * ("Avora, Avora Stays, Maison Avora"), sometimes a name the state later
 * rejects — and the provider resolves availability with the client without
 * telling us. Order #270003 applied as "Faith Properties LLC", the state
 * registered "Properties by Faith LLC", and the client received a branded
 * operating agreement for a company that does not exist. Once the state
 * stamp exists the provider record is authoritative: this syncs the
 * registration row (status page, client emails, and future documents all
 * render from it), regenerates a stale branded operating agreement in place
 * — release state untouched — and confirms to ops. Runs on every refresh, so
 * already-completed orders heal on their first poll after deploy.
 */
export async function syncFiledCompanyName(params: {
  userId: number;
  registrationId: number;
  company: DoolaCompany;
  stateRegistered: boolean;
}): Promise<{ changed: boolean }> {
  if (!params.stateRegistered) return { changed: false };
  const filed = extractDoolaFiledName(params.company);
  if (!filed) return { changed: false };

  const bundle = await getLlcRegistrationById(params.userId, params.registrationId);
  if (!bundle) return { changed: false };
  const registration = bundle.registration;
  if (registration.isTest) return { changed: false };

  const currentSuffix = registration.entitySuffix as EntitySuffix;
  const { base, suffix } = splitFiledCompanyName(
    filed.name,
    filed.entityEnding,
    currentSuffix,
  );
  if (!base) return { changed: false };

  const filedDisplay = `${base} ${suffix}`;
  const localDisplay = `${registration.legalName ?? ""} ${registration.entitySuffix}`;
  if (canonicalCompanyName(filedDisplay) === canonicalCompanyName(localDisplay)) {
    return { changed: false };
  }

  await updateLlcRegistrationProviderFields(params.userId, params.registrationId, {
    legalName: base,
    entitySuffix: suffix,
  });

  const regenerated = await regenerateClientOperatingAgreement({
    userId: params.userId,
    registrationId: params.registrationId,
  }).catch(() => false);

  await sendOpsAlert(
    filedNameCorrectionAlert({
      registrationId: params.registrationId,
      previousName: localDisplay.trim(),
      filedName: filedDisplay,
      operatingAgreementRegenerated: regenerated,
    }),
  ).catch(() => {});

  return { changed: true };
}

/**
 * Rebuild the BRANDED operating agreement from the (just-corrected)
 * registration row and swap the file behind the existing vault document.
 * Row identity survives — name, label, release state, any ops hold — so a
 * client with the vault open simply sees the corrected agreement. Returns
 * false when no branded agreement exists yet (the completion-time attach
 * will generate it from the corrected row instead). Never touches provider
 * copies: only the ops_upload row is eligible.
 */
async function regenerateClientOperatingAgreement(params: {
  userId: number;
  registrationId: number;
}): Promise<boolean> {
  const bundle = await getLlcRegistrationById(params.userId, params.registrationId);
  if (!bundle) return false;
  const registration = bundle.registration;

  const db = await getDb();
  if (!db) return false;
  const rows = await db
    .select({ id: llcDocuments.id })
    .from(llcDocuments)
    .where(
      and(
        eq(llcDocuments.registrationId, params.registrationId),
        eq(llcDocuments.documentType, "operating_agreement"),
        eq(llcDocuments.source, "ops_upload"),
      ),
    )
    .limit(1);
  const existing = rows[0];
  if (!existing) return false;

  const companyName = `${registration.legalName ?? "Your Company"} ${registration.entitySuffix}`;
  const pdf = buildClientOperatingAgreementPdf({
    companyName,
    stateName: demoStateName(registration.formationState),
    effectiveDate: new Date(),
    members: bundle.founders.map((founder) => ({
      name:
        `${founder.firstName ?? ""} ${founder.lastName ?? ""}`.trim() ||
        "Member of Record",
      ownershipPercent: (founder.ownershipBasisPoints ?? 0) / 100,
    })),
  });
  const replaced = await replaceOpsDocumentContent({
    documentId: existing.id,
    dataBase64: pdf.toString("base64"),
    mimeType: "application/pdf",
  });
  return replaced !== null;
}
