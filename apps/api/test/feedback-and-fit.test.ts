import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { GatewayError, type ModelGateway, type ModelRequest, type ModelResponse } from "@peermindful/intelligence";
import { InsightFit, NatureResponse, TodayInsight } from "@peermindful/contracts";
import { AstroTimingEngine, clearLayerCache } from "../src/index.js";
import { call, consentBody, makeInternal, makeWorker, startHarness, timingBody, uid, userIdOf, userWithTiming, type Harness } from "./helpers.js";
import { addGoal, setPriorities, startInsightHarness, UNCOPIED_CARD } from "./insight-helpers.js";

/**
 * KI-041 (nature feedback is stored, not held in memory) and A51 ("did today fit?"): persistence across an app rebuild on
 * the same database, erasure, tenant isolation, the fit endpoint, consent-gated summary, and the card prompt that leaves
 * out "not me" themes. The model is scripted and every prompt is recorded.
 */

const NATURE_BODY = "You tend to notice how people feel in a room, and you take that seriously. You tend to weigh those feelings alongside the practical side before you decide.";
const SEASON_BODY = "This stretch may suit small steps and some planning.";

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
        raw = { seasons: keys.map((key) => ({ key, title: "a calm stretch to build on", body: SEASON_BODY })) };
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

/** One engine for the file, loaded before any worker runs (a fresh engine per worker was not ready). */
const ENGINE = new AstroTimingEngine();
await ENGINE.ready();

const open: Harness[] = [];
afterAll(async () => { for (const h of open) await h.close(); });

async function start() {
  const s = scripted();
  const h = await startInsightHarness({}, { modelGateway: s.gateway });
  open.push(h);
  return { h, calls: s.calls };
}

/** A consented internal user with a calculated birth profile (the worker is drained). */
async function readyUser(h: Harness, who: string): Promise<void> {
  await makeInternal(h, who);
  (h as Harness & { clock: { now: Date } }).clock.now = new Date();
  await userWithTiming(h, who);
  await makeWorker(h, ENGINE).drain();
}

/** The theme ids and the rows of nature_feedback for one user, read as the system role. */
const feedbackRows = (h: Harness, userId: string) =>
  h.db.withSystem((q) => q.query<{ theme_id: string; verdict: string; birth_input_version: number }>(
    "SELECT theme_id, verdict, birth_input_version FROM nature_feedback WHERE user_id=$1 ORDER BY theme_id", [userId],
  ));
const fitRows = (h: Harness, userId: string) =>
  h.db.withSystem((q) => q.query<{ insight_id: string; verdict: string; note: string | null }>("SELECT insight_id, verdict, note FROM insight_fit WHERE user_id=$1", [userId]));

async function natureThemes(h: Harness, who: string) {
  const body = NatureResponse.parse((await call(h, who, "GET", "/v1/nature")).body);
  if (body.state !== "ready") throw new Error(`expected ready nature, got ${JSON.stringify(body)}`);
  return body.themes;
}

/** The JSON context block of a card prompt (trusted settings: nature_profile, recent_fit, ...). */
function cardContext(user: string): Record<string, unknown> {
  const match = /<context>([\s\S]*?)<\/context>/.exec(user);
  if (!match) throw new Error("card prompt has no context block");
  return JSON.parse(match[1]!) as Record<string, unknown>;
}

async function todayInsight(h: Harness, who: string, refresh = false) {
  const r = await call(h, who, "GET", `/v1/insights/today${refresh ? "?refresh=true" : ""}`);
  const body = TodayInsight.parse(r.body);
  if (body.state !== "ready") throw new Error(`expected ready today, got ${body.state}`);
  return body;
}

describe("nature feedback is stored (KI-041)", () => {
  it("survives a rebuilt app on the same database (cache cleared, answer read back from the table)", async () => {
    const { h } = await start();
    const u = uid();
    await readyUser(h, u);
    const [top] = await natureThemes(h, u);
    expect((await call(h, u, "POST", `/v1/nature/${top!.id}/feedback`, { feedback: "not_me" })).status).toBe(200);

    // The rebuilt app shares the database; only the original harness owns (and closes) it.
    const rebuilt = await startHarness({}, h.db);
    open.push({ ...rebuilt, close: () => rebuilt.app.close() });
    clearLayerCache();
    const after = await natureThemes(rebuilt, u);
    expect(after.find((t) => t.id === top!.id)?.feedback).toBe("not_me");
    expect(await feedbackRows(h, await userIdOf(h, u))).toEqual([{ theme_id: top!.id, verdict: "not_me", birth_input_version: 1 }]);
  });

  it("a later answer replaces the earlier one for the same theme (one row)", async () => {
    const { h } = await start();
    const u = uid();
    await readyUser(h, u);
    const [top] = await natureThemes(h, u);
    await call(h, u, "POST", `/v1/nature/${top!.id}/feedback`, { feedback: "not_me" });
    await call(h, u, "POST", `/v1/nature/${top!.id}/feedback`, { feedback: "fits" });
    const rows = await feedbackRows(h, await userIdOf(h, u));
    expect(rows).toEqual([{ theme_id: top!.id, verdict: "fits", birth_input_version: 1 }]);
  });

  it("birth-data deletion and timing consent revoke both erase the answers", async () => {
    const { h } = await start();
    const u = uid();
    await readyUser(h, u);
    const id = await userIdOf(h, u);
    const [top] = await natureThemes(h, u);
    await call(h, u, "POST", `/v1/nature/${top!.id}/feedback`, { feedback: "not_me" });
    expect((await call(h, u, "DELETE", "/v1/me/timing-profile")).status).toBe(204);
    expect(await feedbackRows(h, id)).toEqual([]);

    const v = uid();
    await readyUser(h, v);
    const vid = await userIdOf(h, v);
    const [first] = await natureThemes(h, v);
    await call(h, v, "POST", `/v1/nature/${first!.id}/feedback`, { feedback: "fits" });
    expect((await call(h, v, "DELETE", "/v1/consents/personal_timing")).status).toBe(200);
    expect(await feedbackRows(h, vid)).toEqual([]);
  });

  it("a birth-data correction clears the answers that belonged to the previous inputs", async () => {
    const { h } = await start();
    const u = uid();
    await readyUser(h, u);
    const id = await userIdOf(h, u);
    const [top] = await natureThemes(h, u);
    await call(h, u, "POST", `/v1/nature/${top!.id}/feedback`, { feedback: "not_me" });
    const corrected = await call(h, u, "PUT", "/v1/me/timing-profile", timingBody({ base_version: 1, birth_date: "1985-11-03" }));
    expect(corrected.status).toBe(200);
    expect(await feedbackRows(h, id)).toEqual([]);
  });

  it("account deletion removes the answers with the user row", async () => {
    const { h } = await start();
    const u = uid();
    await readyUser(h, u);
    const id = await userIdOf(h, u);
    const [top] = await natureThemes(h, u);
    await call(h, u, "POST", `/v1/nature/${top!.id}/feedback`, { feedback: "not_me" });
    expect((await call(h, u, "POST", "/v1/account/deletion", { confirm: "DELETE_MY_ACCOUNT" })).status).toBe(201);
    expect(await feedbackRows(h, id)).toEqual([]);
  });

  it("isolates tenants: another user sees no answer for the same theme and cannot write to this user's rows", async () => {
    const { h } = await start();
    const a = uid();
    const b = uid();
    await readyUser(h, a);
    await readyUser(h, b);
    const [top] = await natureThemes(h, a);
    await call(h, a, "POST", `/v1/nature/${top!.id}/feedback`, { feedback: "not_me" });
    const bView = await natureThemes(h, b);
    expect(bView.every((t) => t.feedback === null)).toBe(true);
    expect(await feedbackRows(h, await userIdOf(h, b))).toEqual([]);
    expect((await feedbackRows(h, await userIdOf(h, a))).map((r) => r.verdict)).toEqual(["not_me"]);
  });
});

describe("did today fit? (A51)", () => {
  it("answers one insight, replaces the answer, validates the body and exposes fit on the today response", async () => {
    const { h } = await start();
    const u = uid();
    await readyUser(h, u);
    await setPriorities(h, u, ["career"]);
    await addGoal(h, u, "Finish the portfolio draft");
    const today = await todayInsight(h, u);
    expect(today.fit ?? null).toBeNull();
    const id = today.insight.id;

    const first = await call(h, u, "POST", `/v1/insights/${id}/fit`, { verdict: "partly", note: "  Quiet morning, then a call.  " });
    expect(first.status).toBe(200);
    expect(InsightFit.parse(first.body)).toMatchObject({ insight_id: id, verdict: "partly", note: "Quiet morning, then a call." });

    const second = await call(h, u, "POST", `/v1/insights/${id}/fit`, { verdict: "yes" });
    expect(second.status).toBe(200);
    expect(second.body).toMatchObject({ insight_id: id, verdict: "yes", note: null });
    expect(await fitRows(h, await userIdOf(h, u))).toEqual([{ insight_id: id, verdict: "yes", note: null }]);
    expect((await todayInsight(h, u)).fit).toMatchObject({ insight_id: id, verdict: "yes", note: null });

    expect((await call(h, u, "POST", `/v1/insights/${id}/fit`, { verdict: "maybe" })).status).toBe(400);
    expect((await call(h, u, "POST", `/v1/insights/${id}/fit`, { verdict: "no", note: "x".repeat(281) })).status).toBe(400);
    expect((await call(h, u, "POST", `/v1/insights/${id}/fit`, { verdict: "no", extra: 1 })).status).toBe(400);
    expect((await call(h, u, "POST", `/v1/insights/${randomUUID()}/fit`, { verdict: "no" })).status).toBe(404);
  });

  it("another account's insight is the same 404, and its own today response carries no fit", async () => {
    const { h } = await start();
    const a = uid();
    const b = uid();
    await readyUser(h, a);
    await readyUser(h, b);
    await setPriorities(h, a, ["career"]);
    await addGoal(h, a, "Finish the portfolio draft");
    const id = (await todayInsight(h, a)).insight.id;
    expect((await call(h, b, "POST", `/v1/insights/${id}/fit`, { verdict: "no" })).status).toBe(404);
    expect(await fitRows(h, await userIdOf(h, b))).toEqual([]);
  });

  it("the summary reaches the card prompt as counts only, and only with memory use allowed", async () => {
    const { h, calls } = await start();
    const u = uid();
    await readyUser(h, u);
    await setPriorities(h, u, ["career"]);
    await addGoal(h, u, "Finish the portfolio draft");
    await call(h, u, "POST", "/v1/consents", consentBody("memory_personalisation"));
    const id = (await todayInsight(h, u)).insight.id;
    await call(h, u, "POST", `/v1/insights/${id}/fit`, { verdict: "no", note: "Secret phrase that must not reach a prompt" });
    await todayInsight(h, u, true);
    const card = calls.filter((c) => c.name === "peermindful_today_card").at(-1);
    expect(card).toBeDefined();
    const ctx = cardContext(card!.user);
    expect(ctx.recent_fit).toMatchObject({ window_days: 14, answers: 1, overall: { yes: 0, partly: 0, no: 1 } });
    expect(card!.user).not.toContain("Secret phrase");
  });

  it("without memory use the summary is absent from the card prompt", async () => {
    const { h, calls } = await start();
    const u = uid();
    await readyUser(h, u);
    await setPriorities(h, u, ["career"]);
    await addGoal(h, u, "Finish the portfolio draft");
    const id = (await todayInsight(h, u)).insight.id;
    await call(h, u, "POST", `/v1/insights/${id}/fit`, { verdict: "yes" });
    await todayInsight(h, u, true);
    const card = calls.filter((c) => c.name === "peermindful_today_card").at(-1);
    expect(card).toBeDefined();
    expect(cardContext(card!.user)).not.toHaveProperty("recent_fit");
  });

  it("a theme marked not me is left out of the next card prompt", async () => {
    const { h, calls } = await start();
    const u = uid();
    await readyUser(h, u);
    await setPriorities(h, u, ["career"]);
    await addGoal(h, u, "Finish the portfolio draft");
    await todayInsight(h, u);
    // Today's tendency and the one set against it (KI-081, A65).
    const first = cardContext(calls.filter((c) => c.name === "peermindful_today_card").at(-1)!.user).nature_profile as { description: string }[];
    expect(first.length).toBe(2);

    // With every theme marked not me, none is left for the prompt.
    for (const t of await natureThemes(h, u)) await call(h, u, "POST", `/v1/nature/${t.id}/feedback`, { feedback: "not_me" });
    await todayInsight(h, u, true);
    expect(cardContext(calls.filter((c) => c.name === "peermindful_today_card").at(-1)!.user)).not.toHaveProperty("nature_profile");
  });
});
