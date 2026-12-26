import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { buildConsumerOpenApi, buildInternalOpenApi } from "./openapi.js";
import { ApiError, createClient, createSseParser, streamAgent, AgentStreamEvent, AgentStreamRequest, InsightFeedbackRequest, InsightFitRequest, TodayInsight, InsightTodayQuery, operations, GoalCreate, GoalUpdate, SyncMutationsRequest, TimingProfileInput, UserProfileUpdate, ConsentGrantRequest, MemoryEdit, MemoryListQuery, CheckInCreate, ConversationUpdate, MessageListQuery, MessageCreate, ConversationCreate, PERSONAL_TIMING_DISCLOSURE_VERSION, LEGACY_PERSONAL_TIMING_DISCLOSURE_VERSIONS, PatternListResponse, PatternDetail, PatternFeedbackRequest, ConsentType, ListenScript, ListenIdParam, InsightListQuery } from "./index.js";
import { createInternalClient, internalOperations, EngineLabRatingRequest } from "./internal.js";

const uuid = "11111111-1111-4111-8111-111111111111";

describe("schemas", () => {
  it("rejects unknown fields and empty patches", () => {
    expect(GoalCreate.safeParse({ title: "x", user_id: uuid }).success).toBe(false);
    expect(GoalUpdate.safeParse({ version: 1 }).success).toBe(false);
    expect(GoalUpdate.safeParse({ version: 1, status: "paused" }).success).toBe(true);
    expect(UserProfileUpdate.safeParse({ version: 1 }).success).toBe(false);
    expect(UserProfileUpdate.safeParse({ version: 1, timezone: "Not A Zone!" }).success).toBe(false);
    expect(UserProfileUpdate.safeParse({ version: 1, timezone: "Australia/Sydney" }).success).toBe(true);
  });
  it("applies goal defaults", () => {
    const g = GoalCreate.parse({ title: "Run" });
    expect(g.priority).toBe("medium");
  });
  it("timing profile: birth date required, time optional, place only with a time, precision consistent", () => {
    const base = { base_version: null, birth_date: "1990-05-17", disclosure_version: "1" };
    expect(TimingProfileInput.safeParse(base).success).toBe(true);
    expect(TimingProfileInput.safeParse({ base_version: null, disclosure_version: "1" }).success).toBe(false);
    expect(TimingProfileInput.safeParse({ ...base, birth_time: null, time_precision: "unknown" }).success).toBe(true);
    expect(TimingProfileInput.safeParse({ ...base, birth_time: "08:30", time_precision: "unknown" }).success).toBe(false);
    expect(TimingProfileInput.safeParse({ ...base, birth_time: null, time_precision: "exact" }).success).toBe(false);
    expect(TimingProfileInput.safeParse({ ...base, birth_time: "25:00", time_precision: "exact" }).success).toBe(false);
    expect(TimingProfileInput.safeParse({ ...base, birth_place: { text: "Hobart" } }).success).toBe(false);
    expect(TimingProfileInput.safeParse({ ...base, birth_time: "08:30", birth_place: { text: "Hobart" } }).success).toBe(true);
    expect(TimingProfileInput.safeParse({ base_version: null, birth_date: "1990-05-17" }).success).toBe(false);
  });
  it("country is a strict upper-case ISO 3166-1 alpha-2 code", () => {
    expect(UserProfileUpdate.safeParse({ version: 1, country: "AU" }).success).toBe(true);
    for (const bad of ["au", "XX", "UK", "AUS", "", null]) expect(UserProfileUpdate.safeParse({ version: 1, country: bad }).success, String(bad)).toBe(false);
  });
  it("crisis resources response: fallback carries no entries", () => {
    const fb = { country: "FR", status: "generic_fallback", resources: [], fallback: { text: "Call your local emergency number.", helpline_url: "https://findahelpline.com" } };
    expect(operations.getCrisisResources.response.safeParse(fb).success).toBe(true);
    expect(operations.getCrisisResources.query.safeParse({ country: "ZZ" }).success).toBe(true);
  });
  it("consent types include personal_timing and reject unknown", () => {
    const ok = { type: "personal_timing", version: "1", locale: "en-AU", source: "settings" };
    expect(ConsentGrantRequest.safeParse(ok).success).toBe(true);
    expect(ConsentGrantRequest.safeParse({ ...ok, type: "astrology" }).success).toBe(false);
  });
  it("sync mutation batches are discriminated and bounded", () => {
    const m = { mutation_id: uuid, kind: "goal.delete", id: uuid };
    expect(SyncMutationsRequest.safeParse({ mutations: [m] }).success).toBe(true);
    expect(SyncMutationsRequest.safeParse({ mutations: [] }).success).toBe(false);
    expect(SyncMutationsRequest.safeParse({ mutations: [{ ...m, kind: "goal.explode" }] }).success).toBe(false);
    expect(SyncMutationsRequest.safeParse({ mutations: Array.from({ length: 101 }, () => m) }).success).toBe(false);
  });
});

describe("openapi", () => {
  const doc = buildConsumerOpenApi() as { openapi: string; paths: Record<string, Record<string, { operationId: string; parameters: { name: string }[] }>>; components: { schemas: Record<string, unknown> } };
  it("is OpenAPI 3.1 and resolves every $ref", () => {
    expect(doc.openapi).toBe("3.1.0");
    const refs = [...JSON.stringify(doc).matchAll(/"\$ref":"#\/components\/schemas\/([^"]+)"/g)].map((m) => m[1]!);
    expect(refs.length).toBeGreaterThan(10);
    for (const r of refs) expect(doc.components.schemas[r], r).toBeDefined();
  });
  it("covers every PRD section 15 consumer path", () => {
    const required = ["/v1/me", "/v1/consents", "/v1/devices", "/v1/conversations", "/v1/conversations/{id}/messages", "/v1/agent/stream", "/v1/memory", "/v1/memory/{id}", "/v1/patterns", "/v1/patterns/{id}/feedback", "/v1/insights/today", "/v1/insights/{id}/fit", "/v1/insights/{id}", "/v1/goals", "/v1/goals/{id}", "/v1/goals/{id}/steps", "/v1/check-ins", "/v1/audio/sessions", "/v1/audio/sessions/{id}", "/v1/audio/voices", "/v1/audio/live-sessions", "/v1/library", "/v1/relationships", "/v1/sync/changes", "/v1/sync/mutations", "/v1/billing/entitlements", "/v1/account/export", "/v1/account/deletion", "/v1/admin/usage", "/v1/me/timing-profile", "/v1/reviews", "/v1/library/{id}/progress", "/v1/me/notification-preferences", "/v1/config/client", "/v1/safety/crisis-resources"];
    for (const p of required) expect(doc.paths[p], p).toBeDefined();
  });
  it("operation ids are unique and path params are declared", () => {
    const ids = Object.values(doc.paths).flatMap((p) => Object.values(p).map((o) => o.operationId));
    expect(new Set(ids).size).toBe(ids.length);
    for (const [path, item] of Object.entries(doc.paths)) {
      const names = [...path.matchAll(/\{(\w+)\}/g)].map((m) => m[1]);
      for (const op of Object.values(item)) for (const n of names) expect(op.parameters.map((x) => x.name)).toContain(n);
    }
  });
  it("consumer contract contains no astrology or tradition vocabulary", () => {
    const text = JSON.stringify(doc).toLowerCase();
    for (const term of ["astrolog", "zodiac", "horoscope", "nakshatra", "vedic", "western_tropical", "sidereal", "ascendant", "natal", "dasha", "ephemeris", "engine-lab", "engine_lab"]) {
      expect(text.includes(term), term).toBe(false);
    }
  });
  it("internal engine-lab contract is a separate document", () => {
    const internal = buildInternalOpenApi() as { paths: Record<string, unknown> };
    expect(Object.keys(internal.paths).every((p) => p.startsWith("/v1/internal/engine-lab/"))).toBe(true);
    expect(JSON.stringify(internal)).toContain("vedic_sidereal_v0");
  });
});

describe("client", () => {
  const make = (handler: (url: string, init: RequestInit) => Response) => {
    const calls: { url: string; init: RequestInit }[] = [];
    const client = createClient({
      baseUrl: "https://api.test/",
      getToken: () => "tok",
      platform: "android",
      appVersion: "1.2.3",
      generateKey: () => "key-generated-1",
      fetch: (async (u: string | URL, init?: RequestInit) => {
        calls.push({ url: String(u), init: init ?? {} });
        return handler(String(u), init ?? {});
      }) as typeof fetch,
    });
    return { client, calls };
  };
  const goal = { id: uuid, title: "t", reason: null, status: "active", target_date: null, priority: "medium", version: 1, completed_at: null, created_at: "2026-12-17T00:00:00Z", updated_at: "2026-12-17T00:00:00Z" };

  it("sends auth, version, client headers, query, path params and idempotency key on writes", async () => {
    const { client, calls } = make(() => new Response(JSON.stringify(goal), { status: 201 }));
    await client.call("createGoal", { body: { title: "t" } });
    const c = calls[0]!;
    expect(c.url).toBe("https://api.test/v1/goals");
    const h = c.init.headers as Record<string, string>;
    expect(h["authorization"]).toBe("Bearer tok");
    expect(h["x-pm-api-version"]).toBe("1");
    expect(h["x-client-platform"]).toBe("android");
    expect(h["idempotency-key"]).toBe("key-generated-1");
    await client.call("getGoal", { params: { id: uuid } });
    expect(calls[1]!.url).toBe(`https://api.test/v1/goals/${uuid}`);
    expect((calls[1]!.init.headers as Record<string, string>)["idempotency-key"]).toBeUndefined();
    await client.call("listGoals", { query: { limit: 5, status: "active" } }).catch(() => undefined);
    expect(calls[2]!.url).toBe("https://api.test/v1/goals?limit=5&status=active");
  });
  it("maps the error envelope to ApiError with details", async () => {
    const body = { error: { code: "version_conflict", message: "stale", request_id: "r1", details: { server: goal } } };
    const { client } = make(() => new Response(JSON.stringify(body), { status: 409 }));
    const err = await client.call("updateGoal", { params: { id: uuid }, body: { version: 1, title: "x" } }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).code).toBe("version_conflict");
    expect((err as ApiError).details?.["server"]).toBeDefined();
  });
  it("rejects responses that violate the contract and handles 204", async () => {
    const bad = make(() => new Response(JSON.stringify({ nope: 1 }), { status: 200 }));
    await expect(bad.client.call("getMe")).rejects.toMatchObject({ code: "invalid_response" });
    const nc = make(() => new Response(null, { status: 204 }));
    await expect(nc.client.call("deleteGoal", { params: { id: uuid }, query: { version: 1 } })).resolves.toBeUndefined();
  });
  it("operations registry marks implemented routes", () => {
    expect(operations.getMe.status).toBe("implemented");
    expect(operations.agentStream.status).toBe("implemented");
  });
  it("memory, check-in, conversation, insight and agent stream operations are implemented", () => {
    for (const id of ["listMemory", "proposeMemory", "getMemory", "updateMemory", "confirmMemory", "rejectMemory", "deleteMemory", "listCheckIns", "createCheckIn", "deleteCheckIn", "deleteAllCheckIns", "listConversations", "createConversation", "getConversation", "updateConversation", "deleteConversation", "listMessages", "createMessage", "getTodayInsight", "listInsights", "getInsight", "postInsightFeedback", "postInsightFit", "agentStream"] as const) {
      expect(operations[id].status, id).toBe("implemented");
    }
  });
});

describe("insight list", () => {
  it("bounds the page and parses the date cursor", () => {
    expect(InsightListQuery.parse({}).limit).toBe(20);
    expect(InsightListQuery.parse({ before: "2026-12-01", limit: "5" })).toEqual({ before: "2026-12-01", limit: 5 });
    expect(InsightListQuery.safeParse({ limit: 51 }).success).toBe(false);
    expect(InsightListQuery.safeParse({ before: "yesterday" }).success).toBe(false);
  });
});

describe("slice schemas", () => {
  it("memory edits need a change; list queries are bounded", () => {
    expect(MemoryEdit.safeParse({ version: 1 }).success).toBe(false);
    expect(MemoryEdit.safeParse({ version: 1, content: "x" }).success).toBe(true);
    expect(MemoryEdit.safeParse({ version: 1, content: "x", user_id: uuid }).success).toBe(false);
    expect(MemoryListQuery.parse({}).limit).toBe(25);
    expect(MemoryListQuery.safeParse({ limit: "101" }).success).toBe(false);
    expect(MemoryListQuery.safeParse({ status: "deleted" }).success).toBe(false);
  });
  it("check-ins need content and are strict; conversations and messages validate", () => {
    expect(CheckInCreate.safeParse({}).success).toBe(false);
    expect(CheckInCreate.safeParse({ mood_label: "calm" }).success).toBe(true);
    expect(CheckInCreate.safeParse({ mood_label: "calm", score: 3 }).success).toBe(false);
    expect(ConversationUpdate.safeParse({ version: 1 }).success).toBe(false);
    expect(ConversationUpdate.safeParse({ version: 1, archived: true }).success).toBe(true);
    expect(ConversationCreate.safeParse({ title: "x".repeat(201) }).success).toBe(false);
    expect(MessageListQuery.parse({}).order).toBe("desc");
    expect(MessageCreate.safeParse({ content: "   " }).success).toBe(false);
    expect(MessageCreate.safeParse({ content: "hi", role: "assistant" }).success).toBe(false);
  });
});

describe("generated OpenAPI artefacts", () => {
  const read = (f: string) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
  it("openapi.json and openapi.internal.json are up to date with the schemas", () => {
    expect(JSON.parse(read("openapi.json"))).toEqual(JSON.parse(JSON.stringify(buildConsumerOpenApi())));
    expect(JSON.parse(read("openapi.internal.json"))).toEqual(JSON.parse(JSON.stringify(buildInternalOpenApi())));
  });
  it("the consumer artefact has no internal routes or tradition terms", () => {
    const text = read("openapi.json").toLowerCase();
    expect(text).not.toContain("/internal/");
    for (const term of ["astrolog", "zodiac", "vedic", "sidereal", "western_tropical", "engine-lab", "engine_lab", "internal_trace", "swisseph"]) expect(text.includes(term), term).toBe(false);
  });
});

describe("internal client", () => {
  it("calls engine lab paths with auth and idempotency, and validates rating input", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const client = createInternalClient({
      baseUrl: "https://api.test", getToken: () => "tok", platform: "web", appVersion: "1.0.0", generateKey: () => "key-internal-1",
      fetch: (async (u: string | URL, init?: RequestInit) => {
        calls.push({ url: String(u), init: init ?? {} });
        return new Response(JSON.stringify({ profile: "vedic_sidereal_v0" }), { status: 200 });
      }) as typeof fetch,
    });
    await client.call("engineLabSetProfile", { body: { profile: "vedic_sidereal_v0" } });
    expect(calls[0]!.url).toBe("https://api.test/v1/internal/engine-lab/profile");
    expect((calls[0]!.init.headers as Record<string, string>)["idempotency-key"]).toBe("key-internal-1");
    expect((calls[0]!.init.headers as Record<string, string>)["authorization"]).toBe("Bearer tok");
    const notFound = createInternalClient({ baseUrl: "https://api.test", getToken: () => "tok", platform: "web", appVersion: "1.0.0", fetch: (async () => new Response(JSON.stringify({ error: { code: "not_found", message: "Route not found", request_id: "r" } }), { status: 404 })) as typeof fetch });
    await expect(notFound.call("engineLabGetProfile")).rejects.toMatchObject({ code: "not_found", status: 404 });
    expect(Object.keys(internalOperations)).toEqual(["engineLabGetProfile", "engineLabCompare", "engineLabSetProfile", "engineLabRate"]);
    expect(EngineLabRatingRequest.safeParse({ insight_draft_id: uuid, profile: "western_tropical_v0", scores: { relevance: 6, usefulness: 3 } }).success).toBe(false);
    expect(EngineLabRatingRequest.safeParse({ insight_draft_id: uuid, profile: "western_tropical_v0", scores: { relevance: 5, usefulness: 3, felt_personal: 4 } }).success).toBe(true);
  });
});

describe("insights and agent stream contracts", () => {
  const view = { id: uuid, kind: "fact", source: "Your goal", text: "Run a 10k" };
  const insight = { id: uuid, insight_type: "daily", content: "x", why: "y", provenance: "based_on_what_you_shared", evidence_ids: [uuid], evidence: [view], local_date: "2026-12-18", created_at: "2026-12-18T01:00:00.000Z", expires_at: null };
  it("today is a tagged union with an honest insufficient_context state", () => {
    expect(TodayInsight.safeParse({ state: "ready", local_date: "2026-12-18", insight }).success).toBe(true);
    expect(TodayInsight.safeParse({ state: "insufficient_context", local_date: "2026-12-18", needs: ["goal", "priority"] }).success).toBe(true);
    expect(TodayInsight.safeParse({ state: "insufficient_context", local_date: "2026-12-18", needs: ["birth_chart"] }).success).toBe(false);
    expect(TodayInsight.safeParse({ state: "withheld", local_date: "2026-12-18" }).success).toBe(true);
    expect(TodayInsight.safeParse({ state: "ready", local_date: "2026-12-18" }).success).toBe(false);
    expect(InsightTodayQuery.safeParse({ refresh: "yes" }).success).toBe(false);
  });
  it("feedback accepts exactly the four kinds and nothing else", () => {
    for (const feedback of ["helpful", "not_relevant", "inaccurate", "creepy"]) expect(InsightFeedbackRequest.safeParse({ feedback }).success).toBe(true);
    expect(InsightFeedbackRequest.safeParse({ feedback: "meh" }).success).toBe(false);
    expect(InsightFeedbackRequest.safeParse({ feedback: "helpful", extra: 1 }).success).toBe(false);
  });

  it("fit accepts yes, partly or no with an optional note of at most 280 characters", () => {
    for (const verdict of ["yes", "partly", "no"]) expect(InsightFitRequest.safeParse({ verdict }).success).toBe(true);
    expect(InsightFitRequest.safeParse({ verdict: "maybe" }).success).toBe(false);
    expect(InsightFitRequest.safeParse({ verdict: "yes", note: "x".repeat(280) }).success).toBe(true);
    expect(InsightFitRequest.safeParse({ verdict: "yes", note: "x".repeat(281) }).success).toBe(false);
    expect(InsightFitRequest.safeParse({ verdict: "yes", extra: 1 }).success).toBe(false);
  });
  it("the stream request is strict and the OpenAPI entry documents text/event-stream", () => {
    expect(AgentStreamRequest.safeParse({ conversation_id: uuid, message_id: uuid }).success).toBe(true);
    expect(AgentStreamRequest.safeParse({ conversation_id: uuid, message_id: uuid, text: "hi" }).success).toBe(false);
    const doc = buildConsumerOpenApi() as { paths: Record<string, Record<string, { responses: Record<string, { content?: Record<string, unknown> }> }>> };
    expect(Object.keys(doc.paths["/v1/agent/stream"]!["post"]!.responses["200"]!.content!)).toEqual(["text/event-stream"]);
  });
  it("the SSE parser handles any chunking, CRLF, comments and multi-line data", () => {
    const p = createSseParser();
    const wire = ": keep-alive\r\n\r\nevent: delta\r\ndata: {\"text\":\"Hel\"}\r\n\r\nevent: delta\ndata: a\ndata: b\n\n";
    const frames = [] as { event: string; data: string }[];
    for (const ch of wire) frames.push(...p.push(ch));
    expect(frames).toEqual([{ event: "delta", data: '{"text":"Hel"}' }, { event: "delta", data: "a\nb" }]);
  });
  const sse = (frames: string) => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(frames)); c.close(); } }), { status: 200, headers: { "content-type": "text/event-stream" } });
  const opts = (fetch: typeof globalThis.fetch) => ({ baseUrl: "https://api.test", getToken: () => "tok", platform: "web" as const, appVersion: "1.0.0", generateKey: () => "key-stream-1", fetch });
  it("streamAgent yields validated events, and throws ApiError before the stream opens", async () => {
    const frames = `event: start\ndata: {"conversation_id":"${uuid}","message_id":"${uuid}"}\n\nevent: delta\ndata: {"text":"Hi"}\n\nevent: done\ndata: {"assistant_message_id":"${uuid}","kind":"clarify"}\n\n`;
    let seen: RequestInit | undefined;
    const got: string[] = [];
    for await (const ev of streamAgent(opts((async (_u: string | URL, init?: RequestInit) => { seen = init; return sse(frames); }) as typeof fetch), { conversation_id: uuid, message_id: uuid })) got.push(ev.event);
    expect(got).toEqual(["start", "delta", "done"]);
    expect((seen!.headers as Record<string, string>)["idempotency-key"]).toBe("key-stream-1");
    const unconfigured = JSON.stringify({ error: { code: "model_provider_not_configured", message: "m", request_id: "r" } });
    const gen = streamAgent(opts((async () => new Response(unconfigured, { status: 503 })) as typeof fetch), { conversation_id: uuid, message_id: uuid });
    await expect(gen.next()).rejects.toMatchObject({ code: "model_provider_not_configured", status: 503 });
    const bad = streamAgent(opts((async () => sse(`event: delta\ndata: {"nope":1}\n\n`)) as typeof fetch), { conversation_id: uuid, message_id: uuid });
    await expect(bad.next()).rejects.toMatchObject({ code: "invalid_response" });
    expect(AgentStreamEvent.safeParse({ event: "error", data: { code: "model_unavailable", message: "m", retryable: true } }).success).toBe(true);
  });
});

describe("Today card contract additions", () => {
  const insight = {
    id: uuid, insight_type: "daily", content: "c", why: "w", provenance: "confirmed", evidence_ids: [], evidence: [],
    local_date: "2026-12-18", created_at: "2026-12-18T02:00:00.000Z", expires_at: null,
  };
  const card = {
    kind: "full", area: "work", headline: "Send the first application before lunch", teaser: "t", highlight_phrase: "p", story: ["a", "b", "c", "d?"],
    try: ["x", "y", "z"], skip: ["x", "y", "z"], area_lines: { work: "w", people: "p", home: "h", energy: "e" }, timing_period: null,
  };
  const week = Array.from({ length: 7 }, (_, i) => ({ date: `2026-12-${18 + i}`, focus: i === 1 ? "Draft the ask" : null }));

  it("an older ready payload with no card, week or one_thing still parses", () => {
    expect(TodayInsight.safeParse({ state: "ready", local_date: "2026-12-18", insight }).success).toBe(true);
  });
  it("accepts a card (null or object), a seven-day week and one_thing", () => {
    expect(TodayInsight.safeParse({ state: "ready", local_date: "2026-12-18", insight: { ...insight, today_card: null } }).success).toBe(true);
    const full = { state: "ready", local_date: "2026-12-18", insight: { ...insight, today_card: { ...card, timing_period: { label: "Preparing", until: "2027-01-03" } } }, week, one_thing: { id: uuid, title: "Draft", goal_id: uuid, goal_title: "G" } };
    expect(TodayInsight.safeParse(full).success).toBe(true);
    expect(TodayInsight.safeParse({ ...full, one_thing: null }).success).toBe(true);
  });
  it("rejects a malformed card: three story pages, two try items, an unknown area or period label", () => {
    const wrap = (c: object) => TodayInsight.safeParse({ state: "ready", local_date: "2026-12-18", insight: { ...insight, today_card: c } }).success;
    expect(wrap(card)).toBe(true);
    expect(wrap({ ...card, story: ["a", "b", "c"] })).toBe(false);
    expect(wrap({ ...card, try: ["x", "y"] })).toBe(false);
    expect(wrap({ ...card, area: "stars" })).toBe(false);
    expect(wrap({ ...card, timing_period: { label: "Waxing", until: "2027-01-03" } })).toBe(false);
  });
  it("accepts a starter card (no story, no Try/Skip) and rejects one that carries them or has an unknown next action", () => {
    const wrap = (c: object) => TodayInsight.safeParse({ state: "ready", local_date: "2026-12-18", insight: { ...insight, today_card: c } }).success;
    const starter = { kind: "starter", headline: "Today's page starts with your words", teaser: "Add one goal.", next: "add_goal", timing_period: null };
    expect(wrap(starter)).toBe(true);
    expect(wrap({ ...starter, next: "buy_something" })).toBe(false);
    expect(wrap({ ...starter, timing_period: { label: "Preparing", until: "2027-01-03" } })).toBe(false);
    expect(wrap({ ...card, kind: "other" })).toBe(false);
    const { kind: _k, ...legacy } = card;
    expect(wrap(legacy)).toBe(false); // the API stamps stored legacy cards with kind "full" before serving
  });
  it("exports the canonical disclosure version and lists it in the OpenAPI document", () => {
    expect(PERSONAL_TIMING_DISCLOSURE_VERSION).toBe("draft-0.2-pending-dec042");
    expect(LEGACY_PERSONAL_TIMING_DISCLOSURE_VERSIONS).toEqual(["draft-0.2", "v1-pending-dec042"]);
    expect(JSON.stringify(buildConsumerOpenApi())).toContain("today_card");
  });
});

describe("patterns and listen contract (A35)", () => {
  const uuid4 = "00000000-0000-4000-8000-000000000001";
  const pattern = { id: uuid4, title: "t", summary: "s", reading: "r", question: "q?", status: "user_unconfirmed", confidence: 0.5, evidence_ids: [uuid4], evidence_count: 1, first_observed_at: "2026-12-01T00:00:00.000Z", last_observed_at: "2026-12-02T00:00:00.000Z", review_after: null, user_correction: null, version: 1 };
  it("patterns and listen operations are implemented", () => {
    for (const id of ["listPatterns", "getPattern", "patternFeedback", "deletePattern", "listListen", "getListenScript"] as const) expect(operations[id].status, id).toBe("implemented");
  });
  it("the list is a state machine with a closed set of states", () => {
    const base = { state: "ready", items: [pattern], next_cursor: null, progress: null, retry_after_seconds: null, last_checked_at: null };
    expect(PatternListResponse.safeParse(base).success).toBe(true);
    for (const state of ["consent_required", "not_enough_data", "analysing", "unavailable"]) expect(PatternListResponse.safeParse({ ...base, state }).success).toBe(true);
    expect(PatternListResponse.safeParse({ ...base, state: "coming_soon" }).success).toBe(false);
    expect(PatternListResponse.safeParse({ ...base, progress: { have_entries: 1, need_entries: 6, have_days: 1, need_days: 3 } }).success).toBe(true);
  });
  it("pattern_inference is a consent type; feedback is strict", () => {
    expect(ConsentType.options).toContain("pattern_inference");
    expect(PatternFeedbackRequest.safeParse({ feedback: "correct", correction_text: "x" }).success).toBe(true);
    expect(PatternFeedbackRequest.safeParse({ feedback: "delete" }).success).toBe(false);
    expect(PatternFeedbackRequest.safeParse({ feedback: "confirm", extra: 1 }).success).toBe(false);
  });
  it("detail carries dated evidence; listen scripts need at least one segment and bounded pauses", () => {
    expect(PatternDetail.safeParse({ ...pattern, evidence: [{ id: uuid4, kind: "message", occurred_at: "2026-12-01T00:00:00.000Z", source: "s", text: "t" }] }).success).toBe(true);
    const script = { id: "calm-pause", kind: "calm", title: "t", duration_seconds: 60, segments: [{ text: "a", pause_seconds: 5 }], based_on: [] };
    expect(ListenScript.safeParse(script).success).toBe(true);
    expect(ListenScript.safeParse({ ...script, segments: [] }).success).toBe(false);
    expect(ListenScript.safeParse({ ...script, segments: [{ text: "a", pause_seconds: 600 }] }).success).toBe(false);
    expect(ListenIdParam.safeParse({ id: "../etc" }).success).toBe(false);
  });
});
