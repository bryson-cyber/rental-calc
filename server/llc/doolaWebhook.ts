/**
 * Doola webhook receiver — POST /api/llc/webhooks/doola
 *
 * Contract: HMAC-SHA256 hex of the RAW request body in X-Doola-Signature,
 * keyed with the partner webhook secret; at-least-once delivery with 5
 * retries, endpoint auto-disabled after exhaustion. So this handler:
 *  - MUST be registered BEFORE the JSON body parser (raw bytes for the HMAC),
 *  - verifies with a constant-time comparison,
 *  - dedupes by eventId (unique insert claim in llc_webhook_events),
 *  - answers 200 immediately and processes async so slow work can never
 *    exhaust Doola's retries and kill the endpoint.
 */
import type { Express, Request, Response } from "express";
import express from "express";
import { createHmac, timingSafeEqual } from "node:crypto";
import { eq } from "drizzle-orm";
import { llcRegistrations, llcWebhookEvents } from "../../drizzle/schema";
import { getDb } from "../db";
import { getDoolaWebhookSecret } from "./doola";
import { refreshDoolaRegistrationStatus } from "./doolaSubmission";
import { transitionLlcStatus } from "./store";
import { sendOpsAlert, submissionProblemAlert } from "../ops/notify";
import { ingestDoolaRequiredActionWebhook } from "./requiredActions";
import { isAnnualReportEvent, processAnnualReportEvent } from "./annualReports/service";
import { defaultAnnualReportDeps } from "./annualReports/defaults";

export interface DoolaWebhookEvent {
  eventId?: string;
  eventName?: string;
  eventPayload?: {
    doolaCompanyId?: string;
    doolaCustomerId?: string;
    documentId?: string;
    documentType?: string;
    reasonCode?: string;
    message?: string;
    daysSinceRequested?: number;
    requiredActionId?: string;
    actionCode?: string;
    actionName?: string;
    reason?: string;
    daysUntilRenewal?: number;
    registeredAgent?: { renewalAt?: string; renewalStatus?: string };
  };
  timestamp?: number;
}

export function verifyDoolaSignature(
  rawBody: Buffer,
  signatureHeader: string | undefined,
  secret: string,
): boolean {
  if (!signatureHeader) return false;
  const expected = createHmac("sha256", secret).update(rawBody).digest("hex");
  const provided = signatureHeader.trim().toLowerCase();
  if (provided.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(expected, "utf8"), Buffer.from(provided, "utf8"));
}

async function findRegistrationByDoolaCompanyId(doolaCompanyId: string) {
  const db = await getDb();
  if (!db) return null;
  const rows = await db
    .select({
      id: llcRegistrations.id,
      userId: llcRegistrations.userId,
      status: llcRegistrations.status,
      legalName: llcRegistrations.legalName,
      entitySuffix: llcRegistrations.entitySuffix,
    })
    .from(llcRegistrations)
    .where(eq(llcRegistrations.doolaCompanyId, doolaCompanyId))
    .limit(1);
  return rows[0] ?? null;
}

/** Unique-insert claim; false = this eventId was already processed. */
async function claimEvent(event: DoolaWebhookEvent, registrationId: number | null): Promise<boolean> {
  const db = await getDb();
  if (!db) return false;
  try {
    await db.insert(llcWebhookEvents).values({
      eventId: (event.eventId ?? "").slice(0, 128),
      eventName: (event.eventName ?? "unknown").slice(0, 64),
      registrationId,
    });
    return true;
  } catch {
    return false; // duplicate delivery
  }
}

/** The owner's notice for a registered agent renewal event; null for every other event. Never sent to clients. */
export function registeredAgentAlert(
  event: DoolaWebhookEvent,
  registration: { id: number; legalName: string | null; entitySuffix: string | null },
): { subject: string; lines: string[] } | null {
  const company = `${registration.legalName ?? "Unknown"} ${registration.entitySuffix ?? ""}`.replace(/[\r\n]+/g, " ").trim().slice(0, 180);
  const date = (event.eventPayload?.registeredAgent?.renewalAt ?? "").slice(0, 10) || "the renewal date";
  const order = `Order #${registration.id}`;
  switch (event.eventName) {
    case "company_registered_agent_renewal_upcoming": {
      const days = event.eventPayload?.daysUntilRenewal;
      const when = typeof days === "number" ? `in ${days} day${days === 1 ? "" : "s"}` : "soon";
      return {
        subject: `Registered agent for ${company} renews ${when}`,
        lines: [
          `${order}: the registered agent for ${company} renews on ${date}, and you will be billed for another year.`,
          ``,
          `To keep it: do nothing.`,
          `To stop it: the cancel has to go in before ${date} (New York time). The client must then name a different registered agent with the state, or the company falls out of good standing. Tell the client before you cancel.`,
        ],
      };
    }
    case "company_registered_agent_renewed":
      return {
        subject: `Registered agent renewed for ${company}`,
        lines: [`${order}: the registered agent for ${company} renewed for another year, and you were billed for it. Next renewal: ${date}.`],
      };
    case "company_registered_agent_cancelled":
      return {
        subject: `ATTENTION: ${company} no longer has our registered agent`,
        lines: [
          `${order}: the registered agent service for ${company} has ended.`,
          `Every state requires one. Unless the client already named a different agent with the state, this needs fixing now.`,
        ],
      };
    default:
      return null;
  }
}

export async function processDoolaEvent(event: DoolaWebhookEvent): Promise<void> {
  const eventName = event.eventName ?? "";
  const doolaCompanyId = event.eventPayload?.doolaCompanyId;

  if (eventName === "partner_webhook_disabled") {
    await sendOpsAlert(
      submissionProblemAlert({
        registrationId: 0,
        legalName: "ALL FILINGS",
        provider: "doola",
        errorType: "webhook_disabled",
        message:
          "Doola disabled the webhook endpoint after repeated delivery failures. Status updates fall back to polling — re-enable the endpoint in the Doola Partner Portal.",
        uncertain: true,
      }),
    ).catch(() => {});
    return;
  }

  if (!doolaCompanyId) return;
  const registration = await findRegistrationByDoolaCompanyId(doolaCompanyId);
  if (!registration) {
    console.error("[DoolaWebhook] no registration for company", { eventName });
    return;
  }

  const claimed = await claimEvent(event, registration.id);
  if (!claimed) return;

  // Registered agent renewal (2026-12-14): the provider renews each agent it
  // supplies every year and bills US, so ops hears before, when and if it ends.
  const renewalAlert = registeredAgentAlert(event, registration);
  if (renewalAlert) {
    await sendOpsAlert(renewalAlert).catch(() => {});
    return;
  }

  if (
    eventName === "company_name_options_required" ||
    eventName === "signature_ss4_reset"
  ) {
    await ingestDoolaRequiredActionWebhook({
      eventName,
      eventPayload: event.eventPayload ?? {},
    });
    await refreshDoolaRegistrationStatus({
      userId: registration.userId,
      registrationId: registration.id,
    }).catch(() => {});
    return;
  }

  if (eventName === "company_formation_failed") {
    await transitionLlcStatus({
      userId: registration.userId,
      registrationId: registration.id,
      toStatus: "action_required",
      source: "system",
      note: "The formation service reported the filing failed; ops review required",
      expectedStatuses: ["processing", "submitting", "payment_required"],
      updates: {
        lastErrorType: `formation_failed_${(event.eventPayload?.reasonCode ?? "unknown").slice(0, 64)}`.toLowerCase(),
        lastErrorMessage:
          "Our team is reviewing a detail on your filing. Nothing is needed from you right now.",
        retryable: false,
      },
    }).catch(() => {});
    await sendOpsAlert(
      submissionProblemAlert({
        registrationId: registration.id,
        legalName: `${registration.legalName ?? "Unknown"} ${registration.entitySuffix}`,
        provider: "doola",
        errorType: `formation_failed_${event.eventPayload?.reasonCode ?? "unknown"}`,
        message: "Doola reported the formation FAILED. Review the order and contact support if needed.",
        uncertain: true,
      }),
    ).catch(() => {});
    return;
  }

  if (eventName === "signature_ss4_reminder_due" || eventName === "signature_form8821_reminder_due") {
    const form = eventName.includes("ss4") ? "IRS Form SS-4" : "IRS Form 8821";
    await sendOpsAlert(
      submissionProblemAlert({
        registrationId: registration.id,
        legalName: `${registration.legalName ?? "Unknown"} ${registration.entitySuffix}`,
        provider: "doola",
        errorType: "signature_reminder",
        message: `${form} is still awaiting the founder's signature (${event.eventPayload?.daysSinceRequested ?? "?"} days). Re-send the signing link to the client under your brand.`,
        uncertain: false,
      }),
    ).catch(() => {});
    return;
  }

  // Annual reports (2026-10-20, relayed verbatim by Northform like every
  // event): submitted/completed carry only the company id, so both re-read
  // that filing's reports; the document event also mirrors the filed report
  // into her vault. Never the formation refresh.
  if (isAnnualReportEvent(eventName)) {
    await processAnnualReportEvent(
      { eventName, doolaCompanyId, documentId: event.eventPayload?.documentId ?? null },
      defaultAnnualReportDeps(),
    ).catch((error) => {
      console.error("[DoolaWebhook] annual report event failed", {
        registrationId: registration.id,
        eventName,
        error: error instanceof Error ? error.name : "UnknownError",
      });
    });
    return;
  }

  // Everything else (formation submitted/completed, filing date, EIN issued,
  // every document upload, signature completions) resolves through one full
  // refresh: status advance, EIN capture, and vault mirroring in one pass.
  await refreshDoolaRegistrationStatus({
    userId: registration.userId,
    registrationId: registration.id,
  }).catch((error) => {
    console.error("[DoolaWebhook] refresh failed", {
      registrationId: registration.id,
      eventName,
      error: error instanceof Error ? error.name : "UnknownError",
    });
  });
}

/** Register BEFORE express.json() — the HMAC needs the raw bytes. */
export function registerDoolaWebhook(app: Express) {
  app.post(
    "/api/llc/webhooks/doola",
    express.raw({ type: "*/*", limit: "1mb" }),
    (req: Request, res: Response) => {
      const secret = getDoolaWebhookSecret();
      if (!secret) {
        res.status(503).json({ error: "webhook not configured" });
        return;
      }
      const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.from("");
      const signature = req.headers["x-doola-signature"];
      if (
        !verifyDoolaSignature(
          rawBody,
          Array.isArray(signature) ? signature[0] : signature,
          secret,
        )
      ) {
        res.status(401).json({ error: "invalid signature" });
        return;
      }

      let event: DoolaWebhookEvent;
      try {
        event = JSON.parse(rawBody.toString("utf8")) as DoolaWebhookEvent;
      } catch {
        res.status(400).json({ error: "invalid payload" });
        return;
      }
      if (!event.eventId || !event.eventName) {
        res.status(400).json({ error: "invalid payload" });
        return;
      }

      // Ack immediately; never let processing latency burn Doola's retries.
      res.status(200).json({ received: true });
      void processDoolaEvent(event).catch((error) => {
        console.error("[DoolaWebhook] processing failed:", error);
      });
    },
  );
}
