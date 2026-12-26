import { afterAll, describe, expect, it } from "vitest";
import { GatewayError, type ModelGateway, type ModelRequest, type ModelResponse } from "@peermindful/intelligence";
import { AgentStreamEvent, createSseParser, TodayInsight } from "@peermindful/contracts";
import { call, makeInternal, uid, userWithTiming, type Harness } from "./helpers.js";
import { CAREER_PREP, seedTimingContext, setPriorities, startInsightHarness, type AppExtras, UNCOPIED_CARD } from "./insight-helpers.js";

/**
 * DEC-070: a user with personal timing and a priority gets a full page from the first minute, with no goal. These tests
 * use a scripted gateway (no network) and check what is stored and returned.
 */

const OUTLOOK_CARD = {
  area: "work",
  headline: "You may be readier than you think",
  teaser: "You may want the preparation to be complete before you trust it, and that can keep you waiting. Today suits gathering what you already have for work, and noticing how much is there.",
  highlight_phrase: "",
  highlight_source: "",
  story: [...UNCOPIED_CARD.story],
  try: ["Gather materials", "Sort old notes", "Plan one step"],
  skip: ["Overloading the list", "Starting everything", "Waiting for perfect"],
  area_lines: {
    work: "Worth gathering the materials for your next task.",
    people: "Try asking a colleague for a quick view.",
    home: "Leave room to clear one surface and set up your workspace.",
    energy: "Go easy on the preparation and keep it short and steady.",
  },
} as const;

/** One scripted reply per call, from a function of the request. Records every request for assertions. */
function scripted(replies: Array<(req: ModelRequest<unknown>) => unknown>): { gateway: ModelGateway; calls: ModelRequest<unknown>[] } {
  const calls: ModelRequest<unknown>[] = [];
  const gateway: ModelGateway = {
    async generate<T>(req: ModelRequest<T>): Promise<ModelResponse<T>> {
      calls.push(req as ModelRequest<unknown>);
      const next = replies[calls.length - 1] ?? replies[replies.length - 1];
      if (next === undefined) throw new GatewayError("unavailable", "no scripted reply");
      const parsed = req.output.parse(next(req as ModelRequest<unknown>));
      if (!parsed.ok) throw new GatewayError("invalid_output", parsed.error);
      return { output: parsed.value, usage: { inputTokens: 300, outputTokens: 400, costMicros: 900 }, modelId: "fake-model", provider: "fake" };
    },
  };
  return { gateway, calls };
}

const open: Harness[] = [];
afterAll(async () => { for (const h of open) await h.close(); });

async function start(extras: AppExtras = {}) {
  const h = await startInsightHarness({}, extras);
  open.push(h);
  return h;
}

describe("DEC-070: a page from birth data and priorities, with no goal", () => {
  it("a ready timing profile and a priority give a full outlook card, with no goal and no invented highlight", async () => {
    const s = scripted([() => OUTLOOK_CARD]);
    const h = await start({ modelGateway: s.gateway });
    const u = uid();
    await makeInternal(h, u); // the engine profile is resolved for internal accounts in this harness, as in insights.test.ts
    await userWithTiming(h, u);
    await setPriorities(h, u, ["career"]);
    await seedTimingContext(h, u, [CAREER_PREP]);
    const body = TodayInsight.parse((await call(h, u, "GET", "/v1/insights/today")).body);
    if (body.state !== "ready") throw new Error(`expected ready, got ${body.state}`);
    const card = body.insight.today_card;

    if (card?.kind !== "full") throw new Error("expected a full card");
    expect(card.kind).toBe("full");
    expect(card.headline).toBe(OUTLOOK_CARD.headline);
    expect(card.story).toHaveLength(4);
    expect(card.highlight_phrase).toBe("");
    expect(card.area_lines.work).toBe(OUTLOOK_CARD.area_lines.work);
    expect(body.insight.content).toBe(card.teaser);
    expect(body.insight.evidence).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "timing", source: "Your birth details" })]));
    expect(s.calls).toHaveLength(1);
    // The outlook prompt tells the model what kind of day it is, and carries no goal.
    expect(s.calls[0]!.user).toContain("timing_hint");
    expect(s.calls[0]!.user).not.toMatch(/"goal"/);
    expect(JSON.stringify(body)).not.toMatch(/astrolog|zodiac|sidereal|tropical|nakshatra|mercury|retrograde/i);
  });

  it("the same ready user is served the stored card on the next read, with no second model call", async () => {
    const s = scripted([() => OUTLOOK_CARD]);
    const h = await start({ modelGateway: s.gateway });
    const u = uid();
    await makeInternal(h, u); // the engine profile is resolved for internal accounts in this harness, as in insights.test.ts
    await userWithTiming(h, u);
    await setPriorities(h, u, ["career"]);
    await seedTimingContext(h, u, [CAREER_PREP]);
    const first = TodayInsight.parse((await call(h, u, "GET", "/v1/insights/today")).body);
    const second = TodayInsight.parse((await call(h, u, "GET", "/v1/insights/today")).body);
    expect(first.state === "ready" && second.state === "ready" && second.insight.id === first.insight.id).toBe(true);
    expect(s.calls).toHaveLength(1);
  });

  it("a DOB-only user with no priorities, no goals and a quiet today returns 200 ready instead of 500 empty", async () => {
    const h = await start();
    const u = uid();
    await makeInternal(h, u);
    await userWithTiming(h, u);
    await seedTimingContext(h, u, [], "2026-12-18");
    await seedTimingContext(h, u, [CAREER_PREP], "2026-12-19");
    const res = await call(h, u, "GET", "/v1/insights/today");
    expect(res.status, res.raw).toBe(200);
    const body = TodayInsight.parse(res.body);
    if (body.state !== "ready") throw new Error(`expected ready, got ${body.state}`);
    expect(body.insight.content.length).toBeGreaterThan(20);
    expect(body.insight.why).toContain("your Preparing stretch");
    expect(JSON.stringify(body)).not.toMatch(/astrolog|zodiac|sidereal|tropical|nakshatra|mercury|retrograde/i);
  });
});

/** Parses the SSE body of POST /v1/agent/stream into its events. */
function eventsOf(raw: string): AgentStreamEvent[] {
  const parser = createSseParser();
  return parser.push(raw).map((f) => AgentStreamEvent.parse({ event: f.event, data: JSON.parse(f.data) }));
}

const REPLY = "Conversations that wait tend to grow heavier in the mind. It could help to write down the first sentence you would say.";
/** A short message is mirrored back (golden persona eval 2026-12, gap 2), so its scripted reply uses the member's word. */
const replyTo = (content: string): string => (content.includes(" ") ? REPLY : `On ${content}: it could help to write down one sentence about it.`);

describe("DEC-070: Reflect answers ordinary messages; clarify is for unclear input only", () => {
  const ask = async (h: Harness, who: string, content: string) => {
    const conv = await call(h, who, "POST", "/v1/conversations", {});
    const msg = await call(h, who, "POST", `/v1/conversations/${conv.body.id}/messages`, { content });
    const r = await call(h, who, "POST", "/v1/agent/stream", { conversation_id: conv.body.id, message_id: msg.body.message.id });
    return eventsOf(r.raw);
  };
  const replyText = (evs: AgentStreamEvent[]) => evs.flatMap((e) => (e.event === "delta" ? [e.data.text] : [])).join("");

  it.each(["I keep putting off a hard conversation at work", "career", "relationships"])("%j gets a model reply, not the clarifying question", async (content) => {
    const s = scripted([() => ({ sentences: [{ text: replyTo(content), evidence: [] }] })]);
    const h = await start({ modelGateway: s.gateway });
    const u = uid();
    await setPriorities(h, u, ["career"]);
    const evs = await ask(h, u, content);
    expect(evs.at(-1)).toMatchObject({ event: "done", data: { kind: "reply" } });
    expect(replyText(evs)).toBe(replyTo(content));
    expect(s.calls).toHaveLength(1);
  });

  it.each(["hmm", "?", "ok"])("%j is unclear and gets the clarifying question with no model call", async (content) => {
    const s = scripted([() => ({ sentences: [{ text: REPLY, evidence: [] }] })]);
    const h = await start({ modelGateway: s.gateway });
    const u = uid();
    const evs = await ask(h, u, content);
    expect(evs.at(-1)).toMatchObject({ event: "done", data: { kind: "clarify" } });
    expect(s.calls).toHaveLength(0);
  });
});
