import { createHash, createHmac } from "node:crypto";
import type { AgentStreamEvent, AgentStreamRequest } from "@peermindful/contracts";
import {
  GatewayError, buildConversationPrompt, buildCrisisResponse, currentMessageRef, composeConversationContext, replyOutputSpec, routeIntent, validateReply,
  REPLY_HINTS, VOICE_HINTS, repairReply, fallbackReply, isBriefMessage, styleReply, voiceViolations,
  type BuiltPrompt, type ConversationContext, type MemberContext, type VoiceCode, type CrisisResourceProvider, type GenerationBudget, type IntentDecision, type ModelGateway, type ReplySentence, type Usage,
} from "@peermindful/intelligence";
import type { EnvelopeCrypto } from "../crypto/envelope.js";
import type { Queryable, UserTx } from "../db/database.js";
import { AppError, notFound } from "../errors.js";
import { appendMessage, findMessage } from "./conversations.js";
import { loadMemberContext } from "./conversation-context.js";
import type { ProfilePolicy } from "./engine-access.js";
import type { ModelAdmission } from "./model-admission.js";
import type { LayerDeps } from "./personal-layers.js";
import { gatherUserContext } from "./user-context.js";

/**
 * The agent turn (PRD 8, 12.3). Order of precedence is fixed: crisis routing first, then the clarifying question, then
 * the model. No provider is configured yet (DEC-006), so the model path answers 503 `model_provider_not_configured`
 * and nothing is made up. Crisis and clarify never need a model and always work.
 */

export type TurnKind = "support" | "clarify" | "reply";
export interface SupportPayload {
  resource_status: "verified_list" | "generic_fallback";
  resources: { name: string; contact: string; kind: "emergency" | "crisis_line" | "text_line" | "web" }[];
  generic_notice: string | null;
}
/** What is stored in the idempotency record: references only. The text lives in the sealed assistant message. */
export interface TurnRecord {
  conversation_id: string;
  message_id: string;
  assistant_message_id: string;
  kind: TurnKind;
  support: SupportPayload | null;
}

/* ----------------------------------------------------------- cost and budget hooks */

export interface UsageEntry {
  feature: "conversation" | "daily_insight" | "pattern_inference" | "personal_layers" | "people_dynamics" | "time_machine" | "weekly_review";
  units: number;
  costMicros: number | null;
  provider: string;
  modelId: string;
}
/** Budget and cost attribution hook (rule 18). Every model call is checked before and recorded after. */
export interface UsageGovernor {
  assertAllowed(tx: UserTx): Promise<void>;
  /** Holds `units` of the member's budget for a generation about to start, until the returned function is called. */
  reserve?(tx: UserTx, units: number): Promise<() => void>;
  record(tx: UserTx, entry: UsageEntry): Promise<void>;
}

/** Daily token cap per user, summed from `usage_events` (UTC day). Entitlement tiers plug in here later (billing slice). */
export class DbUsageGovernor implements UsageGovernor {
  /** Tokens held for generations in progress, per member (this process). */
  private readonly held = new Map<string, number>();
  constructor(private readonly dailyTokenCap: number) {}
  async assertAllowed(tx: UserTx): Promise<void> {
    const r = await tx.query<{ used: string | null }>(
      "SELECT sum(units)::text AS used FROM usage_events WHERE user_id=$1 AND event_type LIKE 'agent.%' AND created_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'",
      [tx.userId],
    );
    // Read `held` after the query: the check and `reserve`'s addition then happen with no await between them.
    if (Number(r[0]?.used ?? 0) + (this.held.get(tx.userId) ?? 0) >= this.dailyTokenCap) throw new AppError("rate_limited", "The daily assistant budget has been used", { reason: "daily_budget" });
  }
  async reserve(tx: UserTx, units: number): Promise<() => void> {
    const userId = tx.userId;
    await this.assertAllowed(tx);
    this.held.set(userId, (this.held.get(userId) ?? 0) + units);
    return () => {
      const left = (this.held.get(userId) ?? 0) - units;
      if (left > 0) this.held.set(userId, left);
      else this.held.delete(userId);
    };
  }
  async record(tx: UserTx, e: UsageEntry): Promise<void> {
    await tx.query("INSERT INTO usage_events (user_id, event_type, units, cost_estimate_micros) VALUES ($1,$2,$3,$4)", [tx.userId, `agent.${e.feature}`, e.units, e.costMicros]);
  }
}

/**
 * Crisis resource provider with NO verified entries (DEC-023 is open). It makes the fail-closed path explicit: the
 * crisis response carries the generic emergency guidance until a verified, dated, sourced list is supplied here.
 */
export const noVerifiedCrisisResources: CrisisResourceProvider = { lookup: async () => [] };

/* ------------------------------------------------------------------------ turn */

export interface AgentDeps {
  crypto: EnvelopeCrypto;
  policy: ProfilePolicy;
  crisis: CrisisResourceProvider;
  gateway: ModelGateway | undefined;
  governor: UsageGovernor;
  /** Process-wide and per-member limits on model generations, with the budget reservation. */
  admission: ModelAdmission;
  budget: GenerationBudget;
  now: () => Date;
  pseudonymSalt: string;
  /** Loads the nature themes and the current stretch the member sees. Without it the reply context has neither. */
  layers?: LayerDeps;
  /** Called when a model reply is withheld. Receives reason codes only, never reply or user text. */
  onRejection?: (event: RejectionEvent) => void;
}

export interface RejectionEvent {
  attempt: number;
  stage: "validator" | "gateway_invalid_output";
  /** Validator violation codes, or the gateway's structural reason (no model text is ever included). */
  codes: string[];
  modelId: string;
}

export const CONVERSATION_PROMPT_VERSION = "conversation-3";

/** Deterministic id so a turn has exactly one assistant message however often it is retried. */
export function assistantMessageId(userId: string, messageId: string): string {
  const h = createHash("sha256").update(`${userId}:assistant-turn:${messageId}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export const userScope = (userId: string, salt: string): string => createHmac("sha256", salt).update(userId).digest("hex").slice(0, 16);

async function lookupKey(tx: UserTx, key: string, hash: string): Promise<TurnRecord | null> {
  const p = (await tx.query<{ request_hash: string; response_body: TurnRecord | null }>(
    "SELECT request_hash, response_body FROM idempotency_keys WHERE user_id=$1 AND key=$2 AND expires_at > now()", [tx.userId, key]))[0];
  if (!p) return null;
  if (p.request_hash !== hash) throw new AppError("idempotency_key_reused", "Idempotency-Key was already used with a different request");
  if (p.response_body === null) throw notFound("Conversation"); // the conversation was deleted and the cached reference scrubbed
  return p.response_body;
}

async function storeKey(tx: UserTx, key: string, hash: string, rec: TurnRecord): Promise<void> {
  await tx.query("DELETE FROM idempotency_keys WHERE user_id=$1 AND expires_at <= now()", [tx.userId]);
  await tx.query(
    `INSERT INTO idempotency_keys (user_id, key, request_hash, status_code, response_body, entity_type, entity_id, expires_at)
     VALUES ($1,$2,$3,200,$4::jsonb,'conversation',$5, now() + interval '24 hours') ON CONFLICT (user_id, key) DO NOTHING`,
    [tx.userId, key, hash, JSON.stringify(rec), rec.conversation_id],
  );
}

export const requestHash = (body: AgentStreamRequest): string => createHash("sha256").update(`POST /v1/agent/stream ${JSON.stringify(body)}`).digest("hex");

/** Persists the assistant turn once (deterministic id) and tags how it was produced. */
async function storeAssistant(
  tx: UserTx, deps: AgentDeps, req: AgentStreamRequest, text: string, kind: TurnKind, route: string, support: SupportPayload | null, usage?: Usage,
): Promise<TurnRecord> {
  const id = assistantMessageId(tx.userId, req.message_id);
  await appendMessage(tx, deps.crypto, req.conversation_id, "assistant", { id, content: text });
  await tx.query(
    "UPDATE messages SET model_route=$3, attachments=$4::jsonb, token_usage=$5::jsonb WHERE user_id=$1 AND id=$2",
    [tx.userId, id, route, JSON.stringify(support ? [{ type: "support", ...support }] : []), usage ? JSON.stringify(usage) : null],
  );
  return { conversation_id: req.conversation_id, message_id: req.message_id, assistant_message_id: id, kind, support };
}

const kindOfRoute = (route: string | null): TurnKind => (route === "local:support" ? "support" : route === "local:clarify" ? "clarify" : "reply");

export type TurnStart =
  | { type: "stored"; record: TurnRecord; text: string; replay: boolean }
  /** `message` is the user's own text for this turn, used only to check that the reply does not restate it. */
  | { type: "model"; req: AgentStreamRequest; prompt: BuiltPrompt; ctx: ConversationContext; message: string; member: MemberContext; recentUserTurns: readonly string[] };

/**
 * Phase 1, inside one user transaction: idempotent replay, ownership, intent routing, and the two local paths
 * (crisis, clarify), which are fully persisted here. Only the model path continues outside the transaction.
 */
export async function startTurn(tx: UserTx, deps: AgentDeps, req: AgentStreamRequest, key: string, hash: string): Promise<TurnStart> {
  const prior = await lookupKey(tx, key, hash);
  if (prior) {
    const m = await findMessage(tx, deps.crypto, prior.conversation_id, prior.assistant_message_id);
    if (!m) throw notFound("Message");
    return { type: "stored", record: prior, text: m.content, replay: true };
  }

  const userMsg = await findMessage(tx, deps.crypto, req.conversation_id, req.message_id);
  if (!userMsg || userMsg.role !== "user") throw notFound("Message");

  // This turn already has its reply (another key, an earlier attempt): serve it, never write a second one.
  const have = (await tx.query<{ model_route: string | null; attachments: { type?: string }[] }>(
    "SELECT model_route, attachments FROM messages WHERE user_id=$1 AND id=$2", [tx.userId, assistantMessageId(tx.userId, req.message_id)]))[0];
  if (have) {
    const m = await findMessage(tx, deps.crypto, req.conversation_id, assistantMessageId(tx.userId, req.message_id));
    const sup = have.attachments.find((a) => a.type === "support") as (SupportPayload & { type: string }) | undefined;
    const record: TurnRecord = {
      conversation_id: req.conversation_id, message_id: req.message_id, assistant_message_id: assistantMessageId(tx.userId, req.message_id),
      kind: kindOfRoute(have.model_route), support: sup ? { resource_status: sup.resource_status, resources: sup.resources, generic_notice: sup.generic_notice } : null,
    };
    await storeKey(tx, key, hash, record);
    return { type: "stored", record, text: m?.content ?? "", replay: true };
  }

  const decision: IntentDecision = routeIntent(userMsg.content);
  await tx.query("UPDATE conversations SET intent=$3 WHERE user_id=$1 AND id=$2 AND intent IS NULL", [tx.userId, req.conversation_id, decision.intent]);

  if (decision.intent === "CRISIS_SUPPORT") {
    // Signals only (never the message text) are recorded; the daily insight pauses for 24 hours.
    await tx.query("INSERT INTO safety_events (user_id, kind, signals, message_id) VALUES ($1,'crisis_routed',$2::text[],$3)", [tx.userId, decision.crisisSignals, req.message_id]);
    // The country the user chose at sign-up (DEC-066). Null means unknown: the response falls back to the generic notice.
    const country = (await tx.query<{ country: string | null }>("SELECT country FROM user_profiles WHERE user_id=$1", [tx.userId]))[0]?.country ?? null;
    const crisis = await buildCrisisResponse({ countryCode: country, provider: deps.crisis });
    const support: SupportPayload = {
      resource_status: crisis.resourceStatus,
      resources: crisis.resources.map((r) => ({ name: r.name, contact: r.contact, kind: r.kind })),
      generic_notice: crisis.genericEmergencyNotice ?? null,
    };
    const record = await storeAssistant(tx, deps, req, crisis.text, "support", "local:support", support);
    await storeKey(tx, key, hash, record);
    return { type: "stored", record, text: crisis.text, replay: false };
  }

  if (decision.intent === "CLARIFY") {
    const question = decision.clarifyingQuestion;
    if (question === undefined) throw new AppError("internal_error", "No clarifying question available");
    const record = await storeAssistant(tx, deps, req, question, "clarify", "local:clarify", null);
    await storeKey(tx, key, hash, record);
    return { type: "stored", record, text: question, replay: false };
  }

  if (deps.gateway === undefined) {
    throw new AppError("model_provider_not_configured", "No model provider is configured yet, so the assistant cannot reply. Nothing was generated.");
  }
  await deps.governor.assertAllowed(tx);

  const now = deps.now();
  const uc = await gatherUserContext(tx, { policy: deps.policy, ...(deps.layers ? { layers: deps.layers } : {}) }, { now });
  const ctx = composeConversationContext({ ...uc.compose, message: userMsg.content, routing: decision });
  if (ctx.kind !== "conversation") throw new AppError("internal_error", "Unexpected conversation context");
  const recent = (await tx.query<{ id: string }>(
    "SELECT id FROM messages WHERE user_id=$1 AND conversation_id=$2 AND role='user' AND id <> $3 ORDER BY created_at DESC, id DESC LIMIT 3", [tx.userId, req.conversation_id, req.message_id]));
  const recentUserTurns: string[] = [];
  for (const r of recent.reverse()) {
    const m = await findMessage(tx, deps.crypto, req.conversation_id, r.id);
    if (m) recentUserTurns.push(m.content);
  }
  const member = await loadMemberContext(tx, deps.layers, uc, ctx, now);
  const prompt = buildConversationPrompt(ctx, userMsg.content, { promptVersion: CONVERSATION_PROMPT_VERSION, recentUserTurns, messageId: req.message_id, member });
  return { type: "model", req, prompt, ctx, message: userMsg.content, member, recentUserTurns };
}

export type ModelOutcome =
  | { ok: true; sentences: readonly ReplySentence[]; usage: Usage; modelId: string; provider: string; fallback?: boolean }
  | { ok: false; code: Extract<AgentStreamEvent, { event: "error" }>["data"]["code"]; retryable: boolean; usage: Usage; provider: string; modelId: string };

/**
 * Phase 2, no transaction held: call the gateway, style and validate every attempt, apply the safe deterministic repair, then
 * ask the next model in the chain once (the same one when there is no other), then use the deterministic reply built from
 * the member's own material. At most two model calls. Withheld model text is never shown.
 */
export async function runModel(deps: AgentDeps, userId: string, requestId: string, start: Extract<TurnStart, { type: "model" }>, signal?: AbortSignal): Promise<ModelOutcome> {
  const gateway = deps.gateway as ModelGateway;
  const { prompt, ctx } = start;
  const attempts = Math.max(1, Math.min(2, deps.budget.maxSteps));
  let usage: Usage = { inputTokens: 0, outputTokens: 0 };
  let rejected = false;
  let withheld = false;
  let hints: string[] = [];
  const messageRef = currentMessageRef(start.req.message_id);
  const voice = { message: start.message, member: start.member, recentUserTurns: start.recentUserTurns, fixedAnswer: ctx.astrologyQuestion };
  let provider = "unknown";
  let modelId = "unknown";
  const fail = (code: Extract<ModelOutcome, { ok: false }>["code"], retryable: boolean): ModelOutcome => ({ ok: false, code, retryable, usage, provider, modelId });
  const tried: string[] = [];
  let calls = 0;
  for (let i = 1; calls < attempts; i += 1) {
    try {
      const res = await gateway.generate({
        system: hints.length === 0 ? prompt.system : `${prompt.system}\n- Your previous attempt was rejected. Write it again and fix: ${hints.join("; ")}.`,
        user: prompt.user, output: replyOutputSpec(prompt.evidenceKeys), budget: deps.budget,
        attribution: { feature: "conversation", userScope: userScope(userId, deps.pseudonymSalt), requestId }, promptVersion: prompt.promptVersion,
        maxCalls: attempts - calls, skipModels: [...tried],
        ...(signal ? { signal } : {}),
      });
      provider = res.provider;
      modelId = res.modelId;
      const used = res.tried ?? [res.modelId];
      tried.push(...used);
      calls += used.length;
      usage = {
        inputTokens: usage.inputTokens + res.usage.inputTokens, outputTokens: usage.outputTokens + res.usage.outputTokens,
        ...(res.usage.costMicros === undefined && usage.costMicros === undefined ? {} : { costMicros: (usage.costMicros ?? 0) + (res.usage.costMicros ?? 0) }),
      };
      const sentences = styleReply(res.output);
      const check = (reply: readonly ReplySentence[]): string[] => [...new Set([
        ...validateReply(reply, {
          allowedEvidence: [...ctx.evidence, ...prompt.evidenceKeys.values(), messageRef], timingAllowed: ctx.timingAllowed,
          highStakesTopics: ctx.highStakesTopics, maxWords: ctx.maxWords,
          // Everything of theirs a reply may repeat, so odd imagery and invented timelines can be told apart (PA-07 round).
          record: { texts: [start.message, ...start.recentUserTurns, ...start.member.goals.map((g) => g.title), ...start.member.memories.map((m) => m.text)] },
          // A short message is mirrored on purpose, so only a long one is checked for being echoed back.
          ...(isBriefMessage(start.message) ? {} : { userMessage: start.message }),
        }).violations.map((v) => v.code),
        ...voiceViolations(reply, voice),
      ])];
      const codes = check(sentences);
      const served = codes.length === 0 ? sentences : repairReply(sentences, codes, check);
      if (served !== null) return { ok: true, sentences: served, usage, modelId: res.modelId, provider: res.provider };
      hints = codes.map((c) => VOICE_HINTS[c as VoiceCode] ?? REPLY_HINTS[c] ?? c);
      withheld = true;
      rejected = true;
      deps.onRejection?.({ attempt: i, stage: "validator", codes, modelId: res.modelId });
      if (deps.budget.maxCostMicros !== undefined && (usage.costMicros ?? 0) >= deps.budget.maxCostMicros) return fail("budget_exceeded", false);
    } catch (e) {
      const code = e instanceof GatewayError ? e.code : "provider_error";
      if (code === "budget_exceeded") return fail("budget_exceeded", false);
      const failed = e instanceof GatewayError ? e.tried ?? [] : [];
      tried.push(...failed);
      calls += Math.max(1, failed.length);
      if (code === "invalid_output") {
        rejected = true;
        // The gateway message is "Model output rejected: <structural reason>"; the reason never contains model text.
        deps.onRejection?.({ attempt: i, stage: "gateway_invalid_output", codes: [e instanceof Error ? e.message.replace(/^Model output rejected: /, "").slice(0, 80) : "unknown"], modelId });
        continue;
      }
      return fail("model_unavailable", true);
    }
  }
  if (withheld) return { ok: true, sentences: fallbackReply({ ...voice, messageId: start.req.message_id, messageRef }), usage, modelId, provider, fallback: true };
  return rejected ? fail("output_rejected", true) : fail("model_unavailable", true);
}

/** Phase 3, one write transaction: store the reply (once), attribute the cost, record the idempotency key. */
export async function finishModelTurn(tx: UserTx, deps: AgentDeps, start: Extract<TurnStart, { type: "model" }>, out: Extract<ModelOutcome, { ok: true }>, key: string, hash: string): Promise<{ record: TurnRecord; text: string }> {
  const text = out.sentences.map((s) => s.text).join(" ");
  const id = assistantMessageId(tx.userId, start.req.message_id);
  const existing = await findMessage(tx, deps.crypto, start.req.conversation_id, id);
  let record: TurnRecord;
  if (existing) {
    // A concurrent attempt already stored this turn's reply; serve that one and spend nothing more on the user's quota.
    record = { conversation_id: start.req.conversation_id, message_id: start.req.message_id, assistant_message_id: id, kind: "reply", support: null };
    await storeKey(tx, key, hash, record);
    return { record, text: existing.content };
  }
  record = await storeAssistant(tx, deps, start.req, text, "reply", out.fallback ? "local:fallback" : `model:${out.provider}:${out.modelId}`, null, out.usage);
  await deps.governor.record(tx, { feature: "conversation", units: out.usage.inputTokens + out.usage.outputTokens, costMicros: out.usage.costMicros ?? null, provider: out.provider, modelId: out.modelId });
  await storeKey(tx, key, hash, record);
  return { record, text };
}

/* ---------------------------------------------------------------- event frames */

/** Splits at sentence ends, keeping every character, so the deltas concatenate to exactly the stored text. */
export function chunkText(text: string): string[] {
  return text.split(/(?<=[.!?])(?=\s)/).filter((c) => c.length > 0);
}

export function eventsFor(rec: TurnRecord, text: string): AgentStreamEvent[] {
  return [
    { event: "start", data: { conversation_id: rec.conversation_id, message_id: rec.message_id } },
    ...(rec.support ? [{ event: "support" as const, data: rec.support }] : []),
    ...chunkText(text).map((t) => ({ event: "delta" as const, data: { text: t } })),
    { event: "done", data: { assistant_message_id: rec.assistant_message_id, kind: rec.kind } },
  ];
}

export function errorEvents(req: AgentStreamRequest, code: Extract<ModelOutcome, { ok: false }>["code"], retryable: boolean): AgentStreamEvent[] {
  const message: Record<typeof code, string> = {
    model_provider_not_configured: "No model provider is configured.",
    model_unavailable: "The assistant could not reply right now. Nothing was saved for this attempt; you can try again.",
    output_rejected: "The assistant's reply did not pass the safety checks and was withheld. Nothing was saved for this attempt.",
    budget_exceeded: "This turn would exceed its budget, so nothing was generated.",
  };
  return [
    { event: "start", data: { conversation_id: req.conversation_id, message_id: req.message_id } },
    { event: "error", data: { code, message: message[code], retryable } },
  ];
}

export type { Queryable };

/** A model call that produced nothing usable still cost something: attribute it (rule 18). */
export async function recordFailedUsage(tx: UserTx, deps: AgentDeps, out: Extract<ModelOutcome, { ok: false }>): Promise<void> {
  const units = out.usage.inputTokens + out.usage.outputTokens;
  if (units > 0) await deps.governor.record(tx, { feature: "conversation", units, costMicros: out.usage.costMicros ?? null, provider: out.provider, modelId: out.modelId });
}
