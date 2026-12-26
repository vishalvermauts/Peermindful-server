import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { GatewayError, type ModelGateway, type ModelRequest, type ModelResponse } from "@peermindful/intelligence";
import { TimeMachineAnswerResult, TimeMachineDay, TodayInsight } from "@peermindful/contracts";
import { AstroTimingEngine, clearLayerCache } from "../src/index.js";
import { TIME_MACHINE_DAILY_CAP } from "../src/domain/time-machine.js";
import { call, consentBody, makeInternal, makeWorker, timingBody, uid, userIdOf, userWithTiming, type Harness } from "./helpers.js";
import { setPriorities, startInsightHarness, UNCOPIED_CARD } from "./insight-helpers.js";

/** The time machine: stored pages against readings written now, the date range, the inputs rule, cache, cap and answers. */

const ENGINE = new AstroTimingEngine();
await ENGINE.ready();

const DAY = 86_400_000;
const open: Harness[] = [];
afterAll(async () => { for (const h of open) await h.close(); });

/** `during.run` is called while the model is writing, as a second request from the member would arrive. */
async function start(headline?: string, during: { run?: () => Promise<unknown> } = {}) {
  clearLayerCache();
  const prompts: string[] = [];
  const systems: string[] = [];
  const gateway: ModelGateway = {
    async generate<T>(req: ModelRequest<T>): Promise<ModelResponse<T>> {
      await during.run?.();
      prompts.push(req.user);
      systems.push(req.system);
      // The page takes the area the day asks for, as a model reading the brief would.
      const area = /"day_brief":\{.*?"area":"(\w+)"/.exec(req.user)?.[1] ?? UNCOPIED_CARD.area;
      // And quotes the person's goal, when there is one, where the example quotes its own.
      const quoted = /"key":"(E\d+)"[^{}]*"goal":"[^"]*?(allotment fence)/.exec(req.user);
      const parsed = req.output.parse({ ...UNCOPIED_CARD, area, story: [...UNCOPIED_CARD.story], try: [...UNCOPIED_CARD.try], skip: [...UNCOPIED_CARD.skip],
        ...(headline === undefined ? {} : { headline }), highlight_phrase: quoted?.[2] ?? "", highlight_source: quoted?.[1] ?? "",
        teaser: quoted ? UNCOPIED_CARD.teaser.replace(/shared (really )?draft/, quoted[2]!) : UNCOPIED_CARD.teaser });
      if (!parsed.ok) throw new GatewayError("invalid_output", parsed.error);
      return { output: parsed.value, usage: { inputTokens: 100, outputTokens: 200, costMicros: 10 }, modelId: "fake-model", provider: "fake" };
    },
  };
  const h = await startInsightHarness({}, { modelGateway: gateway });
  open.push(h);
  h.clock.now = new Date();
  return { h, prompts, systems };
}

async function readyUser(h: Harness, who: string): Promise<void> {
  await makeInternal(h, who);
  await userWithTiming(h, who);
  await makeWorker(h, ENGINE).drain();
}

const day = (h: Harness & { clock: { now: Date } }, offset: number): string => new Date(h.clock.now.getTime() + offset * DAY).toISOString().slice(0, 10);

async function get(h: Harness, who: string, date: string) {
  const r = await call(h, who, "GET", `/v1/time-machine/${date}`);
  expect(r.status, r.raw).toBe(200);
  return TimeMachineDay.parse(r.body);
}

/** A goal as it would be had it been added `daysAgo` days ago. */
async function goalFrom(h: Harness, userId: string, title: string, daysAgo: number): Promise<string> {
  const id = randomUUID();
  await h.db.withSystem((q) => q.query("INSERT INTO goals (id, user_id, title, created_at, updated_at) VALUES ($1,$2,$3, now() - make_interval(days => $4), now() - make_interval(days => $4))", [id, userId, title, daysAgo]));
  return id;
}

describe("time machine: removed while the model was writing (A67 security review)", () => {
  it.each([
    ["birth details are erased", "DELETE", "/v1/me/timing-profile"],
    ["a check-in it drew on is deleted", "DELETE", "/v1/check-ins"],
  ] as const)("stores nothing when %s", async (_name, method, url) => {
    const during: { run?: () => Promise<unknown> } = {};
    const { h } = await start(undefined, during);
    const u = uid();
    await readyUser(h, u);
    await setPriorities(h, u, ["career"]);
    const userId = await userIdOf(h, u);
    const made = await call(h, u, "POST", "/v1/check-ins", { mood_label: "Steady", note: "Rehearsed the harbour speech." });
    await h.db.withSystem((q) => q.query("UPDATE check_ins SET created_at = now() - interval '22 days' WHERE id=$1", [made.body.id]));
    let removed = 0;
    during.run = async () => { if (removed === 0) removed = (await call(h, u, method, url)).status; };

    const r = await call(h, u, "GET", `/v1/time-machine/${day(h, -20)}`);
    expect(removed).toBe(204);
    expect(r.status, r.raw).toBe(503);
    expect(await h.db.withSystem((q) => q.query("SELECT 1 FROM time_machine_readings WHERE user_id=$1", [userId]))).toHaveLength(0);
    // The model call was made, so its cost is still attributed.
    expect(await h.db.withSystem((q) => q.query("SELECT 1 FROM usage_events WHERE user_id=$1 AND event_type='agent.time_machine'", [userId]))).toHaveLength(1);
  });
});

describe("time machine: reading a day", () => {
  it("lets the writer rewrite a refused draft, and stops at three model calls (rule 18)", async () => {
    const { h, prompts } = await start("Your horoscope looks kind today");
    const u = uid();
    await readyUser(h, u);
    await setPriorities(h, u, ["career"]);

    const read = await get(h, u, day(h, -20));
    expect(read.reading).toMatchObject({ source: "written_now", copy: "catalogue" });
    expect(prompts).toHaveLength(3);
    expect(prompts.filter((p) => p.includes("<previous_answer>"))).toHaveLength(1);
    expect(prompts[1]).toContain("<previous_answer>");
  });

  it("holds late-night suggestions back from today's reading only (KI-123)", async () => {
    const { h } = await start();
    const u = uid();
    await readyUser(h, u);
    await setPriorities(h, u, ["career"]);
    const userId = await userIdOf(h, u);
    await get(h, u, day(h, 0));
    await h.db.withSystem((q) => q.query("UPDATE insights SET today_card = jsonb_set(today_card, '{try}', $2::jsonb) WHERE user_id=$1", [userId, JSON.stringify(["Visit a friend", "Write it down", "Call someone close"])]));
    await h.db.withSystem((q) => q.query("UPDATE user_profiles SET timezone='UTC' WHERE user_id=$1", [userId]));
    const at = (hour: number) => { h.clock.now = new Date(`${new Date().toISOString().slice(0, 10)}T${String(hour).padStart(2, "0")}:10:00Z`); };

    at(12);
    expect((await get(h, u, "today")).reading!.try).toContain("Visit a friend");
    at(23);
    const late = (await get(h, u, "today")).reading!.try;
    expect(late).not.toContain("Visit a friend");
    expect(late).not.toContain("Call someone close");
    const today = await call(h, u, "GET", "/v1/insights/today");
    const card = TodayInsight.parse(today.body);
    expect(card.state === "ready" && card.insight.today_card?.kind === "full" ? card.insight.today_card.try : []).toEqual(late);
  });

  it("writes a past day now, from only what was known before it, and keeps it", async () => {
    const { h, prompts } = await start();
    const u = uid();
    await readyUser(h, u);
    await setPriorities(h, u, ["career"]);
    const userId = await userIdOf(h, u);
    await goalFrom(h, userId, "Finish the allotment fence", 40);
    await goalFrom(h, userId, "Rehearse the harbour speech", 5);
    const date = day(h, -20);

    const first = await get(h, u, date);
    expect(first).toMatchObject({ state: "ready", date, today: day(h, 0), fit: null, answer: null, tally: { checked: 0, matched: 0, partly: 0 } });
    expect(first.reading).toMatchObject({ source: "written_now", written_on: day(h, 0), copy: "generated" });
    expect(first.reading!.paragraphs.length).toBeGreaterThan(3);
    expect(first.stretch!.start <= date && date <= first.stretch!.end).toBe(true);
    expect(first.day_type).not.toBeNull();
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("allotment fence");
    expect(prompts[0]).not.toContain("harbour speech");
    // The priority was chosen after that day.
    expect(prompts[0]).not.toContain("Career");

    const again = await get(h, u, date);
    expect(again.reading).toEqual(first.reading);
    expect(prompts).toHaveLength(1);
  }, 60_000);

  it("drops a kept reading when a record it drew on is deleted", async () => {
    const { h, prompts } = await start();
    const u = uid();
    await readyUser(h, u);
    const goal = await goalFrom(h, await userIdOf(h, u), "Finish the allotment fence", 40);
    await get(h, u, day(h, -3));
    await h.db.withSystem((q) => q.query("DELETE FROM goals WHERE id=$1", [goal]));
    await get(h, u, day(h, -3));
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).not.toContain("allotment");
  }, 60_000);

  it("shows the stored page for a day on which one was shown, with its fit answer", async () => {
    const { h, prompts } = await start();
    const u = uid();
    await readyUser(h, u);
    await setPriorities(h, u, ["career"]);
    const date = day(h, 0);
    const opened = await get(h, u, "today");
    expect(opened.reading!.source).toBe("shown_then");
    const today = TodayInsight.parse((await call(h, u, "GET", "/v1/insights/today")).body);
    if (today.state !== "ready") throw new Error(today.state);
    expect(opened.reading!.headline).toBe(today.insight.today_card!.headline);
    await call(h, u, "POST", `/v1/insights/${today.insight.id}/fit`, { verdict: "partly" });
    const calls = prompts.length;

    h.clock.now = new Date(h.clock.now.getTime() + 2 * DAY);
    const later = await get(h, u, date);
    expect(later.reading).toMatchObject({ source: "shown_then", written_on: date, headline: today.insight.today_card!.headline });
    expect(later.fit?.verdict).toBe("partly");
    expect(prompts).toHaveLength(calls);
  }, 60_000);

  it("reads a future day, and holds the date to the range", async () => {
    const { h } = await start();
    const u = uid();
    await readyUser(h, u);
    const ahead = await get(h, u, day(h, 200));
    expect(ahead.reading!.source).toBe("written_now");
    expect(ahead.answer).toBeNull();
    expect(ahead.earliest > "1990-05-17").toBe(true);
    for (const date of [day(h, 400), "2001-01-01", "2026-02-30", "soon"]) {
      expect((await call(h, u, "GET", `/v1/time-machine/${date}`)).status, date).toBe(400);
    }
    expect((await call(h, u, "GET", `/v1/time-machine/${day(h, -1)}`, undefined, { token: null })).status).toBe(401);
  }, 60_000);

  it("opens no earlier than the birth date", async () => {
    const { h } = await start();
    const u = uid();
    await makeInternal(h, u);
    await userWithTiming(h, u, timingBody({ birth_date: "2000-01-01" }));
    await makeWorker(h, ENGINE).drain();
    const born = `${h.clock.now.getUTCFullYear() - 10}`;
    expect((await get(h, u, "today")).earliest.startsWith(born)).toBe(true);
  }, 60_000);

  it("says consent is needed, and writes nothing", async () => {
    const { h, prompts } = await start();
    const u = uid();
    await makeInternal(h, u);
    await expect(get(h, u, day(h, -2))).resolves.toMatchObject({ state: "consent_required", reading: null, stretch: null });
    expect(prompts).toHaveLength(0);
  });

  it("writes the authored version beyond the day's cap, and writes it properly on a later day", async () => {
    const { h, prompts } = await start();
    const u = uid();
    await readyUser(h, u);
    for (let i = 1; i <= TIME_MACHINE_DAILY_CAP; i += 1) await get(h, u, day(h, -i));
    expect(prompts).toHaveLength(TIME_MACHINE_DAILY_CAP);
    const beyond = day(h, -(TIME_MACHINE_DAILY_CAP + 1));
    const capped = await get(h, u, beyond);
    expect(capped.reading).toMatchObject({ source: "written_now", copy: "catalogue" });
    expect((await get(h, u, beyond)).reading).toEqual(capped.reading);
    expect(prompts).toHaveLength(TIME_MACHINE_DAILY_CAP);

    h.clock.now = new Date(h.clock.now.getTime() + DAY);
    expect((await get(h, u, beyond)).reading).toMatchObject({ copy: "generated" });
    expect(prompts).toHaveLength(TIME_MACHINE_DAILY_CAP + 1);
  }, 120_000);
});

describe("time machine: did it match", () => {
  it("keeps an answer for a past day, counts it apart from Today's answers, and exports and erases it", async () => {
    const { h } = await start();
    const u = uid();
    await readyUser(h, u);
    const past = day(h, -7);
    const answer = (date: string, body: object) => call(h, u, "POST", `/v1/time-machine/${date}/answer`, body);

    expect((await answer(past, { verdict: "yes" })).status).toBe(404); // nothing has been read for that day
    await get(h, u, past);
    await get(h, u, day(h, -8));
    await get(h, u, day(h, 7));
    expect((await answer(day(h, 7), { verdict: "yes" })).status).toBe(400);
    expect((await answer(past, { verdict: "maybe" })).status).toBe(400);

    const first = TimeMachineAnswerResult.parse((await answer(past, { verdict: "no", note: "  quiet-marker  " })).body);
    expect(first.tally).toEqual({ checked: 1, matched: 0, partly: 0 });
    await answer(past, { verdict: "yes", note: "quiet-marker" });
    const second = TimeMachineAnswerResult.parse((await answer(day(h, -8), { verdict: "partly" })).body);
    expect(second.tally).toEqual({ checked: 2, matched: 1, partly: 1 });
    expect(await get(h, u, past)).toMatchObject({ answer: { verdict: "yes", note: "quiet-marker" }, tally: { checked: 2, matched: 1, partly: 1 } });

    const userId = await userIdOf(h, u);
    const fit = await h.db.withSystem((q) => q.query("SELECT 1 FROM insight_fit WHERE user_id=$1", [userId]));
    expect(fit).toHaveLength(0);
    expect(h.logs.join("")).not.toContain("quiet-marker");

    const made = await call(h, u, "POST", "/v1/account/export");
    const got = await call(h, u, "GET", `/v1/account/export/${made.body.id}`);
    const url = got.body.download_url as string;
    const data = JSON.parse(decodeURIComponent(url.slice(url.indexOf(",") + 1)));
    expect(data.time_machine_answers).toContainEqual(expect.objectContaining({ date: past, verdict: "yes", note: "quiet-marker" }));
    expect(data.time_machine_readings).toHaveLength(3);

    expect((await call(h, u, "DELETE", "/v1/me/timing-profile")).status).toBe(204);
    const rows = () => h.db.withSystem((q) => q.query(
      "SELECT 1 FROM time_machine_readings WHERE user_id=$1 UNION ALL SELECT 1 FROM time_machine_answers WHERE user_id=$1", [userId]));
    expect(await rows()).toHaveLength(0);
  }, 60_000);

  it("goes with the account, and no one else can see it", async () => {
    const { h } = await start();
    const a = uid();
    const b = uid();
    await readyUser(h, a);
    await readyUser(h, b);
    const past = day(h, -2);
    await get(h, a, past);
    await call(h, a, "POST", `/v1/time-machine/${past}/answer`, { verdict: "yes" });
    expect((await call(h, b, "POST", `/v1/time-machine/${past}/answer`, { verdict: "no" })).status).toBe(404);
    expect((await get(h, b, past)).tally.checked).toBe(0);
    const userId = await userIdOf(h, a);
    const gone = await call(h, a, "POST", "/v1/account/deletion", { confirm: "DELETE_MY_ACCOUNT" });
    expect(gone.status, gone.raw).toBe(201);
    const left = await h.db.withSystem((q) => q.query(
      "SELECT 1 FROM time_machine_answers WHERE user_id=$1 UNION ALL SELECT 1 FROM time_machine_readings WHERE user_id=$1 UNION ALL SELECT 1 FROM time_machine_usage WHERE user_id=$1", [userId]));
    expect(left).toHaveLength(0);
  }, 60_000);

  it("is not offered to a member without consent", async () => {
    const { h } = await start();
    const u = uid();
    await makeInternal(h, u);
    await call(h, u, "POST", "/v1/consents", consentBody("memory_personalisation"));
    expect((await call(h, u, "POST", `/v1/time-machine/${day(h, -2)}/answer`, { verdict: "yes" })).status).toBe(404);
  });
});

describe("time machine: the wording of another day", () => {
  it("never calls a past or future date today, in the prompt and in what is served", async () => {
    const { h, systems } = await start();
    const u = uid();
    await readyUser(h, u);
    for (const [offset, phrase] of [[-4, "that day"], [4, "this day"]] as const) {
      const got = await get(h, u, day(h, offset));
      const r = got.reading!;
      expect([r.headline, ...r.paragraphs, ...r.try, ...r.skip].join(" ")).not.toMatch(/\b(today|tonight|tomorrow|yesterday|this morning)\b/i);
      expect(systems.at(-1)).toContain(`Call the date "${phrase}"`);
    }
    await h.db.withSystem((q) => q.query("UPDATE time_machine_readings SET reading = jsonb_set(reading, '{headline}', '\"Today may suit a small step\"') WHERE local_date=$1::date", [day(h, -4)]));
    expect((await get(h, u, day(h, -4))).reading!.headline).toBe("That day may suit a small step");
    await h.db.withSystem((q) => q.query("UPDATE time_machine_readings SET reading = jsonb_set(reading, '{headline}', '\"Today may suit a small step\"') WHERE local_date=$1::date", [day(h, 4)]));
    expect((await get(h, u, day(h, 4))).reading!.headline).toBe("This day may suit a small step");
  }, 60_000);
});
