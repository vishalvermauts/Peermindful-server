import { afterAll, describe, expect, it } from "vitest";
import { GatewayError, containsAstrologyTerm, type ModelGateway, type ModelRequest, type ModelResponse } from "@peermindful/intelligence";
import { NatureResponse, OutlookResponse, TodayInsight } from "@peermindful/contracts";
import { AstroTimingEngine, clearLayerCache, layerCacheSize } from "../src/index.js";
import { call, makeInternal, makeWorker, timingBody, uid, userIdOf, userWithTiming, type Harness } from "./helpers.js";
import { addGoal, setPriorities, startInsightHarness, UNCOPIED_CARD } from "./insight-helpers.js";

/**
 * A47: nature themes and the season outlook are computed on demand from the birth profile, cached in memory per birth
 * version, and drive the Today period. The model is scripted: copy calls return validated output, card calls the example page.
 */

const NATURE_BODY = "You tend to notice how people feel in a room, and you take that seriously. You tend to weigh those feelings alongside the practical side before you decide.";
const SEASON_BODY = "This stretch may suit small steps and some planning.";
/** One distinct title per stretch: a repeated title is refused (KI-064). */
const SEASON_TITLES = [
  "a calm stretch to build on", "sorting what deserves attention", "trying one fresh angle", "tending the people nearby",
  "slower mornings help", "finishing something left open", "clearing a corner of the desk", "asking better questions",
  "keeping one small promise", "resting before deciding", "writing ideas down early", "making room for play",
  "checking foundations twice", "speaking plainly and kindly",
];
const LABELS = ["Preparing", "Building", "Pausing", "Clearing", "Steady"];
const ESSAY = {
  overview: "You may pick up on how a room feels before anyone speaks, and that attention could shape the way you decide things.",
  work: "In a team you might notice tension early and help others name it calmly.",
  relationships: "People close to you may feel that you are really listening to them, not waiting to talk.",
  lowEnergy: "When you are tired the same attention might feel like noise rather than a useful signal.",
  leanInto: "Use this attention on purpose when a group needs someone to name what is going on.",
  watchFor: "A strong read of a mood is a starting point to check with the person, not a conclusion.",
  questions: ["When did this attention help you most this week?", "Where might a lighter touch serve you better?"],
};

interface Recorded { name: string; user: string }
function scripted(): { gateway: ModelGateway; calls: Recorded[] } {
  const calls: Recorded[] = [];
  const gateway: ModelGateway = {
    async generate<T>(req: ModelRequest<T>): Promise<ModelResponse<T>> {
      calls.push({ name: req.output.name, user: req.user });
      let raw: unknown;
      if (req.output.name === "peermindful_nature_copy") {
        const ids = (JSON.parse(req.user).themes as { id: string }[]).map((t) => t.id);
        raw = { themes: ids.map((id) => ({ id, title: "reads people and moods closely", body: NATURE_BODY })) };
      } else if (req.output.name === "peermindful_season_copy") {
        const keys = (JSON.parse(req.user).seasons as { key: string }[]).map((s) => s.key);
        raw = { seasons: keys.map((key, i) => ({ key, title: SEASON_TITLES[i], body: SEASON_BODY })) };
      } else if (req.output.name === "peermindful_nature_essay") {
        raw = { ...ESSAY, questions: [...ESSAY.questions] };
      } else {
        raw = { ...UNCOPIED_CARD, story: [...UNCOPIED_CARD.story], try: [...UNCOPIED_CARD.try], skip: [...UNCOPIED_CARD.skip], highlight_phrase: "", highlight_source: "" };
      }
      const parsed = req.output.parse(raw);
      if (!parsed.ok) throw new GatewayError("invalid_output", parsed.error);
      return { output: parsed.value, usage: { inputTokens: 100, outputTokens: 200, costMicros: 10 }, modelId: "fake-model", provider: "fake" };
    },
  };
  return { gateway, calls };
}

const open: Harness[] = [];
afterAll(async () => { for (const h of open) await h.close(); });

async function start() {
  const s = scripted();
  const h = await startInsightHarness({}, { modelGateway: s.gateway });
  open.push(h);
  return { h, calls: s.calls };
}

/** A consented, internal user whose birth profile has been calculated (the worker is drained). */
async function readyUser(h: Harness, who: string): Promise<void> {
  await makeInternal(h, who);
  // Run the worker and read the day at the same real instant (queued runs are claimed by the clock they are read with).
  (h as Harness & { clock: { now: Date } }).clock.now = new Date();
  await userWithTiming(h, who);
  await makeWorker(h, new AstroTimingEngine()).drain();
}

describe("personal layers: consent and readiness states (A47)", () => {
  it("nature and outlook say consent_required without personal_timing consent", async () => {
    const { h } = await start();
    const u = uid();
    await makeInternal(h, u);
    const nature = await call(h, u, "GET", "/v1/nature");
    expect(nature.status).toBe(200);
    expect(NatureResponse.parse(nature.body)).toEqual({ state: "consent_required" });
    const outlook = await call(h, u, "GET", "/v1/outlook");
    expect(OutlookResponse.parse(outlook.body)).toEqual({ state: "consent_required" });
  });

  it("reports preparing until the calculation has run, then ready", async () => {
    const { h } = await start();
    const u = uid();
    await makeInternal(h, u);
    await userWithTiming(h, u);
    const before = await call(h, u, "GET", "/v1/nature");
    expect(before.body).toEqual({ state: "timing_unavailable", reason: "preparing" });
    await makeWorker(h, new AstroTimingEngine()).drain();
    const after = await call(h, u, "GET", "/v1/nature");
    expect(NatureResponse.parse(after.body).state).toBe("ready");
  });
});

describe("GET /v1/nature (A47)", () => {
  it("returns six themes with model copy, opaque ids and no engine vocabulary; the copy is cached per birth version", async () => {
    clearLayerCache();
    const { h, calls } = await start();
    const u = uid();
    await readyUser(h, u);
    const r = await call(h, u, "GET", "/v1/nature");
    const body = NatureResponse.parse(r.body);
    if (body.state !== "ready") throw new Error(`expected ready, got ${JSON.stringify(body)}`);
    expect(body.copy).toBe("generated");
    expect(body.themes).toHaveLength(6);
    for (const t of body.themes) {
      expect(t.id).toMatch(/^nt_[0-9a-f]{10}$/);
      expect(t.title).toBe("reads people and moods closely");
      expect(t.body).toContain("You tend to");
      expect(t.feedback).toBeNull();
    }
    expect(calls.filter((c) => c.name === "peermindful_nature_copy")).toHaveLength(1);
    const again = await call(h, u, "GET", "/v1/nature");
    expect(again.body.state).toBe("ready");
    expect(calls.filter((c) => c.name === "peermindful_nature_copy")).toHaveLength(1);
    expect(layerCacheSize()).toBeGreaterThan(0);
  });

  it("stores feedback per theme; an unknown theme id is 404", async () => {
    const { h } = await start();
    const u = uid();
    await readyUser(h, u);
    const body = NatureResponse.parse((await call(h, u, "GET", "/v1/nature")).body);
    if (body.state !== "ready") throw new Error("expected ready");
    const id = body.themes[0]!.id;
    const fb = await call(h, u, "POST", `/v1/nature/${id}/feedback`, { feedback: "fits" });
    expect(fb.status).toBe(200);
    expect(fb.body).toEqual({ id, feedback: "fits" });
    const shown = NatureResponse.parse((await call(h, u, "GET", "/v1/nature")).body);
    if (shown.state !== "ready") throw new Error("expected ready");
    expect(shown.themes[0]?.feedback).toBe("fits");
    const missing = await call(h, u, "POST", "/v1/nature/nt_0000000000/feedback", { feedback: "not_me" });
    expect(missing.status).toBe(404);
  });
});

describe("GET /v1/outlook (A47)", () => {
  it("returns the current season, seasons inside the requested months and a seven-day week from one timeline", async () => {
    const { h } = await start();
    const u = uid();
    await readyUser(h, u);
    const r = await call(h, u, "GET", "/v1/outlook?months=6");
    const body = OutlookResponse.parse(r.body);
    if (body.state !== "ready") throw new Error(`expected ready, got ${JSON.stringify(body)}`);
    expect(body.copy).toBe("generated");
    expect(LABELS).toContain(body.current.label);
    expect(body.week).toHaveLength(7);
    const today = body.week[0]!.date;
    // A current contact season is the first one written; a current quiet one keeps its catalogue title.
    const current = body.seasons[0]!;
    if (current.kind === "contact") expect(body.current.title).toBe(SEASON_TITLES[0]);
    // KI-055: the real start of the current stretch, the same one the list shows, not the day of the request.
    expect({ start: body.current.start, end: body.current.end }).toEqual({ start: current.start, end: current.end });
    expect(body.current.days_left).toBe((Date.parse(body.current.end) - Date.parse(today)) / 86_400_000);
    // KI-064: no two stretches in one timeline share a title.
    expect(new Set(body.seasons.map((s) => s.title)).size).toBe(body.seasons.length);
    expect(body.current.start <= today && today <= body.current.end).toBe(true);
    expect(body.current.days_left).toBeGreaterThanOrEqual(0);
    const limit = new Date(`${today}T00:00:00Z`);
    limit.setUTCMonth(limit.getUTCMonth() + 6);
    expect(body.seasons.every((s) => s.start <= limit.toISOString().slice(0, 10))).toBe(true);
    expect(body.seasons.every((s) => s.kind === "contact" ? s.body.includes("may") || s.body === SEASON_BODY : true)).toBe(true);
    const bad = await call(h, u, "GET", "/v1/outlook?months=13");
    expect(bad.status).toBe(400);
  });

  it("lists the other cycles in play with each stretch, in plain language (KI-068)", async () => {
    const { h } = await start();
    const u = uid();
    await readyUser(h, u);
    const body = OutlookResponse.parse((await call(h, u, "GET", "/v1/outlook?months=12")).body);
    if (body.state !== "ready") throw new Error(`expected ready, got ${JSON.stringify(body)}`);
    expect(Array.isArray(body.current.also)).toBe(true);
    for (const s of [body.current, ...body.seasons]) {
      expect(s.also?.length ?? 0).toBeLessThanOrEqual(5);
      for (const a of s.also ?? []) {
        expect(LABELS).toContain(a.label);
        expect(containsAstrologyTerm(a.title), a.title).toBe(false);
        // Each cycle overlaps the stretch it is listed with.
        expect(a.start <= s.end && a.end >= s.start).toBe(true);
      }
    }
    for (const s of body.seasons) if (s.kind === "quiet") expect(s.also).toEqual([]);
  });

  it("says when the longer cycle behind a stretch began and when it was strongest, only when that is well before the stretch (debate, A61)", async () => {
    const { h } = await start();
    const u = uid();
    await readyUser(h, u);
    const body = OutlookResponse.parse((await call(h, u, "GET", "/v1/outlook?months=12")).body);
    if (body.state !== "ready") throw new Error(`expected ready, got ${JSON.stringify(body)}`);
    for (const s of [body.current, ...body.seasons]) {
      if (s.since === undefined) {
        expect(s.strongest).toBeUndefined();
        continue;
      }
      const lead = (Date.parse(`${s.start}T00:00:00Z`) - Date.parse(`${s.since}T00:00:00Z`)) / 86_400_000;
      expect(lead).toBeGreaterThanOrEqual(30);
      expect([...(s.strongest ?? [])].sort()).toEqual(s.strongest);
    }
    for (const s of body.seasons) if (s.kind === "quiet") expect(s.since).toBeUndefined();
  });
});

describe("stored copy (KI-078)", () => {
  const copyRows = async (h: Harness, who: string) => {
    const id = await userIdOf(h, who);
    return h.db.withSystem((q) => q.query<{ scope: string; item_key: string; valid_until: string | null }>(
      "SELECT scope, item_key, valid_until::text AS valid_until FROM personal_copy WHERE user_id = $1 ORDER BY scope, item_key", [id],
    ));
  };
  const count = (calls: Recorded[], name: string) => calls.filter((c) => c.name === name).length;

  it("keeps each period's title, the theme wording and an essay the same after a restart, without asking the model again", async () => {
    clearLayerCache();
    const { h, calls } = await start();
    const u = uid();
    await readyUser(h, u);
    const outlook1 = OutlookResponse.parse((await call(h, u, "GET", "/v1/outlook?months=12")).body);
    const nature1 = NatureResponse.parse((await call(h, u, "GET", "/v1/nature")).body);
    if (outlook1.state !== "ready" || nature1.state !== "ready") throw new Error("expected ready");
    const themeId = nature1.themes[0]!.id;
    const essay1 = await call(h, u, "GET", `/v1/nature/${themeId}/detail`);
    expect(essay1.body.copy).toBe("generated");
    const before = { season: count(calls, "peermindful_season_copy"), nature: count(calls, "peermindful_nature_copy"), essay: count(calls, "peermindful_nature_essay") };
    expect(before).toEqual({ season: 1, nature: 1, essay: 1 });

    // Keys are opaque, period rows carry their end date, theme and essay rows do not.
    const rows = await copyRows(h, u);
    expect(rows.every((r) => /^(nt|ss)_[0-9a-f]{10,20}$/.test(r.item_key))).toBe(true);
    expect(rows.filter((r) => r.scope === "nature")).toHaveLength(6);
    expect(rows.filter((r) => r.scope === "essay")).toEqual([{ scope: "essay", item_key: themeId, valid_until: null }]);
    expect(rows.filter((r) => r.scope === "season").every((r) => r.valid_until !== null)).toBe(true);

    clearLayerCache(); // a restart, a new day past the cache TTL, or another API instance
    const outlook2 = OutlookResponse.parse((await call(h, u, "GET", "/v1/outlook?months=12")).body);
    const nature2 = NatureResponse.parse((await call(h, u, "GET", "/v1/nature")).body);
    const essay2 = await call(h, u, "GET", `/v1/nature/${themeId}/detail`);
    expect(outlook2).toEqual(outlook1);
    expect(nature2).toEqual(nature1);
    expect(essay2.body).toEqual(essay1.body);
    expect({ season: count(calls, "peermindful_season_copy"), nature: count(calls, "peermindful_nature_copy"), essay: count(calls, "peermindful_nature_essay") }).toEqual(before);
  });

  it("erases the stored copy with the birth data, and on a correction", async () => {
    const { h } = await start();
    const corrected = uid();
    await readyUser(h, corrected);
    await call(h, corrected, "GET", "/v1/nature");
    expect((await copyRows(h, corrected)).length).toBeGreaterThan(0);
    const put = await call(h, corrected, "PUT", "/v1/me/timing-profile", timingBody({ birth_date: "1985-01-02", base_version: 1 }));
    expect(put.status).toBe(200);
    expect(await copyRows(h, corrected)).toEqual([]);

    const erased = uid();
    await readyUser(h, erased);
    await call(h, erased, "GET", "/v1/outlook?months=12");
    expect((await copyRows(h, erased)).length).toBeGreaterThan(0);
    expect((await call(h, erased, "DELETE", "/v1/me/timing-profile")).status).toBe(204);
    expect(await copyRows(h, erased)).toEqual([]);
  });

  it("purges the copy of a period once it has ended", async () => {
    const { h } = await start();
    const u = uid();
    await readyUser(h, u);
    await call(h, u, "GET", "/v1/outlook?months=12");
    await call(h, u, "GET", "/v1/nature");
    const seasons = (await copyRows(h, u)).filter((r) => r.scope === "season").length;
    expect(seasons).toBeGreaterThan(0);
    const id = await userIdOf(h, u);
    await h.db.withSystem((q) => q.query("UPDATE personal_copy SET valid_until = '2000-01-01' WHERE scope = 'season' AND user_id = $1", [id]));
    const m = await makeWorker(h, new AstroTimingEngine()).maintain();
    expect(m.purgedCopy).toBeGreaterThanOrEqual(seasons);
    const left = await copyRows(h, u);
    expect(left.filter((r) => r.scope === "season")).toEqual([]);
    expect(left.filter((r) => r.scope === "nature")).toHaveLength(6);
  });
});

describe("cache eviction (A47)", () => {
  it("deleting birth data evicts the user's layers; the next read reports no birth profile", async () => {
    clearLayerCache();
    const { h } = await start();
    const u = uid();
    await readyUser(h, u);
    await call(h, u, "GET", "/v1/nature");
    expect(layerCacheSize()).toBeGreaterThan(0);
    const del = await call(h, u, "DELETE", "/v1/me/timing-profile");
    expect(del.status).toBe(204);
    expect(layerCacheSize()).toBe(0);
    expect((await call(h, u, "GET", "/v1/nature")).body).toEqual({ state: "timing_unavailable", reason: "no_birth_profile" });
  });

  it("revoking personal_timing evicts the layers and reports consent_required", async () => {
    clearLayerCache();
    const { h } = await start();
    const u = uid();
    await readyUser(h, u);
    await call(h, u, "GET", "/v1/outlook");
    expect(layerCacheSize()).toBeGreaterThan(0);
    const rev = await call(h, u, "DELETE", "/v1/consents/personal_timing");
    expect(rev.status).toBe(200);
    expect(layerCacheSize()).toBe(0);
    expect((await call(h, u, "GET", "/v1/outlook")).body).toEqual({ state: "consent_required" });
  });
});

describe("Today uses the current season and the nature profile (A47)", () => {
  it("takes the period from the current season and cites the nature profile", async () => {
    const { h, calls } = await start();
    const u = uid();
    await readyUser(h, u);
    await setPriorities(h, u, ["career"]);
    await addGoal(h, u, "Finish the portfolio draft");
    const outlook = OutlookResponse.parse((await call(h, u, "GET", "/v1/outlook")).body);
    if (outlook.state !== "ready") throw new Error("expected ready outlook");
    const today = TodayInsight.parse((await call(h, u, "GET", "/v1/insights/today")).body);
    if (today.state !== "ready") throw new Error(`expected ready today, got ${today.state}`);
    const card = today.insight.today_card;
    expect(card?.kind).toBe("full");
    expect(card?.timing_period).toEqual({ label: outlook.current.label, until: outlook.current.end });
    const nature = today.insight.evidence.find((e) => e.kind === "nature");
    expect(nature).toMatchObject({ id: null, source: "Your nature profile" });
    const cardCall = calls.find((c) => c.name === "peermindful_today_card");
    expect(cardCall?.user).toContain("nature_profile");
    expect(cardCall?.user).toContain("day_brief");
    expect(cardCall?.user).toContain("\"season\"");
    // "Based on" cites only the tendencies the page was written with (KI-081, A65).
    const context = JSON.parse(/<context>([\s\S]*?)<\/context>/.exec(cardCall!.user)![1]!) as { nature_profile: { notes: string }[] };
    // The model is sent loose notes, not the sentences (A65); every note comes from a cited tendency.
    for (const note of context.nature_profile.flatMap((n) => n.notes.split(", "))) expect(nature?.text.toLowerCase()).toContain(note);
  });
});
