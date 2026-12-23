import { createHmac } from "node:crypto";
import type { AddressInfo } from "node:net";
import express from "express";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readSourceQuestion, registerSourceRoute } from "./sourceRoute";

const SECRET = "shared-secret-for-tests-0001";
const sign = (body: string, prefix = "llc-source:") => createHmac("sha256", SECRET).update(prefix + body).digest("hex");
const ask = (ids: unknown, at = Date.now()) => JSON.stringify({ ids, at });
afterEach(() => vi.unstubAllEnvs());

describe("which app filed this company", () => {
  it("reads only a signed, fresh, well-formed question", () => {
    const body = ask(["a", "b"]);
    expect(readSourceQuestion(body, sign(body), SECRET)).toEqual(["a", "b"]);
    expect(readSourceQuestion(body, undefined, SECRET)).toBeNull();
    // A provider webhook's own signature is not a pass.
    expect(readSourceQuestion(body, sign(body, ""), SECRET)).toBeNull();
    for (const bad of [ask(["a"], Date.now() - 6 * 60_000), ask([1]), ask("a"), ask(Array(501).fill("a")), "nope"])
      expect(readSourceQuestion(bad, sign(bad), SECRET), bad.slice(0, 40)).toBeNull();
  });

  it("answers over HTTP with nothing but matching ids", async () => {
    vi.stubEnv("DOOLA_WEBHOOK_SECRET", SECRET);
    const app = express();
    registerSourceRoute(app, async (ids) => ids.filter((id) => id === "mine"));
    const server = app.listen(0);
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/llc/source`;
    try {
      const body = ask(["mine", "theirs"]);
      const post = (signature: string) =>
        fetch(url, { method: "POST", headers: { "content-type": "application/json", "x-llc-source-signature": signature }, body });
      expect((await post("wrong")).status).toBe(401);
      const good = await post(sign(body));
      expect([good.status, await good.json()]).toEqual([200, { ids: ["mine"] }]);
    } finally {
      server.close();
    }
  });
});
