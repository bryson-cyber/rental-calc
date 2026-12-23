import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({ get: vi.fn(), move: vi.fn(), open: vi.fn(), ops: vi.fn(async () => true), normalize: vi.fn() }));
vi.mock("./store", async original => ({
  ...(await original<object>()), getLlcRegistrationById: m.get, transitionLlcStatus: m.move, updateLlcRegistrationProviderFields: vi.fn(),
}));
vi.mock("./doola", async original => ({
  ...(await original<object>()), getDoolaEnvironment: () => "production", retrieveDoolaCompany: vi.fn(async () => ({})),
  listDoolaDocuments: vi.fn(async () => []), normalizeDoolaCompanyStatus: m.normalize,
}));
vi.mock("./requiredActions", () => ({
  syncDoolaRequiredActionsForCompany: vi.fn(async () => ({})), syncSignatureRequirementFallback: vi.fn(async () => {}), listRequiredActionsForRegistration: m.open,
}));
vi.mock("./documents", async original => ({ ...(await original<object>()), mirrorFormationDocuments: vi.fn(async () => ({})) }));
vi.mock("../ops/notify", async original => ({ ...(await original<object>()), sendOpsAlert: m.ops }));
vi.mock("./clientEmails", () => ({ sendDocumentsReleasedEmail: vi.fn(), sendFormationCompleteEmail: vi.fn(async () => "sent") }));
vi.mock("../db", () => ({ getDb: vi.fn(async () => null) }));

import { refreshDoolaRegistrationStatus } from "./doolaSubmission";

const refresh = (status: string, next: string) => {
  m.get.mockResolvedValue({ registration: { id: 1, status, provider: "doola", isTest: false, doolaCompanyId: "c1", doolaEnv: "production", legalName: "Acme", entitySuffix: "LLC" } });
  m.normalize.mockReturnValue({ localStatus: next, snapshot: {}, ein: null, note: "The filing service is processing the formation" });
  return refreshDoolaRegistrationStatus({ userId: 7, registrationId: 1 });
};

describe("an order waiting on its client", () => {
  beforeEach(() => { vi.clearAllMocks(); m.move.mockResolvedValue({ changed: true }); m.ops.mockResolvedValue(true); });

  it("stays put, with no email, however often it's checked", async () => {
    m.open.mockResolvedValue([{ id: 9, open: true }]);
    for (let i = 0; i < 3; i++) expect(await refresh("action_required", "processing")).toEqual({ refreshed: true, changed: false });
    expect(m.move).not.toHaveBeenCalled();
    expect(m.ops).not.toHaveBeenCalled();
  });

  it("moves on, with one email, once the problem is solved", async () => {
    m.open.mockResolvedValue([{ id: 9, open: false }]);
    expect(await refresh("action_required", "processing")).toEqual({ refreshed: true, changed: true });
    expect(m.ops).toHaveBeenCalledTimes(1);
  });

  it("still completes when the state approves it", async () => {
    m.open.mockResolvedValue([{ id: 9, open: true }]);
    expect((await refresh("action_required", "completed")).changed).toBe(true);
  });
});
