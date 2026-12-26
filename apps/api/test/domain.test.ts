import { randomUUID } from "node:crypto";
import { PERSONAL_TIMING_DISCLOSURE_VERSION } from "@peermindful/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { call, goalBody, startHarness, uid, type Harness } from "./helpers.js";

let h: Harness;
beforeAll(async () => {
  // These tests exercise run queueing, so the consumer profile is switched on here. The default (none) is covered in worker.test.ts.
  h = await startHarness({ CONSUMER_TIMING_PROFILE: "western_tropical_v0" });
});
afterAll(async () => {
  await h.close();
});

const timingBody = (over: object = {}) => ({
  base_version: null, birth_date: "1990-05-17", birth_time: "08:30", time_precision: "exact",
  birth_place: { text: "Hobart, Tasmania" }, disclosure_version: PERSONAL_TIMING_DISCLOSURE_VERSION, ...over,
});
const consent = (type: string) => ({ type, version: type === "personal_timing" ? PERSONAL_TIMING_DISCLOSURE_VERSION : "1", locale: "en-AU", source: "settings" });
const userId = async (u: string) => {
  const rows = await h.db.withSystem((q) => q.query<{ id: string }>("SELECT id FROM users WHERE auth_subject=$1", [`dev|${u}`]));
  return rows[0]!.id;
};

describe("/v1/me", () => {
  it("auto-provisions, returns defaults and never trusts a client user id", async () => {
    const u = uid();
    const me = await call(h, u, "GET", "/v1/me");
    expect(me.status).toBe(200);
    expect(me.body).toMatchObject({ version: 1, locale: "en-AU", timezone: "UTC", communication_style: "balanced", email_verified: true });
    const sneaky = await call(h, u, "PATCH", "/v1/me", { version: 1, display_name: "Sam", user_id: randomUUID() });
    expect(sneaky.status).toBe(400);
  });

  it("PATCH bumps version; stale version returns 409 with the server copy", async () => {
    const u = uid();
    await call(h, u, "GET", "/v1/me");
    const a = await call(h, u, "PATCH", "/v1/me", { version: 1, display_name: "Sam", timezone: "Australia/Hobart", priorities: ["career"] });
    expect(a.status).toBe(200);
    expect(a.body).toMatchObject({ version: 2, display_name: "Sam", timezone: "Australia/Hobart" });
    const stale = await call(h, u, "PATCH", "/v1/me", { version: 1, display_name: "Other device" });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe("version_conflict");
    expect(stale.body.error.details.server).toMatchObject({ version: 2, display_name: "Sam" });
    expect((await call(h, u, "GET", "/v1/me")).body.display_name).toBe("Sam");
  });

  it("rejects timezones the runtime does not know", async () => {
    const u = uid();
    await call(h, u, "GET", "/v1/me");
    expect((await call(h, u, "PATCH", "/v1/me", { version: 1, timezone: "Mars/Olympus_Mons" })).status).toBe(400);
  });
});

describe("/v1/consents", () => {
  it("lists every type, grants, is idempotent per version and revokes", async () => {
    const u = uid();
    const list = await call(h, u, "GET", "/v1/consents");
    expect(list.body.items.map((i: { type: string }) => i.type).sort()).toEqual(["analytics", "marketing_email", "memory_personalisation", "pattern_inference", "personal_timing", "voice_recording"]);
    expect(list.body.items.every((i: { granted: boolean }) => i.granted === false)).toBe(true);
    const g = await call(h, u, "POST", "/v1/consents", consent("analytics"));
    expect(g.body).toMatchObject({ type: "analytics", granted: true, version: "1", revoked_at: null });
    await call(h, u, "POST", "/v1/consents", consent("analytics"));
    const rev = await call(h, u, "DELETE", "/v1/consents/analytics");
    expect(rev.body).toMatchObject({ granted: false });
    expect(rev.body.revoked_at).not.toBeNull();
    const hist = await h.db.withSystem(async (q) => q.query("SELECT 1 FROM consents WHERE consent_type='analytics' AND user_id=(SELECT id FROM users WHERE auth_subject=$1)", [`dev|${u}`]));
    expect(hist).toHaveLength(2); // one grant, one revoke: history is append-only; the repeat grant was a no-op
  });

  it("rejects unknown consent types", async () => {
    expect((await call(h, uid(), "POST", "/v1/consents", consent("horoscopes"))).status).toBe(400);
    expect((await call(h, uid(), "DELETE", "/v1/consents/horoscopes")).status).toBe(400);
  });
});

describe("/v1/goals and steps", () => {
  it("creates, updates, pauses, completes and paginates", async () => {
    const u = uid();
    const g = (await call(h, u, "POST", "/v1/goals", { title: "Write", reason: "It matters", target_date: "2027-03-01", priority: "high" })).body;
    expect(g).toMatchObject({ title: "Write", status: "active", version: 1, priority: "high", target_date: "2027-03-01", completed_at: null });
    const paused = await call(h, u, "PATCH", `/v1/goals/${g.id}`, { version: 1, status: "paused" });
    expect(paused.body).toMatchObject({ status: "paused", version: 2 });
    const done = await call(h, u, "PATCH", `/v1/goals/${g.id}`, { version: 2, status: "completed" });
    expect(done.body.completed_at).not.toBeNull();
    const reopened = await call(h, u, "PATCH", `/v1/goals/${g.id}`, { version: 3, status: "active", reason: null });
    expect(reopened.body).toMatchObject({ completed_at: null, reason: null });
    for (let i = 0; i < 4; i++) await call(h, u, "POST", "/v1/goals", goalBody(`g${i}`));
    const p1 = await call(h, u, "GET", "/v1/goals?limit=2");
    expect(p1.body.items).toHaveLength(2);
    const p2 = await call(h, u, "GET", `/v1/goals?limit=2&cursor=${p1.body.next_cursor}`);
    const p3 = await call(h, u, "GET", `/v1/goals?limit=2&cursor=${p2.body.next_cursor}`);
    const ids = [...p1.body.items, ...p2.body.items, ...p3.body.items].map((i: { id: string }) => i.id);
    expect(new Set(ids).size).toBe(5);
    expect(p3.body.next_cursor).toBeNull();
    expect((await call(h, u, "GET", "/v1/goals?cursor=!!!")).status).toBe(400);
    expect((await call(h, u, "GET", "/v1/goals?status=paused")).body.items).toHaveLength(0);
  });

  it("stale goal update returns 409 with server copy and changes nothing", async () => {
    const u = uid();
    const g = (await call(h, u, "POST", "/v1/goals", goalBody("Original"))).body;
    await call(h, u, "PATCH", `/v1/goals/${g.id}`, { version: 1, title: "Phone edit" });
    const stale = await call(h, u, "PATCH", `/v1/goals/${g.id}`, { version: 1, title: "Laptop edit" });
    expect(stale.status).toBe(409);
    expect(stale.body.error.details.server).toMatchObject({ title: "Phone edit", version: 2 });
    expect((await call(h, u, "GET", `/v1/goals/${g.id}`)).body.title).toBe("Phone edit");
  });

  it("manages steps; deleting a goal tombstones the goal and its steps; deleted ids cannot return", async () => {
    const u = uid();
    const g = (await call(h, u, "POST", "/v1/goals", goalBody("With steps"))).body;
    const s1 = (await call(h, u, "POST", `/v1/goals/${g.id}/steps`, { title: "Step one", scheduled_at: "2026-12-20T09:00:00Z" })).body;
    const s2 = (await call(h, u, "POST", `/v1/goals/${g.id}/steps`, { title: "Step two" })).body;
    expect(s1).toMatchObject({ goal_id: g.id, status: "open", version: 1 });
    const done = await call(h, u, "PATCH", `/v1/goals/${g.id}/steps/${s1.id}`, { version: 1, status: "done" });
    expect(done.body.completed_at).not.toBeNull();
    expect((await call(h, u, "PATCH", `/v1/goals/${g.id}/steps/${s1.id}`, { version: 1, status: "skipped" })).status).toBe(409);
    expect((await call(h, u, "GET", `/v1/goals/${g.id}/steps`)).body.items).toHaveLength(2);
    expect((await call(h, u, "DELETE", `/v1/goals/${g.id}/steps/${s2.id}?version=1`)).status).toBe(204);
    expect((await call(h, u, "DELETE", `/v1/goals/${g.id}?version=99`)).status).toBe(409);
    expect((await call(h, u, "DELETE", `/v1/goals/${g.id}?version=1`)).status).toBe(204);
    expect((await call(h, u, "GET", `/v1/goals/${g.id}`)).status).toBe(404);
    expect((await call(h, u, "GET", `/v1/goals/${g.id}/steps`)).status).toBe(404);
    const changes = (await call(h, u, "GET", "/v1/sync/changes")).body.changes;
    const deleted = changes.filter((c: { op: string }) => c.op === "delete").map((c: { entity: string; id: string }) => `${c.entity}:${c.id}`);
    expect(deleted).toEqual(expect.arrayContaining([`goal:${g.id}`, `goal_step:${s1.id}`, `goal_step:${s2.id}`]));
    expect((await call(h, u, "POST", "/v1/goals", { id: g.id, title: "Zombie" })).status).toBe(409);
  });

  it("client supplied ids are respected and duplicates conflict with the server copy", async () => {
    const u = uid();
    const id = randomUUID();
    expect((await call(h, u, "POST", "/v1/goals", { id, title: "Offline made" })).body.id).toBe(id);
    const dup = await call(h, u, "POST", "/v1/goals", { id, title: "Again" });
    expect(dup.status).toBe(409);
    expect(dup.body.error.details.server.title).toBe("Offline made");
  });
});

describe("tenant isolation (IDOR)", () => {
  it("user B cannot read, modify, delete or enumerate user A's data", async () => {
    const a = uid(), b = uid();
    const g = (await call(h, a, "POST", "/v1/goals", goalBody("A private goal"))).body;
    const s = (await call(h, a, "POST", `/v1/goals/${g.id}/steps`, { title: "A private step" })).body;
    await call(h, b, "GET", "/v1/me");
    expect((await call(h, b, "GET", `/v1/goals/${g.id}`)).status).toBe(404);
    expect((await call(h, b, "PATCH", `/v1/goals/${g.id}`, { version: 1, title: "pwned" })).status).toBe(404);
    expect((await call(h, b, "DELETE", `/v1/goals/${g.id}?version=1`)).status).toBe(404);
    expect((await call(h, b, "GET", `/v1/goals/${g.id}/steps`)).status).toBe(404);
    expect((await call(h, b, "POST", `/v1/goals/${g.id}/steps`, { title: "injected" })).status).toBe(404);
    expect((await call(h, b, "PATCH", `/v1/goals/${g.id}/steps/${s.id}`, { version: 1, title: "pwned" })).status).toBe(404);
    expect((await call(h, b, "DELETE", `/v1/goals/${g.id}/steps/${s.id}?version=1`)).status).toBe(404);
    expect((await call(h, b, "GET", "/v1/goals")).body.items).toHaveLength(0);
    expect(JSON.stringify((await call(h, b, "GET", "/v1/sync/changes")).body)).not.toContain("A private");
    const mut = await call(h, b, "POST", "/v1/sync/mutations", {
      mutations: [
        { mutation_id: randomUUID(), kind: "goal.update", id: g.id, fields: { version: 1, title: "pwned" } },
        { mutation_id: randomUUID(), kind: "goal_step.update", id: s.id, fields: { version: 1, title: "pwned" } },
      ],
    });
    expect(mut.body.results.map((r: { status: string }) => r.status)).toEqual(["rejected", "rejected"]);
    expect((await call(h, a, "GET", `/v1/goals/${g.id}`)).body.title).toBe("A private goal");
  });

  it("the same client-chosen id in two accounts is two separate rows", async () => {
    const a = uid(), b = uid();
    const id = randomUUID();
    await call(h, a, "POST", "/v1/goals", { id, title: "A's" });
    expect((await call(h, b, "POST", "/v1/goals", { id, title: "B's" })).status).toBe(201);
    expect((await call(h, a, "GET", `/v1/goals/${id}`)).body.title).toBe("A's");
    expect((await call(h, b, "GET", `/v1/goals/${id}`)).body.title).toBe("B's");
  });

  it("row-level security blocks cross-tenant access even with hand-written SQL", async () => {
    const a = uid(), b = uid();
    const ga = (await call(h, a, "POST", "/v1/goals", goalBody("RLS target"))).body;
    await call(h, b, "GET", "/v1/me");
    const bId = await userId(b);
    await h.db.withUser(bId, async (tx) => {
      expect(await tx.query("SELECT * FROM goals WHERE id=$1", [ga.id])).toHaveLength(0);
      expect(await tx.query("SELECT * FROM users")).toHaveLength(1);
      expect(await tx.query("UPDATE goals SET title='x' RETURNING id")).toHaveLength(0);
    });
    await expect(
      h.db.withUser(bId, (tx) => tx.query("INSERT INTO goals (id, user_id, title) VALUES ($1, $2, 'forged')", [randomUUID(), randomUUID()])),
    ).rejects.toThrow(/row-level security/);
    await h.db.withUser("00000000-0000-4000-8000-000000000000", async (tx) => {
      expect(await tx.query("SELECT * FROM goals")).toHaveLength(0);
    });
  });

  it("the general app role cannot touch the birth data vault", async () => {
    const u = uid();
    await call(h, u, "GET", "/v1/me");
    const id = await userId(u);
    await expect(h.db.withUser(id, (tx) => tx.query("SELECT * FROM vault.birth_profiles"))).rejects.toThrow(/permission denied|does not exist/);
  });
});

describe("sync", () => {
  const m = (kind: string, rest: object) => ({ mutation_id: randomUUID(), kind, ...rest });

  it("serves incremental changes and resumes from the cursor", async () => {
    const u = uid();
    const g = (await call(h, u, "POST", "/v1/goals", goalBody("S1"))).body;
    const first = await call(h, u, "GET", "/v1/sync/changes");
    expect(first.body.changes.map((c: { entity: string }) => c.entity).sort()).toEqual(["goal", "profile"]);
    expect(first.body.has_more).toBe(false);
    const empty = await call(h, u, "GET", `/v1/sync/changes?cursor=${first.body.next_cursor}`);
    expect(empty.body.changes).toEqual([]);
    expect(empty.body.next_cursor).toBe(first.body.next_cursor);
    await call(h, u, "PATCH", `/v1/goals/${g.id}`, { version: 1, title: "S1b" });
    await call(h, u, "PATCH", `/v1/goals/${g.id}`, { version: 2, title: "S1c" });
    const next = await call(h, u, "GET", `/v1/sync/changes?cursor=${first.body.next_cursor}`);
    expect(next.body.changes).toHaveLength(1);
    expect(next.body.changes[0].data.title).toBe("S1c");
    expect((await call(h, u, "GET", "/v1/sync/changes?limit=1")).body.has_more).toBe(true);
    expect((await call(h, u, "GET", "/v1/sync/changes?cursor=garbage")).status).toBe(400);
  });

  it("applies a batch and replays by mutation_id without re-applying", async () => {
    const u = uid();
    const goalId = randomUUID(), stepId = randomUUID(), memId = randomUUID();
    const batch = {
      mutations: [
        m("goal.create", { data: { id: goalId, title: "Offline goal" } }),
        m("goal_step.create", { goal_id: goalId, data: { id: stepId, title: "Offline step" } }),
        m("memory_item.upsert", { id: memId, base_version: null, data: { type: "preference", content: "Prefers short audio" } }),
      ],
    };
    const r1 = await call(h, u, "POST", "/v1/sync/mutations", batch);
    expect(r1.status).toBe(200);
    expect(r1.body.results.map((r: { status: string }) => r.status)).toEqual(["applied", "applied", "applied"]);
    const r2 = await call(h, u, "POST", "/v1/sync/mutations", batch);
    expect(r2.body.results.map((r: { status: string }) => r.status)).toEqual(["applied", "applied", "applied"]);
    expect((await call(h, u, "GET", "/v1/goals")).body.items).toHaveLength(1);
    expect((await call(h, u, "GET", `/v1/goals/${goalId}/steps`)).body.items).toHaveLength(1);
    const mem = (await call(h, u, "GET", "/v1/sync/changes")).body.changes.filter((c: { entity: string }) => c.entity === "memory_item");
    expect(mem).toHaveLength(1);
    expect(mem[0].version).toBe(1);
  });

  it("a failing mutation does not poison the rest of the batch", async () => {
    const r = await call(h, uid(), "POST", "/v1/sync/mutations", {
      mutations: [m("goal.update", { id: randomUUID(), fields: { version: 1, title: "nope" } }), m("goal.create", { data: { id: randomUUID(), title: "Fine" } })],
    });
    expect(r.body.results.map((x: { status: string }) => x.status)).toEqual(["rejected", "applied"]);
    expect(r.body.results[0].error.code).toBe("not_found");
  });

  it("profile field conflicts return conflict plus the server copy and apply nothing", async () => {
    const u = uid();
    await call(h, u, "GET", "/v1/me");
    await call(h, u, "PATCH", "/v1/me", { version: 1, display_name: "Web name" });
    const r = await call(h, u, "POST", "/v1/sync/mutations", { mutations: [m("profile.update", { fields: { version: 1, display_name: "Android name" } })] });
    const res = r.body.results[0];
    expect(res.status).toBe("conflict");
    expect(res.entity).toBe("profile");
    expect(res.server).toMatchObject({ display_name: "Web name", version: 2 });
    expect((await call(h, u, "GET", "/v1/me")).body.display_name).toBe("Web name");
    const ok = await call(h, u, "POST", "/v1/sync/mutations", { mutations: [m("profile.update", { fields: { version: 2, display_name: "Merged" } })] });
    expect(ok.body.results[0].status).toBe("applied");
  });

  it("goal version conflicts report the server copy", async () => {
    const u = uid();
    const g = (await call(h, u, "POST", "/v1/goals", goalBody("G"))).body;
    await call(h, u, "PATCH", `/v1/goals/${g.id}`, { version: 1, title: "server edit" });
    const r = await call(h, u, "POST", "/v1/sync/mutations", { mutations: [m("goal.update", { id: g.id, fields: { version: 1, title: "stale offline edit" } })] });
    expect(r.body.results[0]).toMatchObject({ status: "conflict", version: 2 });
    expect(r.body.results[0].server.title).toBe("server edit");
  });

  it("memory delete wins over a stale upsert, in either arrival order, and leaves no content behind", async () => {
    const u = uid();
    const id = randomUUID();
    await call(h, u, "POST", "/v1/sync/mutations", { mutations: [m("memory_item.upsert", { id, base_version: null, data: { type: "episodic", content: "Secret memory text" } })] });
    expect((await call(h, u, "POST", "/v1/sync/mutations", { mutations: [m("memory_item.delete", { id })] })).body.results[0].status).toBe("applied");
    const stale = await call(h, u, "POST", "/v1/sync/mutations", { mutations: [m("memory_item.upsert", { id, base_version: 1, data: { type: "episodic", content: "Edited on a stale device" } })] });
    expect(stale.body.results[0].status).toBe("superseded");
    expect((await call(h, u, "POST", "/v1/sync/mutations", { mutations: [m("memory_item.delete", { id })] })).body.results[0].status).toBe("noop");
    const early = randomUUID();
    await call(h, u, "POST", "/v1/sync/mutations", { mutations: [m("memory_item.delete", { id: early })] });
    const late = await call(h, u, "POST", "/v1/sync/mutations", { mutations: [m("memory_item.upsert", { id: early, base_version: null, data: { type: "episodic", content: "late create" } })] });
    expect(late.body.results[0].status).toBe("superseded");
    const changes = (await call(h, u, "GET", "/v1/sync/changes")).body.changes.filter((c: { entity: string }) => c.entity === "memory_item");
    expect(changes.every((c: { op: string }) => c.op === "delete")).toBe(true);
    expect(await h.db.withSystem((q) => q.query("SELECT 1 FROM sync_mutations WHERE result::text LIKE '%Secret memory%'"))).toHaveLength(0);
    expect(await h.db.withSystem((q) => q.query("SELECT 1 FROM memory_items WHERE id=$1", [id]))).toHaveLength(0);
  });

  it("concurrent versioned edits from two devices: exactly one wins", async () => {
    const u = uid();
    const g = (await call(h, u, "POST", "/v1/goals", goalBody("Race"))).body;
    const [a, b] = await Promise.all([
      call(h, u, "PATCH", `/v1/goals/${g.id}`, { version: 1, title: "device A" }),
      call(h, u, "PATCH", `/v1/goals/${g.id}`, { version: 1, title: "device B" }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
  });

  it("sign-out is not deletion: data and tombstones are untouched by dropping a session", async () => {
    const u = uid();
    const g = (await call(h, u, "POST", "/v1/goals", goalBody("Survives sign-out"))).body;
    // Sessions are stateless provider tokens: sign-out only discards the client's token. A fresh token for the same
    // identity must see everything, and an invalid token is a plain 401 that deletes nothing.
    expect((await call(h, u, "GET", "/v1/me", undefined, { token: "expired" })).status).toBe(401);
    expect((await call(h, u, "GET", `/v1/goals/${g.id}`)).status).toBe(200);
    expect((await call(h, u, "GET", "/v1/sync/changes")).body.changes.some((c: { op: string }) => c.op === "delete")).toBe(false);
    const uuid = await userId(u);
    expect(await h.db.withSystem((q) => q.query("SELECT 1 FROM entity_tombstones WHERE user_id=$1", [uuid]))).toHaveLength(0);
  });
});

describe("/v1/me/timing-profile", () => {
  async function userWithConsent() {
    const u = uid();
    expect((await call(h, u, "POST", "/v1/consents", consent("personal_timing"))).status).toBe(201);
    return u;
  }
  const rawInputs = async (u: string) =>
    h.db.withSystem((q) => q.query("SELECT inputs_sealed FROM vault.birth_profiles WHERE user_id=(SELECT id FROM users WHERE auth_subject=$1)", [`dev|${u}`]));

  it("is gated by the personal_timing consent for read and write", async () => {
    const u = uid();
    const put = await call(h, u, "PUT", "/v1/me/timing-profile", timingBody());
    expect(put.status).toBe(403);
    expect(put.body.error).toMatchObject({ code: "consent_required", details: { consent: "personal_timing" } });
    expect((await call(h, u, "GET", "/v1/me/timing-profile")).status).toBe(403);
    expect(await rawInputs(u)).toHaveLength(0);
  });

  it("stores inputs encrypted, returns plain fields only, and reports readiness honestly", async () => {
    const u = await userWithConsent();
    expect((await call(h, u, "GET", "/v1/me/timing-profile")).status).toBe(404);
    const put = await call(h, u, "PUT", "/v1/me/timing-profile", timingBody({ birth_place: { text: "Hobart, Tasmania", latitude: -42.88, longitude: 147.33, timezone: "Australia/Hobart" } }));
    expect(put.status).toBe(200);
    expect(put.body).toMatchObject({ birth_date: "1990-05-17", birth_time: "08:30", time_precision: "exact", version: 1, readiness: "preparing" });
    expect(put.body.birth_place).toEqual({ text: "Hobart, Tasmania", latitude: -42.88, longitude: 147.33, timezone: "Australia/Hobart" });
    const text = put.raw.toLowerCase();
    for (const term of ["chart", "zodiac", "planet", "tradition", "western", "vedic", "profile_id", "ephemeris"]) expect(text).not.toContain(term);
    const stored = JSON.stringify(await rawInputs(u));
    for (const plain of ["1990", "Hobart", "08:30", "147.33"]) expect(stored).not.toContain(plain);
    expect((await call(h, u, "GET", "/v1/me/timing-profile")).body.birth_place.text).toBe("Hobart, Tasmania");
    const runs = await h.db.withSystem((q) => q.query("SELECT status, birth_profile_version FROM vault.calculation_runs WHERE user_id=(SELECT id FROM users WHERE auth_subject=$1)", [`dev|${u}`]));
    expect(runs).toEqual([{ status: "queued", birth_profile_version: 1 }]);
  });

  it("corrects with optimistic versioning and replaces derived runs", async () => {
    const u = await userWithConsent();
    await call(h, u, "PUT", "/v1/me/timing-profile", timingBody());
    const stale = await call(h, u, "PUT", "/v1/me/timing-profile", timingBody());
    expect(stale.status).toBe(409);
    expect(stale.body.error.details.server).toMatchObject({ version: 1, birth_date: "1990-05-17" });
    const fix = await call(h, u, "PUT", "/v1/me/timing-profile", timingBody({ base_version: 1, birth_date: "1990-05-18", birth_time: null, time_precision: "unknown", birth_place: null }));
    expect(fix.body).toMatchObject({ version: 2, birth_date: "1990-05-18", birth_time: null, time_precision: "unknown" });
    const runs = await h.db.withSystem((q) => q.query<{ birth_profile_version: number }>("SELECT birth_profile_version FROM vault.calculation_runs WHERE user_id=(SELECT id FROM users WHERE auth_subject=$1)", [`dev|${u}`]));
    expect(runs.map((r) => r.birth_profile_version)).toEqual([2]);
  });

  it("validates precision/time consistency and never infers missing data", async () => {
    const u = await userWithConsent();
    expect((await call(h, u, "PUT", "/v1/me/timing-profile", timingBody({ time_precision: "unknown" }))).status).toBe(400);
    expect((await call(h, u, "PUT", "/v1/me/timing-profile", timingBody({ birth_time: null }))).status).toBe(400);
    const ok = await call(h, u, "PUT", "/v1/me/timing-profile", timingBody({ birth_time: null, time_precision: "unknown", birth_place: null }));
    expect(ok.body.birth_place).toBeNull();
  });

  it("DELETE erases inputs and derived data but keeps the account and the consent record", async () => {
    const u = await userWithConsent();
    await call(h, u, "PUT", "/v1/me/timing-profile", timingBody());
    expect((await call(h, u, "DELETE", "/v1/me/timing-profile")).status).toBe(204);
    expect((await call(h, u, "GET", "/v1/me/timing-profile")).status).toBe(404);
    expect(await rawInputs(u)).toHaveLength(0);
    expect(await h.db.withSystem((q) => q.query("SELECT 1 FROM vault.calculation_runs WHERE user_id=(SELECT id FROM users WHERE auth_subject=$1)", [`dev|${u}`]))).toHaveLength(0);
    expect((await call(h, u, "GET", "/v1/me")).status).toBe(200);
    const consents = (await call(h, u, "GET", "/v1/consents")).body.items;
    expect(consents.find((i: { type: string }) => i.type === "personal_timing").granted).toBe(true);
  });

  it("revoking consent cascades: inputs, runs and contexts are deleted", async () => {
    const u = await userWithConsent();
    await call(h, u, "PUT", "/v1/me/timing-profile", timingBody());
    const id = await userId(u);
    await h.db.withSystem(async (q) => {
      const run = await q.query<{ id: string }>("SELECT id FROM vault.calculation_runs WHERE user_id=$1", [id]);
      await q.query("INSERT INTO vault.timing_contexts (user_id, run_id, window_start, window_end, tz_id, themes, profile_id, local_date) VALUES ($1,$2,now(),now(),'UTC','[]','western_tropical_v0',current_date)", [id, run[0]!.id]);
    });
    expect((await call(h, u, "DELETE", "/v1/consents/personal_timing")).body.granted).toBe(false);
    for (const t of ["vault.birth_profiles", "vault.calculation_runs", "vault.timing_contexts"]) {
      expect(await h.db.withSystem((q) => q.query(`SELECT 1 FROM ${t} WHERE user_id=$1`, [id])), t).toHaveLength(0);
    }
    expect((await call(h, u, "GET", "/v1/me/timing-profile")).status).toBe(403);
    expect((await call(h, u, "PUT", "/v1/me/timing-profile", timingBody())).status).toBe(403);
  });

  it("user B cannot see or alter user A's birth data", async () => {
    const a = await userWithConsent();
    await call(h, a, "PUT", "/v1/me/timing-profile", timingBody());
    const b = await userWithConsent();
    expect((await call(h, b, "GET", "/v1/me/timing-profile")).status).toBe(404);
    await call(h, b, "DELETE", "/v1/me/timing-profile");
    expect((await call(h, a, "GET", "/v1/me/timing-profile")).status).toBe(200);
  });

  it("fails closed when no key provider is configured", async () => {
    const nokeys = await startHarness({ KEY_PROVIDER: "none" });
    try {
      await call(nokeys, "k", "POST", "/v1/consents", consent("personal_timing"));
      const r = await call(nokeys, "k", "PUT", "/v1/me/timing-profile", timingBody());
      expect(r.status).toBe(503);
      expect(r.body.error.code).toBe("unavailable");
      expect(await nokeys.db.withSystem((q) => q.query("SELECT 1 FROM vault.birth_profiles"))).toHaveLength(0);
    } finally {
      await nokeys.close();
    }
  });
});

describe("account deletion", () => {
  it("requires explicit confirmation, erases every store, blocks the subject and reports status", async () => {
    const u = uid();
    await call(h, u, "POST", "/v1/consents", consent("personal_timing"));
    await call(h, u, "PUT", "/v1/me/timing-profile", timingBody());
    const g = (await call(h, u, "POST", "/v1/goals", goalBody("Gone soon"))).body;
    await call(h, u, "POST", "/v1/sync/mutations", { mutations: [{ mutation_id: randomUUID(), kind: "memory_item.upsert", id: randomUUID(), base_version: null, data: { type: "episodic", content: "to erase" } }] });
    const id = await userId(u);

    expect((await call(h, u, "POST", "/v1/account/deletion", { confirm: "yes" })).status).toBe(400);
    expect((await call(h, u, "GET", `/v1/goals/${g.id}`)).status).toBe(200);
    const del = await call(h, u, "POST", "/v1/account/deletion", { confirm: "DELETE_MY_ACCOUNT" });
    expect(del.status).toBe(201);
    expect(del.body.status).toBe("completed");
    expect(del.body.steps.find((s: { store: string }) => s.store === "birth_data_vault").status).toBe("completed");
    expect(del.body.backup_purge_note).toBeTypeOf("string");

    for (const t of ["users", "user_profiles", "goals", "memory_items", "consents", "sync_changes", "idempotency_keys", "sync_mutations", "vault.birth_profiles", "vault.calculation_runs"]) {
      const col = t === "users" ? "id" : "user_id";
      expect(await h.db.withSystem((q) => q.query(`SELECT 1 FROM ${t} WHERE ${col}=$1`, [id])), t).toHaveLength(0);
    }
    expect((await call(h, u, "GET", "/v1/me")).body.error.code).toBe("account_deleted");
    expect((await call(h, u, "POST", "/v1/goals", goalBody())).status).toBe(403);
    const status = await call(h, u, "GET", "/v1/account/deletion");
    expect(status.status).toBe(200);
    expect(status.body.id).toBe(del.body.id);
    expect((await call(h, u, "POST", "/v1/account/deletion", { confirm: "DELETE_MY_ACCOUNT" })).body.id).toBe(del.body.id);
    expect((await call(h, uid(), "GET", "/v1/account/deletion")).status).toBe(404);
  });
});
