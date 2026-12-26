import { afterEach, describe, expect, it } from "vitest";
import { needsOpenVenue, TIMING_SOURCE, type ModelGateway, type ModelRequest, type ModelResponse } from "@peermindful/intelligence";
import type { PushMessage, PushResult, PushSender } from "../src/push/sender.js";
import { call, uid, userIdOf, type Harness } from "./helpers.js";
import { internalUserWithTiming, seedTimingContext, setPriorities, startInsightHarness, type AppExtras } from "./insight-helpers.js";

/** Regression tests for the server findings of the A67 phone audit (PA-08, PA-09, PA-12, PA-13). */

const open: Harness[] = [];
afterEach(async () => { for (const h of open.splice(0)) await h.close(); });
async function start(env: Record<string, string> = {}, extras: AppExtras = {}) {
  const h = await startInsightHarness(env, extras);
  open.push(h);
  return h;
}

/** A model that suggests a market whatever the date. */
const marketGateway: ModelGateway = {
  async generate<T>(req: ModelRequest<T>): Promise<ModelResponse<T>> {
    const line = "You may like to get one small thing ready before the rest of the week begins.";
    const parsed = req.output.parse({
      area: "home", headline: "You may be readier than you think", teaser: `${line} Today could suit a quiet start on it.`,
      highlight_phrase: "", highlight_source: "", story: [line, line, line, `${line} What would help most?`],
      try: ["Visit a market", "Tidy one area", "Water the plants"], skip: ["Making big plans", "Starting new tasks", "Checking email"],
      area_lines: { work: "Leave work until later.", people: "Spend time with someone.", home: "Make home comfortable.", energy: "Rest before you need to." },
    });
    if (!parsed.ok) throw new Error(parsed.error);
    return { output: parsed.value, usage: { inputTokens: 1, outputTokens: 1, costMicros: 1 }, modelId: "fake-model", provider: "fake" };
  },
};

describe("PA-09: setup never conflicts with itself", () => {
  it("answers a stale write that asks for what is already stored, without writing, and still refuses a real conflict", async () => {
    const h = await start();
    const u = uid();
    const first = (await call(h, u, "GET", "/v1/me")).body;
    const saved = await call(h, u, "PATCH", "/v1/me", { version: first.version, country: "GB", timezone: "Europe/London" });
    expect(saved.status).toBe(200);
    // The app's time zone sync, still holding the profile it read before the country was saved.
    const stale = await call(h, u, "PATCH", "/v1/me", { version: first.version, timezone: "Europe/London" });
    expect(stale.status).toBe(200);
    expect(stale.body).toEqual(saved.body);
    const real = await call(h, u, "PATCH", "/v1/me", { version: first.version, timezone: "Asia/Kolkata" });
    expect(real.status).toBe(409);
    expect(real.body.error.details.server).toMatchObject({ version: saved.body.version, timezone: "Europe/London" });
    const mixed = await call(h, u, "PATCH", "/v1/me", { version: first.version, timezone: "Europe/London", country: "AU" });
    expect(mixed.status).toBe(409);
  });
});

describe("PA-08: today is worked out from the member's time zone at request time", () => {
  it("follows a changed time zone and a moving clock without a new session", async () => {
    const h = await start();
    const u = uid();
    await setPriorities(h, u, ["career"]);
    h.clock.now = new Date("2026-12-22T19:00:00Z");
    const date = async () => (await call(h, u, "GET", "/v1/insights/today")).body.local_date;
    expect(await date()).toBe("2026-12-22"); // no time zone sent yet: UTC
    await setPriorities(h, u, ["career"], "Australia/Sydney");
    expect(await date()).toBe("2026-12-23");
    h.clock.now = new Date("2026-12-23T13:30:00Z");
    expect(await date()).toBe("2026-12-24");
  });
});

describe("PA-12 and PA-13 on the served page", () => {
  it("names the birth details once and swaps a market on Christmas Day", async () => {
    const h = await start({}, { modelGateway: marketGateway });
    h.clock.now = new Date("2026-12-25T11:00:00Z");
    const u = uid();
    await internalUserWithTiming(h, u);
    await seedTimingContext(h, u, undefined, "2026-12-25");
    const first = await call(h, u, "GET", "/v1/insights/today");
    expect(first.body.insight.evidence.find((e: { kind: string }) => e.kind === "timing").source).toBe(TIMING_SOURCE);
    expect(first.body.insight.why).not.toContain("timing profile");
    const card = first.body.insight.today_card;
    expect(card.try.some(needsOpenVenue)).toBe(false);
    // A page written before this rule, or in advance, still reads right when it is served.
    const id = await userIdOf(h, u);
    await h.db.withSystem((q) => q.query("UPDATE insights SET today_card = jsonb_set(today_card, '{try,0}', '\"Visit a market\"'::jsonb) WHERE user_id=$1", [id]));
    const again = await call(h, u, "GET", "/v1/insights/today");
    expect(again.body.insight.today_card.try).toHaveLength(3);
    expect(again.body.insight.today_card.try).not.toContain("Visit a market");
  });
});

describe("PA-13: the fit question is not pushed before 05:00", () => {
  it("holds back an evening reminder set for the small hours", async () => {
    const sent: PushMessage[] = [];
    const sender: PushSender = {
      delivers: () => true,
      send: async (m: PushMessage[]): Promise<PushResult[]> => { sent.push(...m); return m.map(() => ({ status: "ok" })); },
      receipts: async () => new Map(),
    };
    const h = await start({ PUSH_ENABLED: "true", PUSH_INTERVAL_MS: "3600000", PUSH_QUIET_START: "00:00", PUSH_QUIET_END: "00:00" }, { pushSender: sender });
    const u = uid();
    await call(h, u, "GET", "/v1/me");
    const register = (evening_time: string) => call(h, u, "PUT", "/v1/me/push-registrations", {
      token: "ExponentPushToken[abcdefghijklmnopqrstuv]", token_type: "expo", platform: "android", app_version: "1.0.0", timezone: "UTC",
      morning_enabled: false, morning_time: "08:30", evening_enabled: true, evening_time,
    });
    expect((await register("00:30")).status).toBe(200);
    h.clock.now = new Date("2026-12-18T00:30:00Z");
    await h.app.pushScheduler!.tick();
    expect(sent).toHaveLength(0);
    await register("05:00");
    h.clock.now = new Date("2026-12-18T05:00:00Z");
    await h.app.pushScheduler!.tick();
    expect(sent.map((m) => m.title)).toEqual(["Did today fit?"]);
  });
});
