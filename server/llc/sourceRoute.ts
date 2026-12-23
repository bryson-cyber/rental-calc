/**
 * "Which of these companies were filed from this app?" (2026-12-22)
 *
 * All the sister apps file through one provider account, so BuildMyLLC's owner
 * portal can list every company but not which app each came from. It asks here.
 * The question is signed with the shared webhook secret under its own prefix
 * (a webhook signature can't be reused) and expires after five minutes. The
 * answer is a subset of the ids asked about: no names, emails or order data.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import express, { type Express, type Request, type Response } from "express";
import { llcRegistrations } from "../../drizzle/schema";
import { getDb } from "../db";
import { getDoolaWebhookSecret } from "./doola";

const MAX_IDS = 500;
const MAX_AGE_MS = 5 * 60_000;

/** The ids asked about, or null unless the question is signed, fresh and well formed. */
export function readSourceQuestion(
  body: string,
  signature: string | undefined,
  secret: string,
  now = Date.now(),
): string[] | null {
  const expected = Buffer.from(createHmac("sha256", secret).update(`llc-source:${body}`).digest("hex"));
  const given = Buffer.from((signature ?? "").trim());
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  try {
    const { ids, at } = JSON.parse(body) as { ids?: unknown; at?: unknown };
    if (typeof at !== "number" || Math.abs(now - at) > MAX_AGE_MS) return null;
    if (!Array.isArray(ids) || ids.length > MAX_IDS) return null;
    return ids.every((id) => typeof id === "string" && id.length <= 64) ? (ids as string[]) : null;
  } catch {
    return null;
  }
}

async function ownedCompanyIds(ids: string[]): Promise<string[]> {
  if (ids.length === 0) return [];
  const db = await getDb();
  if (!db) throw new Error("database unavailable");
  const rows = await db
    .select({ id: llcRegistrations.doolaCompanyId })
    .from(llcRegistrations)
    .where(and(inArray(llcRegistrations.doolaCompanyId, ids), eq(llcRegistrations.isTest, false)));
  return rows.flatMap((row) => row.id ?? []);
}

/** Register beside the webhook, before the JSON body parser. */
export function registerSourceRoute(app: Express, owned: (ids: string[]) => Promise<string[]> = ownedCompanyIds) {
  app.post(
    "/api/llc/source",
    express.raw({ type: "*/*", limit: "64kb" }),
    async (req: Request, res: Response) => {
      const secret = getDoolaWebhookSecret();
      if (!secret) {
        res.status(503).json({ error: "not configured" });
        return;
      }
      const header = req.headers["x-llc-source-signature"];
      const body = Buffer.isBuffer(req.body) ? req.body.toString("utf8") : "";
      const ids = readSourceQuestion(body, Array.isArray(header) ? header[0] : header, secret);
      if (!ids) {
        res.status(401).json({ error: "invalid signature" });
        return;
      }
      try {
        res.json({ ids: await owned(ids) });
      } catch {
        res.status(500).json({ error: "unavailable" });
      }
    },
  );
}
