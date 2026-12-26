import { afterEach, describe, expect, it } from "vitest";
import { GatewayError, reviewWeekday, type ModelGateway, type ModelRequest, type ModelResponse, type WeeklyReviewText } from "@peermindful/intelligence";
import { Page, Review, ReviewAnswers, WeeklyReview, WeeklyReviewState } from "@peermindful/contracts";
import { AstroTimingEngine, clearLayerCache } from "../src/index.js";
import { reviewPeriod, WEEKLY_REVIEW_DAILY_CAP } from "../src/domain/weekly-review.js";
import { recentReviewAnswer } from "../src/domain/review-answers.js";
import type { PushMessage, PushResult, PushSender } from "../src/push/sender.js";
import { WEEKLY_PRIVATE } from "../src/worker/push-scheduler.js";
import { call, consentBody, makeInternal, makeWorker, uid, userIdOf, userWithTiming, type Harness } from "./helpers.js";
import { addGoal, setPriorities, startInsightHarness, type AppExtras } from "./insight-helpers.js";

/** The weekly review: records, the stored page, consent, deletion, the cap, answers and the Sunday push. */

const ENGINE = new AstroTimingEngine();
await ENGINE.ready();

const open: Harness[] = [];
afterEach(async () => { for (const h of open.splice(0)) await h.close(); });

/** Sunday 20 December 2026, 19:00 UTC: the week of Monday 14 has just closed for a UTC member. */
const SUNDAY = new Date("2026-12-20T19:00:00.000Z");
const NOTES = ["The grant budget is still half done.", "Good hour on the grant this morning.", "I keep rewriting the grant summary."];

/** Writes a page from the records it was given, as a model reading them would. */
function writer(requests: ModelRequest<unknown>[] = []): ModelGateway {
  return {
    async generate<T>(req: ModelRequest<T>): Promise<ModelResponse<T>> {
      requests.push(req as ModelRequest<unknown>);
      const data = JSON.parse(/<untrusted_user_data>([\s\S]*)<\/untrusted_user_data>/.exec(req.user)![1]!) as { days: { key: string; weekday: string; logged: boolean; note?: string }[] };
      const logged = data.days.filter((d) => d.logged);
      const [a, b, c] = logged.map((d) => d.weekday) as [string, string, string];
      const noted = data.days.filter((d) => d.note !== undefined).map((d) => d.key);
      const text: WeeklyReviewText = {
        headline: `A week that gathered itself between ${a} and ${c}.`,
        opening: `The week on record runs through ${a}, ${b} and ${c}. Each of those days carries a few words of yours, and read together they show attention returning to the same piece of work rather than scattering across many. The other days are blank here, and a blank is only a gap in the record, not a judgement about how they went. Read slowly, the recorded days have a middle and two edges, and the middle is where something gave a little. That is worth holding on to when the next week starts, because it shows the piece of work can be approached, even if it did not finish.`,
        themes: noted.length >= 2 ? [{ title: "The work that keeps returning", detail: "The grant sat behind more than one of your notes this week, first as a budget that was unfinished and later as a good hour that you found for it.", days: noted.slice(0, 2) }] : [],
        moved: `Between ${a} and ${b} the tone of the record shifted. What was waiting at the start of the week had some time given to it by the middle, which is movement even where nothing was finished or ticked off. The change was small and plain, and it is easier to notice when the two days are read next to each other than on either one alone.`,
        stuck: `By ${c} there was still something open. It may be that the next part is larger than it looks, or that someone else needs to see it before it can settle. Naming that part in a sentence, without trying to finish it, could make the next attempt at it feel less wide than it did this week.`,
        next: "",
      };
      const parsed = req.output.parse(text);
      if (!parsed.ok) throw new GatewayError("invalid_output", parsed.error);
      return { output: parsed.value, usage: { inputTokens: 100, outputTokens: 300 }, modelId: "fake-model", provider: "fake" };
    },
  };
}

async function start(extras: AppExtras = {}, env: Record<string, string> = {}) {
  clearLayerCache();
  const requests: ModelRequest<unknown>[] = [];
  const h = await startInsightHarness(env, { modelGateway: writer(requests), ...extras });
  open.push(h);
  h.clock.now = SUNDAY;
  return { h, requests };
}

async function checkIn(h: Harness, who: string, date: string, note: string | null, mood = "Steady"): Promise<string> {
  const r = await call(h, who, "POST", "/v1/check-ins", { mood_label: mood, ...(note === null ? {} : { note }) });
  expect(r.status, r.raw).toBe(201);
  await h.db.withSystem((q) => q.query("UPDATE check_ins SET created_at=$2::timestamptz WHERE id=$1", [r.body.id, `${date}T09:00:00Z`]));
  return r.body.id as string;
}

/** A member with memory use on (unless said otherwise) and three days logged: 14, 16 and 17 December. */
async function member(h: Harness, who: string, memory = true): Promise<string[]> {
  await setPriorities(h, who, ["career"]);
  if (memory) expect((await call(h, who, "POST", "/v1/consents", consentBody("memory_personalisation"))).status).toBeLessThan(300);
  const ids: string[] = [];
  for (const [i, date] of ["2026-12-14", "2026-12-16", "2026-12-17"].entries()) ids.push(await checkIn(h, who, date, NOTES[i]!));
  return ids;
}

async function weekly(h: Harness, who: string, query = "") {
  const r = await call(h, who, "GET", `/v1/reviews/weekly${query}`);
  expect(r.status, r.raw).toBe(200);
  return WeeklyReviewState.parse(r.body);
}

describe("weekly review: birth details erased while the model was writing (A67 security review)", () => {
  it("keeps neither the days ahead nor prose about them", async () => {
    clearLayerCache();
    const during: { run?: () => Promise<unknown> } = {};
    const inner = writer();
    const gateway: ModelGateway = {
      async generate<T>(req: ModelRequest<T>): Promise<ModelResponse<T>> {
        if (req.output.name === "peermindful_weekly_review") await during.run?.();
        return inner.generate(req);
      },
    };
    const h = await startInsightHarness({}, { modelGateway: gateway });
    open.push(h);
    h.clock.now = SUNDAY;
    const u = uid();
    await makeInternal(h, u);
    await userWithTiming(h, u);
    await makeWorker(h, ENGINE, { horizonDays: 10 }, { DEV_CONSUMER_TIMING_PROFILE: "hybrid_western_vedic_v0" }).drain();
    await member(h, u);
    let removed = 0;
    during.run = async () => { if (removed === 0) removed = (await call(h, u, "DELETE", "/v1/me/timing-profile")).status; };

    const out = await weekly(h, u);
    expect(removed).toBe(204);
    expect(out.review).toMatchObject({ source: "catalogue", ahead: [] });
    const userId = await userIdOf(h, u);
    const stored = await h.db.withSystem((q) => q.query<{ content: { ahead: unknown[] } }>("SELECT content FROM weekly_reviews WHERE user_id=$1", [userId]));
    expect(stored[0]!.content.ahead).toEqual([]);
  });
});

describe("weekly review: the week", () => {
  it("closes on Sunday at 17:00 in the member's own time", () => {
    expect(reviewPeriod("UTC", SUNDAY)).toMatchObject({ start: "2026-12-14", end: "2026-12-20", fresh: true });
    expect(reviewPeriod("UTC", new Date("2026-12-20T16:59:00Z"))).toMatchObject({ start: "2026-12-07", end: "2026-12-13", fresh: false });
    expect(reviewPeriod("Australia/Sydney", new Date("2026-12-20T07:00:00Z"))).toMatchObject({ end: "2026-12-20" });
    expect(reviewPeriod("America/New_York", SUNDAY)).toMatchObject({ end: "2026-12-13" });
    expect(reviewPeriod("UTC", new Date("2026-12-23T08:00:00Z"))).toMatchObject({ end: "2026-12-20", fresh: false });
  });

  it("says how far off the first review is with fewer than three days logged", async () => {
    const { h, requests } = await start();
    const u = uid();
    await setPriorities(h, u, ["career"]);
    await checkIn(h, u, "2026-12-14", null);
    await checkIn(h, u, "2026-12-15", null);
    const out = await weekly(h, u);
    expect(out).toMatchObject({ state: "not_enough_data", review: null, progress: { needed: 3, week_start: "2026-12-21", logged_days: 0 } });
    expect(requests).toHaveLength(0);
  });

  it("only looks when asked to, then writes once and keeps it", async () => {
    const { h, requests } = await start();
    const u = uid();
    await member(h, u);
    expect(await weekly(h, u, "?generate=false")).toMatchObject({ state: "available", review: null, fresh: true });
    expect(requests).toHaveLength(0);

    const first = await weekly(h, u);
    expect(first).toMatchObject({ state: "ready", period_start: "2026-12-14", period_end: "2026-12-20" });
    const review = WeeklyReview.parse(first.review);
    expect(review).toMatchObject({ source: "generated", themes_state: "ready", score: { matched: 0, partly: 0, answered: 0 }, answers: null });
    expect(review.days.map((d) => d.logged)).toEqual([true, false, true, true, false, false, false]);
    expect(review.days[0]).toMatchObject({ date: "2026-12-14", mood: "Steady", note: NOTES[0] });
    expect(review.highlights[0]!.evidence_ids).toHaveLength(2);
    expect(review.summary).toContain(reviewWeekday("2026-12-14"));

    expect((await weekly(h, u)).review!.id).toBe(review.id);
    expect((await weekly(h, u, "?generate=false")).state).toBe("ready");
    expect(requests).toHaveLength(1);

    const list = Page(Review).parse((await call(h, u, "GET", "/v1/reviews")).body);
    expect(list.items.map((i) => i.id)).toEqual([review.id]);
    expect(Page(Review).parse((await call(h, u, "GET", "/v1/reviews?period=monthly")).body).items).toEqual([]);
    expect(WeeklyReview.parse((await call(h, u, "GET", `/v1/reviews/${review.id}`)).body).summary).toBe(review.summary);
    expect((await call(h, uid(), "GET", `/v1/reviews/${review.id}`)).status).toBe(404);
  });

  it("scores the days answered, from did it fit and the time machine", async () => {
    const { h } = await start();
    const u = uid();
    await member(h, u);
    const userId = await userIdOf(h, u);
    await h.db.withSystem((q) => q.query(
      "INSERT INTO time_machine_answers (user_id, local_date, verdict) VALUES ($1,'2026-12-14','yes'), ($1,'2026-12-16','partly'), ($1,'2026-12-18','no')", [userId]));
    const review = (await weekly(h, u)).review!;
    expect(review.score).toEqual({ matched: 1, partly: 1, answered: 3 });
    expect(review.days[4]).toMatchObject({ date: "2026-12-18", logged: true, verdict: "no" });
  });

  it("writes the authored review without a model, with the days ahead from personal timing", async () => {
    const { h } = await start({ modelGateway: undefined }, { DEV_CONSUMER_TIMING_PROFILE: "hybrid_western_vedic_v0" });
    const u = uid();
    await makeInternal(h, u);
    await userWithTiming(h, u);
    await makeWorker(h, ENGINE, { horizonDays: 10 }, { DEV_CONSUMER_TIMING_PROFILE: "hybrid_western_vedic_v0" }).drain();
    await member(h, u);
    const review = (await weekly(h, u)).review!;
    expect(review.source).toBe("catalogue");
    expect(review.opening).toContain("Nothing was logged on Tuesday");
    expect(review.ahead.map((a) => a.date)[0]).toBe("2026-12-21");
    expect(review.ahead).toHaveLength(7);
    expect(review.next_week).toContain("week ahead");
  });
});

describe("weekly review: consent, deletion and cost", () => {
  it("uses no note without memory use, and drops one already written when it is switched off", async () => {
    const { h, requests } = await start();
    const u = uid();
    await member(h, u, false);
    const off = (await weekly(h, u)).review!;
    expect(off).toMatchObject({ themes_state: "memory_off", themes: [] });
    expect(requests[0]!.user).not.toContain("grant budget");

    await call(h, u, "POST", "/v1/consents", consentBody("memory_personalisation"));
    expect((await weekly(h, u)).review!.themes_state).toBe("ready");
    expect(requests[1]!.user).toContain("grant budget");

    expect((await call(h, u, "DELETE", "/v1/consents/memory_personalisation")).status).toBeLessThan(300);
    expect((await weekly(h, u)).review!.themes_state).toBe("memory_off");
    expect(requests[2]!.user).not.toContain("grant budget");
  });

  it("removes everything written from a check-in when it is deleted", async () => {
    const { h, requests } = await start();
    const u = uid();
    const ids = await member(h, u);
    await checkIn(h, u, "2026-12-18", "Walked home the long way.");
    const before = (await weekly(h, u)).review!;
    expect((await call(h, u, "DELETE", `/v1/check-ins/${ids[0]}`)).status).toBe(204);
    const rows = await h.db.withSystem((q) => q.query<{ content: unknown }>("SELECT content FROM weekly_reviews"));
    expect(rows[0]!.content).toBeNull();
    const after = (await weekly(h, u)).review!;
    expect(after.id).toBe(before.id);
    expect(requests.at(-1)!.user).not.toContain("grant budget");
    expect(after.days[0]).toMatchObject({ logged: false, note: null });
  });

  it("writes no more than the daily cap, however often it is asked", async () => {
    const { h, requests } = await start();
    const u = uid();
    await member(h, u);
    await weekly(h, u);
    for (let i = 0; i < 5; i += 1) expect((await weekly(h, u, "?refresh=true")).state).toBe("ready");
    expect(requests).toHaveLength(WEEKLY_REVIEW_DAILY_CAP);
  });

  it("is in the account export and goes with the account", async () => {
    const { h } = await start();
    const u = uid();
    await member(h, u);
    const review = (await weekly(h, u)).review!;
    await call(h, u, "POST", `/v1/reviews/${review.id}/answers`, { blocked: "No quiet hour." });
    const asked = await call(h, u, "POST", "/v1/account/export", {});
    const doc = decodeURIComponent((await call(h, u, "GET", `/v1/account/export/${asked.body.id}`)).body.download_url);
    expect(doc).toContain("weekly_reviews");
    expect(doc).toContain("No quiet hour.");
    expect((await call(h, u, "POST", "/v1/account/deletion", { confirm: "DELETE_MY_ACCOUNT" })).status).toBe(201);
    for (const table of ["weekly_reviews", "weekly_review_answers", "weekly_review_usage"]) {
      expect((await h.db.withSystem((q) => q.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`)))[0]!.n, table).toBe(0);
    }
  });
});

describe("weekly review: answers", () => {
  it("stores the three answers, replaces them and feeds the following week's pages while memory use is on", async () => {
    const { h } = await start();
    const u = uid();
    await member(h, u);
    const review = (await weekly(h, u)).review!;
    const url = `/v1/reviews/${review.id}/answers`;
    expect((await call(h, u, "POST", url, {})).status).toBe(400);
    expect((await call(h, uid(), "POST", url, { moved: "x" })).status).toBe(404);
    expect((await call(h, u, "POST", url, { moved: "The summary." })).status).toBe(200);
    const saved = ReviewAnswers.parse((await call(h, u, "POST", url, { moved: "The summary.", blocked: "Too little sleep", goal: "changed" })).body);
    expect(saved).toMatchObject({ blocked: "Too little sleep", goal: "changed", goal_note: null });
    expect((await weekly(h, u)).review!.answers).toMatchObject({ moved: "The summary." });

    const userId = await userIdOf(h, u);
    const note = await h.db.withUser(userId, (tx) => recentReviewAnswer(tx, h.clock.now));
    expect(note!.text).toBe("What got in the way: Too little sleep. What moved: The summary. My goal has changed.");
    const later = new Date(h.clock.now.getTime() + 9 * 86_400_000);
    expect(await h.db.withUser(userId, (tx) => recentReviewAnswer(tx, later))).toBeNull();
  });
});

describe("weekly review: written when the week closes", () => {
  const reviews = (requests: ModelRequest<unknown>[]) => requests.filter((r) => r.output.name === "peermindful_weekly_review");
  const on = { WEEKLY_PREGEN_ENABLED: "true", WEEKLY_PREGEN_INTERVAL_MS: "3600000" };

  it("writes it once ahead of the first open, which then calls no model", async () => {
    const { h, requests } = await start({}, on);
    const u = uid();
    await member(h, u);
    h.clock.now = new Date("2026-12-20T16:59:00Z"); // the week has not closed yet
    expect(await h.app.weeklyPregen!.tick()).toMatchObject({ claimed: 0 });
    h.clock.now = SUNDAY;
    expect(await h.app.weeklyPregen!.tick()).toMatchObject({ claimed: 1, written: 1, failed: 0 });
    expect(await h.app.weeklyPregen!.tick()).toMatchObject({ claimed: 0 });
    expect(reviews(requests)).toHaveLength(1);
    expect(await weekly(h, u)).toMatchObject({ state: "ready", review: { source: "generated" } });
    expect(reviews(requests)).toHaveLength(1);
  });

  it("leaves a week with too little on it, and is off unless switched on", async () => {
    const { h, requests } = await start({}, on);
    const u = uid();
    await setPriorities(h, u, ["career"]);
    await checkIn(h, u, "2026-12-14", null);
    expect(await h.app.weeklyPregen!.tick()).toMatchObject({ claimed: 0 });
    expect(reviews(requests)).toHaveLength(0);
    expect((await start()).h.app.weeklyPregen).toBeUndefined();
  });
});

describe("weekly review: Sunday push", () => {
  class Sender implements PushSender {
    sent: PushMessage[] = [];
    delivers(): boolean { return true; }
    async send(messages: PushMessage[]): Promise<PushResult[]> { this.sent.push(...messages); return messages.map(() => ({ status: "ok" })); }
  }
  const registration = (over: object = {}) => ({
    token: "ExponentPushToken[abcdefghijklmnopqrstuv]", token_type: "expo", platform: "android", app_version: "1.0.0", timezone: "UTC",
    morning_enabled: true, morning_time: "08:30", evening_enabled: false, evening_time: "20:00", ...over,
  });

  it.each([[false, false], [true, true]])("sends once, with the line only if asked (%s)", async (line, expectLine) => {
    const sender = new Sender();
    const { h, requests } = await start({ pushSender: sender }, { PUSH_ENABLED: "true", PUSH_INTERVAL_MS: "3600000" });
    const u = uid();
    await member(h, u);
    await call(h, u, "PUT", "/v1/me/push-registrations", registration({ show_line_on_lock_screen: line }));
    await h.app.pushScheduler!.tick();
    await h.app.pushScheduler!.tick();
    const weeklyOnes = sender.sent.filter((m) => m.data.open === "review");
    expect(weeklyOnes).toHaveLength(1);
    expect(weeklyOnes[0]!.body === WEEKLY_PRIVATE).toBe(!expectLine);
    // The review exists before the push goes, whether or not the phone asked for its line.
    expect(requests.filter((r) => r.output.name === "peermindful_weekly_review")).toHaveLength(1);
    expect((await weekly(h, u, "?generate=false")).state).toBe("ready");
  });

  it("sends nothing when the week has too little to review, or before Sunday evening", async () => {
    const sender = new Sender();
    const { h } = await start({ pushSender: sender }, { PUSH_ENABLED: "true", PUSH_INTERVAL_MS: "3600000" });
    const u = uid();
    await setPriorities(h, u, ["career"]);
    await call(h, u, "PUT", "/v1/me/push-registrations", registration());
    await h.app.pushScheduler!.tick();
    h.clock.now = new Date("2026-12-19T18:30:00Z");
    await member(h, u);
    await h.app.pushScheduler!.tick();
    expect(sender.sent.filter((m) => m.data.open === "review")).toHaveLength(0);
  });
});

describe("weekly review: deleted goals and steps (KI-127)", () => {
  async function stored(h: Harness, who: string): Promise<unknown> {
    const userId = await userIdOf(h, who);
    return (await h.db.withSystem((q) => q.query<{ content: unknown }>("SELECT content FROM weekly_reviews WHERE user_id=$1", [userId])))[0]!.content;
  }

  it("empties a stored review written with a deleted goal and writes it again without it", async () => {
    const { h, requests } = await start();
    const u = uid();
    await member(h, u);
    const goal = await addGoal(h, u, "Finish the SYNTHETIC-GOAL application");
    await weekly(h, u);
    expect(requests.at(-1)!.user).toContain("SYNTHETIC-GOAL");
    const goals = await call(h, u, "GET", "/v1/goals");
    expect((await call(h, u, "DELETE", `/v1/goals/${goal}?version=${goals.body.items[0].version}`)).status).toBe(204);
    expect(await stored(h, u)).toBeNull();
    const calls = requests.length;
    expect((await weekly(h, u)).state).toBe("ready");
    expect(requests.length).toBeGreaterThan(calls);
    expect(requests.at(-1)!.user).not.toContain("SYNTHETIC-GOAL");
  });

  it("does the same for a deleted step, and leaves reviews written without it alone", async () => {
    const { h } = await start();
    const u = uid();
    await member(h, u);
    const goal = await addGoal(h, u, "Finish the application");
    const step = await call(h, u, "POST", `/v1/goals/${goal}/steps`, { title: "Draft the SYNTHETIC-STEP" });
    // Created inside the week, so the writer is given it.
    await h.db.withSystem((q) => q.query("UPDATE goal_steps SET created_at='2026-12-15T09:00:00Z' WHERE id=$1", [step.body.id]));
    await weekly(h, u);
    const later = await call(h, u, "POST", `/v1/goals/${goal}/steps`, { title: "Added afterwards" });
    expect((await call(h, u, "DELETE", `/v1/goals/${goal}/steps/${later.body.id}?version=${later.body.version}`)).status).toBe(204);
    expect(await stored(h, u)).not.toBeNull();
    expect((await call(h, u, "DELETE", `/v1/goals/${goal}/steps/${step.body.id}?version=${step.body.version}`)).status).toBe(204);
    expect(await stored(h, u)).toBeNull();
  });
});
