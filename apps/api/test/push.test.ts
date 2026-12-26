import { generateKeyPairSync } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { countWords, type ModelGateway, type ModelRequest, type ModelResponse } from "@peermindful/intelligence";
import type { PushMessage, PushResult, PushSender } from "../src/push/sender.js";
import { ExpoPushSender, FcmPushSender, LogPushSender, LivePushSender } from "../src/push/transports.js";
import { EVENING_BODY, isQuiet, MORNING_FALLBACK, MORNING_PRIVATE } from "../src/worker/push-scheduler.js";
import { call, testConfig, uid, userIdOf, type Harness } from "./helpers.js";
import { internalUserWithTiming, seedTimingContext, setPriorities, startInsightHarness, TODAY, type AppExtras } from "./insight-helpers.js";

const TOKEN = "ExponentPushToken[abcdefghijklmnopqrstuv]";
const FCM_TOKEN = "fcm-device-token:APA91bExampleExampleExample";
const HEADLINE = "Your first application may be closer than it feels";

class FakeSender implements PushSender {
  sent: PushMessage[] = [];
  answer: (m: PushMessage) => PushResult = () => ({ status: "ok" });
  reports = new Map<string, PushResult>();
  delivers(): boolean {
    return true;
  }
  async send(messages: PushMessage[]): Promise<PushResult[]> {
    this.sent.push(...messages);
    return messages.map((m) => this.answer(m));
  }
  async receipts(ids: string[]): Promise<Map<string, PushResult>> {
    return new Map([...this.reports].filter(([id]) => ids.includes(id)));
  }
}

function pad(lead: string, n: number, tail = "."): string {
  const need = n - countWords(lead) - (n > 100 ? 1 : 0);
  return `${lead}${n > 100 ? ". It" : ""} ${Array.from({ length: need }, (_, i) => ["slowly", "plainly", "again", "today", "gently"][i % 5]).join(" ")}${tail}`;
}
const card = (key: string) => ({
  area: "work", headline: HEADLINE, teaser: pad("Your goal to Update my CV may start with one small draft", 30), highlight_phrase: "Update my CV", highlight_source: key,
  story: [
    pad("You said you want to update the CV", 110), pad("Drafting early could help the applications along", 110),
    pad("Mornings may be where your best work begins", 110), pad("What would you send tomorrow if the draft were done", 110, "?"),
  ],
  try: ["Draft the ask", "Lunch outside", "One honest no"], skip: ["Polishing slides", "Late email", "Waiting for permission"],
  area_lines: { work: "Send one application before lunch.", people: "Tell one colleague your aim.", home: "Clear the desk first.", energy: "Keep the hardest task for the morning." },
});
const gateway: ModelGateway = {
  async generate<T>(req: ModelRequest<T>): Promise<ModelResponse<T>> {
    const parsed = req.output.parse(card((req.output.jsonSchema as any).properties.highlight_source.enum[0]));
    if (!parsed.ok) throw new Error(parsed.error);
    return { output: parsed.value, usage: { inputTokens: 1, outputTokens: 1, costMicros: 1 }, modelId: "fake-model", provider: "fake" };
  },
};

const open: Harness[] = [];
afterEach(async () => { for (const h of open.splice(0)) await h.close(); });

async function start(extras: AppExtras = {}, env: Record<string, string> = {}) {
  const sender = new FakeSender();
  const h = await startInsightHarness({ PUSH_ENABLED: "true", PUSH_INTERVAL_MS: "3600000", ...env }, { pushSender: sender, ...extras });
  open.push(h);
  return { h, sender };
}
const body = (over: object = {}) => ({
  token: TOKEN, token_type: "expo", platform: "android", app_version: "1.0.0", timezone: "UTC",
  morning_enabled: true, morning_time: "08:30", evening_enabled: false, evening_time: "20:00", ...over,
});
async function register(h: Harness, who: string, over: object = {}) {
  const r = await call(h, who, "PUT", "/v1/me/push-registrations", body(over));
  expect(r.status).toBe(200);
  return r.body;
}
const at = (iso: string) => new Date(iso);
const count = async (h: Harness, table: string) => (await h.db.withSystem((q) => q.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`)))[0]!.n;

describe("push registration", () => {
  it("adds, updates and removes a device without ever returning or logging the token", async () => {
    const { h } = await start();
    const u = uid();
    const first = await register(h, u);
    expect(first).toMatchObject({ delivery_active: true, morning_time: "08:30" });
    expect(JSON.stringify(first)).not.toContain(TOKEN);
    const second = await register(h, u, { morning_time: "07:00" });
    expect(second.id).toBe(first.id);
    expect(await count(h, "push_registrations")).toBe(1);
    expect((await call(h, u, "DELETE", `/v1/me/push-registrations/${first.id}`)).status).toBe(204);
    expect((await call(h, u, "DELETE", `/v1/me/push-registrations/${first.id}`)).status).toBe(204);
    expect(await count(h, "push_registrations")).toBe(0);
    expect(h.logs.join("")).not.toContain("abcdefghijklmnopqrstuv");
  });

  it("refuses a malformed token and another member's removal", async () => {
    const { h } = await start();
    const u = uid();
    expect((await call(h, u, "PUT", "/v1/me/push-registrations", body({ token: "not-an-expo-token-at-all" }))).status).toBe(400);
    expect((await call(h, u, "PUT", "/v1/me/push-registrations", body({ morning_time: "25:00" }))).status).toBe(400);
    const mine = await register(h, u);
    await call(h, uid(), "DELETE", `/v1/me/push-registrations/${mine.id}`);
    expect(await count(h, "push_registrations")).toBe(1);
  });

  it("says delivery is not active with the default dev transport or with push off", async () => {
    for (const env of [{ PUSH_ENABLED: "true" }, { PUSH_TRANSPORT: "live" }] as Record<string, string>[]) {
      const h = await startInsightHarness(env);
      open.push(h);
      expect((await register(h, uid())).delivery_active).toBe(false);
    }
    expect((await startInsightHarness().then((h) => (open.push(h), h))).app.pushScheduler).toBeUndefined();
    expect(testConfig().push).toMatchObject({ enabled: false, transport: "log", quietStart: 1320, quietEnd: 420 });
  });

  it("is in the export without the token, and account deletion removes it with a recorded step", async () => {
    const { h } = await start();
    const u = uid();
    await register(h, u);
    const job = await call(h, u, "POST", "/v1/account/export");
    const got = await call(h, u, "GET", `/v1/account/export/${job.body.id}`);
    const doc = decodeURIComponent(got.body.download_url.split(",")[1]);
    expect(JSON.parse(doc).notification_devices).toEqual([expect.objectContaining({ token_type: "expo", platform: "android", morning_time: "08:30" })]);
    expect(doc).not.toContain("abcdefghijklmnopqrstuv");
    const del = await call(h, u, "POST", "/v1/account/deletion", { confirm: "DELETE_MY_ACCOUNT" });
    expect(del.status).toBe(201);
    expect(del.body.steps).toContainEqual(expect.objectContaining({ store: "push_registrations", status: "completed" }));
    expect(await count(h, "push_registrations")).toBe(0);
  });
});

describe("push scheduler", () => {
  it("sends at each member's local morning time, once, and not again after a restart", async () => {
    const { h, sender } = await start();
    await register(h, uid(), { timezone: "Australia/Hobart" }); // UTC+11 in December
    await register(h, uid(), { token: "ExponentPushToken[zzzzzzzzzzzzzzzzzzzzzz]", timezone: "Europe/London" });
    h.clock.now = at("2026-12-17T21:29:00Z"); // 08:29 in Hobart
    await h.app.pushScheduler!.tick();
    expect(sender.sent).toHaveLength(0);
    h.clock.now = at("2026-12-17T21:30:00Z");
    expect(await h.app.pushScheduler!.tick()).toMatchObject({ sent: 1 });
    await h.app.pushScheduler!.tick();
    expect(sender.sent.map((m) => m.token)).toEqual([TOKEN]);
    h.clock.now = at("2026-12-18T08:30:00Z"); // 08:30 in London, evening in Hobart
    await h.app.pushScheduler!.tick();
    expect(sender.sent).toHaveLength(2);
    expect(await count(h, "push_deliveries")).toBe(2);
  });

  it("sends nothing long after the chosen time or in quiet hours", async () => {
    const { h, sender } = await start({}, { PUSH_QUIET_END: "09:00" });
    await register(h, uid());
    for (const t of ["2026-12-18T08:30:00Z", "2026-12-18T11:30:00Z", "2026-12-18T23:00:00Z"]) {
      h.clock.now = at(t);
      await h.app.pushScheduler!.tick();
    }
    expect(sender.sent).toHaveLength(0);
    h.clock.now = at("2026-12-18T09:00:00Z");
    await h.app.pushScheduler!.tick();
    expect(sender.sent).toHaveLength(1);
    expect([isQuiet(1320, 1320, 420), isQuiet(419, 1320, 420), isQuiet(420, 1320, 420)]).toEqual([true, true, false]);
  });

  it("writes today's card and uses its headline as the body, with a neutral line when there is no card", async () => {
    const { h, sender } = await start({ modelGateway: gateway });
    const u = uid();
    await internalUserWithTiming(h, u);
    await seedTimingContext(h, u);
    await register(h, u, { show_line_on_lock_screen: true });
    await register(h, uid(), { token: "ExponentPushToken[zzzzzzzzzzzzzzzzzzzzzz]", show_line_on_lock_screen: true });
    h.clock.now = at("2026-12-18T08:30:00Z");
    await h.app.pushScheduler!.tick();
    expect(sender.sent.find((m) => m.token === TOKEN)).toMatchObject({ title: "Today", body: HEADLINE, lockScreen: "public", data: { open: "today" } });
    expect(sender.sent.find((m) => m.token !== TOKEN)!.body).toBe(MORNING_FALLBACK);
    expect(h.logs.join("")).not.toContain(HEADLINE);
    expect(h.logs.join("")).not.toContain("abcdefghijklmnopqrstuv");
  });

  it("leaves the day's line out of the notification unless the member asked for it on the lock screen", async () => {
    const { h, sender } = await start({ modelGateway: gateway });
    const u = uid();
    await internalUserWithTiming(h, u);
    await seedTimingContext(h, u);
    expect((await register(h, u)).show_line_on_lock_screen).toBe(false);
    h.clock.now = at("2026-12-18T08:30:00Z");
    await h.app.pushScheduler!.tick();
    expect(sender.sent).toHaveLength(1);
    expect(sender.sent[0]).toMatchObject({ body: MORNING_PRIVATE });
    expect(sender.sent[0]!.lockScreen).toBeUndefined();
    expect(JSON.stringify(sender.sent)).not.toContain(HEADLINE);
  });

  it("forgets a registration that was not refreshed for 30 days, and keeps a refreshed one", async () => {
    const { h, sender } = await start();
    const stale = uid();
    const fresh = uid();
    h.clock.now = at("2026-12-01T03:00:00Z");
    await register(h, stale);
    await register(h, fresh, { token: "ExponentPushToken[zzzzzzzzzzzzzzzzzzzzzz]" });
    h.clock.now = at("2026-12-20T03:00:00Z");
    await register(h, fresh, { token: "ExponentPushToken[zzzzzzzzzzzzzzzzzzzzzz]" });
    h.clock.now = at("2026-12-31T02:00:00Z"); // a few minutes short of 30 days
    await h.app.pushScheduler!.tick();
    expect(await count(h, "push_registrations")).toBe(2);
    h.clock.now = at("2026-12-31T04:00:00Z");
    expect((await h.app.pushScheduler!.tick()).removedTokens).toBe(1);
    expect(await count(h, "push_registrations")).toBe(1);
    expect(sender.sent).toEqual([]);
  });

  it("sends the evening nudge only while today's fit is unanswered, and never more than two a day", async () => {
    const { h, sender } = await start({ modelGateway: gateway });
    const answered = uid();
    const waiting = uid();
    for (const [u, token] of [[answered, TOKEN], [waiting, "ExponentPushToken[zzzzzzzzzzzzzzzzzzzzzz]"]] as const) {
      await internalUserWithTiming(h, u);
      await seedTimingContext(h, u);
      await register(h, u, { token, evening_enabled: true });
    }
    h.clock.now = at("2026-12-18T08:30:00Z");
    await h.app.pushScheduler!.tick();
    const insight = (await call(h, answered, "GET", "/v1/insights/today")).body.insight;
    expect((await call(h, answered, "POST", `/v1/insights/${insight.id}/fit`, { verdict: "yes" })).status).toBe(200);
    sender.sent = [];
    h.clock.now = at("2026-12-18T20:00:00Z");
    await h.app.pushScheduler!.tick();
    await h.app.pushScheduler!.tick();
    expect(sender.sent).toEqual([expect.objectContaining({ title: "Did today fit?", body: EVENING_BODY, data: { open: "fit" } })]);
    expect(sender.sent[0]!.token).not.toBe(TOKEN);
    expect(TODAY).toBe("2026-12-18");
  });

  it("sends nothing for a day after a safety signal", async () => {
    const { h, sender } = await start();
    const u = uid();
    await setPriorities(h, u, ["career"]);
    await register(h, u);
    const id = await userIdOf(h, u);
    await h.db.withSystem((q) => q.query("INSERT INTO safety_events (user_id, kind, occurred_at) VALUES ($1,'crisis_routed','2026-12-18T07:00:00Z')", [id]));
    h.clock.now = at("2026-12-18T08:30:00Z");
    await h.app.pushScheduler!.tick();
    expect(sender.sent).toHaveLength(0);
  });

  it("backs off and retries a momentary provider error, at most three times", async () => {
    const { h, sender } = await start();
    await register(h, uid());
    sender.answer = () => ({ status: "retry" });
    const tick = (t: string) => { h.clock.now = at(t); return h.app.pushScheduler!.tick(); };
    expect(await tick("2026-12-18T08:30:00Z")).toMatchObject({ retrying: 1 });
    await tick("2026-12-18T08:31:00Z");
    expect(sender.sent).toHaveLength(1);
    expect(await tick("2026-12-18T08:36:00Z")).toMatchObject({ retrying: 1 });
    expect(await tick("2026-12-18T08:47:00Z")).toMatchObject({ failed: 1 });
    await tick("2026-12-18T09:30:00Z");
    expect(sender.sent).toHaveLength(3);
  });

  it("removes a token the provider reports as invalid, at send time or in a later receipt", async () => {
    const { h, sender } = await start();
    await register(h, uid());
    await register(h, uid(), { token: "ExponentPushToken[zzzzzzzzzzzzzzzzzzzzzz]" });
    sender.answer = (m) => (m.token === TOKEN ? { status: "invalid_token" } : { status: "ok", ticketId: "ticket-1" });
    h.clock.now = at("2026-12-18T08:30:00Z");
    expect(await h.app.pushScheduler!.tick()).toMatchObject({ removedTokens: 1, sent: 1 });
    expect(await count(h, "push_registrations")).toBe(1);
    sender.reports.set("ticket-1", { status: "invalid_token" });
    h.clock.now = at("2026-12-18T08:46:00Z");
    expect(await h.app.pushScheduler!.tick()).toMatchObject({ removedTokens: 1 });
    expect(await count(h, "push_registrations")).toBe(0);
    expect(await count(h, "push_tickets")).toBe(0);
  });

  it("gives a token to whoever registered it last", async () => {
    const { h, sender } = await start();
    const before = uid();
    await register(h, before, { morning_time: "07:00" });
    h.clock.now = at("2026-12-18T03:00:00Z");
    await register(h, uid());
    h.clock.now = at("2026-12-18T07:00:00Z");
    await h.app.pushScheduler!.tick();
    expect(sender.sent).toHaveLength(0);
  });
});

describe("push transports", () => {
  const message = (token: string, type: "expo" | "fcm" = "expo"): PushMessage => ({ token, type, title: "Today", body: "A line", data: { open: "today" } });
  const json = (value: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(value), { status, headers });

  it("Expo: batches by 100, maps tickets and HTTP errors", async () => {
    const sizes: number[] = [];
    const expo = new ExpoPushSender(undefined, (async (_url: string, init: RequestInit) => {
      const batch = JSON.parse(String(init.body)) as { to: string }[];
      sizes.push(batch.length);
      return json({ data: batch.map((m) => (m.to === "gone" ? { status: "error", details: { error: "DeviceNotRegistered" } } : { status: "ok", id: `id-${m.to}` })) });
    }) as typeof fetch);
    const results = await expo.send([...Array.from({ length: 100 }, (_, i) => message(`t${i}`)), message("gone")]);
    expect(sizes).toEqual([100, 1]);
    expect(results[0]).toEqual({ status: "ok", ticketId: "id-t0" });
    expect(results[100]).toEqual({ status: "invalid_token" });
    const busy = new ExpoPushSender(undefined, (async () => json({}, 429, { "retry-after": "30" })) as typeof fetch);
    expect(await busy.send([message("a")])).toEqual([{ status: "retry", retryAfterMs: 30000 }]);
    const bad = new ExpoPushSender(undefined, (async () => json({}, 400)) as typeof fetch);
    expect(await bad.send([message("a")])).toEqual([{ status: "failed", code: "http_400" }]);
    const slow = new ExpoPushSender(undefined, (async () => { throw new DOMException("slow", "TimeoutError"); }) as typeof fetch);
    expect(await slow.send([message("a")])).toEqual([{ status: "failed", code: "timeout" }]);
  });

  it("FCM: one access token for the batch, UNREGISTERED marks the token invalid", async () => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
    let tokens = 0;
    const fcm = new FcmPushSender({ project_id: "demo-project", client_email: "push@demo.test", private_key: privateKey }, (async (url: string, init: RequestInit) => {
      if (url.includes("oauth2")) { tokens++; return json({ access_token: "access", expires_in: 3600 }); }
      const sent = JSON.parse(String(init.body)).message;
      return sent.token === "gone" ? json({ error: { details: [{ errorCode: "UNREGISTERED" }] } }, 404) : json({ name: "projects/demo/messages/1" });
    }) as typeof fetch);
    expect(await fcm.send([message("ok", "fcm"), message("gone", "fcm")])).toEqual([{ status: "ok" }, { status: "invalid_token" }]);
    await fcm.send([message("ok", "fcm")]);
    expect(tokens).toBe(1);
    const live = new LivePushSender(new ExpoPushSender(undefined), undefined);
    expect([live.delivers("expo"), live.delivers("fcm")]).toEqual([true, false]);
    expect(await live.send([message(FCM_TOKEN, "fcm")])).toEqual([{ status: "failed", code: "not_configured" }]);
  });

  it("the dev transport logs a count only", async () => {
    const lines: object[] = [];
    await new LogPushSender({ info: (o) => lines.push(o) }).send([message(TOKEN)]);
    expect(lines).toEqual([{ count: 1 }]);
  });
});
