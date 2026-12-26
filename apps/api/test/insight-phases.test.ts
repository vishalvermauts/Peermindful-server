import { afterAll, describe, expect, it } from "vitest";
import { Writable } from "node:stream";
import { GatewayError, countWords, type ModelGateway, type ModelRequest, type ModelResponse } from "@peermindful/intelligence";
import { TodayInsight } from "@peermindful/contracts";
import { buildApp, migrate, PgliteDatabase, type Database, type UsageGovernor } from "../src/index.js";
import { AppError } from "../src/errors.js";
import { InsightModelRunner } from "../src/domain/insight-model.js";
import { call, testConfig, uid, userIdOf, type Harness } from "./helpers.js";
import { addGoal, NOW, setPriorities } from "./insight-helpers.js";

/**
 * KI-029: the daily insight's model call must hold no database connection or transaction. `TrackedDb` counts the
 * transactions that are open on the shared pool at any moment, so a gateway can assert it runs with none.
 */
class TrackedDb implements Database {
  open = 0;
  constructor(readonly inner: Database) {}
  private async track<T>(fn: () => Promise<T>): Promise<T> {
    this.open += 1;
    try { return await fn(); } finally { this.open -= 1; }
  }
  withUser<T>(userId: string, fn: Parameters<Database["withUser"]>[1] extends (tx: infer U) => Promise<unknown> ? (tx: U) => Promise<T> : never, opts?: { write?: boolean }): Promise<T> {
    return this.track(() => this.inner.withUser(userId, fn, opts));
  }
  withSystem<T>(fn: Parameters<Database["withSystem"]>[0] extends (q: infer Q) => Promise<unknown> ? (q: Q) => Promise<T> : never): Promise<T> {
    return this.track(() => this.inner.withSystem(fn));
  }
  withOwner<T>(fn: Parameters<Database["withOwner"]>[0] extends (q: infer Q) => Promise<unknown> ? (q: Q) => Promise<T> : never): Promise<T> {
    return this.track(() => this.inner.withOwner(fn));
  }
  ping() { return this.inner.ping(); }
  close() { return this.inner.close(); }
}

const PHRASE = "Update my CV";
const GOAL = "Update my CV and send two applications";
// A page of the asked length whose first sentence is short (A65): anything less earns one rewrite, so a second call.
function pad(lead: string, n: number, tail = "", step = 1): string {
  const need = n - countWords(lead) - (n > 100 ? 1 : 0);
  return `${lead}${n > 100 ? ". It" : ""} ${Array.from({ length: need }, (_, i) => ["slowly", "plainly", "again", "today", "gently", "calmly", "simply", "clearly", "quietly", "softly", "partly"][(i * step) % 11]).join(" ")}${tail}`;
}
const goodCard = (key: string) => ({
  area: "work", headline: "Your first application may be closer than it feels",
  teaser: pad(`Your goal to ${PHRASE} may start with one small draft`, 30, "."),
  highlight_phrase: PHRASE, highlight_source: key,
  story: [
    pad("You said you want to update the CV", 110, ".", 2), pad("Drafting early could help the applications along", 110, ".", 3),
    pad("Mornings may be where your best work begins", 110, ".", 4), pad("What would you send tomorrow if the draft were done", 110, "?", 5).replace(/\.?$/, "").replace(/\?*$/, "?"),
  ],
  try: ["Draft the ask", "Lunch outside", "One honest no"], skip: ["Polishing slides", "Late email", "Waiting for permission"],
  area_lines: { work: "Send one application before lunch.", people: "Tell one colleague your aim.", home: "Clear the desk first.", energy: "Keep the hardest task for the morning." },
});

interface Gate { calls: number; openAtCall: number[]; gateway: ModelGateway }
/** `before` runs inside the model call (it may await, throw, or drive another request). */
function gate(tracked: TrackedDb, before: () => Promise<void> = async () => {}): Gate {
  const g: Gate = { calls: 0, openAtCall: [], gateway: undefined as unknown as ModelGateway };
  g.gateway = {
    async generate<T>(req: ModelRequest<T>): Promise<ModelResponse<T>> {
      g.calls += 1;
      g.openAtCall.push(tracked.open);
      await before();
      const key = (req.output.jsonSchema as any).properties.highlight_source.enum[0] as string;
      const parsed = req.output.parse(goodCard(key));
      if (!parsed.ok) throw new GatewayError("invalid_output", parsed.error);
      return { output: parsed.value, usage: { inputTokens: 300, outputTokens: 400, costMicros: 900 }, modelId: "fake-model", provider: "fake" };
    },
  };
  return g;
}

type Extras = { modelGateway?: ModelGateway; usageGovernor?: UsageGovernor };
const open: { close(): Promise<void> }[] = [];
afterAll(async () => { for (const h of open.reverse()) await h.close(); });

async function startShared(over: Record<string, string>, extras: Extras, shared?: TrackedDb): Promise<{ h: Harness; tracked: TrackedDb }> {
  let tracked = shared;
  if (!tracked) {
    const pg = await PgliteDatabase.open();
    await migrate(pg);
    tracked = new TrackedDb(pg);
  }
  const logs: string[] = [];
  const logStream = new Writable({ write(chunk, _enc, cb) { logs.push(String(chunk)); cb(); } });
  const app = await buildApp({ config: testConfig(over), db: tracked, logStream, now: () => NOW, ...extras });
  await app.ready();
  const h = { app, db: (tracked.inner as PgliteDatabase), logs, close: async () => { await app.close(); } } as Harness;
  open.push(h);
  return { h, tracked };
}
async function seeded(h: Harness): Promise<string> {
  const u = uid();
  await setPriorities(h, u, ["career"]);
  await addGoal(h, u, GOAL);
  return u;
}
const today = (h: Harness, who: string) => call(h, who, "GET", "/v1/insights/today");
const liveRows = (h: Harness, userId: string) =>
  h.db.withSystem((q) => q.query<{ id: string }>("SELECT id FROM insights WHERE user_id=$1 AND insight_type='daily' AND replaced_at IS NULL AND withdrawn_at IS NULL", [userId]));
const usageRows = (h: Harness, userId: string) => h.db.withSystem((q) => q.query<{ units: string }>("SELECT units FROM usage_events WHERE user_id=$1", [userId]));

/** KI-057: a refused or missing model card is replaced by the authored catalogue page, which quotes nothing. */
function expectCatalogueCard(card: unknown): void {
  expect(card).toMatchObject({ kind: "full", highlight_phrase: "", headline: expect.any(String) });
}

describe("daily insight: read, model, write (KI-029)", () => {
  it("holds no transaction or connection while the model runs", async () => {
    const tracked = new TrackedDb(await PgliteDatabase.open());
    await migrate(tracked.inner);
    const g = gate(tracked);
    const { h } = await startShared({}, { modelGateway: g.gateway }, tracked);
    const u = await seeded(h);
    const body = TodayInsight.parse((await today(h, u)).body);
    expect(body.state === "ready" && body.insight.today_card).not.toBeNull();
    expect(g.calls).toBe(1);
    expect(g.openAtCall).toEqual([0]);
    expect(tracked.open).toBe(0);
  });

  it("concurrent requests for one user and day make one model call and store one insight with one usage record", async () => {
    const tracked = new TrackedDb(await PgliteDatabase.open());
    await migrate(tracked.inner);
    const g = gate(tracked, () => new Promise((r) => setTimeout(r, 80)));
    const { h } = await startShared({}, { modelGateway: g.gateway }, tracked);
    const u = await seeded(h);
    const rs = await Promise.all([1, 2, 3, 4, 5].map(() => today(h, u)));
    const ids = new Set(rs.map((r) => { const b = TodayInsight.parse(r.body); return b.state === "ready" ? b.insight.id : "x"; }));
    expect(rs.every((r) => r.status === 200)).toBe(true);
    expect(ids.size).toBe(1);
    expect(g.calls).toBe(1); // single flight inside one process
    const id = await userIdOf(h, u);
    expect(await liveRows(h, id)).toHaveLength(1);
    expect(await usageRows(h, id)).toEqual([{ units: "700" }]);
  });

  it("two instances racing on one day: at most one model call each, one stored row, the second writer returns the stored one", async () => {
    const tracked = new TrackedDb(await PgliteDatabase.open());
    await migrate(tracked.inner);
    const gB = gate(tracked);
    const b = await startShared({}, { modelGateway: gB.gateway }, tracked);
    let u = "";
    let fromB: any;
    const gA = gate(tracked, async () => { if (fromB === undefined) fromB = (await today(b.h, u)).body; }); // instance B stores while A's model call is in flight
    const a = await startShared({}, { modelGateway: gA.gateway }, tracked);
    u = await seeded(a.h);
    const ra = TodayInsight.parse((await today(a.h, u)).body);
    const rb = TodayInsight.parse(fromB);
    expect(gA.calls + gB.calls).toBe(2);
    if (ra.state !== "ready" || rb.state !== "ready") throw new Error("expected ready");
    expect(ra.insight.id).toBe(rb.insight.id);
    const id = await userIdOf(a.h, u);
    expect(await liveRows(a.h, id)).toHaveLength(1);
    // Only the writer's call is attributed to the user's budget by the writer that stored; the loser's spend is recorded too (it was spent).
    expect((await usageRows(a.h, id)).length).toBe(2);
  });

  it("refuses new model calls at the in-flight limit with a typed 503, and frees the slot afterwards", async () => {
    const tracked = new TrackedDb(await PgliteDatabase.open());
    await migrate(tracked.inner);
    let release: () => void = () => {};
    const hold = new Promise<void>((r) => { release = r; });
    let started: () => void = () => {};
    const gotCall = new Promise<void>((r) => { started = r; });
    const g = gate(tracked, async () => { started(); await hold; });
    const { h } = await startShared({ INSIGHT_MAX_IN_FLIGHT: "1" }, { modelGateway: g.gateway }, tracked);
    const u1 = await seeded(h);
    const u2 = await seeded(h);
    const first = today(h, u1);
    await gotCall;
    const refused = await today(h, u2);
    expect(refused.status).toBe(503);
    expect(refused.body.error.code).toBe("unavailable");
    expect(refused.body.error.details).toMatchObject({ reason: "insight_capacity" });
    expect(g.calls).toBe(1);
    expect(await liveRows(h, await userIdOf(h, u2))).toHaveLength(0); // nothing stored for the refused request
    release();
    expect((await first).status).toBe(200);
    const retry = await today(h, u2);
    expect(retry.status).toBe(200);
    expect(g.calls).toBe(2);
  });

  it("a timeout serves the catalogue card, with no transaction held", async () => {
    const tracked = new TrackedDb(await PgliteDatabase.open());
    await migrate(tracked.inner);
    const g = gate(tracked, async () => { throw new GatewayError("timeout", "slow"); });
    const { h } = await startShared({}, { modelGateway: g.gateway }, tracked);
    const u = await seeded(h);
    const body = TodayInsight.parse((await today(h, u)).body);
    if (body.state !== "ready") throw new Error("expected ready");
    expectCatalogueCard(body.insight.today_card);
    expect(g.openAtCall).toEqual([0]);
    expect(await usageRows(h, await userIdOf(h, u))).toEqual([]);
  });

  it("a used-up daily budget makes no model call and serves the catalogue card", async () => {
    const tracked = new TrackedDb(await PgliteDatabase.open());
    await migrate(tracked.inner);
    const g = gate(tracked);
    const governor: UsageGovernor = { assertAllowed: async () => { throw new AppError("rate_limited", "used", { reason: "daily_budget" }); }, record: async () => { throw new Error("must not record"); } };
    const { h } = await startShared({}, { modelGateway: g.gateway, usageGovernor: governor }, tracked);
    const u = await seeded(h);
    const body = TodayInsight.parse((await today(h, u)).body);
    if (body.state !== "ready") throw new Error("expected ready");
    expectCatalogueCard(body.insight.today_card);
    expect(g.calls).toBe(0);
  });

  it("a model stop on budget (budget_exceeded) serves the catalogue card and stores one row", async () => {
    const tracked = new TrackedDb(await PgliteDatabase.open());
    await migrate(tracked.inner);
    const g = gate(tracked, async () => { throw new GatewayError("budget_exceeded", "cost"); });
    const { h } = await startShared({}, { modelGateway: g.gateway }, tracked);
    const u = await seeded(h);
    const body = TodayInsight.parse((await today(h, u)).body);
    if (body.state !== "ready") throw new Error("expected ready");
    expectCatalogueCard(body.insight.today_card);
    expect(await liveRows(h, await userIdOf(h, u))).toHaveLength(1);
  });

  it("writes the page again for the new inputs when they changed during the model call (KI-085)", async () => {
    const tracked = new TrackedDb(await PgliteDatabase.open());
    await migrate(tracked.inner);
    let u = "";
    let h!: Harness;
    let changed = false;
    // A change that adds no new record to quote, like the worker's refresh of the timing days.
    const g = gate(tracked, async () => { if (!changed) { changed = true; await setPriorities(h, u, ["career", "wellbeing"]); } });
    ({ h } = await startShared({}, { modelGateway: g.gateway }, tracked));
    u = await seeded(h);
    const body = TodayInsight.parse((await today(h, u)).body);
    if (body.state !== "ready") throw new Error("expected ready");
    expect(body.insight.today_card).toMatchObject({ kind: "full", headline: "Your first application may be closer than it feels" });
    expect(g.calls).toBe(2);
    expect(await liveRows(h, await userIdOf(h, u))).toHaveLength(1);
  });

  it("drops the model card and stores the insight from the fresh inputs when they change on every call, after one rewrite", async () => {
    const tracked = new TrackedDb(await PgliteDatabase.open());
    await migrate(tracked.inner);
    let u = "";
    let h!: Harness;
    let n = 0;
    const g = gate(tracked, async () => { n += 1; await setPriorities(h, u, n % 2 === 1 ? ["career", "wellbeing"] : ["career", "relationships"]); });
    ({ h } = await startShared({}, { modelGateway: g.gateway }, tracked));
    u = await seeded(h);
    const body = TodayInsight.parse((await today(h, u)).body);
    if (body.state !== "ready") throw new Error("expected ready");
    expectCatalogueCard(body.insight.today_card);
    expect(g.calls).toBe(2);
    expect(await liveRows(h, await userIdOf(h, u))).toHaveLength(1);
  });
});

describe("InsightModelRunner", () => {
  it("shares one flight per key, caps distinct flights and releases slots on failure", async () => {
    const r = new InsightModelRunner<number>(1);
    let release: () => void = () => {};
    const hold = new Promise<void>((res) => { release = res; });
    let n = 0;
    const slow = () => hold.then(() => ++n);
    const a = r.run("k1", slow);
    const follower = r.run("k1", slow);
    await expect(r.run("k2", slow)).rejects.toMatchObject({ code: "unavailable", status: 503 });
    release();
    expect([(await a).leader, (await follower).leader]).toEqual([true, false]);
    expect(n).toBe(1);
    expect(r.inFlight).toBe(0);
    await expect(r.run("k3", async () => { throw new Error("boom"); })).rejects.toThrow("boom");
    expect(r.inFlight).toBe(0);
  });

  it("two runners sharing a flight table make one call for the same key, each with its own slot limit (KI-071)", async () => {
    const flights = new Map<string, Promise<number>>();
    const job = new InsightModelRunner<number>(1, undefined, flights);
    const open = new InsightModelRunner<number>(1, undefined, flights);
    let release: () => void = () => {};
    const hold = new Promise<void>((res) => { release = res; });
    let n = 0;
    const slow = () => hold.then(() => ++n);
    const fromJob = job.run("u1:2026-12-23:fp", slow);
    const fromOpen = open.run("u1:2026-12-23:fp", slow);
    // The user's runner still has its own free slot for a different card.
    const other = open.run("u2:2026-12-23:fp", slow);
    release();
    expect([(await fromJob).leader, (await fromOpen).leader, (await other).leader]).toEqual([true, false, true]);
    expect(n).toBe(2);
    expect(flights.size).toBe(0);
  });
});
