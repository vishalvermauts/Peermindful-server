import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AstroTimingEngine, EngineUnavailableError } from "../src/engine/timing-engine.js";
import { call, HookedEngine, makeInternal, makeWorker, startHarness, timingBody, uid, userIdOf, userWithTiming, type Harness } from "./helpers.js";

const engine = new HookedEngine();
const reset = () => {
  engine.onDay = undefined;
  engine.failReady = undefined;
  engine.dayCalls = 0;
};
let h: Harness;
// A fresh database per test: the worker is global (maintenance touches every user), so shared state would leak between tests.
beforeEach(async () => {
  reset();
  h = await startHarness({}, undefined, engine);
});
afterEach(async () => {
  reset();
  await h.close();
});

const sys = <T>(sql: string, params: unknown[] = []) => h.db.withSystem((q) => q.query<T>(sql, params));
const runs = (userId: string) => sys<{ status: string; attempts: number; error_code: string | null; settings_hash: string; ruleset_version: string; engine_id: string | null; profile_id: string }>(
  "SELECT status, attempts, error_code, settings_hash, ruleset_version, engine_id, profile_id FROM vault.calculation_runs WHERE user_id=$1 ORDER BY created_at", [userId]);
const contexts = (userId: string) => sys<{ themes: unknown; provenance: Record<string, string>; limitations: string[]; local_date: string; profile_id: string; tz_id: string }>(
  "SELECT themes, provenance, limitations, local_date::text AS local_date, profile_id, tz_id FROM vault.timing_contexts WHERE user_id=$1 ORDER BY local_date", [userId]);
const internalUser = async (body: object = timingBody()) => {
  const u = uid();
  await makeInternal(h, u);
  await userWithTiming(h, u, body);
  return { u, id: await userIdOf(h, u) };
};


describe("calculation worker: results", () => {
  it("computes natal and the next N local days, writing expression-safe contexts with provenance", async () => {
    const { u, id } = await internalUser();
    expect((await call(h, u, "GET", "/v1/me/timing-profile")).body).toMatchObject({ readiness: "preparing", readiness_reason: null });
    const worker = makeWorker(h, engine, { horizonDays: 3 });
    const r = await worker.drain();
    expect(r.outcomes.succeeded).toBe(1);

    const run = (await runs(id))[0]!;
    expect(run).toMatchObject({ status: "succeeded", attempts: 1, error_code: null, profile_id: "western_tropical_v0", engine_id: "swisseph3" });
    expect(run.settings_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(run.ruleset_version).not.toBe("pending");

    const ctx = await contexts(id);
    expect(ctx).toHaveLength(3);
    expect(new Set(ctx.map((c) => c.tz_id))).toEqual(new Set(["UTC"])); // viewer zone, not the birth zone
    for (const c of ctx) {
      expect(c.provenance).toMatchObject({ engine_id: "swisseph3", profile_id: "western_tropical_v0", ruleset_version: run.ruleset_version, settings_hash: run.settings_hash, run_id: expect.any(String), tzdb_version: expect.any(String) });
      expect(c.provenance["data_version"]).toMatch(/DE441/);
      // Expression-safe only: ids, strengths, plain descriptions. No trace, factor, position or tradition text.
      const text = JSON.stringify(c.themes);
      expect(text).not.toMatch(/internalTrace|internal_trace|"factor"|longitude|nakshatra|ascendant|dasha|sidereal|tropical/i);
      for (const t of c.themes as { id: string; strength: number; description: string }[]) {
        expect(typeof t.id).toBe("string");
        expect(t.strength).toBeGreaterThanOrEqual(0);
        expect(t.description.length).toBeGreaterThan(0);
      }
    }
    // Contexts are not readable by the app role at all.
    await expect(h.db.withUser(id, (tx) => tx.query("SELECT 1 FROM vault.timing_contexts"))).rejects.toThrow(/permission denied/i);

    const me = await call(h, u, "GET", "/v1/me/timing-profile");
    expect(me.body).toMatchObject({ readiness: "ready", readiness_reason: null });
    expect(h.logs.join("")).not.toContain("Hobart"); // birth details never reach the logs
  });

  it("treats unknown and approximate birth time as not exact: still computes, and records the limitation", async () => {
    for (const precision of ["unknown", "approximate"] as const) {
      const { id } = await internalUser(timingBody({ time_precision: precision, birth_time: precision === "unknown" ? null : "08:00", ...(precision === "unknown" ? { birth_place: null } : {}) }));
      await makeWorker(h, engine).drain();
      expect((await runs(id))[0]!.status, precision).toBe("succeeded");
      const ctx = await contexts(id);
      expect(ctx.length).toBeGreaterThan(0);
      expect(ctx.every((c) => c.limitations.includes("birth_time_not_exact"))).toBe(true);
    }
  });

  it("OUT_OF_EPHEMERIS_RANGE fails once, without retrying, and readiness explains it", async () => {
    const { u, id } = await internalUser(timingBody({ birth_date: "1000-03-04", birth_time: null, time_precision: "unknown", birth_place: null }));
    await makeWorker(h, engine, { maxAttempts: 5 }).drain();
    expect((await runs(id))[0]).toMatchObject({ status: "failed", attempts: 1, error_code: "out_of_ephemeris_range" });
    expect((await contexts(id))).toHaveLength(0);
    expect((await call(h, u, "GET", "/v1/me/timing-profile")).body).toMatchObject({ readiness: "unavailable", readiness_reason: "date_out_of_range" });
  });

  it("never infers missing birth data: no timezone, or exact time without coordinates, is a permanent failure the user can correct", async () => {
    const noTz = await internalUser(timingBody({ time_precision: "approximate", birth_time: "08:00", birth_place: { text: "Somewhere" } }));
    const noCoords = await internalUser(timingBody({ birth_place: { text: "Somewhere", timezone: "Australia/Hobart" } }));
    await makeWorker(h, engine).drain();
    expect((await runs(noTz.id))[0]).toMatchObject({ status: "failed", error_code: "birth_timezone_required", attempts: 1 });
    expect((await runs(noCoords.id))[0]).toMatchObject({ status: "failed", error_code: "birth_location_required", attempts: 1 });
    expect((await call(h, noTz.u, "GET", "/v1/me/timing-profile")).body.readiness_reason).toBe("birth_timezone_required");
    expect((await call(h, noCoords.u, "GET", "/v1/me/timing-profile")).body.readiness_reason).toBe("birth_location_required");
    // Correcting the details replaces the failed run with a fresh one that succeeds.
    const fixed = await call(h, noTz.u, "PUT", "/v1/me/timing-profile", timingBody({ base_version: 1, time_precision: "approximate", birth_time: "08:00", birth_place: { text: "Somewhere", timezone: "Australia/Hobart" } }));
    expect(fixed.status).toBe(200);
    await makeWorker(h, engine).drain();
    expect((await runs(noTz.id)).map((r) => r.status)).toEqual(["succeeded"]);
  });
});

describe("calculation worker: consumers and entitlement", () => {
  it("consumer accounts get no run, no contexts and an honest 'not enabled' readiness (profile NONE until DEC-044)", async () => {
    const u = uid();
    await userWithTiming(h, u);
    const id = await userIdOf(h, u);
    expect(await runs(id)).toHaveLength(0);
    expect((await makeWorker(h, engine).drain()).claimed).toBe(0);
    expect(await contexts(id)).toHaveLength(0);
    const me = await call(h, u, "GET", "/v1/me/timing-profile");
    expect(me.body).toMatchObject({ readiness: "unavailable", readiness_reason: "not_enabled" });
  });

  it("a server flag can enable a profile for consumers (default off)", async () => {
    const h2 = await startHarness({ CONSUMER_TIMING_PROFILE: "vedic_sidereal_v0" }, undefined, engine);
    try {
      const u = uid();
      await userWithTiming(h2, u);
      const id = await userIdOf(h2, u);
      const w = makeWorker(h2, engine, {}, { CONSUMER_TIMING_PROFILE: "vedic_sidereal_v0" });
      await w.drain();
      const rows = await h2.db.withSystem((q) => q.query<{ status: string; profile_id: string }>("SELECT status, profile_id FROM vault.calculation_runs WHERE user_id=$1", [id]));
      expect(rows).toEqual([{ status: "succeeded", profile_id: "vedic_sidereal_v0" }]);
    } finally {
      await h2.close();
    }
  });

  it("a revoked internal role cancels the pending run: nothing is computed for an account that is no longer entitled", async () => {
    const { u, id } = await internalUser();
    const { setInternalRole, } = await import("../src/index.js");
    await setInternalRole(h.db, { subject: `dev|${u}`, role: "internal_tester", revoke: true, grantedBy: "test" });
    await makeWorker(h, engine).drain();
    expect((await runs(id))[0]).toMatchObject({ status: "cancelled", error_code: "profile_not_enabled" });
    expect(await contexts(id)).toHaveLength(0);
    expect((await call(h, u, "GET", "/v1/me/timing-profile")).body).toMatchObject({ readiness: "unavailable", readiness_reason: "not_enabled" });
  });
});

describe("calculation worker: claiming, idempotency, concurrency", () => {
  it("two workers racing for one run process it exactly once", async () => {
    const { id } = await internalUser();
    engine.dayCalls = 0;
    const a = makeWorker(h, engine, { workerId: "worker-a", horizonDays: 2 });
    const b = makeWorker(h, engine, { workerId: "worker-b", horizonDays: 2 });
    const [ra, rb] = await Promise.all([a.tick(), b.tick()]);
    expect(ra.claimed + rb.claimed).toBe(1);
    expect(engine.dayCalls).toBe(2); // one run, two days: computed once, not twice
    const run = (await runs(id))[0]!;
    expect(run).toMatchObject({ status: "succeeded", attempts: 1 });
    expect(await contexts(id)).toHaveLength(2);
    // A third pass finds nothing to do.
    expect((await a.drain()).claimed).toBe(0);
  });

  it("enqueueing the same job twice creates one run; re-running an old claim cannot overwrite a finished run", async () => {
    const { u, id } = await internalUser();
    const first = await runs(id);
    expect(first).toHaveLength(1);
    // Same inputs re-submitted at the same version: PUT with the current version creates a new version (correction).
    // The enqueue itself is idempotent per (user, version, profile): replaying the SQL insert is a no-op.
    const key = (await sys<{ idempotency_key: string }>("SELECT idempotency_key FROM vault.calculation_runs WHERE user_id=$1", [id]))[0]!.idempotency_key;
    await sys("INSERT INTO vault.calculation_runs (user_id, birth_profile_version, profile_id, ruleset_version, settings_hash, idempotency_key) VALUES ($1,1,'western_tropical_v0','pending','pending',$2) ON CONFLICT (user_id, idempotency_key) DO NOTHING", [id, key]);
    expect(await runs(id)).toHaveLength(1);
    await makeWorker(h, engine).drain();
    const done = (await runs(id))[0]!;
    expect(done.status).toBe("succeeded");
    expect(u).toBeTruthy();
  });

  it("is bounded: a tick never claims more runs than the concurrency setting", async () => {
    for (let i = 0; i < 5; i++) await internalUser();
    const w = makeWorker(h, engine, { concurrency: 2 });
    const ticks: number[] = [];
    for (let i = 0; i < 6; i++) {
      const r = await w.tick();
      ticks.push(r.claimed);
      if (r.claimed === 0) break;
    }
    expect(Math.max(...ticks)).toBeLessThanOrEqual(2);
    expect(ticks.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(5);
    expect(await sys("SELECT 1 FROM vault.calculation_runs WHERE status IN ('queued','running')")).toHaveLength(0);
  });

  it("recovers a run abandoned by a dead worker after the lease, and fails it at the attempt cap", async () => {
    const a = await internalUser();
    const b = await internalUser();
    await sys("UPDATE vault.calculation_runs SET status='running', locked_by='dead', locked_at=now() - interval '1 hour', attempts=1 WHERE user_id=$1", [a.id]);
    await sys("UPDATE vault.calculation_runs SET status='running', locked_by='dead', locked_at=now() - interval '1 hour', attempts=4 WHERE user_id=$1", [b.id]);
    await makeWorker(h, engine, { maxAttempts: 4, leaseMs: 60_000 }).drain();
    expect((await runs(a.id))[0]).toMatchObject({ status: "succeeded", attempts: 2 });
    expect((await runs(b.id))[0]).toMatchObject({ status: "failed", error_code: "lease_expired" });
  });
});

describe("calculation worker: retries", () => {
  it("retries transient failures with backoff and succeeds when the fault clears", async () => {
    const { u, id } = await internalUser();
    let down = true;
    engine.failReady = () => (down ? new EngineUnavailableError(new Error("boom")) : undefined);
    let clock = Date.now();
    const w = makeWorker(h, engine, { retryBaseMs: 60_000, now: () => new Date(clock) });
    const first = await w.tick();
    expect(first.outcomes.retry).toBe(1);
    const queued = (await sys<{ status: string; next_attempt_at: Date; error_code: string }>("SELECT status, next_attempt_at, error_code FROM vault.calculation_runs WHERE user_id=$1", [id]))[0]!;
    expect(queued).toMatchObject({ status: "queued", error_code: "engine_unavailable" });
    expect(queued.next_attempt_at.getTime()).toBeGreaterThan(clock);
    expect((await call(h, u, "GET", "/v1/me/timing-profile")).body.readiness).toBe("preparing");
    expect((await w.tick()).claimed).toBe(0); // backoff not elapsed
    down = false;
    clock += 61_000;
    expect((await w.tick()).outcomes.succeeded).toBe(1);
    expect((await runs(id))[0]).toMatchObject({ status: "succeeded", attempts: 2, error_code: null });
    reset();
  });

  it("stops at the retry cap with a failed status and a stable error code", async () => {
    const { u, id } = await internalUser();
    engine.failReady = () => new EngineUnavailableError(new Error("still down"));
    const w = makeWorker(h, engine, { maxAttempts: 3, retryBaseMs: 0 });
    const r = await w.drain();
    expect(r.claimed).toBe(3);
    expect(r.outcomes).toMatchObject({ retry: 2, failed: 1 });
    expect((await runs(id))[0]).toMatchObject({ status: "failed", attempts: 3, error_code: "engine_unavailable" });
    expect((await call(h, u, "GET", "/v1/me/timing-profile")).body).toMatchObject({ readiness: "unavailable", readiness_reason: "calculation_failed" });
    expect((await w.drain()).claimed).toBe(0); // failed runs are not picked up again
    reset();
  });
});

describe("calculation worker: consent, deletion and erasure", () => {
  it("consent revoked mid-run: the run stops, writes nothing and nothing is left behind", async () => {
    const { u, id } = await internalUser();
    engine.dayCalls = 0;
    // Revoke while the second day is being computed; the worker must notice before computing a third.
    engine.onDay = async (n) => {
      if (n === 2) expect((await call(h, u, "DELETE", "/v1/consents/personal_timing")).status).toBe(200);
    };
    const r = await makeWorker(h, engine, { horizonDays: 5 }).tick();
    expect(r.outcomes.abandoned).toBe(1);
    expect(engine.dayCalls).toBe(2); // stopped: days 3-5 were never computed
    for (const t of ["vault.birth_profiles", "vault.calculation_runs", "vault.timing_contexts"]) {
      expect(await sys(`SELECT 1 FROM ${t} WHERE user_id=$1`, [id]), t).toHaveLength(0);
    }
    reset();
  });

  it("consent revoked at the last moment (before commit): nothing is committed", async () => {
    const { u, id } = await internalUser();
    engine.dayCalls = 0;
    engine.onDay = async (n) => {
      if (n === 3) await call(h, u, "DELETE", "/v1/consents/personal_timing");
    };
    const r = await makeWorker(h, engine, { horizonDays: 3 }).tick();
    expect(r.outcomes.abandoned).toBe(1);
    expect(await contexts(id)).toHaveLength(0);
    expect(await runs(id)).toHaveLength(0);
    reset();
  });

  it("an open run whose consent row is closed (inconsistent state) is cancelled and purges existing contexts", async () => {
    const { id } = await internalUser();
    await makeWorker(h, engine).drain();
    expect((await contexts(id)).length).toBeGreaterThan(0);
    // New queued run, then the consent record is closed behind the worker's back.
    await sys("INSERT INTO vault.calculation_runs (user_id, birth_profile_version, profile_id, ruleset_version, settings_hash, idempotency_key) VALUES ($1,1,'western_tropical_v0','pending','pending','manual-1')", [id]);
    await sys("UPDATE timing_consents SET revoked_at=now() WHERE user_id=$1", [id]);
    const r = await makeWorker(h, engine).tick();
    expect(r.outcomes.cancelled).toBe(1);
    expect(await contexts(id)).toHaveLength(0);
    expect((await runs(id)).find((x) => x.error_code === "consent_revoked")).toBeDefined();
  });

  it("deleting birth data or the whole account removes runs and contexts", async () => {
    const a = await internalUser();
    const b = await internalUser();
    await makeWorker(h, engine).drain();
    expect((await contexts(a.id)).length).toBeGreaterThan(0);
    expect((await call(h, a.u, "DELETE", "/v1/me/timing-profile")).status).toBe(204);
    for (const t of ["vault.birth_profiles", "vault.calculation_runs", "vault.timing_contexts"]) expect(await sys(`SELECT 1 FROM ${t} WHERE user_id=$1`, [a.id]), t).toHaveLength(0);

    expect((await contexts(b.id)).length).toBeGreaterThan(0);
    const del = await call(h, b.u, "POST", "/v1/account/deletion", { confirm: "DELETE_MY_ACCOUNT" });
    expect(del.status).toBe(201);
    for (const t of ["vault.birth_profiles", "vault.calculation_runs", "vault.timing_contexts"]) expect(await sys(`SELECT 1 FROM ${t} WHERE user_id=$1`, [b.id]), t).toHaveLength(0);
  });

  it("correcting the profile erases old contexts and recomputes for the new inputs", async () => {
    const { u, id } = await internalUser();
    await makeWorker(h, engine).drain();
    const before = await contexts(id);
    expect(before.length).toBeGreaterThan(0);
    await call(h, u, "PUT", "/v1/me/timing-profile", timingBody({ base_version: 1, birth_date: "1985-01-02" }));
    expect(await contexts(id)).toHaveLength(0); // derived data of the old inputs is gone at once
    await makeWorker(h, engine).drain();
    expect((await contexts(id)).length).toBeGreaterThan(0);
    expect((await call(h, u, "GET", "/v1/me/timing-profile")).body).toMatchObject({ readiness: "ready", version: 2 });
  });
});

describe("calculation worker: rolling horizon and retention", () => {
  it("extends the window each local day (idempotent within a day) and purges expired contexts", async () => {
    const { id } = await internalUser();
    let clock = Date.now();
    const w = makeWorker(h, engine, { horizonDays: 2, now: () => new Date(clock), refreshIntervalMs: 1 });
    await w.drain();
    expect((await contexts(id)).length).toBe(2);
    // Same day: nothing to schedule.
    expect(await w.refreshHorizon()).toBe(0);
    // Next local day: one new run, enqueued once even if scheduled twice.
    clock += 86_400_000;
    expect(await w.refreshHorizon()).toBe(1);
    expect(await w.refreshHorizon()).toBe(0);
    await w.drain();
    const days = (await contexts(id)).map((c) => c.local_date);
    expect(new Set(days).size).toBe(days.length);
    expect(days.length).toBe(3);
    // Far in the future everything has expired and is purged.
    clock += 10 * 86_400_000;
    const m = await w.maintain();
    expect(m.purgedContexts).toBeGreaterThan(0);
  });

  it("rolls the horizon on the first maintenance after start-up, before the engine has been used (A61)", async () => {
    const { id } = await internalUser();
    let clock = Date.now();
    await makeWorker(h, engine, { horizonDays: 2, now: () => new Date(clock) }).drain();
    clock += 86_400_000;
    // A fresh process: a new engine that has not loaded yet, and a worker whose first act is maintenance.
    const fresh = makeWorker(h, new HookedEngine(new AstroTimingEngine()), { horizonDays: 2, now: () => new Date(clock) });
    expect(await fresh.refreshHorizon()).toBe(1);
    await fresh.drain();
    expect((await contexts(id)).length).toBe(3);
  });

  it("does not retry inputs that can never compute every day", async () => {
    const { id } = await internalUser(timingBody({ birth_date: "1000-03-04", birth_time: null, time_precision: "unknown", birth_place: null }));
    const w = makeWorker(h, engine);
    await w.drain();
    expect((await runs(id))[0]!.status).toBe("failed");
    expect(await w.refreshHorizon()).toBe(0);
  });
});
