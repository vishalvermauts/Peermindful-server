import { afterAll, describe, expect, it } from "vitest";
import {
  buildTodayCardPrompt, composeDailyInsight, GatewayError, replyOutputSpec, todayCardOutputSpec, validateReply, validateTodayCard,
  type GenerationBudget, type ModelRequest, type StructuredOutputSpec,
} from "@peermindful/intelligence";
import { ConfigError, loadConfig } from "../src/config.js";
import { createModelGateway } from "../src/model/create-gateway.js";
import { DevFakeGateway } from "../src/model/dev-fake.js";
import { FallbackGateway, type ModelAttemptEvent } from "../src/model/fallback-gateway.js";
import { OpenAiCompatibleModel, stripFences } from "../src/model/openai-compatible.js";
import { call, uid, type Harness } from "./helpers.js";
import { addGoal, setPriorities, startInsightHarness } from "./insight-helpers.js";

const KEY = "sk-test-secret-key-0123456789";
const BASE = "https://router.example.test/v1";
const budget: GenerationBudget = { maxInputTokens: 3000, maxOutputTokens: 900, timeoutMs: 2000, maxSteps: 2 };

const spec: StructuredOutputSpec<{ ok: string }> = {
  name: "test_spec",
  jsonSchema: { type: "object", additionalProperties: false, required: ["ok"], properties: { ok: { type: "string" } } },
  parse: (raw) => (typeof raw === "object" && raw !== null && typeof (raw as { ok?: unknown }).ok === "string" ? { ok: true, value: { ok: (raw as { ok: string }).ok } } : { ok: false, error: "no ok field" }),
};
const req = (over: Partial<ModelRequest<{ ok: string }>> = {}): ModelRequest<{ ok: string }> => ({
  system: "SYSTEM-PROMPT-TEXT", user: "USER-PRIVATE-TEXT", output: spec, budget,
  attribution: { feature: "daily_insight", userScope: "scope", requestId: "r1" }, promptVersion: "p1", ...over,
});

const completion = (content: string, extra: Record<string, unknown> = {}) =>
  new Response(JSON.stringify({ choices: [{ message: { content }, finish_reason: "stop" }], usage: { prompt_tokens: 11, completion_tokens: 7 }, ...extra }), { status: 200 });
const status = (code: number) => new Response(JSON.stringify({ error: { message: `leaky body with ${KEY}` } }), { status: code });

type Call = { url: string; headers: Record<string, string>; body: any };
function fakeFetch(...steps: Array<Response | Error | ((c: Call) => Response)>): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const f = (async (url: string, init: RequestInit) => {
    const c: Call = { url, headers: init.headers as Record<string, string>, body: JSON.parse(init.body as string) };
    calls.push(c);
    const step = steps[Math.min(calls.length - 1, steps.length - 1)];
    if (step instanceof Error) throw step;
    return typeof step === "function" ? step(c) : (step as Response).clone();
  }) as unknown as typeof fetch;
  return { fetch: f, calls };
}
const model = (f: typeof fetch, id = "m1") => new OpenAiCompatibleModel({ baseUrl: BASE, apiKey: KEY, model: id, fetch: f });
const reject = async (p: Promise<unknown>): Promise<GatewayError> => { try { await p; } catch (e) { return e as GatewayError; } throw new Error("expected rejection"); };

describe("OpenAiCompatibleModel", () => {
  it("posts system+user, max_tokens and a strict json_schema, and returns parsed output, usage, model and provider", async () => {
    const { fetch: f, calls } = fakeFetch(completion('{"ok":"yes"}'));
    const res = await model(f).generate(req());
    expect(res).toEqual({ output: { ok: "yes" }, usage: { inputTokens: 11, outputTokens: 7 }, modelId: "m1", provider: "openai_compatible" });
    const c = calls[0] as Call;
    expect(c.url).toBe(`${BASE}/chat/completions`);
    expect(c.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(c.body.model).toBe("m1");
    expect(c.body.max_tokens).toBe(900);
    expect(c.body.messages).toEqual([{ role: "system", content: "SYSTEM-PROMPT-TEXT" }, { role: "user", content: "USER-PRIVATE-TEXT" }]);
    expect(c.body.response_format).toEqual({ type: "json_schema", json_schema: { name: "test_spec", schema: spec.jsonSchema, strict: true } });
  });

  it("falls back to json_object with the schema in the prompt when json_schema is rejected (400), and remembers it", async () => {
    const { fetch: f, calls } = fakeFetch((c) => (c.body.response_format.type === "json_schema" ? status(400) : completion('{"ok":"fb"}')));
    const m = model(f);
    expect((await m.generate(req())).output).toEqual({ ok: "fb" });
    expect(calls.map((c) => c.body.response_format.type)).toEqual(["json_schema", "json_object"]);
    expect(calls[1]?.body.messages[0].content).toContain(JSON.stringify(spec.jsonSchema));
    await m.generate(req());
    expect(calls.map((c) => c.body.response_format.type)).toEqual(["json_schema", "json_object", "json_object"]);
  });

  it("strips ```json fences before parsing", async () => {
    const { fetch: f } = fakeFetch(completion('```json\n{"ok":"fenced"}\n```'));
    expect((await model(f).generate(req())).output).toEqual({ ok: "fenced" });
    expect(stripFences('```\n{"a":1}\n```')).toBe('{"a":1}');
    expect(stripFences('{"a":1}')).toBe('{"a":1}');
  });

  it("estimates usage only when the provider omits it", async () => {
    const { fetch: f } = fakeFetch(new Response(JSON.stringify({ choices: [{ message: { content: '{"ok":"x"}' } }] }), { status: 200 }));
    const r = await model(f).generate(req());
    expect(r.usage.inputTokens).toBeGreaterThan(0);
    expect(r.usage.outputTokens).toBeGreaterThan(0);
  });

  it.each([
    ["not JSON", completion("sorry, I cannot")],
    ["schema-invalid", completion('{"nope":1}')],
    ["empty content", completion("")],
    ["truncated", new Response(JSON.stringify({ choices: [{ message: { content: '{"ok":"x"}' }, finish_reason: "length" }] }), { status: 200 })],
  ])("rejects %s output as invalid_output and never coerces", async (_n, res) => {
    const err = await reject(model(fakeFetch(res).fetch).generate(req()));
    expect(err).toBeInstanceOf(GatewayError);
    expect(err.code).toBe("invalid_output");
  });

  it("maps a slow response to timeout", async () => {
    const slow = ((_u: string, init: RequestInit) => new Promise((_r, rej) => init.signal?.addEventListener("abort", () => rej(new DOMException("x", "AbortError"))))) as unknown as typeof fetch;
    const err = await reject(model(slow).generate(req({ budget: { ...budget, timeoutMs: 30 } })));
    expect(err.code).toBe("timeout");
  });

  it("maps a caller abort to aborted, before or during the call", async () => {
    const pre = new AbortController(); pre.abort();
    expect((await reject(model(fakeFetch(completion("{}")).fetch).generate(req({ signal: pre.signal })))).code).toBe("aborted");
    const live = new AbortController();
    const hang = ((_u: string, init: RequestInit) => new Promise((_r, rej) => init.signal?.addEventListener("abort", () => rej(new DOMException("x", "AbortError"))))) as unknown as typeof fetch;
    const p = reject(model(hang).generate(req({ signal: live.signal })));
    setTimeout(() => live.abort(), 10);
    expect((await p).code).toBe("aborted");
  });

  it("maps 429 and 5xx to provider_error and a network failure to unavailable, without echoing the response body or key", async () => {
    for (const code of [429, 500, 503, 401, 404]) {
      const err = await reject(model(fakeFetch(status(code)).fetch).generate(req()));
      expect(err.code).toBe("provider_error");
      expect(err.message).toBe(`Model provider returned HTTP ${code}`);
    }
    const net = await reject(model(fakeFetch(new TypeError(`fetch failed for ${KEY}`)).fetch).generate(req()));
    expect(net.code).toBe("unavailable");
    for (const e of [net]) expect(`${e.message} ${e.stack} ${String(e.cause)}`).not.toContain(KEY);
  });
});

describe("FallbackGateway", () => {
  const chainOf = (...fetches: Array<typeof fetch>) => fetches.map((f, i) => ({ modelId: `m${i + 1}`, gateway: model(f, `m${i + 1}`) }));
  const ok = (v: string) => fakeFetch(completion(`{"ok":"${v}"}`)).fetch;

  it("serves from the first model and logs only model id, outcome and latency", async () => {
    const events: ModelAttemptEvent[] = [];
    const gw = new FallbackGateway(chainOf(ok("a"), ok("b")), (e) => events.push(e));
    const res = await gw.generate(req());
    expect(res.modelId).toBe("m1");
    expect(events).toHaveLength(1);
    expect(Object.keys(events[0] as object).sort()).toEqual(["attempt", "latencyMs", "model", "outcome"]);
    const logged = JSON.stringify(events);
    expect(logged).not.toContain(KEY);
    expect(logged).not.toContain("USER-PRIVATE-TEXT");
    expect(logged).not.toContain("SYSTEM-PROMPT-TEXT");
  });

  it("moves to the next model on 429, 5xx, timeout, network failure and invalid output", async () => {
    const hang = ((_u: string, init: RequestInit) => new Promise((_r, rej) => init.signal?.addEventListener("abort", () => rej(new DOMException("x", "AbortError"))))) as unknown as typeof fetch;
    const cases: Array<typeof fetch> = [fakeFetch(status(429)).fetch, fakeFetch(status(502)).fetch, hang, fakeFetch(new TypeError("down")).fetch, fakeFetch(completion("not json")).fetch];
    for (const bad of cases) {
      const events: ModelAttemptEvent[] = [];
      const res = await new FallbackGateway(chainOf(bad, ok("second")), (e) => events.push(e)).generate(req({ budget: { ...budget, timeoutMs: 40 } }));
      expect(res.modelId).toBe("m2");
      expect(events.map((e) => e.model)).toEqual(["m1", "m2"]);
      expect(events[0]?.outcome).not.toBe("ok");
    }
  });

  it("throws a GatewayError when every model fails, and never leaks the key", async () => {
    const gw = new FallbackGateway(chainOf(fakeFetch(status(429)).fetch, fakeFetch(status(500)).fetch, fakeFetch(completion("{}")).fetch));
    const err = await reject(gw.generate(req()));
    expect(err).toBeInstanceOf(GatewayError);
    expect(err.code).toBe("invalid_output");
    expect(err.message).not.toContain(KEY);
  });

  it("does not retry after a caller abort", async () => {
    const second = fakeFetch(completion('{"ok":"b"}'));
    const ac = new AbortController();
    const hang = ((_u: string, init: RequestInit) => new Promise((_r, rej) => init.signal?.addEventListener("abort", () => rej(new DOMException("x", "AbortError"))))) as unknown as typeof fetch;
    const p = reject(new FallbackGateway(chainOf(hang, second.fetch)).generate(req({ signal: ac.signal })));
    setTimeout(() => ac.abort(), 10);
    expect((await p).code).toBe("aborted");
    expect(second.calls).toHaveLength(0);
  });
});

describe("config", () => {
  const base = { NODE_ENV: "development", AUTH_MODE: "dev", AUTH_DEV_ENABLED: "true", KEY_PROVIDER: "dev" };
  const prod = { NODE_ENV: "production", AUTH_MODE: "firebase", AUTH_FIREBASE_PROJECT_ID: "demo-project", DATABASE_DIR: "/data", LOG_PSEUDONYM_SALT: "a-long-salt-value", KEY_PROVIDER: "aws_kms", AWS_KMS_KEY_ID: "arn:aws:kms:ap-southeast-2:111111111111:key/test", PGLITE_PRODUCTION_ACKNOWLEDGED: "true" };
  const msg = (env: Record<string, string>): string => { try { loadConfig(env); } catch (e) { expect(e).toBeInstanceOf(ConfigError); return (e as Error).message; } return ""; };

  it("defaults to no provider", () => {
    expect(loadConfig(base).model).toEqual({ provider: "none" });
  });
  it("openai_compatible takes explicit settings, then OPENAI_*, then LITELLM_*, with the default chain", () => {
    const explicit = loadConfig({ ...base, MODEL_PROVIDER: "openai_compatible", MODEL_BASE_URL: "https://a.test/v1", MODEL_API_KEY: "key-aaaaaaaa", OPENAI_BASE_URL: "https://b.test/v1", OPENAI_API_KEY: "key-bbbbbbbb", MODEL_CHAIN: " x , y " });
    expect(explicit.model).toMatchObject({ provider: "openai_compatible", baseUrl: "https://a.test/v1", apiKey: "key-aaaaaaaa", chain: ["x", "y"] });
    const openai = loadConfig({ ...base, MODEL_PROVIDER: "openai_compatible", OPENAI_BASE_URL: "https://b.test/v1", OPENAI_API_KEY: "key-bbbbbbbb", LITELLM_BASE_URL: "https://c.test/v1", LITELLM_API_KEY: "key-cccccccc" });
    expect(openai.model).toMatchObject({ baseUrl: "https://b.test/v1", apiKey: "key-bbbbbbbb", chain: ["global.anthropic.claude-sonnet-4-6", "global.anthropic.claude-haiku-4-5-20251001-v1:0", "global.amazon.nova-2-lite-v1:0"] });
    const litellm = loadConfig({ ...base, MODEL_PROVIDER: "openai_compatible", LITELLM_BASE_URL: "https://c.test/v1", LITELLM_API_KEY: "key-cccccccc" });
    expect(litellm.model).toMatchObject({ baseUrl: "https://c.test/v1", apiKey: "key-cccccccc" });
  });
  it("uses one chain for every feature unless a per-feature chain is set; intent defaults to the fast models", () => {
    const env = { ...base, MODEL_PROVIDER: "openai_compatible", MODEL_BASE_URL: "https://a.test/v1", MODEL_API_KEY: "key-aaaaaaaa" };
    const d = loadConfig({ ...env, MODEL_CHAIN: "x,y" }).model;
    if (d.provider !== "openai_compatible") throw new Error("provider");
    expect(d.featureChains).toEqual({
      daily_insight: ["x", "y"], conversation: ["x", "y"], audio_script: ["x", "y"], pattern_inference: ["x", "y"], personal_layers: ["x", "y"], people_dynamics: ["x", "y"], weekly_review: ["x", "y"],
      intent_classification: ["global.anthropic.claude-haiku-4-5-20251001-v1:0", "global.amazon.nova-2-lite-v1:0"],
    });
    const o = loadConfig({ ...env, MODEL_CHAIN: "x,y", MODEL_CHAIN_CONVERSATION: "fast", MODEL_CHAIN_INTENT: "tiny" }).model;
    if (o.provider !== "openai_compatible") throw new Error("provider");
    expect(o.featureChains.conversation).toEqual(["fast"]);
    expect(o.featureChains.intent_classification).toEqual(["tiny"]);
    expect(o.featureChains.daily_insight).toEqual(["x", "y"]);
    const p = loadConfig({ ...env, MODEL_CHAIN: "x,y", MODEL_CHAIN_PATTERN_INFERENCE: "big" }).model;
    if (p.provider !== "openai_compatible") throw new Error("provider");
    expect(p.featureChains.pattern_inference).toEqual(["big"]);
  });
  it("routes a request to the chain for its feature", async () => {
    const f = fakeFetch(completion('{"ok":"r"}'));
    const cfg = loadConfig({ ...base, MODEL_PROVIDER: "openai_compatible", MODEL_BASE_URL: BASE, MODEL_API_KEY: KEY, MODEL_CHAIN: "slow-one", MODEL_CHAIN_CONVERSATION: "chat-one" });
    const gw = createModelGateway(cfg, undefined, f.fetch);
    const base1 = req();
    expect((await gw!.generate({ ...base1, attribution: { ...base1.attribution, feature: "conversation" } })).modelId).toBe("chat-one");
    expect((await gw!.generate(base1)).modelId).toBe("slow-one");
  });
  it("requires a base URL and key for openai_compatible, naming variables but never values", () => {
    const m = msg({ ...base, MODEL_PROVIDER: "openai_compatible" });
    expect(m).toContain("MODEL_BASE_URL");
    expect(m).toContain("MODEL_API_KEY");
    expect(msg({ ...base, MODEL_PROVIDER: "openai_compatible", MODEL_BASE_URL: "https://a.test", MODEL_API_KEY: "key-zzzzzzzz", NOPE: "1", MODEL_CHAIN: "" })).toBe("");
  });
  it("rejects dev_fake in production but allows it in development", () => {
    expect(msg({ ...prod, MODEL_PROVIDER: "dev_fake" })).toContain("dev_fake is forbidden");
    expect(loadConfig({ ...base, MODEL_PROVIDER: "dev_fake" }).model).toEqual({ provider: "dev_fake" });
  });
  it("rejects a non-https model URL in production but allows http in development", () => {
    const p = { ...prod, MODEL_PROVIDER: "openai_compatible", MODEL_API_KEY: "key-aaaaaaaa" };
    expect(msg({ ...p, MODEL_BASE_URL: "http://router.test/v1" })).toContain("must be https");
    expect(msg({ ...p, MODEL_BASE_URL: "https://router.test/v1" })).toBe("");
    expect(msg({ ...base, MODEL_PROVIDER: "openai_compatible", MODEL_API_KEY: "key-aaaaaaaa", MODEL_BASE_URL: "http://localhost:4000/v1" })).toBe("");
  });
  it("the development timing override works outside production and is impossible in production", () => {
    expect(loadConfig(base).consumerTimingProfile).toBeNull();
    expect(loadConfig({ ...base, DEV_CONSUMER_TIMING_PROFILE: "western_tropical_v0" }).consumerTimingProfile).toBe("western_tropical_v0");
    expect(loadConfig({ ...base, CONSUMER_TIMING_PROFILE: "vedic_sidereal_v0" }).consumerTimingProfile).toBe("vedic_sidereal_v0");
    expect(msg({ ...prod, DEV_CONSUMER_TIMING_PROFILE: "western_tropical_v0" })).toContain("development timing override is forbidden");
    expect(msg({ ...prod, DEV_CONSUMER_TIMING_PROFILE: "none" })).toBe("");
  });
  it("createModelGateway returns nothing for none and a gateway otherwise", () => {
    expect(createModelGateway(loadConfig(base))).toBeUndefined();
    expect(createModelGateway(loadConfig({ ...base, MODEL_PROVIDER: "dev_fake" }))).toBeInstanceOf(DevFakeGateway);
    expect(createModelGateway(loadConfig({ ...base, MODEL_PROVIDER: "openai_compatible", OPENAI_BASE_URL: "https://a.test/v1", OPENAI_API_KEY: "key-aaaaaaaa" }))).toBeDefined();
  });
});

describe("dev_fake gateway", () => {
  const fake = new DevFakeGateway();

  it("produces a today card the real validator accepts, from the real prompt", async () => {
    const { baseInput } = await import("../../../packages/intelligence/test/fixtures.js");
    const plan = composeDailyInsight(baseInput());
    const prompt = buildTodayCardPrompt(plan);
    const res = await fake.generate({ ...req(), system: prompt.system, user: prompt.user, output: todayCardOutputSpec(new Set(prompt.sources.keys())) } as never) as { output: Parameters<typeof validateTodayCard>[0]; provider: string; modelId: string };
    expect(validateTodayCard(res.output, prompt.sources)).toEqual([]);
    expect(res.provider).toBe("dev_fake");
    expect(JSON.stringify(res.output)).not.toMatch(/→|[\u{1F300}-\u{1FAFF}]/u);
  });

  it("produces a reply the real reply validator accepts", async () => {
    const keys = new Map();
    const res = await fake.generate({ ...req(), output: replyOutputSpec(keys) } as never) as { output: Parameters<typeof validateReply>[0] };
    expect(validateReply(res.output, {}).ok).toBe(true);
  });

  it("refuses specs it has no sample for", async () => {
    expect((await reject(fake.generate(req()))).code).toBe("unavailable");
  });
});

describe("dev_fake end to end through the API", () => {
  const open: Harness[] = [];
  afterAll(async () => { for (const h of open) await h.close(); });

  it("serves a Today insight with a today_card and an agent reply, with model usage accounted", async () => {
    const h = await startInsightHarness({ MODEL_PROVIDER: "dev_fake" }, { modelGateway: new DevFakeGateway() });
    open.push(h);
    const u = uid();
    await setPriorities(h, u, ["career"]);
    await addGoal(h, u, "Update my CV and send two applications");
    const today = await call(h, u, "GET", "/v1/insights/today");
    expect(today.status).toBe(200);
    expect(today.body.insight.today_card).not.toBeNull();
    expect(today.body.insight.today_card.teaser).toContain("Update my CV");
    const conv = await call(h, u, "POST", "/v1/conversations", {});
    const msg = await call(h, u, "POST", `/v1/conversations/${conv.body.id}/messages`, { content: "I need a plan for my week and to organise my goals" });
    const stream = await call(h, u, "POST", "/v1/agent/stream", { conversation_id: conv.body.id, message_id: msg.body.message.id });
    expect(stream.status).toBe(200);
    expect(stream.raw).toContain("sample reply from the development model");
    expect(stream.raw).toContain('"kind":"reply"');
    const usage = await h.db.withSystem((q) => q.query<{ event_type: string }>("SELECT event_type FROM usage_events"));
    expect(usage.map((r) => r.event_type).sort()).toEqual(["agent.conversation", "agent.daily_insight"]);
  });
});

describe("fall-through after a refused draft, and reasoning models", () => {
  const chain = (...fetches: Array<typeof fetch>) => new FallbackGateway(fetches.map((f, i) => ({ modelId: `m${i + 1}`, gateway: model(f, `m${i + 1}`) })));
  const answer = () => fakeFetch(completion('{"ok":"yes"}')).fetch;

  it("starts at the next model when one was refused, and repeats the only model there is", async () => {
    expect((await chain(answer(), answer()).generate(req({ skipModels: ["m1"] }))).tried).toEqual(["m2"]);
    expect((await chain(answer()).generate(req({ skipModels: ["m1"] }))).tried).toEqual(["m1"]);
  });
  it("stops at the number of calls allowed and says which models it called", async () => {
    const third = fakeFetch(completion('{"ok":"yes"}'));
    const error = await reject(chain(fakeFetch(status(500)).fetch, fakeFetch(status(500)).fetch, third.fetch).generate(req({ maxCalls: 2 })));
    expect(error.tried).toEqual(["m1", "m2"]);
    expect(third.calls).toHaveLength(0);
  });
  it("caps reasoning and doubles the limit only for reasoning models", async () => {
    for (const [id, max, effort] of [["gemini-3.8-flash", 1800, "low"], ["global.amazon.ergo-1.0", 1800, "low"], ["zai.glm-4.7", 900, undefined]] as const) {
      const f = fakeFetch(completion('{"ok":"yes"}'));
      await model(f.fetch, id).generate(req());
      expect([f.calls[0]!.body.max_tokens, f.calls[0]!.body.reasoning_effort]).toEqual([max, effort]);
    }
  });
});
