import { afterEach, describe, expect, it } from "vitest";
import { GatewayError, countWords, type ModelGateway, type ModelRequest, type ModelResponse } from "@peermindful/intelligence";
import { TodayInsight } from "@peermindful/contracts";
import { AppError } from "../src/errors.js";
import type { UsageGovernor } from "../src/domain/agent.js";
import { loadConfig } from "../src/config.js";
import { call, testConfig, uid, userIdOf, type Harness } from "./helpers.js";
import { addGoal, internalUserWithTiming, seedTimingContext, startInsightHarness, type AppExtras } from "./insight-helpers.js";

/** The harness clock starts at 02:00 UTC on 2026-12-18; test users are in UTC unless stated. */
const MORNING = new Date("2026-12-18T06:00:00.000Z");
const ON = { TODAY_PREGEN_ENABLED: "true", TODAY_PREGEN_INTERVAL_MS: "3600000" };

// A page of the asked length whose first sentence is short (A65): anything less earns one rewrite, so a second call.
function pad(lead: string, n: number, tail = ".", step = 1): string {
  const need = n - countWords(lead) - (n > 100 ? 1 : 0);
  return `${lead}${n > 100 ? ". It" : ""} ${Array.from({ length: need }, (_, i) => ["slowly", "plainly", "again", "today", "gently", "calmly", "simply", "clearly", "quietly", "softly", "partly"][(i * step) % 11]).join(" ")}${tail}`;
}
// A real model writes new pages each day; the card check refuses a page that opens like the same page on a recent day (KI-109).
const LEADS = ["", "Plainly, ", "Gently, "] as const;
const lead = (n: number, s: string): string => (n % LEADS.length === 0 ? s : `${LEADS[n % LEADS.length]}${s[0]!.toLowerCase()}${s.slice(1)}`);
const goodCard = (key: string, n = 0) => ({
  area: "work", headline: "Your first application may be closer than it feels",
  teaser: pad("Your goal to Update my CV may start with one small draft", 30), highlight_phrase: "Update my CV", highlight_source: key,
  story: [
    pad(lead(n, "You said you want to update the CV"), 110, ".", 2), pad(lead(n, "Drafting early could help the applications along"), 110, ".", 3),
    pad(lead(n, "Mornings may be where your best work begins"), 110, ".", 4), pad(lead(n, "What would you send tomorrow if the draft were done"), 110, "?", 5),
  ],
  try: ["Draft the ask", "Lunch outside", "One honest no"], skip: ["Polishing slides", "Late email", "Waiting for permission"],
  area_lines: { work: "Send one application before lunch.", people: "Tell one colleague your aim.", home: "Clear the desk first.", energy: "Keep the hardest task for the morning." },
});

function fakeModel(): { calls: number; fail: boolean; gateway: ModelGateway } {
  const m = { calls: 0, fail: false, gateway: undefined as unknown as ModelGateway };
  m.gateway = {
    async generate<T>(req: ModelRequest<T>): Promise<ModelResponse<T>> {
      m.calls += 1;
      if (m.fail) throw new GatewayError("timeout", "slow");
      const parsed = req.output.parse(goodCard((req.output.jsonSchema as any).properties.highlight_source.enum[0], m.calls));
      if (!parsed.ok) throw new GatewayError("invalid_output", parsed.error);
      return { output: parsed.value, usage: { inputTokens: 300, outputTokens: 400, costMicros: 900 }, modelId: "fake-model", provider: "fake" };
    },
  };
  return m;
}

const open: Harness[] = [];
afterEach(async () => { for (const h of open.splice(0)) await h.close(); });

/** The job is started on ready; its first run finds no users. */
async function start(env: Record<string, string> = ON, extras: AppExtras = {}) {
  const model = fakeModel();
  const h = await startInsightHarness(env, { modelGateway: model.gateway, ...extras });
  open.push(h);
  return { h, model };
}
async function seeded(h: Harness): Promise<string> {
  const u = uid();
  await internalUserWithTiming(h, u);
  await seedTimingContext(h, u);
  return u;
}
/** A check-in is a sign of use. `created_at` is the database clock, which is later than the frozen test clock. */
async function checkIn(h: Harness, who: string): Promise<void> {
  const r = await call(h, who, "POST", "/v1/check-ins", { energy_label: "high" });
  expect(r.status).toBe(201);
}
const rows = async (h: Harness, who: string) => {
  const id = await userIdOf(h, who);
  return h.db.withSystem((q) => q.query<{ card: boolean; replaced: boolean }>(
    "SELECT today_card IS NOT NULL AS card, replaced_at IS NOT NULL AS replaced FROM insights WHERE user_id=$1 ORDER BY created_at", [id]));
};
const today = async (h: Harness, who: string) => TodayInsight.parse((await call(h, who, "GET", "/v1/insights/today")).body);

describe("today pre-generation (KI-061)", () => {
  it("is off by default and needs a model provider", async () => {
    expect(loadConfig({ AUTH_MODE: "dev", AUTH_DEV_ENABLED: "true" }).todayPregen).toEqual({ enabled: false, localHour: 4, intervalMs: 900000, maxPerRun: 50, concurrency: 2 });
    expect((await start({})).h.app.todayPregen).toBeUndefined();
    const noModel = await startInsightHarness(ON);
    open.push(noModel);
    expect(noModel.app.todayPregen).toBeUndefined();
    expect(() => testConfig({ TODAY_PREGEN_LOCAL_HOUR: "23" })).toThrow(/TODAY_PREGEN_LOCAL_HOUR/);
  });

  it("writes the card once from the local hour, and the first open is served from storage", async () => {
    const { h, model } = await start();
    const u = await seeded(h);
    await checkIn(h, u);
    expect(await h.app.todayPregen!.tick()).toMatchObject({ claimed: 0 }); // 02:00 local: too early
    h.clock.now = MORNING;
    expect(await h.app.todayPregen!.tick()).toMatchObject({ claimed: 1, generated: 1 });
    expect(await h.app.todayPregen!.tick()).toMatchObject({ claimed: 0 });
    const body = await today(h, u);
    expect(body.state === "ready" && body.insight.today_card?.headline).toBe("Your first application may be closer than it feels");
    expect(model.calls).toBe(1);
    const id = await userIdOf(h, u);
    expect(await h.db.withSystem((q) => q.query("SELECT units FROM usage_events WHERE user_id=$1", [id]))).toEqual([{ units: "700" }]);
  });

  it("the first open rewrites a card written ahead when the user's inputs changed since, then keeps it (KI-071)", async () => {
    const { h, model } = await start();
    const u = await seeded(h);
    await checkIn(h, u);
    h.clock.now = MORNING;
    expect(await h.app.todayPregen!.tick()).toMatchObject({ claimed: 1, generated: 1 });
    expect(model.calls).toBe(1);
    // Something new before the first open: the card is written again from it.
    await addGoal(h, u, "Update my CV and send two applications");
    const first = await today(h, u);
    expect(first.state === "ready" && first.insight.today_card).toBeTruthy();
    expect(model.calls).toBe(2);
    expect(await rows(h, u)).toEqual([{ card: true, replaced: true }, { card: true, replaced: false }]);
    // Once opened, it is today's card: a later change does not rewrite it on a plain open.
    await addGoal(h, u, "Walk every morning");
    await today(h, u);
    expect(model.calls).toBe(2);
  });

  it("the first open keeps a card written ahead when nothing changed, or when the new attempt fails (KI-071)", async () => {
    const { h, model } = await start();
    const u = await seeded(h);
    await checkIn(h, u);
    h.clock.now = MORNING;
    await h.app.todayPregen!.tick();
    await today(h, u);
    expect(model.calls).toBe(1);
    expect(await rows(h, u)).toEqual([{ card: true, replaced: false }]);

    const v = await seeded(h);
    await checkIn(h, v);
    await h.app.todayPregen!.tick();
    const callsBefore = model.calls;
    await addGoal(h, v, "Update my CV and send two applications");
    model.fail = true;
    const body = await today(h, v);
    expect(model.calls).toBeGreaterThan(callsBefore);
    // The morning card stays; no catalogue card replaces it.
    expect(body.state === "ready" && body.insight.today_card?.headline).toBe("Your first application may be closer than it feels");
    expect(await rows(h, v)).toEqual([{ card: true, replaced: false }]);
  });

  it("uses the user's timezone for the hour and the day", async () => {
    const { h } = await start();
    const u = uid();
    await internalUserWithTiming(h, u);
    const me = await call(h, u, "GET", "/v1/me");
    await call(h, u, "PATCH", "/v1/me", { version: me.body.version, timezone: "Asia/Tokyo" }); // NOW is 11:00 there
    await seedTimingContext(h, u);
    await checkIn(h, u);
    expect(await h.app.todayPregen!.tick()).toMatchObject({ claimed: 1, generated: 1 });
  });

  it("counts an open of Today as use, but never its own card", async () => {
    const { h, model } = await start();
    const u = await seeded(h);
    h.clock.now = MORNING;
    expect(await h.app.todayPregen!.tick()).toMatchObject({ claimed: 0 }); // never used
    await today(h, u);
    await h.app.todayPregen!.idle();
    expect(model.calls).toBe(1);
    h.clock.now = new Date("2026-12-19T06:00:00.000Z");
    await seedTimingContext(h, u, undefined, "2026-12-19");
    expect(await h.app.todayPregen!.tick()).toMatchObject({ claimed: 1, generated: 1 });
    h.clock.now = new Date("2026-12-27T06:00:00.000Z"); // more than 7 days after the last open
    await seedTimingContext(h, u, undefined, "2026-12-27");
    expect(await h.app.todayPregen!.tick()).toMatchObject({ claimed: 0 });
  });

  it("sets a card-less result aside so the user's own open gets a full card", async () => {
    const { h, model } = await start();
    const u = await seeded(h);
    await checkIn(h, u);
    h.clock.now = MORNING;
    model.fail = true;
    expect(await h.app.todayPregen!.tick()).toMatchObject({ claimed: 1, discarded: 1 });
    expect(await rows(h, u)).toEqual([{ card: false, replaced: true }]);
    expect(await h.app.todayPregen!.tick()).toMatchObject({ claimed: 0 }); // one attempt a day
    model.fail = false;
    const body = await today(h, u);
    expect(body.state === "ready" && body.insight.today_card).toBeTruthy();
    expect(await rows(h, u)).toEqual([{ card: false, replaced: true }, { card: true, replaced: false }]);
  });

  it("two instances running together generate a user's day once", async () => {
    const { h, model } = await start();
    const u = await seeded(h);
    await checkIn(h, u);
    h.clock.now = MORNING;
    const [a, b] = await Promise.all([h.app.todayPregen!.tick(), h.app.todayPregen!.tick()]);
    expect(a.claimed + b.claimed).toBe(1);
    expect(model.calls).toBe(1);
  });

  it("respects the per-run cap", async () => {
    const { h } = await start({ ...ON, TODAY_PREGEN_MAX_PER_RUN: "1", TODAY_PREGEN_CONCURRENCY: "4" });
    for (let i = 0; i < 3; i++) await checkIn(h, await seeded(h));
    h.clock.now = MORNING;
    for (let i = 0; i < 3; i++) expect(await h.app.todayPregen!.tick()).toMatchObject({ claimed: 1, generated: 1 });
    expect(await h.app.todayPregen!.tick()).toMatchObject({ claimed: 0 });
  });

  it("makes no call without budget, computed timing or consent", async () => {
    let allowed = false;
    const governor: UsageGovernor = {
      assertAllowed: async () => { if (!allowed) throw new AppError("rate_limited", "used"); },
      record: async () => {},
    };
    const { h, model } = await start(ON, { usageGovernor: governor });
    const u = await seeded(h);
    await checkIn(h, u);
    const uncomputed = uid();
    await internalUserWithTiming(h, uncomputed);
    await h.app.calcWorker.stop();
    await checkIn(h, uncomputed);
    h.clock.now = MORNING;
    expect(await h.app.todayPregen!.tick()).toMatchObject({ claimed: 0 });
    allowed = true;
    expect((await call(h, u, "DELETE", "/v1/consents/personal_timing")).status).toBeLessThan(300);
    expect(await h.app.todayPregen!.tick()).toMatchObject({ claimed: 0 });
    expect(model.calls).toBe(0);
  });

  it("logs a failure without user content and carries on", async () => {
    let boom = false;
    const governor: UsageGovernor = { assertAllowed: async () => {}, record: async () => { if (boom) throw new Error("secret note text"); } };
    const { h } = await start(ON, { usageGovernor: governor });
    const u = await seeded(h);
    await checkIn(h, u);
    h.clock.now = MORNING;
    boom = true;
    expect(await h.app.todayPregen!.tick()).toMatchObject({ claimed: 1, failed: 1 });
    expect(h.logs.join("")).toContain("today pre-generation failed");
    expect(h.logs.join("")).not.toContain("secret note text");
  });
});
