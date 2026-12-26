import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { FORM_PER_DAY } from "../src/http/public-pages.js";
import { call, startHarness, uid, type Harness } from "./helpers.js";

/** Regression tests for the A67 security and privacy review. */

let h: Harness;
let proxied: Harness;
beforeAll(async () => {
  h = await startHarness({ NODE_ENV: "test" });
  proxied = await startHarness({ NODE_ENV: "test", TRUST_PROXY: "true", RATE_LIMIT_PER_MINUTE: "3" });
});
afterAll(async () => { await h.close(); await proxied.close(); });

describe("rate limits behind a proxy", () => {
  it("counts the address the proxy saw, not one the caller wrote into X-Forwarded-For", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 5; i++) {
      // The caller invents the first entry; the proxy appends the address it really saw.
      const res = await proxied.app.inject({ method: "GET", url: "/v1/config/client", headers: { "x-forwarded-for": `203.0.113.${i}, 198.51.100.7` } });
      statuses.push(res.statusCode);
    }
    expect(statuses).toEqual([200, 200, 200, 429, 429]);
    // Another caller behind the same proxy has its own count.
    const other = await proxied.app.inject({ method: "GET", url: "/v1/config/client", headers: { "x-forwarded-for": "198.51.100.8" } });
    expect(other.statusCode).toBe(200);
  });
});

describe("response headers", () => {
  it("forbids caching and content sniffing of personal responses", async () => {
    const res = await call(h, uid(), "GET", "/v1/me");
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
  });
});

describe("web deletion form", () => {
  it("stops one address using up the day's room for everyone", async () => {
    const realDate = Date.now();
    let minute = 0;
    // The per-minute limit is on a real clock: move it on so only the daily limit is met.
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const post = (ip: string, n: number) => h.app.inject({
        method: "POST", url: "/account/delete", remoteAddress: ip,
        headers: { "content-type": "application/x-www-form-urlencoded" }, payload: `email=p${n}%40example.test`,
      });
      const day = new Date(realDate).setUTCHours(1, 0, 0, 0);
      for (let n = 0; n < FORM_PER_DAY; n++) {
        if (n % 5 === 0) vi.setSystemTime(day + ++minute * 61_000);
        expect((await post("192.0.2.10", n)).statusCode).toBe(200);
      }
      vi.setSystemTime(day + ++minute * 61_000);
      expect((await post("192.0.2.10", 999)).statusCode).toBe(429);
      expect((await post("192.0.2.11", 1000)).statusCode).toBe(200);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("review list", () => {
  it("treats a cursor that is not a real date as no cursor", async () => {
    const res = await call(h, uid(), "GET", "/v1/reviews?cursor=2026-99-99");
    expect(res.status, res.raw).toBe(200);
  });
});

/** Tables that keep a user id after the account goes, on purpose: the record that it was deleted and the audit trail. */
const KEPT_AFTER_DELETION = new Set(["public.audit_events", "public.deletion_requests"]);

describe("member data tables", () => {
  it("are all row-level secured (forced) and all go with the account", async () => {
    const tables = await h.db.withSystem((q) => q.query<{ name: string; secured: boolean; cascades: boolean }>(
      `SELECT n.nspname || '.' || c.relname AS name, c.relrowsecurity AND c.relforcerowsecurity AS secured,
              EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conrelid = c.oid AND k.contype = 'f' AND k.confdeltype = 'c') AS cascades
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE c.relkind = 'r' AND n.nspname IN ('public','vault')
         AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname IN ('user_id','owner_user_id','rater_id') AND NOT a.attisdropped)`));
    expect(tables.length).toBeGreaterThan(40);
    const member = tables.filter((t) => !KEPT_AFTER_DELETION.has(t.name));
    expect(member.filter((t) => !t.secured).map((t) => t.name)).toEqual([]);
    expect(member.filter((t) => !t.cascades).map((t) => t.name)).toEqual([]);
  });
});
