import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import type { ModelGateway, ModelRequest, ModelResponse } from "@peermindful/intelligence";
import { appendMessage, DevFakeGateway, DevKeyProvider, EnvelopeCrypto, loadConfig } from "../src/index.js";
import type { Database } from "../src/db/database.js";
import { DbUsageGovernor, type UsageGovernor } from "../src/domain/agent.js";
import { ModelAdmission, type AdmissionSettings } from "../src/domain/model-admission.js";
import { readReports } from "../src/domain/reports.js";
import { ReportAlertWorker } from "../src/worker/report-alert.js";
import { call, KEK, testConfig, uid, userIdOf, type Harness } from "./helpers.js";
import { startInsightHarness, type AppExtras } from "./insight-helpers.js";

/** Regression tests for KI-124, KI-127 and KI-130. */

const open: Harness[] = [];
afterEach(async () => { for (const h of open.splice(0)) await h.close(); });
async function start(env: Record<string, string> = {}, extras: AppExtras = {}) {
  const h = await startInsightHarness(env, extras);
  open.push(h);
  return h;
}
const rows = <T>(h: Harness, sql: string, params: unknown[] = []) => h.db.withSystem((q) => q.query<T>(sql, params));
const tick = () => new Promise((r) => setTimeout(r, 5));

const BUDGET = { maxInputTokens: 60, maxOutputTokens: 40, timeoutMs: 1000, maxSteps: 2 };
const fakeDb = { withUser: <T>(userId: string, fn: (tx: any) => Promise<T>) => fn({ userId, query: async () => [{ used: "0" }] }) } as unknown as Database;
const noBudget: UsageGovernor = { assertAllowed: async () => {}, record: async () => {} };
const admission = (over: Partial<AdmissionSettings> = {}, governor = noBudget) =>
  new ModelAdmission({ maxInFlight: 2, maxQueue: 1, queueTimeoutMs: 1000, maxPerMember: 3, ...over }, fakeDb, governor);
const BUSY = { status: 503, details: { reason: "model_busy" } };

describe("KI-124: model admission", () => {
  it("runs a bounded number at once, queues a bounded number and refuses the rest", async () => {
    const a = admission();
    const one = await a.acquire("m1", "today", BUDGET);
    const two = await a.acquire("m2", "today", BUDGET);
    let started = false;
    const waiting = a.acquire("m3", "today", BUDGET).then((r) => { started = true; return r; });
    await tick();
    expect([a.inFlight, a.waiting, started]).toEqual([2, 1, false]);
    await expect(a.acquire("m4", "today", BUDGET)).rejects.toMatchObject(BUSY);
    one();
    one(); // releasing twice frees one slot only
    const three = await waiting;
    expect([a.inFlight, a.waiting]).toEqual([2, 0]);
    two();
    three();
    expect(a.inFlight).toBe(0);
  });

  it("gives up after the longest wait and leaves no trace of the waiter", async () => {
    const a = admission({ maxInFlight: 1, queueTimeoutMs: 20, maxPerMember: 1 });
    const one = await a.acquire("m1", "today", BUDGET);
    await expect(a.acquire("m2", "today", BUDGET)).rejects.toMatchObject(BUSY);
    expect([a.inFlight, a.waiting]).toEqual([1, 0]);
    one();
    (await a.acquire("m2", "today", BUDGET))();
    expect(a.inFlight).toBe(0);
  });

  it("stops one member fanning out, by kind of page and in total", async () => {
    const a = admission({ maxInFlight: 10 });
    const held = [await a.acquire("m1", "people", BUDGET)];
    await expect(a.acquire("m1", "people", BUDGET)).rejects.toMatchObject(BUSY);
    held.push(await a.acquire("m1", "chapter", BUDGET), await a.acquire("m1", "chapter", BUDGET));
    await expect(a.acquire("m1", "today", BUDGET)).rejects.toMatchObject(BUSY);
    held.push(await a.acquire("m2", "today", BUDGET));
    for (const release of held) release();
    (await a.acquire("m1", "people", BUDGET))();
  });

  it("holds the budget of generations in progress against the daily cap, and gives it back", async () => {
    const a = admission({ maxInFlight: 10 }, new DbUsageGovernor(150));
    const one = await a.acquire("m1", "today", BUDGET); // holds 100
    const two = await a.acquire("m1", "nature", BUDGET); // 100 < 150
    await expect(a.acquire("m1", "people", BUDGET)).rejects.toMatchObject({ status: 429, details: { reason: "daily_budget" } });
    (await a.acquire("m2", "today", BUDGET))();
    one();
    (await a.acquire("m1", "people", BUDGET))();
    two();
    expect(a.inFlight).toBe(0);
  });

  it("has defaults in the config", () => {
    expect(testConfig().modelAdmission).toEqual({ maxInFlight: 16, maxQueue: 32, queueTimeoutMs: 10000, maxPerMember: 4 });
  });
});

/** The development fake, holding every call until `finish()`. */
function held() {
  const inner = new DevFakeGateway();
  let finish!: () => void;
  const done = new Promise<void>((r) => { finish = r; });
  const state = { calls: 0 };
  const gateway: ModelGateway = {
    async generate<T>(req: ModelRequest<T>): Promise<ModelResponse<T>> {
      state.calls += 1;
      await done;
      return inner.generate(req);
    },
  };
  return { gateway, finish, state };
}

async function turn(h: Harness, who: string) {
  const conversation = (await call(h, who, "POST", "/v1/conversations", { title: "Synthetic" })).body.id as string;
  const sent = await call(h, who, "POST", `/v1/conversations/${conversation}/messages`, { content: "I need a plan for my week and to organise my goals" });
  return { conversation_id: conversation, message_id: sent.body.message.id as string };
}
const stream = (h: Harness, who: string, t: object) => call(h, who, "POST", "/v1/agent/stream", t);

describe("KI-124: the companion under the limits", () => {
  it("answers 503 busy for a second turn by the same member and for anyone once the queue is full", async () => {
    const model = held();
    const h = await start({ MODEL_MAX_IN_FLIGHT: "1", MODEL_MAX_QUEUE: "0" }, { modelGateway: model.gateway });
    const [a, b] = [uid(), uid()];
    const [first, second, other] = [await turn(h, a), await turn(h, a), await turn(h, b)];
    const running = stream(h, a, first);
    while (model.state.calls === 0) await tick();
    for (const refused of [await stream(h, a, second), await stream(h, b, other)]) {
      expect(refused.status, refused.raw).toBe(503);
      expect(refused.body.error).toMatchObject({ code: "unavailable", details: { reason: "model_busy" } });
    }
    model.finish();
    expect((await running).raw).toContain("event: done");
    expect((await stream(h, b, other)).raw).toContain("event: done");
  });

  it("does not let parallel requests pass the daily token cap", async () => {
    const model = held();
    const h = await start({ AGENT_DAILY_TOKEN_CAP: "100" }, { modelGateway: model.gateway });
    const u = uid();
    const [first, second] = [await turn(h, u), await turn(h, u)];
    const running = stream(h, u, first);
    while (model.state.calls === 0) await tick();
    const refused = await stream(h, u, second);
    expect(refused.status, refused.raw).toBe(429);
    model.finish();
    expect((await running).raw).toContain("event: done");
    expect(model.state.calls).toBe(1);
  });
});

const crypto = new EnvelopeCrypto(new DevKeyProvider(KEK, "test"));

describe("KI-127: report notes", () => {
  it("are erased with the conversation; the report and its audit event stay", async () => {
    const h = await start();
    const u = uid();
    const conversation = (await call(h, u, "POST", "/v1/conversations", { title: "Synthetic" })).body.id as string;
    const userId = await userIdOf(h, u);
    const reply = await h.db.withUser(userId, (tx) => appendMessage(tx, crypto, conversation, "assistant", { content: "SYNTHETIC-REPLY" }), { write: true });
    const report = await call(h, u, "POST", "/v1/reports", { content_type: "companion_reply", content_id: reply.id, reason: "other", note: "NOTE quoting the reply" });
    expect(report.status, report.raw).toBe(201);
    const page = await call(h, u, "POST", "/v1/reports", { content_type: "daily_page", content_id: randomUUID(), reason: "other", note: "NOTE about a page" });
    expect((await readReports(h.db, crypto)).map((r) => [r.id, r.content_type, r.reason, r.note])).toEqual([
      [report.body.id, "companion_reply", "other", "NOTE quoting the reply"],
      [page.body.id, "daily_page", "other", "NOTE about a page"],
    ]);

    expect((await call(h, u, "DELETE", `/v1/conversations/${conversation}`)).status).toBe(200);
    expect((await readReports(h.db, crypto)).map((r) => [r.id, r.note])).toEqual([[report.body.id, null], [page.body.id, "NOTE about a page"]]);
    expect(await rows(h, "SELECT 1 FROM audit_events WHERE action='content.reported' AND object_id=$1", [report.body.id])).toHaveLength(1);
  });
});

describe("KI-130: the report alert", () => {
  const settings = { enabled: true, webhookUrl: "https://alerts.example.test/hook?key=SECRET", intervalMs: 3_600_000 };

  it("logs and posts yesterday's count once, with nothing about anyone, and retries a failed post", async () => {
    const h = await start();
    const u = uid();
    for (let i = 0; i < 2; i++) await call(h, u, "POST", "/v1/reports", { content_type: "daily_page", content_id: randomUUID(), reason: "other", note: "PRIVATE-NOTE" });
    const tomorrow = new Date(Date.now() + 86_400_000);
    const logged: object[] = [];
    const posts: string[] = [];
    let status = 500;
    const worker = new ReportAlertWorker({
      db: h.db, settings, now: () => tomorrow,
      log: { info: (o: object) => logged.push(o), warn() {}, error: (o: object) => logged.push(o) },
      fetch: (async (_url: string, init: RequestInit) => { posts.push(String(init.body)); return new Response(null, { status }); }) as typeof fetch,
    });
    await worker.tick();
    status = 200;
    await worker.tick();
    await worker.tick();
    const day = new Date().toISOString().slice(0, 10);
    expect(logged).toEqual([{ day, newReports: 2 }, { errName: "Error" }]);
    expect(posts.map((p) => JSON.parse(p))).toEqual(Array(2).fill({ service: "peermindful-api", event: "content_reports.daily", day, new_reports: 2 }));
    expect(JSON.stringify([logged, posts])).not.toMatch(/PRIVATE-NOTE|SECRET/);
  });

  it("posts nothing on a day without reports, and the webhook is off unless set", async () => {
    const h = await start();
    let posted = 0;
    await new ReportAlertWorker({ db: h.db, settings, log: { info() {}, warn() {}, error() {} }, fetch: (async () => { posted += 1; return new Response(); }) as typeof fetch }).tick();
    expect(posted).toBe(0);
    expect(testConfig().reportAlert).toMatchObject({ enabled: false, webhookUrl: undefined });
    expect(() => testConfig({ REPORTS_ALERT_WEBHOOK_URL: "http://alerts.example.test" })).toThrow(/https/);
    expect(loadConfig({ NODE_ENV: "development", AUTH_MODE: "dev", AUTH_DEV_ENABLED: "true" }).reportAlert.enabled).toBe(true);
  });
});

describe("account deletion page", () => {
  it("lists reports among what is deleted", async () => {
    const h = await start();
    const res = await h.app.inject({ method: "GET", url: "/account/delete" });
    expect(res.body).toContain("reports you sent with Report this (with their notes)");
  });
});
