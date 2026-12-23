import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { doolaRequest } from "./doola";

const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const busy = () => reply(409, { payload: null, error: { code: "E_REQUIRED_ACTION_BUSY", message: "busy" } });
const call = () => doolaRequest<{ ok: boolean }>({ method: "POST", path: "/v1/partner/companies/dc_1/required-actions/ra_1/resolution", body: { a: 1 } });

describe("a required action that is busy (409, nothing written)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubEnv("DOOLA_API_KEY", "dk_test_abcdefghijklmnopqrstuvwxyz");
    vi.stubEnv("DOOLA_API_BASE_URL", "https://api.test.doola.com");
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("is sent again and succeeds", async () => {
    const fetchSpy = vi.fn().mockResolvedValueOnce(busy()).mockResolvedValueOnce(reply(200, { payload: { ok: true }, error: null }));
    vi.stubGlobal("fetch", fetchSpy);
    const result = call();
    await vi.runAllTimersAsync();
    expect((await result).payload).toEqual({ ok: true });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("gives up after two repeats, marked as retryable", async () => {
    const fetchSpy = vi.fn(async () => busy());
    vi.stubGlobal("fetch", fetchSpy);
    const result = expect(call()).rejects.toMatchObject({ code: "E_REQUIRED_ACTION_BUSY", retryable: true });
    await vi.runAllTimersAsync();
    await result;
    expect(fetchSpy).toHaveBeenCalledTimes(3);
  });

  it("no other refusal is ever repeated", async () => {
    const fetchSpy = vi.fn(async () => reply(409, { payload: null, error: { code: "E_CONFLICT", message: "no" } }));
    vi.stubGlobal("fetch", fetchSpy);
    await expect(call()).rejects.toMatchObject({ code: "E_CONFLICT", retryable: false });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});
