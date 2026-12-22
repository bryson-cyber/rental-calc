/**
 * 0percentfunded.com is shut down: copy that promotes it must not be created,
 * launched, retried, test-sent or dispatched. Other campaigns are unaffected.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ selects: [] as any[][], updates: [] as any[], inserts: [] as any[] }));
const sendWebinarEmail = vi.hoisted(() => vi.fn(async () => ({ success: true, messageId: "m1" })));
const sendSms = vi.hoisted(() => vi.fn(async () => ({ success: true, smsId: "s1" })));
const exclusions = vi.hoisted(() => vi.fn(async () => ({ ok: false, error: "test stop" })));

vi.mock("./db", async (orig) => {
  // Each select() resolves to the next queued result; writes are recorded.
  const select = () => {
    const result = state.selects.shift() ?? [];
    const chain: any = { then: (ok: any, bad: any) => Promise.resolve(result).then(ok, bad) };
    for (const m of ["from", "where", "orderBy", "leftJoin"]) chain[m] = () => chain;
    return chain;
  };
  const db = {
    select,
    update: () => ({ set: (v: any) => ({ where: async () => (state.updates.push(v), [{ affectedRows: 0 }]) }) }),
    insert: () => ({ values: async (v: any) => (state.inserts.push(v), [{ insertId: 1 }]) }),
    delete: () => ({ where: async () => [{ affectedRows: 0 }] }),
  };
  return { ...(await orig<typeof import("./db")>()), getDb: async () => db };
});
vi.mock("./hubspot-smtp", async (orig) => ({ ...(await orig<object>()), sendWebinarEmail }));
vi.mock("./routers/webinar-sms", async (orig) => ({ ...(await orig<object>()), sendSms }));
vi.mock("./promo/promo-webinar-exclusion", async (orig) => ({ ...(await orig<object>()), buildPromoExclusionSets: exclusions }));
vi.mock("./_core/notification", async (orig) => ({ ...(await orig<object>()), notifyOwner: vi.fn(async () => true) }));

import { ENV } from "./_core/env";
import { AFFILIATE_ARBITRAGE_STEPS } from "./promo/promo-content";
import { runScheduledPromoDispatch } from "./promo/promo-dispatcher";
import { RETIRED_PARTNER_REASON, promotesRetiredPartner } from "./promo/promo-util";
import { promoCampaignRouter } from "./routers/promo-campaign";

const caller = promoCampaignRouter.createCaller({
  user: { id: 1, role: "admin", name: "Admin" },
  req: { headers: {} },
  res: {},
} as any);

const dead = { id: 5, campaignId: 1, channel: "sms", stepKey: "sms_d0", status: "pending", error: null, subject: null, dayOffset: 0, sendTimeEt: "14:00", body: "Go: https://0percentfunded.com/" };
const live = { ...dead, body: "Go: https://buildmyllc.com/" };
const campaign = { id: 1, name: "C", status: "active", snapshotAt: new Date(), eligibleCount: 5, smsEligibleCount: 5 };

beforeEach(() => {
  state.selects = [];
  state.updates = [];
  state.inserts = [];
  vi.clearAllMocks();
  (ENV as any).appUrl = "https://app.example.com";
});

describe("retired partner guard", () => {
  it("matches every seeded Affiliate Arbitrage step, and not the BuildMyLLC copy", () => {
    expect(AFFILIATE_ARBITRAGE_STEPS.every(promotesRetiredPartner)).toBe(true);
    expect(promotesRetiredPartner(live)).toBe(false);
  });

  it("refuses to create the campaign and writes nothing", async () => {
    await expect(caller.createAffiliateCampaign()).rejects.toThrow(RETIRED_PARTNER_REASON);
    expect(state.inserts).toEqual([]);
  });

  it("refuses to launch, retry or test-send dead copy", async () => {
    state.selects = [[{ ...campaign, status: "draft" }], [live, dead]];
    await expect(caller.launchCampaign({ campaignId: 1 })).rejects.toThrow(RETIRED_PARTNER_REASON);
    state.selects = [[{ ...dead, status: "failed" }], [campaign]];
    await expect(caller.retryStep({ messageId: 5 })).rejects.toThrow(RETIRED_PARTNER_REASON);
    state.selects = [[dead]];
    await expect(caller.sendTestSms({ messageId: 5, phone: "5555550100" })).rejects.toThrow(RETIRED_PARTNER_REASON);
    state.selects = [[{ ...dead, channel: "email" }]];
    await expect(caller.sendTestEmail({ messageId: 5, to: "a@example.com" })).rejects.toThrow(RETIRED_PARTNER_REASON);
    expect(state.updates).toEqual([]);
    expect(sendSms).not.toHaveBeenCalled();
    expect(sendWebinarEmail).not.toHaveBeenCalled();
  });

  it("still launches a campaign with live copy", async () => {
    state.selects = [[{ ...campaign, status: "draft" }], [live]];
    await expect(caller.launchCampaign({ campaignId: 1 })).resolves.toMatchObject({ launched: true });
  });

  it("dispatcher holds a due dead step with the reason, before any claim or send", async () => {
    state.selects = [[campaign], [dead]];
    const res = await runScheduledPromoDispatch();
    expect(res).toMatchObject({ deferred: 1, sent: 0 });
    expect(state.updates.at(-1)).toMatchObject({ status: "pending", error: RETIRED_PARTNER_REASON });
    expect(state.updates.some((u) => u.status === "sending")).toBe(false);
    expect(sendSms).not.toHaveBeenCalled();
  });

  it("dispatcher still claims a due step with live copy", async () => {
    state.selects = [[campaign], [live]];
    await runScheduledPromoDispatch();
    expect(state.updates.some((u) => u.status === "sending")).toBe(true);
  });
});
