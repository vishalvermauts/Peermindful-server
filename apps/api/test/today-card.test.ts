import { afterAll, describe, expect, it } from "vitest";
import { GatewayError, countWords, type ModelGateway, type ModelRequest, type ModelResponse } from "@peermindful/intelligence";
import { Insight, LEGACY_PERSONAL_TIMING_DISCLOSURE_VERSIONS, PERSONAL_TIMING_DISCLOSURE_VERSION, TodayInsight } from "@peermindful/contracts";
import { deriveWeek, pickOneThing, type OpenStep } from "../src/domain/today-week.js";
import { call, consentBody, timingBody, uid, userIdOf, userWithTiming, makeInternal, type Harness } from "./helpers.js";
import { addGoal, CAREER_PREP, seedTimingContext, setPriorities, startInsightHarness, TODAY } from "./insight-helpers.js";

const PHRASE = "Update my CV";
const GOAL = "Update my CV and send two applications";

// A page of the asked length whose first sentence is short (A65): anything less earns one rewrite, so a second call.
function pad(lead: string, n: number, tail = "", step = 1): string {
  const need = n - countWords(lead) - (n > 100 ? 1 : 0);
  const filler = Array.from({ length: need }, (_, i) => ["slowly", "plainly", "again", "today", "gently", "calmly", "simply", "clearly", "quietly", "softly", "partly"][(i * step) % 11]).join(" ");
  return `${lead}${n > 100 ? ". It" : ""} ${filler}${tail}`;
}
const goodCard = (key: string, over: Record<string, unknown> = {}) => ({
  area: "work", headline: "Your first application may be closer than it feels",
  teaser: pad(`Your goal to ${PHRASE} may start with one small draft`, 30, "."),
  highlight_phrase: PHRASE, highlight_source: key,
  story: [
    pad("You said you want to update the CV", 110, ".", 2), pad("Drafting early could help the applications along", 110, ".", 3),
    pad("Mornings may be where your best work begins", 110, ".", 4), pad("What would you send tomorrow if the draft were done", 110, "?", 5).replace(/\.?$/, "").replace(/\?*$/, "?"),
  ],
  try: ["Draft the ask", "Lunch outside", "One honest no"], skip: ["Polishing slides", "Late email", "Waiting for permission"],
  area_lines: { work: "Send one application before lunch.", people: "Tell one colleague your aim.", home: "Clear the desk first.", energy: "Keep the hardest task for the morning." },
  ...over,
});

/** Scripted model: no network. Each reply is a function of the evidence key the request offers. */
function scripted(replies: Array<(key: string) => unknown>): { gateway: ModelGateway; calls: ModelRequest<unknown>[] } {
  const calls: ModelRequest<unknown>[] = [];
  const gateway: ModelGateway = {
    async generate<T>(req: ModelRequest<T>): Promise<ModelResponse<T>> {
      calls.push(req as ModelRequest<unknown>);
      const next = replies[calls.length - 1];
      if (next === undefined) throw new GatewayError("unavailable", "no more scripted replies");
      const key = (req.output.jsonSchema as any).properties.highlight_source.enum[0] as string;
      const parsed = req.output.parse(next(key));
      if (!parsed.ok) throw new GatewayError("invalid_output", parsed.error);
      return { output: parsed.value, usage: { inputTokens: 300, outputTokens: 400, costMicros: 900 }, modelId: "fake-model", provider: "fake" };
    },
  };
  return { gateway, calls };
}

const open: Harness[] = [];
afterAll(async () => { for (const h of open) await h.close(); });
async function start(replies?: Array<(key: string) => unknown>) {
  const s = replies ? scripted(replies) : undefined;
  const h = await startInsightHarness({}, s ? { modelGateway: s.gateway } : {});
  open.push(h);
  return { h, calls: s?.calls ?? [] };
}
const today = (h: Harness, who: string) => call(h, who, "GET", "/v1/insights/today");

describe("today card on the daily insight", () => {
  it("without a model the insight is served from the template with a null card (back-compatible), week and one_thing", async () => {
    const { h } = await start();
    const u = uid();
    await setPriorities(h, u, ["career"]);
    const goalId = await addGoal(h, u, GOAL);
    const body = TodayInsight.parse((await today(h, u)).body);
    if (body.state !== "ready") throw new Error("expected ready");
    expect(body.insight.today_card).toBeNull();
    expect(body.insight.content).toContain(GOAL);
    expect(body.week).toHaveLength(7);
    expect(body.week?.[0]).toEqual({ date: TODAY, focus: null });
    expect(body.one_thing).toBeNull();
    // An older payload with no today_card still parses.
    const { today_card: _drop, ...old } = body.insight;
    expect(Insight.safeParse(old).success).toBe(true);
    expect(goalId).toBeTruthy();
  });

  it("stores a validated card from one model call, derives content from the teaser and records usage", async () => {
    const { h, calls } = await start([(k) => goodCard(k)]);
    const u = uid();
    await setPriorities(h, u, ["career"]);
    await addGoal(h, u, GOAL);
    const r = await today(h, u);
    const body = TodayInsight.parse(r.body);
    if (body.state !== "ready") throw new Error("expected ready");
    expect(calls).toHaveLength(1);
    const card = body.insight.today_card!;
    if (card.kind !== "full") throw new Error("expected a full card");
    expect(card.story).toHaveLength(4);
    expect(card.highlight_phrase).toBe(PHRASE);
    expect(card.teaser).toContain(PHRASE);
    expect(card.timing_period).toBeNull();
    expect(body.insight.content).toBe(card.teaser);
    expect(body.insight.why.length).toBeGreaterThan(0);
    expect(body.insight.evidence_ids.length).toBeGreaterThan(0);
    // served again from storage: no second call
    const again = TodayInsight.parse((await today(h, u)).body);
    expect(again.state === "ready" && again.insight.today_card).toEqual(card);
    expect(calls).toHaveLength(1);
    const id = await userIdOf(h, u);
    const usage = await h.db.withSystem((q) => q.query<Record<string, any>>("SELECT event_type, units FROM usage_events WHERE user_id=$1", [id]));
    expect(usage).toEqual([{ event_type: "agent.daily_insight", units: "700" }]);
    const detail = await call(h, u, "GET", `/v1/insights/${body.insight.id}`);
    expect(Insight.parse(detail.body).today_card).toEqual(card);
  });

  it("repairs once, then falls back to the catalogue card (never invented content)", async () => {
    const bad = (k: string) => goodCard(k, { area_lines: { work: "Send one application.", people: "Tell one colleague.", home: "Clear the desk.", energy: "Mercury asks for a slow start." } });
    const repaired = await start([bad, (k) => goodCard(k)]);
    const u1 = uid();
    await setPriorities(repaired.h, u1, ["career"]);
    await addGoal(repaired.h, u1, GOAL);
    const r1 = TodayInsight.parse((await today(repaired.h, u1)).body);
    expect(repaired.calls).toHaveLength(2);
    expect(repaired.calls[1]?.system).toContain("astrology_term");
    expect(r1.state === "ready" && r1.insight.today_card).not.toBeNull();

    const failing = await start([bad, bad, (k) => goodCard(k)]);
    const u2 = uid();
    await setPriorities(failing.h, u2, ["career"]);
    await addGoal(failing.h, u2, GOAL);
    const r2 = TodayInsight.parse((await today(failing.h, u2)).body);
    expect(failing.calls).toHaveLength(2);
    if (r2.state !== "ready") throw new Error("expected ready");
    expect(r2.insight.today_card).toMatchObject({ kind: "full", highlight_phrase: "" });
    expect(r2.insight.content).toBe(r2.insight.today_card?.teaser);
    expect(failing.h.logs.join("")).toContain("today card rejected by validator");
    expect(failing.h.logs.join("")).not.toContain("Mercury");
  });

  it("serves the catalogue card when the gateway fails", async () => {
    const { h } = await start([() => { throw new GatewayError("timeout", "slow"); }]);
    const u = uid();
    await setPriorities(h, u, ["career"]);
    await addGoal(h, u, GOAL);
    const r = TodayInsight.parse((await today(h, u)).body);
    expect(r.state === "ready" && r.insight.today_card).toMatchObject({ kind: "full", highlight_phrase: "" });
    const id = await userIdOf(h, u);
    const row = (await h.db.withSystem((q) => q.query<Record<string, any>>("SELECT generation_version, provenance FROM insights WHERE user_id=$1", [id])))[0]!;
    expect(row.generation_version).toContain("today-catalogue-1");
    expect(row.provenance.card_prompt_version).toBe("today-catalogue-1");
  });

  it("an authored card claims only the check-in and goal it shows (why this)", async () => {
    const { h } = await start([() => { throw new GatewayError("timeout", "slow"); }]);
    const u = uid();
    await setPriorities(h, u, ["career"]);
    // A goal too long to quote in full is left off the page, and then nothing claims it.
    const long = "Update my CV and then send it to every single person I have ever worked alongside before the year is over";
    await addGoal(h, u, long);
    const r = TodayInsight.parse((await today(h, u)).body);
    if (r.state !== "ready") throw new Error("expected ready");
    expect(JSON.stringify(r.insight.today_card)).not.toContain(long);
    expect(r.insight.why).not.toContain("goal");
    expect(r.insight.evidence.map((e) => e.source)).not.toContain("Your goal");
  });

  it("logs the codes of a refused draft even when the retry is served, never its text", async () => {
    const short = (k: string) => goodCard(k, { headline: "Too short" });
    const { h } = await start([short, (k) => goodCard(k)]);
    const u = uid();
    await setPriorities(h, u, ["career"]);
    await addGoal(h, u, GOAL);
    await today(h, u);
    const logs = h.logs.join("");
    expect(logs).toContain("headline_length");
    expect(logs).toContain('"served":"model"');
    expect(logs).not.toContain("Too short");
  });

  it("a catalogue card cites only the priorities it was built from, and refresh asks the model again (KI-070)", async () => {
    // The first open's call fails; later calls answer with a good card.
    const fail = () => { throw new GatewayError("timeout", "slow"); };
    const { h, calls } = await start([fail, (k) => goodCard(k), (k) => goodCard(k), (k) => goodCard(k)]);
    const u = uid();
    await setPriorities(h, u, ["career"]);
    await addGoal(h, u, GOAL);
    const first = TodayInsight.parse((await today(h, u)).body);
    if (first.state !== "ready") throw new Error("expected ready");
    expect(first.insight.today_card).toMatchObject({ kind: "full", highlight_phrase: "" });
    // The authored card quotes the goal, so "why" claims it and it is listed as a source.
    expect(first.insight.today_card?.kind === "full" && first.insight.today_card.story[1]).toContain(`\u201C${GOAL}\u201D`);
    expect(first.insight.why).toContain(GOAL);
    expect(first.insight.evidence.every((e) => e.kind === "timing" || e.source === "Your priorities" || e.source === "Your goal")).toBe(true);
    expect(first.insight.evidence.map((e) => e.source)).toContain("Your priorities");
    const callsAfterFirst = calls.length;

    // A plain re-open keeps the stored card and makes no call.
    await today(h, u);
    expect(calls).toHaveLength(callsAfterFirst);

    // Refresh with the same inputs tries the model again and replaces the catalogue card with the model's.
    const refreshed = TodayInsight.parse((await call(h, u, "GET", "/v1/insights/today?refresh=true")).body);
    expect(calls.length).toBeGreaterThan(callsAfterFirst);
    if (refreshed.state !== "ready") throw new Error("expected ready");
    expect(refreshed.insight.today_card).toMatchObject({ kind: "full", highlight_phrase: PHRASE });
    const id = await userIdOf(h, u);
    const rows = await h.db.withSystem((q) => q.query<{ generation_version: string; replaced_at: Date | null }>("SELECT generation_version, replaced_at FROM insights WHERE user_id=$1 ORDER BY created_at", [id]));
    expect(rows.filter((r) => r.replaced_at === null).map((r) => r.generation_version.split("+")[0])).toEqual(["today-card-12"]);
  });

  it("computes timing_period deterministically from the per-day timing output and links the card to the timing context", async () => {
    const { h, calls } = await start([(k) => goodCard(k, { teaser: pad(`Your goal to ${PHRASE} may be a good day to start`, 30, ".") })]);
    const u = uid();
    await makeInternal(h, u);
    await userWithTiming(h, u);
    await setPriorities(h, u, ["career"]);
    await addGoal(h, u, GOAL);
    const ctx = await seedTimingContext(h, u, [CAREER_PREP], "2026-12-18");
    await seedTimingContext(h, u, [CAREER_PREP], "2026-12-19");
    await seedTimingContext(h, u, [{ ...CAREER_PREP, id: "career.rest", guidanceKind: "rest", allowedGuidanceKinds: ["rest"] }], "2026-12-20");
    const body = TodayInsight.parse((await today(h, u)).body);
    if (body.state !== "ready") throw new Error("expected ready");
    expect(calls).toHaveLength(1);
    // A47: the period is the season that contains today, computed from the birth profile (the seeded day themes add flavour only).
    const period = body.insight.today_card?.timing_period;
    expect(period).not.toBeNull();
    expect(["Preparing", "Building", "Pausing", "Clearing", "Steady"]).toContain(period?.label);
    expect(String(period?.until) >= "2026-12-19").toBe(true);
    const view = body.insight.evidence.find((e) => e.kind === "timing");
    expect(view).toMatchObject({ id: null, source: "Your birth details" });
    const longDay = new Date(`${period?.until}T00:00:00Z`).toLocaleDateString("en-AU", { day: "numeric", month: "long", timeZone: "UTC" });
    expect(view?.text).toContain(`Your current period is ${period?.label}, until ${longDay}.`);
    const id = await userIdOf(h, u);
    const row = (await h.db.withSystem((q) => q.query<Record<string, any>>("SELECT timing_context_id FROM insights WHERE user_id=$1", [id])))[0]!;
    expect(row.timing_context_id).toBe(ctx.contextId);
  });

  it("timing_period always carries the season end when the personal layers are ready", async () => {
    const { h } = await start([(k) => goodCard(k)]);
    const u = uid();
    await makeInternal(h, u);
    await userWithTiming(h, u);
    await setPriorities(h, u, ["career"]);
    await addGoal(h, u, GOAL);
    await seedTimingContext(h, u, [CAREER_PREP], "2026-12-18");
    const body = TodayInsight.parse((await today(h, u)).body);
    expect(body.state === "ready" && body.insight.today_card?.timing_period).not.toBeNull();
  });
});

describe("week strip and one_thing", () => {
  const step = (id: string, title: string, at: string | null, goal = "Goal A"): OpenStep => ({ id, title, goal_id: `g-${goal}`, goal_title: goal, scheduled_at: at === null ? null : new Date(at) });

  it("places each open step on its user-local date, across timezones", () => {
    const steps = [step("1", "Draft the ask", "2026-12-18T22:30:00Z"), step("2", "Call Sam", "2026-12-20T03:00:00Z"), step("3", "Second same day", "2026-12-20T05:00:00Z"), step("4", "Overdue", "2026-12-10T00:00:00Z"), step("5", "Unscheduled", null)];
    const dates = (tz: string, today: string) => deriveWeek(steps, tz, today).map((d) => d.focus);
    // UTC: 18 Dec 22:30 is the 18th; 20 Dec 03:00 is the 20th
    expect(dates("UTC", "2026-12-18")).toEqual(["Draft the ask", null, "Call Sam", null, null, null, null]);
    // Auckland (UTC+13): 18 Dec 22:30Z is 19 Dec 11:30; 20 Dec 03:00Z is 20 Dec 16:00
    expect(dates("Pacific/Auckland", "2026-12-19")).toEqual(["Draft the ask", "Call Sam", null, null, null, null, null]);
    // Los Angeles (UTC-8): 18 Dec 22:30Z is 18 Dec 14:30; 20 Dec 03:00Z is 19 Dec 19:00
    expect(dates("America/Los_Angeles", "2026-12-18")).toEqual(["Draft the ask", "Call Sam", null, null, null, null, null]);
    expect(deriveWeek(steps, "UTC", "2026-12-30").map((d) => d.date)).toEqual(["2026-12-30", "2026-12-31", "2027-01-01", "2027-01-02", "2027-01-03", "2027-01-04", "2027-01-05"]);
  });

  it("picks the soonest scheduled open step as one_thing, else the first unscheduled, else null", () => {
    expect(pickOneThing([step("1", "Soon", "2026-12-18T10:00:00Z", "A"), step("2", "None", null)])).toEqual({ id: "1", title: "Soon", goal_id: "g-A", goal_title: "A" });
    expect(pickOneThing([step("2", "None", null, "B")])?.title).toBe("None");
    expect(pickOneThing([])).toBeNull();
  });

  it("returns the user's own steps on /today in the profile timezone, ignoring done steps and other goals' status", async () => {
    const { h } = await start();
    const u = uid();
    await setPriorities(h, u, ["career"], "Pacific/Auckland"); // UTC+13: local today is 2026-12-18 at 15:00
    const goal = await addGoal(h, u, GOAL);
    const paused = await addGoal(h, u, "Read more");
    const mk = async (g: string, title: string, at?: string) => (await call(h, u, "POST", `/v1/goals/${g}/steps`, { title, ...(at ? { scheduled_at: at } : {}) })).body;
    await mk(goal, "Draft the ask", "2026-12-19T12:00:00Z"); // 20 Dec 01:00 NZ
    const done = await mk(goal, "Already done", "2026-12-18T20:00:00Z");
    await call(h, u, "PATCH", `/v1/goals/${goal}/steps/${done.id}`, { version: done.version, status: "done" });
    await mk(paused, "Read a chapter");
    await call(h, u, "PATCH", `/v1/goals/${paused}`, { version: 1, status: "paused" });
    const body = TodayInsight.parse((await today(h, u)).body);
    if (body.state !== "ready") throw new Error("expected ready");
    expect(body.week?.map((d) => d.focus)).toEqual([null, null, "Draft the ask", null, null, null, null]);
    expect(body.one_thing).toMatchObject({ title: "Draft the ask", goal_id: goal, goal_title: GOAL });
  });
});

describe("canonical personal-timing disclosure version", () => {
  it("is the documented value and the legacy list is exactly the two client drafts", () => {
    expect(PERSONAL_TIMING_DISCLOSURE_VERSION).toBe("draft-0.2-pending-dec042");
    expect([...LEGACY_PERSONAL_TIMING_DISCLOSURE_VERSIONS]).toEqual(["draft-0.2", "v1-pending-dec042"]);
  });

  it("accepts only the canonical version for new grants and for the profile save", async () => {
    const { h } = await start();
    const u = uid();
    for (const version of ["draft-0.2", "v1-pending-dec042", "1"]) {
      const bad = await call(h, u, "POST", "/v1/consents", { ...consentBody("personal_timing"), version });
      expect(bad.status).toBe(400);
      expect(bad.body.error).toMatchObject({ code: "validation_failed" });
    }
    expect((await call(h, u, "POST", "/v1/consents", consentBody("personal_timing"))).status).toBe(201);
    const wrong = await call(h, u, "PUT", "/v1/me/timing-profile", timingBody({ disclosure_version: "draft-0.2" }));
    expect(wrong.status).toBe(403);
    expect(wrong.body.error).toMatchObject({ code: "consent_required", details: { reason: "disclosure_version_mismatch" } });
    expect((await call(h, u, "PUT", "/v1/me/timing-profile", timingBody())).status).toBe(200);
  });

  it.each([...LEGACY_PERSONAL_TIMING_DISCLOSURE_VERSIONS])("keeps an existing grant made under %s working when the client now sends the canonical version", async (legacy) => {
    const { h } = await start();
    const u = uid();
    await call(h, u, "GET", "/v1/me");
    const id = await userIdOf(h, u);
    await h.db.withSystem(async (q) => {
      await q.query("INSERT INTO consents (user_id, consent_type, version, locale, source, granted) VALUES ($1,'personal_timing',$2,'en-AU','settings',true)", [id, legacy]);
      await q.query("INSERT INTO timing_consents (user_id, text_version, locale) VALUES ($1,$2,'en-AU')", [id, legacy]);
    });
    expect((await call(h, u, "PUT", "/v1/me/timing-profile", timingBody())).status).toBe(200);
    expect((await call(h, u, "PUT", "/v1/me/timing-profile", timingBody({ base_version: 1, disclosure_version: legacy }))).status).toBe(403);
  });
});
