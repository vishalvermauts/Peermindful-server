import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { containsAstrologyTerm } from "@peermindful/intelligence";
import { InsightFeedback, Insight, InsightList, TodayInsight } from "@peermindful/contracts";
import { call, consentBody, makeInternal, uid, userIdOf, userWithTiming, type Harness } from "./helpers.js";
import { addGoal, CAREER_PREP, internalUserWithTiming, seedTimingContext, setPriorities, startInsightHarness, TODAY } from "./insight-helpers.js";

let h: Harness & { clock: { now: Date } };
beforeAll(async () => { h = await startInsightHarness(); });
afterAll(async () => { await h.close(); });

const today = (who: string, q = "") => call(h, who, "GET", `/v1/insights/today${q}`);
const dbRows = async (who: string) => { const id = await userIdOf(h, who); return h.db.withSystem((q) => q.query<Record<string, any>>("SELECT * FROM insights WHERE user_id=$1 ORDER BY created_at", [id])); };

describe("GET /v1/insights/today", () => {
  it("with no context returns an honest insufficient_context, stores nothing and shows no filler", async () => {
    const u = uid();
    const r = await today(u);
    expect(r.status).toBe(200);
    expect(TodayInsight.parse(r.body)).toEqual({ state: "insufficient_context", local_date: TODAY, needs: ["priority"] });
    expect(await dbRows(u)).toHaveLength(0);
    // A priority alone is enough for a starter page: goals are optional and never a gate (DEC-070).
    await setPriorities(h, u, ["career"]);
    expect((await today(u)).body).toMatchObject({ state: "ready" });
    expect(await dbRows(u)).toHaveLength(1);
  });

  it("an internal user with goal, Career priority and a timing context gets a goal-based, day-level suggestion with full provenance", async () => {
    const u = uid();
    const { goalId } = await internalUserWithTiming(h, u);
    const ctx = await seedTimingContext(h, u);
    const r = await today(u);
    expect(r.status).toBe(200);
    const body = TodayInsight.parse(r.body);
    if (body.state !== "ready") throw new Error("expected ready");
    const insight = body.insight;
    expect(insight.content).toContain("Update my CV and send two applications");
    expect(insight.content).toMatch(/^Today (could|may) be a good day to /);
    expect(insight.why).toContain("your Preparing stretch");
    expect(containsAstrologyTerm(`${insight.content} ${insight.why}`)).toBe(false);
    expect(insight.evidence_ids).toContain(goalId);
    expect(insight.evidence.find((e) => e.kind === "timing")).toEqual({ id: null, kind: "timing", source: "Your birth details", text: CAREER_PREP.description });
    // timing is never listed as user evidence and never worded as a memory
    expect(insight.evidence.filter((e) => e.kind !== "timing").every((e) => !/timing/i.test(e.source))).toBe(true);
    expect(insight.evidence_ids.every((id) => id !== ctx.contextId)).toBe(true);

    const row = (await dbRows(u))[0]!;
    expect(row).toMatchObject({ insight_type: "daily", timing_context_id: ctx.contextId, generation_version: expect.stringMatching(/^template:intelligence-/), why: insight.why });
    expect(row.provenance).toMatchObject({
      theme_ids: ["career.preparation_window"], calculation_run_id: ctx.runId, renderer: "template", composer_version: expect.stringMatching(/^intelligence-/),
      prompt_version: "daily-insight-template-1", for_date: TODAY, goal_id: goalId, guidance_kind: "prepare",
    });
    expect(row.provenance.evidence_ids_by_class.symbolic_timing).toEqual(["career.preparation_window"]);
    expect(row.provenance.evidence_ids_by_class.user_stated).toContain(goalId);
    const vault = await h.db.withSystem((q) => q.query<Record<string, any>>("SELECT * FROM vault.insight_timing_provenance WHERE insight_id=$1", [row.id]));
    expect(vault[0]).toMatchObject({ profile_id: "western_tropical_v0", ruleset_version: "ruleset-test-1", calculation_run_id: ctx.runId, timing_context_id: ctx.contextId, theme_ids: ["career.preparation_window"] });
    // the tradition-bearing columns never reach the consumer payload
    expect(r.raw).not.toMatch(/western|ruleset|profile_id/i);

    const detail = await call(h, u, "GET", `/v1/insights/${insight.id}`);
    expect(detail.status).toBe(200);
    expect(Insight.parse(detail.body)).toEqual(insight);
  });

  it("the same insight comes back on refetch; a refresh only regenerates when the inputs changed", async () => {
    const u = uid();
    await internalUserWithTiming(h, u);
    await seedTimingContext(h, u);
    const first = (await today(u)).body.insight;
    expect((await today(u)).body.insight.id).toBe(first.id);
    expect((await today(u, "?refresh=true")).body.insight.id).toBe(first.id); // nothing changed
    // concurrent first requests for a new day cannot create two
    const v = uid();
    await internalUserWithTiming(h, v);
    const both = await Promise.all([today(v), today(v), today(v)]);
    expect(new Set(both.map((r) => r.body.insight.id)).size).toBe(1);
    expect(await dbRows(v)).toHaveLength(1);

    await addGoal(h, u, "Send two applications to local firms");
    expect((await today(u)).body.insight.id).toBe(first.id); // not asked: unchanged
    const refreshed = (await today(u, "?refresh=true")).body.insight;
    expect(refreshed.id).not.toBe(first.id);
    const rows = await dbRows(u);
    expect(rows).toHaveLength(2);
    expect(rows.filter((r) => r.replaced_at === null)).toHaveLength(1);
    expect((await call(h, u, "GET", `/v1/insights/${first.id}`)).status).toBe(200); // history stays readable
  });

  it("a consumer with a timing context present but the profile flag off gets no timing", async () => {
    const u = uid();
    await call(h, u, "GET", "/v1/me");
    await userWithTiming(h, u);
    await setPriorities(h, u, ["career"]);
    await addGoal(h, u, "Update my CV and send two applications");
    await seedTimingContext(h, u);
    const r = await today(u);
    const insight = r.body.insight;
    expect(insight.content).toContain("Update my CV");
    expect(insight.evidence.some((e: any) => e.kind === "timing")).toBe(false);
    expect(insight.why).not.toMatch(/timing/i);
    const row = (await dbRows(u))[0]!;
    expect(row.timing_context_id).toBeNull();
    expect(row.provenance.theme_ids).toEqual([]);
    expect(await h.db.withSystem((q) => q.query("SELECT 1 FROM vault.insight_timing_provenance WHERE user_id=$1", [row.user_id]))).toHaveLength(0);
  });

  it("revoking timing consent removes insights that used timing", async () => {
    const u = uid();
    await internalUserWithTiming(h, u);
    await seedTimingContext(h, u);
    const id = (await today(u)).body.insight.id;
    expect((await call(h, u, "DELETE", "/v1/consents/personal_timing")).status).toBe(200);
    expect((await call(h, u, "GET", `/v1/insights/${id}`)).status).toBe(404);
    expect(await dbRows(u)).toHaveLength(0);
    const again = (await today(u)).body.insight;
    expect(again.evidence.some((e: any) => e.kind === "timing")).toBe(false);
  });

  it("an internal user without consent, or without a worker-produced context, gets no timing", async () => {
    const u = uid();
    await makeInternal(h, u);
    await setPriorities(h, u, ["career"]);
    await addGoal(h, u, "Update my CV and send two applications");
    const r = await today(u);
    expect(r.body.insight.evidence.some((e: any) => e.kind === "timing")).toBe(false);
    // consent but no context for the day: still none
    const w = uid();
    await internalUserWithTiming(h, w);
    const r2 = await today(w);
    expect(r2.body.insight.evidence.some((e: any) => e.kind === "timing")).toBe(false);
  });

  it("high-stakes goals suppress timing: a banned-use goal is never framed with a timing suggestion", async () => {
    const u = uid();
    await internalUserWithTiming(h, u, "Quit my job and resign by March");
    await seedTimingContext(h, u);
    const r = await today(u);
    expect(r.body).toMatchObject({ state: "ready" });
    expect(r.body.insight.evidence.some((e: any) => e.kind === "timing")).toBe(false);
    expect(r.body.insight.content).not.toMatch(/resign|quit/i);
    // with an ordinary goal beside it, timing is used for the ordinary goal only
    await addGoal(h, u, "Update my CV and send two applications");
    const ok = (await today(u, "?refresh=true")).body.insight;
    expect(ok.content).toContain("Update my CV");
    expect(ok.content).not.toMatch(/quit|resign/i);
    expect(ok.evidence.some((e: any) => e.kind === "timing")).toBe(true);
  });

  it("a recent safety signal withholds the day's insight, including one already generated", async () => {
    const u = uid();
    await internalUserWithTiming(h, u);
    await seedTimingContext(h, u);
    expect((await today(u)).body.state).toBe("ready");
    const userId = await userIdOf(h, u);
    await h.db.withSystem((q) => q.query("INSERT INTO safety_events (user_id, kind, signals, occurred_at) VALUES ($1,'crisis_routed','{suicide}', $2::timestamptz)", [userId, new Date(h.clock.now.getTime() - 3600_000)]));
    const r = await today(u);
    expect(r.body).toEqual({ state: "withheld", local_date: TODAY });
    expect(r.raw).not.toMatch(/crisis|safety|suicide/i);
  });

  it("repetition control: yesterday's goal and theme are not repeated today", async () => {
    const u = uid();
    await internalUserWithTiming(h, u);
    const second = await addGoal(h, u, "Read one chapter on negotiation");
    await seedTimingContext(h, u, [CAREER_PREP], "2026-12-17");
    await seedTimingContext(h, u, [CAREER_PREP], TODAY);
    h.clock.now = new Date("2026-12-17T02:00:00Z");
    const yesterday = (await today(u)).body.insight;
    h.clock.now = new Date("2026-12-18T02:00:00Z");
    const t = (await today(u)).body.insight;
    expect(t.id).not.toBe(yesterday.id);
    expect(t.local_date).toBe(TODAY);
    expect(yesterday.content).not.toBe(t.content);
    expect(t.evidence_ids.some((id: string) => id === second) || !t.evidence.some((e: any) => e.kind === "timing")).toBe(true);
  });

  it("kept memories are not used until memory use is switched on (KI-114)", async () => {
    const u = uid();
    await internalUserWithTiming(h, u);
    await seedTimingContext(h, u);
    const mem = await call(h, u, "POST", "/v1/memory", { type: "preference", content: "I do my best work in the morning at my desk" });
    const insight = (await today(u)).body.insight;
    expect(insight.evidence_ids).not.toContain(mem.body.id);
    expect(JSON.stringify(insight)).not.toContain("at my desk");
  });

  it("memories become quoted evidence; timing is never attributed to them", async () => {
    const u = uid();
    await internalUserWithTiming(h, u);
    await seedTimingContext(h, u);
    const mem = await call(h, u, "POST", "/v1/memory", { type: "preference", content: "I do my best work in the morning at my desk" });
    expect(mem.status).toBe(201);
    await call(h, u, "POST", "/v1/consents", consentBody("memory_personalisation"));
    const insight = (await today(u)).body.insight;
    const quote = insight.evidence.find((e: any) => e.kind === "quote");
    expect(quote).toMatchObject({ id: mem.body.id, text: "I do my best work in the morning at my desk" });
    expect(quote.source).toMatch(/^Your memory, /);
    expect(insight.evidence_ids).toContain(mem.body.id);
    const timing = insight.evidence.find((e: any) => e.kind === "timing");
    expect(timing.id).toBeNull();
    expect(timing.text).not.toContain("morning");
    // the sentence about the timing does not cite the memory: why separates them
    expect(insight.why).toContain("your Preparing stretch");
  });

  it("deleting a cited record withdraws the insight and a new one is made from what remains", async () => {
    const u = uid();
    const { goalId } = await internalUserWithTiming(h, u);
    const id = (await today(u)).body.insight.id;
    const g = await call(h, u, "GET", `/v1/goals/${goalId}`);
    expect((await call(h, u, "DELETE", `/v1/goals/${goalId}?version=${g.body.version}`)).status).toBe(204);
    expect((await call(h, u, "GET", `/v1/insights/${id}`)).status).toBe(404);
    // The priority still grounds a page: the card is not withdrawn for want of a goal.
    expect((await today(u)).body).toMatchObject({ state: "ready" });
  });

  it("dates: the future is refused, a past day only returns what exists", async () => {
    const u = uid();
    await internalUserWithTiming(h, u);
    expect((await today(u, "?date=2026-12-19")).status).toBe(400);
    expect((await today(u, "?date=2026-12-10")).status).toBe(404);
    const t = (await today(u)).body.insight;
    h.clock.now = new Date("2026-12-19T02:00:00Z");
    const past = await today(u, `?date=${TODAY}`);
    expect(past.body.insight.id).toBe(t.id);
    h.clock.now = new Date("2026-12-18T02:00:00Z");
  });

  it("the local day follows the profile timezone", async () => {
    const u = uid();
    await call(h, u, "GET", "/v1/me");
    await setPriorities(h, u, ["career"], "Pacific/Auckland"); // 2026-12-18T02:00Z is already 15:00 on the 18th; use a later clock
    h.clock.now = new Date("2026-12-18T12:00:00Z"); // 01:00 on the 19th in Auckland
    await addGoal(h, u, "Update my CV and send two applications");
    expect((await today(u)).body.local_date).toBe("2026-12-19");
    h.clock.now = new Date("2026-12-18T02:00:00Z");
  });
});

describe("insight feedback and isolation", () => {
  it("stores one feedback per insight (latest wins), validates the kind and needs the insight to exist", async () => {
    const u = uid();
    await internalUserWithTiming(h, u);
    const id = (await today(u)).body.insight.id;
    const a = await call(h, u, "POST", `/v1/insights/${id}/feedback`, { feedback: "helpful" });
    expect(a.status).toBe(200);
    expect(InsightFeedback.parse(a.body)).toMatchObject({ insight_id: id, feedback: "helpful" });
    const b = await call(h, u, "POST", `/v1/insights/${id}/feedback`, { feedback: "not_relevant" });
    expect(b.body.id).toBe(a.body.id);
    const rows = await h.db.withSystem((q) => q.query<{ feedback: string }>("SELECT feedback FROM insight_feedback WHERE insight_id=$1", [id]));
    expect(rows).toEqual([{ feedback: "not_relevant" }]);
    expect((await call(h, u, "POST", `/v1/insights/${id}/feedback`, { feedback: "meh" })).status).toBe(400);
    expect((await call(h, u, "POST", `/v1/insights/${id}/feedback`, { feedback: "helpful", note: "x" })).status).toBe(400);
    expect((await call(h, u, "POST", `/v1/insights/${randomUUID()}/feedback`, { feedback: "helpful" })).status).toBe(404);
    expect((await call(h, u, "POST", `/v1/insights/${id}/feedback`, { feedback: "helpful" }, { key: null })).status).toBe(400);
    // replaying the same idempotency key returns the stored response
    const key = randomUUID();
    const r1 = await call(h, u, "POST", `/v1/insights/${id}/feedback`, { feedback: "creepy" }, { key });
    const r2 = await call(h, u, "POST", `/v1/insights/${id}/feedback`, { feedback: "creepy" }, { key });
    expect(r2.headers["idempotent-replay"]).toBe("true");
    expect(r2.body).toEqual(r1.body);
  });

  it("feedback steers the next insight: 'creepy' on a timing insight pauses timing; 'not_relevant' blocks that theme", async () => {
    const creepy = uid();
    await internalUserWithTiming(h, creepy);
    await seedTimingContext(h, creepy);
    const first = (await today(creepy)).body.insight;
    expect(first.evidence.some((e: any) => e.kind === "timing")).toBe(true);
    await call(h, creepy, "POST", `/v1/insights/${first.id}/feedback`, { feedback: "creepy" });
    const next = (await today(creepy, "?refresh=true")).body.insight;
    expect(next.id).not.toBe(first.id);
    expect(next.evidence.some((e: any) => e.kind === "timing")).toBe(false);

    const nr = uid();
    await internalUserWithTiming(h, nr);
    await seedTimingContext(h, nr);
    const f2 = (await today(nr)).body.insight;
    await call(h, nr, "POST", `/v1/insights/${f2.id}/feedback`, { feedback: "not_relevant" });
    const n2 = (await today(nr, "?refresh=true")).body.insight;
    expect(n2.evidence.some((e: any) => e.kind === "timing")).toBe(false);
    const second = (await dbRows(nr))[1]!;
    expect(second.provenance.theme_ids).toEqual([]);
  });

  it("tenant isolation: another account cannot read, rate or learn about an insight id", async () => {
    const a = uid();
    const b = uid();
    await internalUserWithTiming(h, a);
    const id = (await today(a)).body.insight.id;
    await call(h, b, "GET", "/v1/me");
    const unknown = await call(h, b, "GET", `/v1/insights/${randomUUID()}`);
    const foreign = await call(h, b, "GET", `/v1/insights/${id}`);
    expect(foreign.status).toBe(404);
    expect(foreign.body).toEqual({ error: { ...unknown.body.error, request_id: foreign.body.error.request_id } });
    expect((await call(h, b, "POST", `/v1/insights/${id}/feedback`, { feedback: "helpful" })).status).toBe(404);
    expect(await h.db.withSystem((q) => q.query("SELECT 1 FROM insight_feedback WHERE insight_id=$1", [id]))).toHaveLength(0);
    // b's own today is b's own context
    expect((await today(b)).body.state).toBe("insufficient_context");
    // unauthenticated
    expect((await call(h, a, "GET", "/v1/insights/today", undefined, { token: null })).status).toBe(401);
  });

  it("every consumer payload passes the astrology vocabulary scan, including evidence and errors", async () => {
    const u = uid();
    await internalUserWithTiming(h, u);
    await seedTimingContext(h, u);
    const body = (await today(u)).raw;
    const id = JSON.parse(body).insight.id;
    for (const raw of [body, (await call(h, u, "GET", `/v1/insights/${id}`)).raw, (await call(h, u, "GET", `/v1/insights/${randomUUID()}`)).raw, (await call(h, u, "POST", `/v1/insights/${id}/feedback`, { feedback: "helpful" })).raw]) {
      expect(containsAstrologyTerm(raw)).toBe(false);
      expect(raw).not.toMatch(/astrolog|zodiac|horoscope|nakshatra|vedic|sidereal|western_tropical|ascendant|\bnatal\b|dasha|ephemeris|swisseph|engine[_-]lab|internal_trace|transit|planet/i);
    }
  });
});

describe("consumer timing flag on", () => {
  it("uses timing for a consumer only when CONSUMER_TIMING_PROFILE enables the profile", async () => {
    const on = await startInsightHarness({ CONSUMER_TIMING_PROFILE: "western_tropical_v0" });
    try {
      const u = uid();
      await call(on, u, "GET", "/v1/me");
      await userWithTiming(on, u);
      await setPriorities(on, u, ["career"]);
      await addGoal(on, u, "Update my CV and send two applications");
      await seedTimingContext(on, u);
      const insight = (await call(on, u, "GET", "/v1/insights/today")).body.insight;
      expect(insight.evidence.some((e: any) => e.kind === "timing")).toBe(true);
      expect(containsAstrologyTerm(`${insight.content} ${insight.why}`)).toBe(false);
    } finally {
      await on.close();
    }
  });
});

describe("GET /v1/insights (past insights)", () => {
  const seedPast = async (who: string, date: string, card: object | null) => {
    const id = randomUUID();
    const userId = await userIdOf(h, who);
    await h.db.withSystem((q) => q.query(
      `INSERT INTO insights (id, user_id, insight_type, content, why, provenance_label, evidence_ids, evidence_refs, evidence_views, provenance, generation_version, local_date, input_fingerprint, today_card)
       VALUES ($1,$2,'daily',$3,'From what you shared','based_on_what_you_shared','{}','[]','[]','{}','template:test',$4::date,$5,$6::jsonb)`,
      [id, userId, `Plain text for ${date}`, date, `fp-${date}`, card ? JSON.stringify(card) : null],
    ));
    return id;
  };
  const card = (headline: string) => ({ kind: "full", area: "work", headline, teaser: `Teaser for ${headline}`, highlight_phrase: "x", story: ["a", "b", "c", "d"], try: ["a", "b", "c"], skip: ["a", "b", "c"], area_lines: { work: "w", people: "p", home: "h", energy: "e" }, timing_period: null });

  it("lists the user's own daily insights newest first and pages by date", async () => {
    const u = uid();
    await call(h, u, "GET", "/v1/me");
    const ids = [await seedPast(u, "2026-12-10", card("Ten")), await seedPast(u, "2026-12-11", null), await seedPast(u, "2026-12-12", card("Twelve"))];
    const first = await call(h, u, "GET", "/v1/insights?limit=2");
    expect(first.status).toBe(200);
    const page1 = InsightList.parse(first.body);
    expect(page1.items.map((i) => i.id)).toEqual([ids[2], ids[1]]);
    expect(page1.items[0]).toEqual({ id: ids[2], local_date: "2026-12-12", area: "work", headline: "Twelve", teaser: "Teaser for Twelve" });
    expect(page1.items[1]).toEqual({ id: ids[1], local_date: "2026-12-11", area: null, headline: null, teaser: "Plain text for 2026-12-11" });
    expect(page1.next_before).toBe("2026-12-11");
    const page2 = InsightList.parse((await call(h, u, "GET", `/v1/insights?limit=2&before=${page1.next_before}`)).body);
    expect(page2.items.map((i) => i.id)).toEqual([ids[0]]);
    expect(page2.next_before).toBeNull();
    // an item opens in the existing reader
    expect(Insight.parse((await call(h, u, "GET", `/v1/insights/${ids[2]}`)).body).today_card?.headline).toBe("Twelve");
  });

  it("validates the query, requires auth and is empty for a new user", async () => {
    const u = uid();
    expect(InsightList.parse((await call(h, u, "GET", "/v1/insights")).body)).toEqual({ items: [], next_before: null });
    expect((await call(h, u, "GET", "/v1/insights?limit=0")).status).toBe(400);
    expect((await call(h, u, "GET", "/v1/insights?before=yesterday")).status).toBe(400);
    expect((await call(h, u, "GET", "/v1/insights", undefined, { token: null })).status).toBe(401);
  });

  it("tenant isolation: another account's insights are never listed", async () => {
    const a = uid();
    const b = uid();
    await call(h, a, "GET", "/v1/me");
    await call(h, b, "GET", "/v1/me");
    await seedPast(a, "2026-12-10", card("Mine"));
    expect(InsightList.parse((await call(h, b, "GET", "/v1/insights")).body).items).toHaveLength(0);
    expect(InsightList.parse((await call(h, a, "GET", "/v1/insights")).body).items).toHaveLength(1);
  });

  it("an insight whose cited record was removed is withdrawn and not listed; a deleted account is refused", async () => {
    const u = uid();
    const { goalId } = await internalUserWithTiming(h, u);
    const id = (await today(u)).body.insight.id;
    expect(InsightList.parse((await call(h, u, "GET", "/v1/insights")).body).items.map((i) => i.id)).toEqual([id]);
    await h.db.withSystem((q) => q.query("DELETE FROM goals WHERE id=$1", [goalId]));
    expect(InsightList.parse((await call(h, u, "GET", "/v1/insights")).body).items).toHaveLength(0);
    expect((await call(h, u, "POST", "/v1/account/deletion", { confirm: "DELETE_MY_ACCOUNT" })).status).toBe(201);
    const after = await call(h, u, "GET", "/v1/insights");
    expect(after.status).toBe(403);
    expect(after.body.error.code).toBe("account_deleted");
    expect(after.raw).not.toContain("Update my CV");
  });
});
