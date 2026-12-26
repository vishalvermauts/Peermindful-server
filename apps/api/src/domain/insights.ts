import { randomUUID } from "node:crypto";
import type { Insight, InsightEvidenceView, InsightList, InsightListQuery, InsightFeedback, InsightFeedbackRequest, InsightProvenance, InsightTodayQuery, TodayCard, TodayInsight } from "@peermindful/contracts";
import {
  cardKind, cardUsesGoal, cardWhy, catalogueUses, COMPOSER_VERSION, composeDailyInsight, dayBrief, expressTodayCard, fallbackTodayCard, TODAY_CARD_PROMPT_VERSION, renderInsightTemplate, suitHour, validateReply, isClosedDay, NATURE_SOURCE, TIMING_SOURCE,
  type EvidenceClass, type EvidenceRef, type GenerationBudget, type InsightPlan, type ModelGateway,
} from "@peermindful/intelligence";
import type { UsageGovernor } from "./agent.js";
import { userScope } from "./agent.js";
import { weekAndOneThing } from "./today-week.js";
import type { Database, UserTx } from "../db/database.js";
import type { InsightModelRunner } from "./insight-model.js";
import type { ModelAdmission, Release } from "./model-admission.js";
import { AppError, notFound } from "../errors.js";
import { audit, iso } from "./common.js";
import type { ProfilePolicy } from "./engine-access.js";
import { gatherUserContext, localDateIn, localHourIn, priorityId, type EvidenceLookup, type UserContext } from "./user-context.js";
import type { LayerDeps } from "./personal-layers.js";
import { loadInsightFit } from "./insight-fit.js";

export const RENDERER = { name: "template", version: COMPOSER_VERSION } as const;
/** Version recorded for a card built from the authored catalogue instead of by the model (KI-057). */
export const TODAY_CATALOGUE_VERSION = "today-catalogue-1";

export interface InsightDeps {
  policy: ProfilePolicy;
  now?: () => Date;
  /** Receives validator codes only (never text) when a rendered insight is refused. */
  onRejected?: (codes: string[]) => void;
  /**
   * The model for the Today card. When the daily budget is used, or the call or validation fails, the card comes from the
   * authored catalogue. Without any gateway the insight is served from the template with `today_card: null`. One model call
   * and at most one retry per insight (rule 18).
   */
  card?: { gateway: ModelGateway | undefined; governor: UsageGovernor; admission: ModelAdmission; budget: GenerationBudget; pseudonymSalt: string; runner: InsightModelRunner<CardResult> };
  /**
   * False for a caller that stores ahead of time and would rather keep no card than a catalogue one, so the user's own
   * open can still ask the model. Default true.
   */
  catalogueFallback?: boolean;
  /**
   * True for the job that writes the card before the user's first open (KI-061). Such a row is marked, and the user's
   * first open writes a new card if their inputs changed since, for example a check-in after the job ran (KI-071).
   */
  writtenAhead?: boolean;
  /**
   * Receives codes only (never text) whenever a model draft needed anything: `codes` are the refused attempts, `repaired`
   * what deterministic repair fixed on the accepted one, `served` what the person got. The rate is measured from this.
   */
  onCardRejected?: (codes: string[], detail: { repaired: string[]; served: "model" | "fallback" }) => void;
  /** The personal layers (season period and nature themes). Without it the period is the legacy day-based one. */
  layers?: LayerDeps;
}

interface Row {
  id: string; insight_type: Insight["insight_type"]; content: string; why: string; provenance_label: InsightProvenance;
  evidence_refs: { class: EvidenceClass; source_id: string }[]; evidence_views: InsightEvidenceView[]; today_card: TodayCard | null;
  local_date: string; created_at: Date; expires_at: Date | null; input_fingerprint: string | null; timing_context_id: string | null;
  generation_version: string | null;
  /** 'true' while a card written ahead of time has not yet been opened by the user. */
  written_ahead: string | null;
}
const COLS = `id, insight_type, content, why, provenance_label, evidence_refs, evidence_views, local_date::text AS local_date,
              created_at, expires_at, input_fingerprint, timing_context_id, today_card, generation_version,
              provenance->>'written_ahead' AS written_ahead`;

/** True for a stored card built from the authored catalogue because the model call failed (KI-057). */
const isCatalogueRow = (r: Row): boolean => r.generation_version?.startsWith(`${TODAY_CATALOGUE_VERSION}+`) === true;

const toInsight = (r: Row): Insight => ({
  id: r.id, insight_type: r.insight_type, content: r.content, why: r.why, provenance: r.provenance_label,
  // Timing is a source, never a user record: it is not listed among the ids.
  evidence_ids: r.evidence_refs.filter((e) => e.class !== "symbolic_timing").map((e) => e.source_id),
  evidence: r.evidence_views, today_card: r.today_card ?? null, local_date: r.local_date, created_at: iso(r.created_at), expires_at: r.expires_at ? iso(r.expires_at) : null,
});

const day = (isoTs: string): string => new Date(isoTs).toLocaleDateString("en-AU", { day: "numeric", month: "short", timeZone: "UTC" });
const longDay = (d: string): string => new Date(`${d}T00:00:00Z`).toLocaleDateString("en-AU", { day: "numeric", month: "long", timeZone: "UTC" });
/** Shortens to at most `n` characters without cutting a word in half ("for week…" read as broken text on Today). */
const clip = (s: string, n = 200): string => {
  if (s.length <= n) return s;
  const cut = s.slice(0, n - 1);
  const atSpace = cut.lastIndexOf(" ");
  return `${(atSpace > n / 2 ? cut.slice(0, atSpace) : cut).replace(/[\s,;:.\u2014-]+$/u, "")}\u2026`;
};
/** Keeps whole sentences up to `n` characters; falls back to `clip` when the first sentence alone is longer. */
const clipSentences = (s: string, n: number): string => {
  if (s.length <= n) return s;
  const sentences = s.match(/[^.!?]+[.!?]+(?:\s+|$)/gu) ?? [];
  let out = "";
  for (const sentence of sentences) {
    if ((out + sentence).trimEnd().length > n) break;
    out += sentence;
  }
  return out.trim().length > 0 ? out.trim() : clip(s, n);
};

/** Plain-language views of the cited sources. Timing is named neutrally and carries no id and no user-record wording. */
export function buildEvidenceViews(
  refs: readonly EvidenceRef[], lookup: EvidenceLookup, timingDescription: string | undefined, period?: TodayCard["timing_period"], natureText?: string,
): InsightEvidenceView[] {
  const views: InsightEvidenceView[] = [];
  for (const ref of refs) {
    if (ref.class === "symbolic_timing") {
      if (timingDescription !== undefined && !views.some((v) => v.kind === "timing")) views.push({ id: null, kind: "timing", source: TIMING_SOURCE, text: timingDescription });
      continue;
    }
    const id = ref.sourceId;
    const goal = lookup.goals.get(id);
    const mem = lookup.memories.get(id);
    const pat = lookup.patterns.get(id);
    const ci = lookup.checkIns.get(id);
    const pri = lookup.priorities.get(id);
    const review = lookup.reviews?.get(id);
    if (goal) views.push({ id, kind: "fact", source: "Your goal", text: clip(goal.title) });
    else if (mem) views.push({ id, kind: ref.class === "system_hypothesis" ? "hypothesis" : "quote", source: `Your memory, ${day(mem.createdAt)}`, text: clip(mem.content) });
    else if (pat) views.push({ id, kind: pat.confirmed ? "fact" : "hypothesis", source: pat.confirmed ? "An echo you confirmed" : "An echo we noticed, for you to confirm", text: clip(pat.title) });
    else if (ci) views.push({ id, kind: "fact", source: `Your check-in, ${day(ci.createdAt)}`, text: clip(ci.label) });
    else if (pri) views.push({ id, kind: "fact", source: "Your priorities", text: pri.label });
    else if (review) views.push({ id, kind: "quote", source: `Your weekly review, ${day(review.createdAt)}`, text: clip(review.content) });
  }
  // The period shown on the card is named with its end date, under the same neutral source name (rule 16 item 4).
  if (period) {
    const sentence = `Your current period is ${period.label}, until ${longDay(period.until)}.`;
    const existing = views.find((v) => v.kind === "timing");
    if (existing) existing.text = `${existing.text} ${sentence}`;
    else views.push({ id: null, kind: "timing", source: TIMING_SOURCE, text: sentence });
  }
  // The nature seeds the card was written with are cited under their own source, never as something the user said.
  if (natureText !== undefined && natureText.length > 0) views.push({ id: null, kind: "nature", source: NATURE_SOURCE, text: clipSentences(natureText, 300) });
  return views;
}

function provenanceLabel(plan: InsightPlan): InsightProvenance {
  if (plan.observations.some((o) => o.tentative) || plan.evidence.some((e) => e.class === "system_hypothesis")) return "tentative";
  const user = plan.evidence.filter((e) => e.class !== "symbolic_timing");
  return user.length > 0 && user.every((e) => e.class === "user_confirmed") ? "confirmed" : "based_on_what_you_shared";
}

/** Latest recorded safety signal in the last 24 hours (insight deliveries pause; no reason is shown). */
async function recentSafetySignal(tx: UserTx, now: Date): Promise<boolean> {
  return (await tx.query("SELECT 1 FROM safety_events WHERE user_id=$1 AND occurred_at > $2::timestamptz LIMIT 1", [tx.userId, new Date(now.getTime() - 86_400_000)])).length > 0;
}

/**
 * True when every user record the insight cites still exists in a state that may be cited. A deleted memory, a
 * completed goal or an expired check-in withdraws the insight: it is never served with a quote the user removed.
 */
async function evidenceStillValid(tx: UserTx, refs: Row["evidence_refs"], priorityIds: ReadonlySet<string>): Promise<boolean> {
  const ids = [...new Set(refs.filter((r) => r.class !== "symbolic_timing").map((r) => r.source_id))].filter((id) => !priorityIds.has(id));
  if (ids.length === 0) return true;
  const found = await tx.query<{ id: string }>(
    `SELECT id FROM goals WHERE user_id=$1 AND status='active' AND id = ANY($2::uuid[])
     UNION ALL SELECT id FROM memory_items WHERE user_id=$1 AND status='active' AND sensitivity='ordinary_personal_reflection' AND (retention_until IS NULL OR retention_until > now()) AND id = ANY($2::uuid[])
     UNION ALL SELECT id FROM pattern_hypotheses WHERE user_id=$1 AND status IN ('user_unconfirmed','confirmed') AND id = ANY($2::uuid[])
     UNION ALL SELECT id FROM check_ins WHERE user_id=$1 AND (retention_until IS NULL OR retention_until > now()) AND id = ANY($2::uuid[])
     UNION ALL SELECT id FROM messages WHERE user_id=$1 AND role='user' AND id = ANY($2::uuid[])
     UNION ALL SELECT id FROM weekly_review_answers WHERE user_id=$1 AND id = ANY($2::uuid[])`,
    [tx.userId, ids],
  );
  const live = new Set(found.map((f) => f.id));
  return ids.every((id) => live.has(id));
}

async function priorityIdsOf(tx: UserTx): Promise<Set<string>> {
  const r = await tx.query<{ priorities: string[] }>("SELECT priorities FROM user_profiles WHERE user_id=$1", [tx.userId]);
  return new Set((r[0]?.priorities ?? []).map((p) => priorityId(tx.userId, p)));
}

async function liveInsightFor(tx: UserTx, date: string): Promise<Row | undefined> {
  return (await tx.query<Row>(`SELECT ${COLS} FROM insights WHERE user_id=$1 AND insight_type='daily' AND local_date=$2::date AND replaced_at IS NULL AND withdrawn_at IS NULL`, [tx.userId, date]))[0];
}

async function withdraw(tx: UserTx, id: string): Promise<void> {
  await tx.query("UPDATE insights SET withdrawn_at = now() WHERE user_id=$1 AND id=$2 AND withdrawn_at IS NULL", [tx.userId, id]);
  await audit(tx, tx.userId, "insight.withdrawn", "insight", id);
}

/** Today's suggestions fit the reader's hour; the stored page is left as it was written (KI-123). */
function fitToHour(insight: Insight, tz: string, now: Date): Insight {
  const card = insight.today_card;
  return card?.kind === "full" ? { ...insight, today_card: { ...card, try: suitHour(card.try, localHourIn(tz, now), isClosedDay(insight.local_date)) } } : insight;
}

/** GET /v1/insights/{id} as the reader sees it: today's page fits their hour, as on the Today screen. */
export async function readInsight(tx: UserTx, id: string, now: Date): Promise<Insight> {
  const insight = await getInsight(tx, id);
  const tz = (await tx.query<{ timezone: string }>("SELECT timezone FROM user_profiles WHERE user_id=$1", [tx.userId]))[0]?.timezone ?? "UTC";
  return insight.local_date === localDateIn(tz, now) ? fitToHour(insight, tz, now) : insight;
}

/**
 * The ready response. The user's "did it fit" answer comes with any day. Today's insight also carries the deterministic
 * week strip and the next goal step.
 */
async function ready(tx: UserTx, tz: string, localToday: string, date: string, row: Row, now: Date): Promise<TodayInsight> {
  const stored = toInsight(row);
  const fit = await loadInsightFit(tx, row.id);
  if (date !== localToday) return { state: "ready", local_date: date, insight: stored, fit };
  const insight = fitToHour(stored, tz, now);
  return { state: "ready", local_date: date, insight, fit, ...(await weekAndOneThing(tx, tz, localToday)) };
}

type Reply = NonNullable<ReturnType<typeof renderInsightTemplate>>;
type CardResult = Awaited<ReturnType<typeof expressTodayCard>>;

/** What one pass over the stored state decided: an answer, or a validated plan that still needs to be written. */
type Evaluation =
  | { kind: "done"; body: TodayInsight }
  | { kind: "write"; ctx: UserContext; plan: InsightPlan; reply: Reply; live: Row | undefined; tz: string; localToday: string; date: string; aheadUnseen: boolean };

/**
 * One pass of reads (and the withdrawals they imply) inside a transaction: the requested day, the live insight and
 * whether it is still valid, the safety pause, the user context and the plan. Used for phase 1 and, again, for phase 3.
 * Under the per-day advisory lock, so a pass sees every insight committed before it.
 */
async function evaluate(tx: UserTx, deps: InsightDeps, q: InsightTodayQuery): Promise<Evaluation> {
  const now = (deps.now ?? (() => new Date()))();
  const tz = (await tx.query<{ timezone: string }>("SELECT timezone FROM user_profiles WHERE user_id=$1", [tx.userId]))[0]?.timezone ?? "UTC";
  const localToday = localDateIn(tz, now);
  const date = q.date ?? localToday;
  if (date > localToday) throw new AppError("validation_failed", "date cannot be in the future", { issues: [{ path: "date", code: "future_date" }] });
  const done = (body: TodayInsight): Evaluation => ({ kind: "done", body });

  // Serialise passes for the same day (GET does not take the per-user write lock). Held to the end of this transaction only.
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`insight:${tx.userId}:${date}`]);
  const existing = await liveInsightFor(tx, date);
  const safety = await recentSafetySignal(tx, now);

  if (date < localToday) {
    // History: only what already exists and is still valid. Nothing is generated for a past day.
    if (!existing || !(await evidenceStillValid(tx, existing.evidence_refs, await priorityIdsOf(tx)))) {
      if (existing) await withdraw(tx, existing.id);
      throw notFound("Insight");
    }
    return done(await ready(tx, tz, localToday, date, existing, now));
  }
  if (safety) return done({ state: "withheld", local_date: date });

  const stillValid = existing !== undefined && (await evidenceStillValid(tx, existing.evidence_refs, await priorityIdsOf(tx)));
  if (existing && !stillValid) await withdraw(tx, existing.id);
  const live = stillValid ? existing : undefined;
  // A card written ahead of time that the user has not opened yet is checked against their current inputs (KI-071).
  const aheadUnseen = live !== undefined && live.written_ahead === "true" && deps.writtenAhead !== true;
  if (live && q.refresh !== "true" && !aheadUnseen) return done(await ready(tx, tz, localToday, date, live, now));

  const ctx = await gatherUserContext(tx, { policy: deps.policy, ...(deps.layers === undefined ? {} : { layers: deps.layers }) }, { date, now });
  // Same inputs: keep the stored insight, unless the user asks to refresh a card the model could not write (KI-070).
  if (live && live.input_fingerprint === ctx.fingerprint && !(q.refresh === "true" && isCatalogueRow(live))) {
    if (aheadUnseen) await markAheadSeen(tx, live.id);
    return done(await ready(tx, tz, localToday, date, live, now));
  }

  const plan: InsightPlan = { ...composeDailyInsight(ctx.compose), personSeed: tx.userId };
  if (plan.kind === "blank") {
    if (live) await withdraw(tx, live.id); // inputs changed and nothing grounded remains: do not keep serving the old one
    if (plan.blankReason === "safety") return done({ state: "withheld", local_date: date });
    // Only missing priorities block a card. Goals are optional and never a gate (DEC-070).
    const needs: "priority"[] = ctx.hasPriority ? [] : ["priority"];
    return done({ state: "insufficient_context", local_date: date, needs });
  }

  const reply = renderInsightTemplate(plan, `${date}:${tx.userId}`);
  if (reply === null) throw new AppError("internal_error", "Insight could not be rendered");
  const verdict = validateReply([...reply.sentences, ...reply.why], { allowedEvidence: plan.evidence, timingAllowed: plan.timing !== undefined || plan.outlook !== undefined, maxWords: plan.maxWords });
  if (!verdict.ok) {
    deps.onRejected?.([...new Set(verdict.violations.map((v) => v.code))]);
    throw new AppError("internal_error", "Insight could not be produced");
  }
  return { kind: "write", ctx, plan, reply, live, tz, localToday, date, aheadUnseen };
}

/** The user has now opened the card written ahead of time: from here on it is today's card like any other. */
async function markAheadSeen(tx: UserTx, id: string): Promise<void> {
  await tx.query(`UPDATE insights SET provenance = jsonb_set(provenance, '{written_ahead}', 'false'::jsonb) WHERE user_id=$1 AND id=$2`, [tx.userId, id]);
}

/**
 * Starter cards carry no story and no period. Full cards get their period from the engine's day outlook, never the model: the
 * period is shown only when its end is known.
 */
function toStoredCard(body: CardResult["card"], ev: Extract<Evaluation, { kind: "write" }>): TodayCard | null {
  if (body === null) return null;
  if (body.kind === "starter") return { ...body, timing_period: null };
  const outlook = ev.plan.outlook;
  return {
    ...body, story: [...body.story], try: [...body.try], skip: [...body.skip], area_lines: { ...body.area_lines },
    timing_period: outlook === undefined || outlook.until === null ? null : { label: outlook.label, until: outlook.until },
  };
}

/** Replaces the superseded live insight (if any), stores the new one and builds the ready response. */
async function store(tx: UserTx, ev: Extract<Evaluation, { kind: "write" }>, modelBody: CardResult["card"], deps: InsightDeps): Promise<TodayInsight> {
  // The first open found newer inputs than a card written ahead of time, but no new model card came of it (no call
  // allowed, or the call failed): the model's morning card beats a catalogue or bare one, so it stays (KI-071).
  if (ev.aheadUnseen && modelBody === null && ev.live?.today_card != null) {
    await markAheadSeen(tx, ev.live.id);
    return ready(tx, ev.tz, ev.localToday, ev.date, ev.live, (deps.now ?? (() => new Date()))());
  }
  // A day that should have a full page never shows a bare one: authored catalogue text fills in (KI-057).
  const fallback = modelBody === null && deps.catalogueFallback !== false && deps.card?.gateway !== undefined && cardKind(ev.plan) === "full";
  const body = fallback ? fallbackTodayCard(ev.plan) : modelBody;
  if (ev.live) await tx.query("UPDATE insights SET replaced_at = now() WHERE user_id=$1 AND id=$2", [tx.userId, ev.live.id]);
  // The period comes from the engine's per-day output as read in this transaction; it is never part of the model's output.
  const card: TodayCard | null = toStoredCard(body, ev);
  const version = card === null ? null : fallback ? TODAY_CATALOGUE_VERSION : TODAY_CARD_PROMPT_VERSION;
  const row = await persist(tx, ev.ctx, ev.plan, card ? card.teaser : ev.reply.text, whyFor(ev.plan, card, fallback, ev.ctx, ev.reply), ev.date, card, version, deps.writtenAhead === true);
  return ready(tx, ev.tz, ev.localToday, ev.date, row, (deps.now ?? (() => new Date()))());
}

/** True when a model call may be made for this user now: a gateway is configured and today's budget is not used. */
async function cardAllowed(tx: UserTx, deps: InsightDeps): Promise<boolean> {
  const c = deps.card;
  if (c?.gateway === undefined) return false;
  try {
    await c.governor.assertAllowed(tx);
    return true;
  } catch (e) {
    if (e instanceof AppError && e.code === "rate_limited") return false;
    throw e;
  }
}

/**
 * GET /v1/insights/today, in three phases so no database connection is held while the model runs (KI-029):
 *  1. a short transaction reads everything and decides (stored insight, refusal, or "write a new one");
 *  2. the model call, with no transaction, under the timeout and budget in `deps.card.budget` and the in-flight limit
 *     and same-key single flight of `deps.card.runner`;
 *  3. a short transaction takes the same per-day lock, repeats phase 1's reads and writes the insight. If another request
 *     stored one meanwhile (same inputs), that stored row is returned and nothing is written; if the inputs changed during
 *     the call (for example the worker refreshed the timing days), the model's card is dropped (it describes older inputs)
 *     and the page is written once more for the new inputs (KI-085); if they change again, the insight is stored without one.
 * One live insight per user and day is also enforced by the unique index `insights_daily_day_idx`.
 *
 * One live insight per user-local day: a refetch returns the stored insight. `refresh=true` regenerates only when the
 * inputs changed. Too little context returns an honest `insufficient_context`, never filler.
 */
export async function getTodayInsight(db: Database, userId: string, deps: InsightDeps, q: InsightTodayQuery, round = 1): Promise<TodayInsight> {
  const first = await db.withUser(userId, async (tx) => {
    const ev = await evaluate(tx, deps, q);
    if (ev.kind === "done") return ev;
    // No gateway, or the day's budget is used: serve from the template in this same transaction.
    if (!(await cardAllowed(tx, deps))) return { kind: "done" as const, body: await store(tx, ev, null, deps) };
    return ev;
  });
  if (first.kind === "done") return first.body;

  // Phase 2: no transaction, no connection. The permit is held until the usage is recorded below.
  let release: Release | undefined;
  let written: TodayInsight | null;
  try {
    const outcome = await runCard(deps, userId, first.plan, first.ctx, (r) => { release = r; });

    written = await db.withUser(userId, async (tx): Promise<TodayInsight | null> => {
    const c = deps.card;
    const usage = outcome.leader ? outcome.result.usage : undefined;
    if (c && usage && usage.inputTokens + usage.outputTokens > 0) {
      await c.governor.record(tx, {
        feature: "daily_insight", units: usage.inputTokens + usage.outputTokens, costMicros: usage.costMicros ?? null,
        provider: outcome.result.provider ?? "unknown", modelId: outcome.result.modelId ?? "unknown",
      });
    }
    const again = await evaluate(tx, deps, q);
    if (again.kind === "done") return again.body; // another request stored it first, or the situation changed: serve that
    const stale = again.ctx.fingerprint !== first.ctx.fingerprint;
    if (stale && round === 1) return null; // write it once more for the new inputs, outside this transaction
    return store(tx, again, stale ? null : outcome.result.card, deps);
    });
  } catch (e) {
    // Other generations took the rest of the day's budget since phase 1: the authored page, as when it is used up.
    if (!(e instanceof AppError && e.details?.["reason"] === "daily_budget")) throw e;
    return db.withUser(userId, async (tx) => {
      const ev = await evaluate(tx, deps, q);
      return ev.kind === "done" ? ev.body : store(tx, ev, null, deps);
    });
  } finally {
    release?.();
  }
  return written ?? getTodayInsight(db, userId, deps, q, 2);
}

/**
 * Phase 2: one model call (one retry at most). Any refusal, failure, timeout or budget stop yields `card: null`: the
 * stored insight then gets the authored catalogue card. Only the flight's leader reports rejections.
 */
async function runCard(
  deps: InsightDeps, userId: string, plan: InsightPlan, ctx: UserContext, admitted: (release: Release) => void,
): Promise<{ result: CardResult; leader: boolean }> {
  const c = deps.card as NonNullable<InsightDeps["card"]>; // phase 1 only continues when a gateway exists
  const gateway = c.gateway as ModelGateway;
  const key = `${userId}:${plan.provenance.forDate}:${ctx.fingerprint}`;
  const out = await c.runner.run(key, async () => {
    admitted(await c.admission.acquire(userId, "today", c.budget)); // the flight's leader only
    return expressTodayCard(plan, {
      gateway, budget: c.budget,
      attribution: { feature: "daily_insight", userScope: userScope(userId, c.pseudonymSalt), requestId: randomUUID() },
    });
  });
  if (out.leader) {
    const { attempts, card } = out.result;
    const codes = [...new Set<string>(attempts.filter((a) => a.outcome !== "accepted").flatMap((a): readonly string[] => (a.codes.length > 0 ? a.codes : [a.outcome])))];
    const repaired = [...new Set<string>(attempts.filter((a) => a.outcome === "accepted").flatMap((a) => a.codes))];
    if (codes.length > 0 || repaired.length > 0) deps.onCardRejected?.(codes, { repaired, served: card === null ? "fallback" : "model" });
  }
  return out;
}

/**
 * "Why this" for what is on screen. An authored page claims the goal or a check-in only when it quotes them; a written page
 * keeps the goal only when its text draws on it. Without a full card the template's own sentences stand.
 */
function whyFor(plan: InsightPlan, card: TodayCard | null, authored: boolean, ctx: UserContext, reply: Reply): string {
  if (card?.kind !== "full") return reply.whyText;
  if (authored) {
    const used = catalogueUses(plan, card);
    const priority = plan.focusLifeArea === undefined ? undefined : ctx.compose.priorities.find((p) => p.lifeArea === plan.focusLifeArea)?.label;
    return cardWhy(plan, { goal: used.goal, checkIn: used.checkIn?.day ?? null, ...(priority === undefined ? {} : { priorityLabel: priority }) });
  }
  if (plan.action?.goalTitle === undefined || cardUsesGoal(plan, card)) return reply.whyText;
  return cardWhy(plan, { goal: false, checkIn: null });
}

/** Sources of a catalogue card: the timing refs, the priorities in the plan's focus area and whatever the page quotes, each once. */
function catalogueRefs(plan: InsightPlan, ctx: UserContext, card: TodayCard | null): EvidenceRef[] {
  const used = card?.kind === "full" ? catalogueUses(plan, card) : { goal: false, checkIn: null };
  const quoted: EvidenceRef[] = [...(used.goal ? plan.action?.evidence ?? [] : []), ...(used.checkIn?.evidence === undefined ? [] : [used.checkIn.evidence])];
  const timing = plan.evidence.filter((e) => e.class === "symbolic_timing");
  const focus = plan.focusLifeArea === undefined ? [] : ctx.compose.priorities.filter((p) => p.lifeArea === plan.focusLifeArea);
  const priorities: EvidenceRef[] = focus.map((p) => ({ class: "user_stated", sourceId: p.id }));
  const seen = new Set<string>();
  return [...timing, ...priorities, ...quoted].filter((r) => (seen.has(`${r.class}:${r.sourceId}`) ? false : (seen.add(`${r.class}:${r.sourceId}`), true)));
}

async function persist(
  tx: UserTx, ctx: UserContext, plan: InsightPlan, content: string, why: string, date: string, card: TodayCard | null, cardVersion: string | null,
  writtenAhead = false,
): Promise<Row> {
  const id = randomUUID();
  const timing = plan.timing;
  // Nature seeds are cited only when the model wrote a full page from them (starter and catalogue cards are built without).
  // Only the tendencies the page was written with: with a day brief that is the day's tendency and the one set against it
  // (A65), not the whole profile (KI-081).
  const brief = plan.outlook === undefined ? undefined : dayBrief(plan);
  const used = brief !== undefined ? [brief.trait, brief.counterTrait].filter((n) => n !== null) : plan.nature;
  const natureText = card?.kind === "full" && cardVersion === TODAY_CARD_PROMPT_VERSION && used !== undefined ? used.map((n) => n.description).join(" ") : undefined;
  // A catalogue card cites only what it was built from (KI-070): the timing, the priorities whose life area chose the
  // focus, and the goal or check-in it quotes. Notes shaped nothing on it.
  const cited = cardVersion === TODAY_CATALOGUE_VERSION ? catalogueRefs(plan, ctx, card) : plan.evidence;
  const views = buildEvidenceViews(cited, ctx.lookup, timing?.description, card?.timing_period, natureText);
  const provenance = {
    evidence_ids_by_class: plan.provenance.evidenceIdsByClass,
    theme_ids: plan.provenance.themeIds,
    theme_strengths: timing ? { [timing.themeId]: timing.strength } : {},
    goal_id: plan.action?.goalId ?? null,
    guidance_kind: timing?.guidanceKind ?? plan.action?.guidanceKind ?? null,
    calculation_run_id: plan.provenance.calculationRunId,
    composer_version: plan.provenance.composerVersion,
    prompt_version: plan.provenance.promptVersion,
    card_prompt_version: cardVersion,
    renderer: RENDERER.name,
    renderer_version: RENDERER.version,
    for_date: plan.provenance.forDate,
    // The day's own label (A51): lets the "did it fit" summary group answers by kind of day without any note text.
    day_label: plan.outlook?.dayLabel ?? null,
    suppressed: plan.suppressions.map((s) => s.reason),
    ...(writtenAhead ? { written_ahead: true } : {}),
  };
  const refs = cited.map((e) => ({ class: e.class, source_id: e.sourceId }));
  const ids = cited.filter((e) => e.class !== "symbolic_timing").map((e) => e.sourceId);
  // A card that shows a period is timing-derived: it is linked to the timing context so revoking consent erases it too.
  const timingContextId = (timing || card?.timing_period) && ctx.timingUse ? ctx.timingUse.contextId : null;
  const inserted = await tx.query<Row>(
    `INSERT INTO insights (id, user_id, insight_type, content, why, provenance_label, evidence_ids, evidence_refs, evidence_views, provenance, timing_context_id, generation_version, local_date, input_fingerprint, today_card)
     VALUES ($1,$2,'daily',$3,$4,$5,$6::uuid[],$7::jsonb,$8::jsonb,$9::jsonb,$10,$11,$12::date,$13,$14::jsonb) RETURNING ${COLS}`,
    [id, tx.userId, content, why, provenanceLabel(plan), ids, JSON.stringify(refs), JSON.stringify(views), JSON.stringify(provenance), timingContextId,
      cardVersion !== null ? `${cardVersion}+${RENDERER.name}:${RENDERER.version}` : `${RENDERER.name}:${RENDERER.version}`, date, ctx.fingerprint, card ? JSON.stringify(card) : null],
  );
  if (timing && ctx.timingUse) {
    const use = ctx.timingUse;
    await tx.vault((q) =>
      q.query(
        `INSERT INTO vault.insight_timing_provenance (user_id, insight_id, timing_context_id, calculation_run_id, profile_id, ruleset_version, theme_ids)
         VALUES ($1,$2,$3,$4,$5,$6,$7::text[])`,
        [tx.userId, id, use.contextId, use.runId, use.profileId, use.rulesetVersion, plan.provenance.themeIds],
      ),
    );
  }
  await audit(tx, tx.userId, "insight.generated", "insight", id);
  return inserted[0] as Row;
}

/** GET /v1/insights/{id}. Another account's id, a withdrawn insight and an unknown id are all the same 404. */
export async function getInsight(tx: UserTx, id: string): Promise<Insight> {
  const row = (await tx.query<Row & { withdrawn_at: Date | null }>(`SELECT ${COLS}, withdrawn_at FROM insights WHERE user_id=$1 AND id=$2`, [tx.userId, id]))[0];
  if (!row || row.withdrawn_at) throw notFound("Insight");
  if (!(await evidenceStillValid(tx, row.evidence_refs, await priorityIdsOf(tx)))) {
    await withdraw(tx, id);
    throw notFound("Insight");
  }
  return toInsight(row);
}

/**
 * GET /v1/insights: the user's past daily insights, newest first, keyed by user-local date (one live daily insight per
 * date). An insight whose evidence has since gone is withdrawn here exactly as getInsight does, so it is not listed.
 */
export async function listInsights(tx: UserTx, q: InsightListQuery): Promise<InsightList> {
  const params: unknown[] = [tx.userId];
  let where = "user_id=$1 AND insight_type='daily' AND replaced_at IS NULL AND withdrawn_at IS NULL";
  if (q.before) {
    params.push(q.before);
    where += ` AND local_date < $${params.length}::date`;
  }
  params.push(q.limit + 1);
  const rows = await tx.query<Row>(`SELECT ${COLS} FROM insights WHERE ${where} ORDER BY local_date DESC, created_at DESC LIMIT $${params.length}`, params);
  const page = rows.slice(0, q.limit);
  const priorityIds = await priorityIdsOf(tx);
  const items: InsightList["items"] = [];
  for (const row of page) {
    if (!(await evidenceStillValid(tx, row.evidence_refs, priorityIds))) {
      await withdraw(tx, row.id);
      continue;
    }
    items.push({
      id: row.id, local_date: row.local_date, area: row.today_card?.kind === "full" ? row.today_card.area : null,
      headline: row.today_card?.headline ?? null, teaser: row.today_card?.teaser ?? clip(row.content),
    });
  }
  const last = page[page.length - 1];
  return { items, next_before: rows.length > q.limit && last ? last.local_date : null };
}

/** POST /v1/insights/{id}/feedback. The latest feedback per insight replaces the earlier one. */
export async function postInsightFeedback(tx: UserTx, id: string, req: InsightFeedbackRequest): Promise<InsightFeedback> {
  const exists = await tx.query("SELECT 1 FROM insights WHERE user_id=$1 AND id=$2 AND withdrawn_at IS NULL", [tx.userId, id]);
  if (exists.length === 0) throw notFound("Insight");
  const row = (
    await tx.query<{ id: string; created_at: Date }>(
      `INSERT INTO insight_feedback (user_id, insight_id, feedback) VALUES ($1,$2,$3)
       ON CONFLICT (user_id, insight_id) DO UPDATE SET feedback = EXCLUDED.feedback, created_at = now() RETURNING id, created_at`,
      [tx.userId, id, req.feedback],
    )
  )[0]!;
  await audit(tx, tx.userId, "insight.feedback", "insight", id);
  return { id: row.id, insight_id: id, feedback: req.feedback, created_at: iso(row.created_at) };
}
