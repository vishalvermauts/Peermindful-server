import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { implementedOperations, operations, PERSONAL_TIMING_DISCLOSURE_VERSION } from "@peermindful/contracts";
import { call, goalBody, startHarness, testConfig, uid, type Harness } from "./helpers.js";

let h: Harness;
beforeAll(async () => {
  h = await startHarness();
});
afterAll(async () => {
  await h.close();
});

describe("contract parity and platform behaviour", () => {
  it("serves exactly the operations marked implemented, with no stub routes", () => {
    for (const [id, op] of Object.entries(operations)) {
      const url = op.path.replace(/\{(\w+)\}/g, ":$1");
      expect(h.app.hasRoute({ method: op.method.toUpperCase() as "GET", url }), id).toBe(op.status === "implemented");
    }
    expect(implementedOperations.length).toBeGreaterThan(15);
  });

  it("health and readiness work without auth", async () => {
    expect((await h.app.inject({ url: "/healthz" })).statusCode).toBe(200);
    expect((await h.app.inject({ url: "/readyz" })).statusCode).toBe(200);
  });

  it("401 without or with a bad token, in the error envelope with request id", async () => {
    const a = await call(h, "x", "GET", "/v1/me", undefined, { token: null });
    expect(a.status).toBe(401);
    expect(a.body.error).toMatchObject({ code: "unauthenticated" });
    expect(a.body.error.request_id).toBe(a.headers["x-request-id"]);
    expect((await call(h, "x", "GET", "/v1/me", undefined, { token: "garbage" })).status).toBe(401);
  });

  it("echoes a safe client request id and rejects unsafe ones", async () => {
    const ok = await call(h, uid(), "GET", "/v1/me", undefined, { headers: { "x-request-id": "client-req-12345" } });
    expect(ok.headers["x-request-id"]).toBe("client-req-12345");
    const bad = await call(h, uid(), "GET", "/v1/me", undefined, { headers: { "x-request-id": "bad id with spaces" } });
    expect(bad.headers["x-request-id"]).not.toBe("bad id with spaces");
  });

  it("min client version: 426 for old clients, config endpoint stays open", async () => {
    const old = await call(h, uid(), "GET", "/v1/me", undefined, { headers: { "x-client-version": "0.9.9" } });
    expect(old.status).toBe(426);
    expect(old.body.error).toMatchObject({ code: "client_upgrade_required", details: { min_version: "1.0.0" } });
    const android = await call(h, uid(), "GET", "/v1/me", undefined, { headers: { "x-client-platform": "android", "x-client-version": "1.9.0" } });
    expect(android.status).toBe(426);
    const okAndroid = await call(h, uid(), "GET", "/v1/me", undefined, { headers: { "x-client-platform": "android", "x-client-version": "2.0.0" } });
    expect(okAndroid.status).toBe(200);
    const cfg = await h.app.inject({ url: "/v1/config/client", headers: { "x-client-version": "0.0.1", "x-client-platform": "web" } });
    expect(cfg.statusCode).toBe(200);
    expect(cfg.json().min_client_version).toEqual({ web: "1.0.0", android: "2.0.0" });
    // The server's own age rule, for the client's year list (KI-098); no legal links until both pages are set (KI-097).
    expect(cfg.json().min_age).toBe(18);
    expect(cfg.json()).not.toHaveProperty("legal_urls");
  });

  it("sends the legal pages only when both are set, as https (KI-097)", async () => {
    const legal = await startHarness({ LEGAL_TERMS_URL: "https://example.test/terms", LEGAL_PRIVACY_URL: "https://example.test/privacy" });
    try {
      const cfg = await legal.app.inject({ url: "/v1/config/client", headers: { "x-client-version": "2.0.0", "x-client-platform": "android" } });
      expect(cfg.json().legal_urls).toEqual({ terms: "https://example.test/terms", privacy: "https://example.test/privacy" });
    } finally {
      await legal.close();
    }
    expect(() => testConfig({ LEGAL_TERMS_URL: "https://example.test/terms" })).toThrow(/must be set together/);
    expect(() => testConfig({ LEGAL_TERMS_URL: "http://example.test/terms", LEGAL_PRIVACY_URL: "https://example.test/privacy" })).toThrow(/https/);
  });

  it("rejects unsupported API versions and malformed JSON, maps payload limits", async () => {
    expect((await call(h, uid(), "GET", "/v1/me", undefined, { headers: { "x-pm-api-version": "2" } })).body.error.code).toBe("unsupported_api_version");
    const bad = await h.app.inject({
      method: "PATCH", url: "/v1/me",
      headers: { authorization: "Bearer dev:x1", "content-type": "application/json", "idempotency-key": randomUUID(), "x-client-platform": "web", "x-client-version": "1.0.0" },
      payload: "{nope",
    });
    expect(bad.statusCode).toBe(400);
    const big = await call(h, uid(), "POST", "/v1/goals", { title: "x".repeat(300_000) });
    expect(big.status).toBe(413);
    expect(big.body.error.code).toBe("payload_too_large");
  });

  it("writes require an Idempotency-Key", async () => {
    const r = await call(h, uid(), "POST", "/v1/goals", goalBody(), { key: null });
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe("idempotency_key_required");
  });

  it("validation errors list paths and codes but never echo submitted values", async () => {
    const r = await call(h, uid(), "POST", "/v1/goals", { title: "", reason: "SECRET-REASON-TEXT", extra: "SECRET-EXTRA" });
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe("validation_failed");
    expect(r.raw).not.toContain("SECRET");
  });

  it("rate limit hook returns 429 with headers", async () => {
    const limited = await startHarness({ RATE_LIMIT_PER_MINUTE: "3" });
    try {
      const codes: number[] = [];
      for (let i = 0; i < 8; i++) codes.push((await call(limited, "rl", "GET", "/v1/me")).status);
      expect(codes).toContain(429);
      const r = await call(limited, "rl", "GET", "/v1/me");
      expect(r.body.error.code).toBe("rate_limited");
      expect(r.headers["retry-after"]).toBeDefined();
    } finally {
      await limited.close();
    }
  });
});

describe("idempotency", () => {
  it("replays the stored response for the same key and request, without a second write", async () => {
    const u = uid();
    const key = randomUUID();
    const first = await call(h, u, "POST", "/v1/goals", goalBody("Once"), { key });
    const second = await call(h, u, "POST", "/v1/goals", goalBody("Once"), { key });
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(second.headers["idempotent-replay"]).toBe("true");
    expect(second.body.id).toBe(first.body.id);
    expect((await call(h, u, "GET", "/v1/goals")).body.items).toHaveLength(1);
  });

  it("rejects the same key with a different request", async () => {
    const u = uid();
    const key = randomUUID();
    await call(h, u, "POST", "/v1/goals", goalBody("A"), { key });
    const r = await call(h, u, "POST", "/v1/goals", goalBody("B"), { key });
    expect(r.status).toBe(422);
    expect(r.body.error.code).toBe("idempotency_key_reused");
  });

  it("keys are per user", async () => {
    const key = randomUUID();
    const a = await call(h, uid(), "POST", "/v1/goals", goalBody("A"), { key });
    const b = await call(h, uid(), "POST", "/v1/goals", goalBody("A"), { key });
    expect(b.headers["idempotent-replay"]).toBeUndefined();
    expect(a.body.id).not.toBe(b.body.id);
  });

  it("a failed request does not consume the key", async () => {
    const u = uid();
    const key = randomUUID();
    expect((await call(h, u, "PATCH", "/v1/goals/" + randomUUID(), { version: 1, title: "x" }, { key })).status).toBe(404);
    const created = await call(h, u, "POST", "/v1/goals", goalBody(), { key });
    expect(created.status).toBe(201);
  });

  it("does not replay a deleted entity's content", async () => {
    const u = uid();
    const key = randomUUID();
    const g = await call(h, u, "POST", "/v1/goals", goalBody("Private plan"), { key });
    await call(h, u, "DELETE", `/v1/goals/${g.body.id}?version=1`);
    const replay = await call(h, u, "POST", "/v1/goals", goalBody("Private plan"), { key });
    expect(replay.status).toBe(404);
    expect(replay.raw).not.toContain("Private plan");
  });
});

describe("log redaction", () => {
  const consent = { type: "personal_timing", version: PERSONAL_TIMING_DISCLOSURE_VERSION, locale: "en-AU", source: "settings" };
  it("never writes tokens, bodies, birth data, content or query strings to logs", async () => {
    const lh = await startHarness();
    try {
      const u = "logtester";
      await call(lh, u, "POST", "/v1/consents", consent);
      await call(lh, u, "PUT", "/v1/me/timing-profile", {
        base_version: null, birth_date: "1990-05-17", birth_time: "08:30", time_precision: "exact", birth_place: { text: "SECRETVILLE" },
      });
      await call(lh, u, "POST", "/v1/goals", { title: "SECRET-GOAL-TITLE", reason: "SECRET-REASON" });
      await call(lh, u, "GET", "/v1/goals?cursor=SECRET-CURSOR-VALUE");
      await call(lh, u, "PATCH", "/v1/me", { version: 1, display_name: "SECRET-NAME" });
      await call(lh, u, "POST", "/v1/goals", { title: "", reason: "SECRET-INVALID" });
      lh.app.log.info(
        {
          authorization: "Bearer SECRET-AUTH", headers: { cookie: "SECRET-COOKIE" }, req: { headers: { authorization: "SECRET-AUTH2" } },
          birth_date: "SECRET-BIRTH", body: { content: "SECRET-CONTENT" }, user: { email: "SECRET@example.com", display_name: "SECRET-NAME2" },
        },
        "deliberately careless log call",
      );
      const all = lh.logs.join("");
      expect(all).toContain("request");
      for (const s of ["SECRET", "1990-05-17", "Bearer", "dev:logtester", "logtester"]) expect(all, s).not.toContain(s);
      expect(all).toContain("[REDACTED]");
      const line = lh.logs.map((l) => JSON.parse(l)).find((l) => l.route === "/v1/goals");
      expect(line).toMatchObject({ method: "POST", status: expect.any(Number), requestId: expect.any(String) });
      expect(line.user).toMatch(/^[0-9a-f]{12}$/);
    } finally {
      await lh.close();
    }
  });

  it("unhandled errors log type only and return a generic message", async () => {
    const eh = await startHarness();
    try {
      await call(eh, "boom", "GET", "/v1/me");
      const original = eh.db.withUser.bind(eh.db);
      (eh.db as unknown as { withUser: unknown }).withUser = async () => {
        throw new Error("duplicate key value violates unique constraint (title)=(SECRET-ROW-VALUE)");
      };
      const r = await call(eh, "boom", "GET", "/v1/me");
      (eh.db as unknown as { withUser: unknown }).withUser = original;
      expect(r.status).toBe(500);
      expect(r.body.error).toMatchObject({ code: "internal_error", message: "Something went wrong" });
      expect(r.raw).not.toContain("SECRET");
      expect(eh.logs.join("")).not.toContain("SECRET-ROW-VALUE");
    } finally {
      await eh.close();
    }
  });
});
