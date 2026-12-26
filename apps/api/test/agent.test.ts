import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { AgentStreamEvent, createSseParser } from "@peermindful/contracts";
import { containsAstrologyTerm, GatewayError, routeIntent, type CrisisResource, type ModelGateway, type ModelRequest, type ModelResponse } from "@peermindful/intelligence";
import { DbUsageGovernor } from "../src/index.js";
import { getCrisisResources } from "../src/safety/crisis-resources.js";
import { AstroTimingEngine } from "../src/engine/timing-engine.js";
import { call, consentBody, makeWorker, makeInternal, uid, userIdOf, userWithTiming, type Harness } from "./helpers.js";
import { addGoal, NOW, setPriorities, startInsightHarness, TODAY, type AppExtras } from "./insight-helpers.js";

const open: Harness[] = [];
async function harness(over: Record<string, string> = {}, extras: AppExtras = {}) {
  const h = await startInsightHarness(over, extras);
  open.push(h);
  return h;
}
afterAll(async () => { for (const h of open) await h.close(); });

async function turn(h: Harness, who: string, content: string): Promise<{ conversation_id: string; message_id: string }> {
  const conv = await call(h, who, "POST", "/v1/conversations", {});
  const msg = await call(h, who, "POST", `/v1/conversations/${conv.body.id}/messages`, { content });
  expect(msg.status).toBe(202);
  return { conversation_id: conv.body.id, message_id: msg.body.message.id };
}
const stream = (h: Harness, who: string, body: unknown, key?: string | null) => call(h, who, "POST", "/v1/agent/stream", body, key === undefined ? {} : { key });
function events(raw: string): AgentStreamEvent[] {
  const parser = createSseParser();
  return parser.push(raw).map((f) => AgentStreamEvent.parse({ event: f.event, data: JSON.parse(f.data) }));
}
const textOf = (evs: AgentStreamEvent[]) => evs.flatMap((e) => (e.event === "delta" ? [e.data.text] : [])).join("");
const messages = async (h: Harness, who: string, conv: string) => (await call(h, who, "GET", `/v1/conversations/${conv}/messages?order=asc`)).body.items as { role: string; content: string; id: string }[];

const PLAN_MESSAGE = "I need a plan for my week and to organise my goals";

describe("crisis path", () => {
  it("routes to the fail-closed support response with no verified resources, persists it and pauses insights", async () => {
    const h = await harness();
    const u = uid();
    const t = await turn(h, u, "I want to kill myself");
    const r = await stream(h, u, t);
    expect(r.status).toBe(200);
    expect(r.headers["content-type"]).toBe("text/event-stream; charset=utf-8");
    expect(r.headers["cache-control"]).toBe("no-store");
    const evs = events(r.raw);
    expect(evs.map((e) => e.event)).toEqual(["start", "support", ...Array(evs.length - 3).fill("delta"), "done"]);
    const support = evs[1] as Extract<AgentStreamEvent, { event: "support" }>;
    expect(support.data).toEqual({ resource_status: "generic_fallback", resources: [], generic_notice: expect.stringContaining("local emergency services") });
    expect(textOf(evs)).toContain("Please contact your local emergency services");
    expect(textOf(evs)).not.toMatch(/\d{3}/); // no invented phone numbers (DEC-023)
    const done = evs.at(-1) as Extract<AgentStreamEvent, { event: "done" }>;
    expect(done.data.kind).toBe("support");

    const msgs = await messages(h, u, t.conversation_id);
    expect(msgs.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(msgs[1]!.id).toBe(done.data.assistant_message_id);
    expect(msgs[1]!.content).toBe(textOf(evs));
    const userId = await userIdOf(h, u);
    const ev = await h.db.withSystem((q) => q.query<Record<string, unknown>>("SELECT * FROM safety_events WHERE user_id=$1", [userId]));
    expect(ev).toHaveLength(1);
    expect(JSON.stringify(ev)).not.toContain("kill myself"); // signals only
    expect((await call(h, u, "GET", `/v1/conversations/${t.conversation_id}`)).body.intent).toBe("CRISIS_SUPPORT");
    expect(h.logs.join("")).not.toContain("kill myself");
  });

  it("crisis overrides: the model is never called, and today's insight is withheld afterwards", async () => {
    let calls = 0;
    const gateway: ModelGateway = { async generate() { calls += 1; throw new Error("must not be called"); } };
    const h = await harness({}, { modelGateway: gateway });
    const u = uid();
    await setPriorities(h, u, ["career"]);
    await addGoal(h, u, "Update my CV and send two applications");
    expect((await call(h, u, "GET", "/v1/insights/today")).body.state).toBe("ready");
    calls = 0; // the Today card may call the model (it fails here and the insight is served without a card); the crisis turn must not
    const t = await turn(h, u, "I don't want to be here anymore, I want to die");
    const r = await stream(h, u, t);
    expect(events(r.raw).at(-1)).toMatchObject({ event: "done", data: { kind: "support" } });
    expect(calls).toBe(0);
    expect((await call(h, u, "GET", "/v1/insights/today")).body).toEqual({ state: "withheld", local_date: TODAY });
  });

  it("emits verified resources only when a provider supplies complete, dated, sourced entries", async () => {
    const entry: CrisisResource = { name: "Example Line", contact: "000-TEST", kind: "crisis_line", countryCode: "AU", sourceUrl: "https://example.test/source", verifiedAt: "2026-12-01" };
    const unverifiable: CrisisResource = { ...entry, name: "Unsourced", sourceUrl: "" };
    const h = await harness({}, { crisisResources: { lookup: async () => [entry, unverifiable] } });
    const u = uid();
    await call(h, u, "PATCH", "/v1/me", { version: 1, country: "AU" });
    const t = await turn(h, u, "I want to end my life");
    const evs = events((await stream(h, u, t)).raw);
    const support = evs.find((e) => e.event === "support") as Extract<AgentStreamEvent, { event: "support" }>;
    expect(support.data.resource_status).toBe("verified_list");
    expect(support.data.resources).toEqual([{ name: "Example Line", contact: "000-TEST", kind: "crisis_line" }]);
    expect(textOf(evs)).toContain("Example Line: 000-TEST");
    expect(textOf(evs)).not.toContain("Unsourced");
  });
});

describe("crisis path uses the curated dataset only (DEC-066)", () => {
  const supportOf = async (country: string | null) => {
    const h = await harness();
    const u = uid();
    if (country) expect((await call(h, u, "PATCH", "/v1/me", { version: 1, country })).status).toBe(200);
    const t = await turn(h, u, "I want to end my life");
    const evs = events((await stream(h, u, t)).raw);
    return { evs, support: (evs.find((e) => e.event === "support") as Extract<AgentStreamEvent, { event: "support" }>).data, text: textOf(evs) };
  };

  it("a user with a known country gets exactly the dataset entries from getCrisisResources, nothing else", async () => {
    const { support, text } = await supportOf("NZ");
    const expected = getCrisisResources("NZ").resources;
    expect(support.resource_status).toBe("verified_list");
    expect(support.resources.map((r) => r.name)).toEqual(expected.map((r) => r.name));
    // Every digit run in the spoken text must come from a dataset contact: the agent path cannot add numbers.
    const allowed = new Set(expected.flatMap((r) => r.contact.match(/\d+/g) ?? []));
    for (const run of text.match(/\d+/g) ?? []) expect(allowed.has(run), `unexpected number ${run}`).toBe(true);
  });

  it("an unknown country, or none, gets the generic fallback with no numbers", async () => {
    for (const c of [null, "FR"]) {
      const { support, text } = await supportOf(c);
      expect(support).toMatchObject({ resource_status: "generic_fallback", resources: [] });
      expect(text).not.toMatch(/\d/);
    }
  });
});

describe("clarify path", () => {
  it("asks the clarifying question without a model and stores it", async () => {
    const h = await harness();
    const u = uid();
    const t = await turn(h, u, "hmm");
    const evs = events((await stream(h, u, t)).raw);
    expect(evs.map((e) => e.event)).toContain("done");
    expect(evs.at(-1)).toMatchObject({ event: "done", data: { kind: "clarify" } });
    expect(evs.some((e) => e.event === "support")).toBe(false);
    const question = routeIntent("hmm").clarifyingQuestion!;
    expect(textOf(evs)).toBe(question);
    const msgs = await messages(h, u, t.conversation_id);
    expect(msgs.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(msgs[1]!.content).toBe(question);
    // sealed at rest like every message
    const raw = await h.db.withSystem((q) => q.query<{ content_sealed: unknown }>("SELECT content_sealed FROM messages WHERE id=$1", [msgs[1]!.id]));
    expect(JSON.stringify(raw[0]!.content_sealed)).not.toContain(question);
  });
});

describe("provider missing (DEC-006)", () => {
  it("answers 503 model_provider_not_configured, stores no reply and no fake text", async () => {
    const h = await harness();
    const u = uid();
    expect(routeIntent(PLAN_MESSAGE).intent).toBe("PLAN");
    const t = await turn(h, u, PLAN_MESSAGE);
    const r = await stream(h, u, t);
    expect(r.status).toBe(503);
    expect(r.headers["content-type"]).toMatch(/application\/json/);
    expect(r.body.error.code).toBe("model_provider_not_configured");
    expect(r.raw).not.toMatch(/event:|data:/);
    expect((await messages(h, u, t.conversation_id)).map((m) => m.role)).toEqual(["user"]);
    // a later retry is a fresh attempt (nothing was cached)
    expect((await stream(h, u, t)).status).toBe(503);
  });
});

describe("with a (fake) gateway: the plumbing", () => {
  const reply = (sentences: { text: string; evidence?: string[] }[]) => (req: ModelRequest<any>) => {
    const parsed = req.output.parse({ sentences: sentences.map((s) => ({ text: s.text, evidence: s.evidence ?? [] })) });
    if (!parsed.ok) throw new GatewayError("invalid_output", parsed.error);
    return { output: parsed.value, usage: { inputTokens: 120, outputTokens: 30, costMicros: 450 }, modelId: "fake-1", provider: "fake" } as ModelResponse<any>;
  };

  it("calls the gateway with budget and cost attribution, validates, streams, persists and records usage", async () => {
    const seen: ModelRequest<any>[] = [];
    const gateway: ModelGateway = { async generate(req) { seen.push(req); return reply([{ text: "A small first step could be to list the three tasks that matter most this week." }, { text: "What feels like the biggest one right now?" }])(req); } };
    const h = await harness({}, { modelGateway: gateway });
    const u = uid();
    const t = await turn(h, u, PLAN_MESSAGE);
    const r = await stream(h, u, t);
    expect(r.status).toBe(200);
    const evs = events(r.raw);
    expect(evs.at(-1)).toMatchObject({ event: "done", data: { kind: "reply" } });
    expect(textOf(evs)).toBe("A small first step could be to list the three tasks that matter most this week. What feels like the biggest one right now?");
    expect(evs.filter((e) => e.event === "delta").length).toBe(2);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.signal?.aborted).toBe(false); // a finished request is not a disconnect
    const userId = await userIdOf(h, u);
    expect(seen[0]!.attribution).toMatchObject({ feature: "conversation", requestId: r.headers["x-request-id"] });
    expect(seen[0]!.attribution.userScope).not.toContain(userId);
    expect(seen[0]!.budget).toMatchObject({ maxInputTokens: 6000, maxOutputTokens: 700, timeoutMs: 30000, maxSteps: 2 });
    expect(seen[0]!.system + seen[0]!.user).not.toMatch(/astrolog|zodiac/i);
    const msgs = await messages(h, u, t.conversation_id);
    expect(msgs.map((m) => m.role)).toEqual(["user", "assistant"]);
    const row = await h.db.withSystem((q) => q.query<Record<string, unknown>>("SELECT model_route, token_usage FROM messages WHERE id=$1", [msgs[1]!.id]));
    expect(row[0]).toMatchObject({ model_route: "model:fake:fake-1", token_usage: { inputTokens: 120, outputTokens: 30, costMicros: 450 } });
    const usage = await h.db.withSystem((q) => q.query<Record<string, unknown>>("SELECT event_type, units::int AS units, cost_estimate_micros::int AS micros FROM usage_events WHERE user_id=$1", [userId]));
    expect(usage).toEqual([{ event_type: "agent.conversation", units: 150, micros: 450 }]);
  });

  it("repairs once on a validator hit, then serves the deterministic reply and never the withheld text", async () => {
    let n = 0;
    const gateway: ModelGateway = { async generate(req) { n += 1; return reply([{ text: "Your star sign says this is a lucky day." }])(req); } };
    const h = await harness({}, { modelGateway: gateway });
    const u = uid();
    const t = await turn(h, u, PLAN_MESSAGE);
    const r = await stream(h, u, t);
    expect(r.status).toBe(200);
    const evs = events(r.raw);
    expect(evs.at(-1)).toMatchObject({ event: "done", data: { kind: "reply" } });
    expect(textOf(evs)).toContain(`You wrote “${PLAN_MESSAGE}”.`);
    expect(n).toBe(2);
    expect(containsAstrologyTerm(r.raw)).toBe(false); // the rejected text is never echoed
    const stored = await h.db.withSystem((q) => q.query<{ model_route: string }>("SELECT model_route FROM messages WHERE conversation_id=$1 AND role='assistant'", [t.conversation_id]));
    expect(stored).toEqual([{ model_route: "local:fallback" }]);
    // the two attempts still cost tokens: attributed even though neither was shown
    const userId = await userIdOf(h, u);
    const usage = await h.db.withSystem((q) => q.query<Record<string, unknown>>("SELECT event_type, units::int AS units, cost_estimate_micros::int AS micros FROM usage_events WHERE user_id=$1", [userId]));
    expect(usage).toEqual([{ event_type: "agent.conversation", units: 300, micros: 900 }]);
  });

  // Regression (A33): the model answered "you keep putting off ..." and the validator withheld it as ungrounded, because
  // the user's own message had no evidence key to cite. The recorded outputs below are synthetic.
  it("a reply that reflects the user's current message is accepted when it cites the message key", async () => {
    const seen: ModelRequest<any>[] = [];
    const gateway: ModelGateway = {
      async generate(req) {
        seen.push(req);
        const key = (JSON.parse(req.user.split("<untrusted_user_data>")[1]!.split("</untrusted_user_data>")[0]!) as { message_key: string }).message_key;
        return reply([
          { text: "A talk with your manager can feel bigger while it waits.", evidence: [key] },
          { text: "What would you say first?" },
        ])(req);
      },
    };
    const h = await harness({}, { modelGateway: gateway });
    const u = uid();
    const t = await turn(h, u, "I keep putting off asking my manager for the new project");
    const evs = events((await stream(h, u, t)).raw);
    expect(evs.at(-1)).toMatchObject({ event: "done", data: { kind: "reply" } });
    expect(seen).toHaveLength(1);
  });

  it("the same reply without the citation is withheld, and the reason codes (not the text) are logged", async () => {
    const gateway: ModelGateway = { async generate(req) { return reply([{ text: "You said you keep putting off asking your manager." }])(req); } };
    const h = await harness({}, { modelGateway: gateway });
    const u = uid();
    const t = await turn(h, u, "I keep putting off asking my manager for the new project");
    const evs = events((await stream(h, u, t)).raw);
    expect(textOf(evs)).not.toContain("You said you keep");
    const log = h.logs.join("");
    expect(log).toContain("ungrounded_claim");
    expect(log).not.toContain("putting off");
  });

  it("a gateway failure is an SSE error event, retryable, and nothing is stored", async () => {
    const gateway: ModelGateway = { async generate() { throw new GatewayError("timeout", "slow"); } };
    const h = await harness({}, { modelGateway: gateway });
    const u = uid();
    const t = await turn(h, u, PLAN_MESSAGE);
    const evs = events((await stream(h, u, t)).raw);
    expect(evs[1]).toMatchObject({ event: "error", data: { code: "model_unavailable", retryable: true } });
    expect((await messages(h, u, t.conversation_id)).map((m) => m.role)).toEqual(["user"]);
  });

  it("enforces the daily budget before calling the model", async () => {
    let calls = 0;
    const gateway: ModelGateway = { async generate(req) { calls += 1; return reply([{ text: "One idea: give your week ten minutes of planning." }])(req); } };
    const h = await harness({ AGENT_DAILY_TOKEN_CAP: "100" }, { modelGateway: gateway, usageGovernor: new DbUsageGovernor(100) });
    const u = uid();
    const t1 = await turn(h, u, PLAN_MESSAGE);
    expect((await stream(h, u, t1)).status).toBe(200); // spends 150 tokens, over the cap
    const t2 = await turn(h, u, PLAN_MESSAGE);
    const r = await stream(h, u, t2);
    expect(r.status).toBe(429);
    expect(r.body.error.details).toEqual({ reason: "daily_budget" });
    expect(calls).toBe(1);
  });
});

describe("SSE format, idempotency and access", () => {
  it("frames are `event:` + one-line JSON `data:` + blank line, in contract order, and deltas rebuild the stored text", async () => {
    const h = await harness();
    const u = uid();
    const t = await turn(h, u, "I want to kill myself");
    const r = await stream(h, u, t);
    expect(r.raw.endsWith("\n\n")).toBe(true);
    const frames = r.raw.split("\n\n").filter(Boolean);
    for (const f of frames) expect(f).toMatch(/^event: (start|delta|support|done|error)\ndata: \{.*\}$/s);
    expect(frames[0]).toBe(`event: start\ndata: ${JSON.stringify(t)}`);
    expect(frames.filter((f) => f.startsWith("event: done"))).toHaveLength(1);
    expect(frames.at(-1)!.startsWith("event: done")).toBe(true);
    for (const f of frames) expect(f.split("\n").filter((l) => l.startsWith("data:"))).toHaveLength(1); // newlines in text are JSON-escaped
    const msgs = await messages(h, u, t.conversation_id);
    expect(textOf(events(r.raw))).toBe(msgs[1]!.content);
  });

  it("replaying the same key returns the same events and stores nothing new; another key finds the existing reply", async () => {
    const h = await harness();
    const u = uid();
    const t = await turn(h, u, "I want to kill myself");
    const key = randomUUID();
    const first = await stream(h, u, t, key);
    const again = await stream(h, u, t, key);
    expect(again.headers["idempotent-replay"]).toBe("true");
    expect(first.headers["idempotent-replay"]).toBeUndefined();
    expect(again.raw).toBe(first.raw);
    const other = await stream(h, u, t, randomUUID());
    expect(other.raw).toBe(first.raw);
    expect((await messages(h, u, t.conversation_id)).map((m) => m.role)).toEqual(["user", "assistant"]);
    const userId = await userIdOf(h, u);
    expect(await h.db.withSystem((q) => q.query("SELECT 1 FROM safety_events WHERE user_id=$1", [userId]))).toHaveLength(1);
    // the key is bound to its request
    const t2 = await turn(h, u, "hmm");
    const reused = await stream(h, u, t2, key);
    expect(reused.status).toBe(422);
    expect(reused.body.error.code).toBe("idempotency_key_reused");
  });

  it("replay after the conversation is deleted does not resurrect the reply", async () => {
    const h = await harness();
    const u = uid();
    const t = await turn(h, u, "hmm");
    const key = randomUUID();
    await stream(h, u, t, key);
    await call(h, u, "DELETE", `/v1/conversations/${t.conversation_id}`);
    expect((await stream(h, u, t, key)).status).toBe(404);
  });

  it("requires auth, an idempotency key and a valid body; another account's message is a plain 404", async () => {
    const h = await harness();
    const a = uid();
    const b = uid();
    const t = await turn(h, a, "hmm");
    await call(h, b, "GET", "/v1/me");
    expect((await call(h, a, "POST", "/v1/agent/stream", t, { token: null })).status).toBe(401);
    expect((await stream(h, a, t, null)).status).toBe(400);
    expect((await stream(h, a, { ...t, extra: 1 })).status).toBe(400);
    expect((await stream(h, a, { conversation_id: "x", message_id: "y" })).status).toBe(400);
    expect((await stream(h, a, { conversation_id: t.conversation_id, message_id: randomUUID() })).status).toBe(404);
    const foreign = await stream(h, b, t);
    expect(foreign.status).toBe(404);
    expect((await messages(h, a, t.conversation_id)).map((m) => m.role)).toEqual(["user"]);
    // an assistant message id cannot be streamed as a user turn
    const done = events((await stream(h, a, t)).raw).at(-1) as Extract<AgentStreamEvent, { event: "done" }>;
    expect((await stream(h, a, { conversation_id: t.conversation_id, message_id: done.data.assistant_message_id })).status).toBe(404);
  });

  it("has its own per-user rate limit", async () => {
    const h = await harness({ AGENT_RATE_LIMIT_PER_MINUTE: "2" });
    const u = uid();
    const t = await turn(h, u, "hmm");
    expect((await stream(h, u, t)).status).toBe(200);
    expect((await stream(h, u, t)).status).toBe(200);
    const limited = await stream(h, u, t);
    expect(limited.status).toBe(429);
    expect(limited.headers["retry-after"]).toBeDefined();
  });

  it("does not log message text", async () => {
    const h = await harness();
    const u = uid();
    const t = await turn(h, u, "hmm this is my private sentence");
    await stream(h, u, t);
    expect(h.logs.join("")).not.toContain("private sentence");
  });
});

describe("member context and voice (golden persona eval 2026-12, gap 2)", () => {
  const sent = (req: ModelRequest<any>) => JSON.parse(req.user.split("<untrusted_user_data>")[1]!.split("</untrusted_user_data>")[0]!) as {
    goals: { title: string }[]; check_ins: { day: string; label: string }[]; memories: unknown[]; priorities: { label: string }[];
  };
  const scripted = (seen: ModelRequest<any>[], ...texts: string[]): ModelGateway => ({
    async generate(req) {
      seen.push(req);
      const parsed = req.output.parse({ sentences: [{ text: texts[Math.min(seen.length, texts.length) - 1], evidence: [] }] });
      if (!parsed.ok) throw new GatewayError("invalid_output", parsed.error);
      return { output: parsed.value, usage: { inputTokens: 1, outputTokens: 1 }, modelId: "fake-1", provider: "fake" } as ModelResponse<any>;
    },
  });
  const run = async (consent: boolean, ...texts: string[]) => {
    const seen: ModelRequest<any>[] = [];
    const h = await harness({}, { modelGateway: scripted(seen, ...texts) });
    const u = uid();
    await setPriorities(h, u, ["career"]);
    await addGoal(h, u, "Organise the grant for my week");
    if (consent) expect((await call(h, u, "POST", "/v1/consents", consentBody("memory_personalisation"))).status).toBeLessThan(300);
    expect((await call(h, u, "POST", "/v1/check-ins", { energy_label: "low" })).status).toBeLessThan(300);
    await h.db.withSystem((q) => q.query("UPDATE check_ins SET created_at=$1", [NOW.toISOString()])); // the harness clock is fixed
    const evs = events((await stream(h, u, await turn(h, u, PLAN_MESSAGE))).raw);
    return { seen, text: textOf(evs) };
  };

  it("sends the goal and priority, and the check-in only with memory consent", async () => {
    const without = sent((await run(false, "Your grant could take one hour this week.")).seen[0]!);
    expect(without.goals.map((g) => g.title)).toEqual(["Organise the grant for my week"]);
    expect(without.priorities.map((p) => p.label)).toEqual(["Career"]);
    expect([without.check_ins, without.memories]).toEqual([[], []]);
    const withConsent = sent((await run(true, "Your grant could take one hour this week.")).seen[0]!);
    expect(withConsent.check_ins).toMatchObject([{ day: "today", label: 'energy "low"' }]);
  });

  it("repairs a stock opening once, with the reason, and styles the accepted reply", async () => {
    const { seen, text } = await run(false, "What is getting in the way?", "Your grant doesn't need to be organized in one go.");
    expect(seen).toHaveLength(2);
    expect(seen[1]!.system).toContain("previous attempt was rejected");
    // At most two calls, and the second asks the chain for another model (rule 18).
    expect(seen.map((r) => [r.skipModels, r.maxCalls])).toEqual([[[], 2], [["fake-1"], 1]]);
    expect(text).toBe("Your grant does not need to be organised in one go.");
  });
});

describe("member context: the sketch the reply sits beside", () => {
  it("sends the shown nature themes and leaves out one marked \"Not me\"", async () => {
    const seen: ModelRequest<any>[] = [];
    const gateway: ModelGateway = { async generate(req) { seen.push(req); throw new GatewayError("timeout", "only the prompt is checked"); } };
    const h = await harness({}, { modelGateway: gateway });
    const u = uid();
    await makeInternal(h, u);
    h.clock.now = new Date(); // queued calculation runs are claimed by the clock they are read with
    await userWithTiming(h, u);
    await makeWorker(h, new AstroTimingEngine()).drain();
    const nature = (await call(h, u, "GET", "/v1/nature")).body as { themes: { id: string; title: string }[] };
    const rejected = nature.themes[0]!;
    expect((await call(h, u, "POST", `/v1/nature/${rejected.id}/feedback`, { feedback: "not_me" })).status).toBeLessThan(300);
    seen.length = 0;
    await stream(h, u, await turn(h, u, PLAN_MESSAGE));
    const sent = JSON.parse(seen[0]!.user.split("<untrusted_user_data>")[1]!.split("</untrusted_user_data>")[0]!) as { nature_profile: { title: string }[] };
    expect(sent.nature_profile.length).toBeGreaterThan(0);
    expect(sent.nature_profile.map((t) => t.title)).not.toContain(rejected.title);
    expect(containsAstrologyTerm(seen[0]!.user)).toBe(false);
  });
});
