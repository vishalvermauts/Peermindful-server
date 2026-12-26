import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ISO_3166_1_ALPHA2, PERSONAL_TIMING_DISCLOSURE_VERSION, TimingProfileInput } from "@peermindful/contracts";
import { ageOn, assertMinimumAge, MIN_AGE } from "../src/domain/age.js";
import { FALLBACK_TEXT, FIND_A_HELPLINE_URL, getCrisisResources, loadCrisisDataset } from "../src/safety/crisis-resources.js";
import { call, consentBody, startHarness, timingBody, uid, type Harness } from "./helpers.js";

let h: Harness;
beforeAll(async () => {
  h = await startHarness({});
});
afterAll(async () => {
  await h.close();
});

const ADULT = "1990-05-17";
const yearsAgo = (n: number) => `${new Date().getUTCFullYear() - n}-01-01`;

describe("country on the profile (DEC-066)", () => {
  it("is null for a new account, then set and validated against the static ISO list", async () => {
    const u = uid();
    expect((await call(h, u, "GET", "/v1/me")).body.country).toBeNull();
    expect((await call(h, u, "PATCH", "/v1/me", { version: 1, country: "XX" })).status).toBe(400);
    expect((await call(h, u, "PATCH", "/v1/me", { version: 1, country: "au" })).status).toBe(400);
    expect((await call(h, u, "PATCH", "/v1/me", { version: 1, country: null })).status).toBe(400);
    const ok = await call(h, u, "PATCH", "/v1/me", { version: 1, country: "AU" });
    expect(ok.status).toBe(200);
    expect(ok.body.country).toBe("AU");
    expect((await call(h, u, "GET", "/v1/me")).body.country).toBe("AU");
  });

  it("the static list has 249 unique upper-case codes including the starter countries", () => {
    expect(new Set(ISO_3166_1_ALPHA2).size).toBe(249);
    for (const c of ["AU", "IN", "GB", "US", "CA", "NZ"]) expect(ISO_3166_1_ALPHA2).toContain(c);
    expect(ISO_3166_1_ALPHA2).not.toContain("UK");
  });
});

describe("birth date required, time and place optional (DEC-065)", () => {
  const base = { base_version: null, birth_date: ADULT, disclosure_version: "1" };
  it("contract: date alone is valid; date is required; place needs a time; precision must agree", () => {
    expect(TimingProfileInput.safeParse(base).success).toBe(true);
    expect(TimingProfileInput.safeParse({ base_version: null, disclosure_version: "1" }).success).toBe(false);
    expect(TimingProfileInput.safeParse({ ...base, birth_time: "08:30" }).success).toBe(true);
    expect(TimingProfileInput.safeParse({ ...base, birth_place: { text: "Hobart" } }).success).toBe(false);
    expect(TimingProfileInput.safeParse({ ...base, birth_time: "08:30", birth_place: { text: "Hobart" } }).success).toBe(true);
    expect(TimingProfileInput.safeParse({ ...base, time_precision: "exact" }).success).toBe(false);
    expect(TimingProfileInput.safeParse({ ...base, birth_time: "08:30", time_precision: "unknown" }).success).toBe(false);
    expect(TimingProfileInput.safeParse({ ...base, disclosure_version: undefined }).success).toBe(false);
  });

  it("stores a date-only profile; time and place stay null", async () => {
    const u = uid();
    await call(h, u, "POST", "/v1/consents", consentBody("personal_timing"));
    const r = await call(h, u, "PUT", "/v1/me/timing-profile", { base_version: null, birth_date: ADULT, disclosure_version: PERSONAL_TIMING_DISCLOSURE_VERSION });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ birth_date: ADULT, birth_time: null, time_precision: "unknown", birth_place: null });
  });

  it("requires the disclosure version the user consented to", async () => {
    const u = uid();
    await call(h, u, "POST", "/v1/consents", consentBody("personal_timing"));
    const r = await call(h, u, "PUT", "/v1/me/timing-profile", timingBody({ disclosure_version: "0" }));
    expect(r.status).toBe(403);
    expect(r.body.error).toMatchObject({ code: "consent_required", details: { reason: "disclosure_version_mismatch" } });
  });

  it("rejects a birth date under the minimum age with a typed error and never logs the date", async () => {
    const u = uid();
    await call(h, u, "POST", "/v1/consents", consentBody("personal_timing"));
    const young = yearsAgo(MIN_AGE - 1);
    const r = await call(h, u, "PUT", "/v1/me/timing-profile", timingBody({ birth_date: young }));
    expect(r.status).toBe(403);
    expect(r.body.error).toMatchObject({ code: "age_requirement_not_met", details: { min_age: MIN_AGE } });
    expect(JSON.stringify(r.body)).not.toContain(young);
    expect(h.logs.join("")).not.toContain(young);
    expect((await call(h, u, "GET", "/v1/me/timing-profile")).status).toBe(404);
  });

  it("age helper counts whole years on the birthday", () => {
    const now = new Date("2026-12-18T00:00:00Z");
    expect(ageOn("2008-12-18", now)).toBe(18);
    expect(ageOn("2008-12-19", now)).toBe(17);
    expect(() => assertMinimumAge("2008-12-19", now)).toThrow(/older/);
    expect(() => assertMinimumAge("2008-12-18", now)).not.toThrow();
    expect(MIN_AGE).toBe(18);
  });

  it("deleting the birth date erases the profile and derived data, and personal timing falls back", async () => {
    const u = uid();
    await call(h, u, "POST", "/v1/consents", consentBody("personal_timing"));
    await call(h, u, "PUT", "/v1/me/timing-profile", timingBody());
    expect((await call(h, u, "DELETE", "/v1/me/timing-profile")).status).toBe(204);
    expect((await call(h, u, "GET", "/v1/me/timing-profile")).status).toBe(404);
    const left = await h.db.withSystem((q) =>
      q.query("SELECT 1 FROM vault.birth_profiles WHERE user_id=(SELECT id FROM users WHERE auth_subject=$1) UNION ALL SELECT 1 FROM vault.calculation_runs WHERE user_id=(SELECT id FROM users WHERE auth_subject=$1) UNION ALL SELECT 1 FROM vault.timing_contexts WHERE user_id=(SELECT id FROM users WHERE auth_subject=$1)", [`dev|${u}`]),
    );
    expect(left).toHaveLength(0);
    // Idempotent, and the account keeps working without personal timing.
    expect((await call(h, u, "DELETE", "/v1/me/timing-profile")).status).toBe(204);
    expect((await call(h, u, "GET", "/v1/insights/today")).status).toBe(200);
  });
});

describe("crisis resources by country (DEC-066)", () => {
  it("every dataset entry is complete, sourced, dated and pending review", () => {
    const entries = loadCrisisDataset();
    expect(entries.length).toBeGreaterThan(0);
    for (const e of entries) {
      expect(e.sourceUrl).toMatch(/^https:\/\//);
      expect(e.verifiedOn).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(e.verifiedBy).toBe("pending DEC-023 safety owner");
      expect(e.status).toBe("pendingReview");
    }
    expect(new Set(entries.map((e) => e.country))).toEqual(new Set(["AU", "IN", "GB", "US", "CA", "NZ"]));
  });

  it("known country: curated list, emergency first, public endpoint matches the function", async () => {
    const r = await call(h, "anon", "GET", "/v1/safety/crisis-resources?country=au", undefined, { token: "" });
    expect(r.status).toBe(200);
    expect(r.body).toEqual(getCrisisResources("AU"));
    expect(r.body.status).toBe("curated_list");
    expect(r.body.fallback).toBeNull();
    expect(r.body.resources[0]).toMatchObject({ type: "emergency", contact: "000", review_status: "pending_review" });
    expect(r.body.resources.some((x: { contact: string }) => x.contact === "13 11 14")).toBe(true);
  });

  it("unknown or invalid country: local emergency number plus Find A Helpline, no numbers", async () => {
    for (const c of ["ZZ", "FR", "x1"]) {
      const r = await call(h, "anon", "GET", `/v1/safety/crisis-resources?country=${c}`, undefined, { token: "" });
      expect(r.status).toBe(200);
      expect(r.body.status).toBe("generic_fallback");
      expect(r.body.resources).toEqual([]);
      expect(r.body.fallback).toEqual({ text: FALLBACK_TEXT, helpline_url: FIND_A_HELPLINE_URL });
    }
    expect(FALLBACK_TEXT).not.toMatch(/\d/);
  });
});
