/**
 * Lead priority for the sales team, synced to HubSpot.
 *
 * A lead who engaged (replied YES or texted a city) is "warm"; everything else
 * is "standard". "hot" needed the retired soft credit check on top of a reply,
 * so it is no longer assigned. Existing HubSpot funding fields are left as is.
 */

import { ensureCustomContactProperties, findContactByEmail, updateContactProperties } from "./hubspot";

export const LEAD_PRIORITY_PROPERTIES = [
  { name: "webinar_lead_priority", label: "Webinar Lead Priority" },
  { name: "webinar_reply_intent", label: "Webinar Reply Intent" },
  { name: "webinar_reply_city", label: "Webinar Reply City" },
  { name: "webinar_engaged_at", label: "Webinar Engaged At" },
] as const;

export type LeadPriority = "warm" | "standard";

const ENGAGED_INTENTS = new Set(["yes", "city"]);

/** Engagement reply → call priority */
export function computeLeadPriority(replyIntent?: string): LeadPriority {
  return replyIntent && ENGAGED_INTENTS.has(replyIntent) ? "warm" : "standard";
}

let propertiesEnsured = false;

/**
 * Push a lead's priority + engagement signals to their HubSpot contact.
 * Returns the computed priority (also stored locally by the caller) even
 * when the contact doesn't exist / HubSpot is unavailable — never throws.
 */
export async function syncLeadPriorityToHubSpot(params: {
  email: string;
  replyIntent?: string;
  replyCity?: string;
}): Promise<{ priority: LeadPriority }> {
  const priority = computeLeadPriority(params.replyIntent);
  try {
    if (!propertiesEnsured) {
      await ensureCustomContactProperties([...LEAD_PRIORITY_PROPERTIES]);
      propertiesEnsured = true;
    }
    const contact = await findContactByEmail(params.email);
    if (!contact?.id) return { priority };

    const properties: Record<string, string> = {
      webinar_lead_priority: priority,
      webinar_engaged_at: new Date().toISOString(),
    };
    if (params.replyIntent) properties.webinar_reply_intent = params.replyIntent;
    if (params.replyCity) properties.webinar_reply_city = params.replyCity;
    await updateContactProperties(contact.id, properties);
    console.log(`[LeadPriority] ${params.email} → ${priority} (intent: ${params.replyIntent ?? "n/a"})`);
    return { priority };
  } catch (err: any) {
    console.warn(`[LeadPriority] HubSpot sync failed for ${params.email}:`, err.message);
    return { priority };
  }
}
