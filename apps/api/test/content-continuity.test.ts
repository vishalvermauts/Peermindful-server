import { afterAll, describe, expect, it } from "vitest";
import { type ModelGateway, type ModelRequest, type ModelResponse } from "@peermindful/intelligence";
import { OutlookResponse, TodayInsight } from "@peermindful/contracts";
import { call, consentBody, uid, userWithTiming, makeInternal, type Harness } from "./helpers.js";
import { seedTimingContext, setPriorities, startInsightHarness, UNCOPIED_CARD } from "./insight-helpers.js";

/** A65: what the person recorded yesterday or today reaches the page as plain facts, only with memory use; and a note per day ahead. */

const calls: ModelRequest<unknown>[] = [];
const gateway: ModelGateway = {
  async generate<T>(req: ModelRequest<T>): Promise<ModelResponse<T>> {
    calls.push(req as ModelRequest<unknown>);
    const parsed = req.output.parse({ ...UNCOPIED_CARD, highlight_phrase: "", highlight_source: "" });
    if (!parsed.ok) throw new Error(parsed.error);
    return { output: parsed.value, usage: { inputTokens: 1, outputTokens: 1 }, modelId: "m", provider: "p" };
  },
};

const open: Harness[] = [];
afterAll(async () => { for (const h of open) await h.close(); });

async function ready(memory: boolean) {
  const h = await startInsightHarness({}, { modelGateway: gateway });
  open.push(h);
  const u = uid();
  await makeInternal(h, u);
  await userWithTiming(h, u);
  await setPriorities(h, u, ["career"]);
  await seedTimingContext(h, u);
  if (memory) {
    const c = await call(h, u, "POST", "/v1/consents", consentBody("memory_personalisation"));
    expect(c.status).toBeLessThan(300);
  }
  return { h, u };
}

async function checkInYesterday(h: Harness, u: string): Promise<void> {
  const r = await call(h, u, "POST", "/v1/check-ins", { mood_label: "Flat", energy_label: "low" });
  expect(r.status).toBe(201);
  await h.db.withSystem((q) => q.query("UPDATE check_ins SET created_at = '2026-12-17T09:00:00Z' WHERE id=$1", [r.body.id]));
}

const cardPrompt = async (h: Harness, u: string): Promise<{ user: string; body: ReturnType<typeof TodayInsight.parse> }> => {
  calls.length = 0;
  const body = TodayInsight.parse((await call(h, u, "GET", "/v1/insights/today")).body);
  return { user: calls[0]!.user, body };
};

describe("continuity (A65)", () => {
  it("gives the model yesterday's check-in as a fact and lists it under Based on", async () => {
    const { h, u } = await ready(true);
    await checkInYesterday(h, u);
    const { user, body } = await cardPrompt(h, u);
    expect(user).toContain("Yesterday you checked in");
    expect(user).toContain("mood \\\"flat\\\"");
    if (body.state !== "ready") throw new Error("expected ready");
    expect(body.insight.evidence.some((e) => e.source.startsWith("Your check-in"))).toBe(true);
  });

  it("sends nothing of it without memory use, and nothing when there is nothing to send", async () => {
    const without = await ready(false);
    await checkInYesterday(without.h, without.u);
    expect((await cardPrompt(without.h, without.u)).user).not.toContain("continuity");
    const empty = await ready(true);
    expect((await cardPrompt(empty.h, empty.u)).user).not.toContain("continuity");
  });

  it("gives yesterday's answer to the page, never its note", async () => {
    const { h, u } = await ready(true);
    const first = TodayInsight.parse((await call(h, u, "GET", "/v1/insights/today")).body);
    if (first.state !== "ready") throw new Error("expected ready");
    await call(h, u, "POST", `/v1/insights/${first.insight.id}/fit`, { verdict: "partly", note: "Private words about the morning" });
    h.clock.now = new Date("2026-12-19T02:00:00.000Z");
    await seedTimingContext(h, u, undefined, "2026-12-19");
    const { user } = await cardPrompt(h, u);
    expect(user).toContain("Yesterday you said the page partly fitted.");
    expect(user).not.toContain("Private words");
    // Yesterday's highlighted lines go with it, so today's page does not reuse them.
    expect(user).toContain(UNCOPIED_CARD.story[2]!.split(/(?<=\.)\s/)[0]);
  });
});

describe("the days ahead (A65)", () => {
  it("has one different sentence for each of the seven days", async () => {
    const { h, u } = await ready(false);
    const body = OutlookResponse.parse((await call(h, u, "GET", "/v1/outlook")).body);
    if (body.state !== "ready") throw new Error("expected ready");
    const notes = body.week.map((d) => d.note);
    expect(notes.every((n) => typeof n === "string" && n.length > 0 && !n.includes("{"))).toBe(true);
    expect(new Set(notes).size).toBe(7);
  });
  it("stays optional for a server that does not send it", () => {
    const day = { date: "2026-12-18", flavour: "a steady day" };
    const season = { label: "Steady", start: "2026-12-18", end: "2026-12-30", title: "t", body: "b", days_left: 12 };
    expect(OutlookResponse.safeParse({ state: "ready", copy: "catalogue", current: season, seasons: [], week: Array.from({ length: 7 }, () => day) }).success).toBe(true);
  });
});
