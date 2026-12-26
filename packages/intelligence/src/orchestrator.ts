import { dedupeRefs, groupEvidenceByClass, type EvidenceRef } from "./evidence.js";
import { routeIntent, type Intent, type IntentDecision } from "./intent.js";
import {
  assertLocalDate, daysBetween, goalRef, latestLowEnergy, refsOf, sanitiseUserText, selectTiming,
} from "./timing.js";
import type {
  CardMaterial, CheckIn, ComposeBase, DailyInsightInput, UserNote, Goal, HeadlineIntent, InsightPlan, InsightProvenance, MemoryItem, Observation,
  PatternItem, PlannedAction, RecentInsight, Suppression, TimingSuggestion,
} from "./types.js";
import { detectHighStakesTopics, type BannedUse, type LifeArea } from "./vocab.js";
import type { DayOutlook } from "./timing-period.js";

export const COMPOSER_VERSION = "intelligence-0.1.0";
const DEFAULT_MAX_WORDS = 120;

function clampWords(requested: number | undefined): number {
  return Math.min(200, Math.max(30, requested ?? DEFAULT_MAX_WORDS));
}

function safeGoalTitles(goals: readonly Goal[], suppressions: Suppression[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const goal of goals) {
    if (goal.status !== "active") continue;
    const title = sanitiseUserText(goal.title);
    if (title === null) suppressions.push({ reason: "unsafe_user_text", sourceId: goal.id });
    else out.set(goal.id, title);
  }
  return out;
}

function memoryObservation(memory: MemoryItem, suppressions: Suppression[]): Observation | undefined {
  const text = sanitiseUserText(memory.content);
  if (text === null) {
    suppressions.push({ reason: "unsafe_user_text", sourceId: memory.id });
    return undefined;
  }
  const hypothesis = memory.epistemicStatus === "inferred_unconfirmed";
  return {
    kind: "memory", sourceId: memory.id, text, tentative: hypothesis,
    evidence: [{ class: hypothesis ? "system_hypothesis" : memory.epistemicStatus, sourceId: memory.id }],
  };
}

function eligibleMemories(memories: readonly MemoryItem[]): MemoryItem[] {
  return memories.filter((m) => m.deleted !== true && m.superseded !== true && m.sensitivity === "normal");
}

function patternObservation(pattern: PatternItem, today: string, suppressions: Suppression[]): Observation | undefined {
  if (pattern.status === "user_rejected") return undefined;
  if (pattern.reviewAfter !== undefined && pattern.reviewAfter.slice(0, 10) < today) return undefined;
  if (pattern.status === "user_unconfirmed" && (pattern.confidence < 0.6 || pattern.evidenceIds.length < 2)) return undefined;
  const text = sanitiseUserText(pattern.title);
  if (text === null) {
    suppressions.push({ reason: "unsafe_user_text", sourceId: pattern.id });
    return undefined;
  }
  const confirmed = pattern.status === "user_confirmed";
  return {
    kind: "pattern", sourceId: pattern.id, text, tentative: !confirmed,
    evidence: [{ class: confirmed ? "user_confirmed" : "system_hypothesis", sourceId: pattern.id }],
  };
}

function checkInTrend(checkIns: readonly CheckIn[], today: string): Observation | undefined {
  const window = checkIns.filter((c) => c.energy !== undefined && daysBetween(c.at.slice(0, 10), today) >= 0 && daysBetween(c.at.slice(0, 10), today) < 7);
  const low = window.filter((c) => (c.energy as number) <= 2);
  if (window.length < 3 || low.length * 2 < window.length) return undefined;
  return {
    kind: "check_in_trend", sourceId: "check_ins", text: "", tentative: false,
    evidence: window.map((c) => ({ class: "longitudinal_behaviour" as const, sourceId: c.id })),
    lowEnergyCount: low.length, totalCount: window.length,
  };
}

const NOTE_WINDOW_DAYS = 7;
const MAX_CHECK_IN_NOTES = 3;
const MAX_REFLECT_MESSAGES = 2;
const MAX_OTHER_GOALS = 2;

/**
 * The user's own material for the Today card, richest first: notes written in the last 7 days (newest first), then goals
 * other than the day's action. Text is sanitised and screened exactly like goals and memories; unsafe text is dropped.
 */
function cardMaterial(base: ComposeBase, date: string, action: PlannedAction | undefined, titles: ReadonlyMap<string, string>, suppressions: Suppression[]): CardMaterial[] {
  const out: CardMaterial[] = [];
  const recent = [...(base.notes ?? [])]
    .filter((n) => daysBetween(n.at.slice(0, 10), date) >= 0 && daysBetween(n.at.slice(0, 10), date) < NOTE_WINDOW_DAYS)
    .sort((a, b) => b.at.localeCompare(a.at) || a.id.localeCompare(b.id));
  const take = (source: UserNote["source"], max: number): void => {
    let taken = 0;
    for (const n of recent.filter((x) => x.source === source)) {
      if (taken >= max) break;
      const text = sanitiseUserText(n.text, 200);
      // High-stakes notes (health, legal, money and the like) never ground an outlook, as with goals.
      if (text !== null && detectHighStakesTopics(text).length > 0) continue;
      if (text === null) {
        suppressions.push({ reason: "unsafe_user_text", sourceId: n.id });
        continue;
      }
      out.push({
        kind: source === "check_in" ? "check_in_note" : source === "review" ? "review_answer" : "reflect_message", evidence: { class: "user_stated", sourceId: n.id },
        date: n.at.slice(0, 10), text, ...(n.energy === undefined ? {} : { energy: n.energy }),
      });
      taken += 1;
    }
  };
  take("check_in", MAX_CHECK_IN_NOTES);
  take("reflect", MAX_REFLECT_MESSAGES);
  // What the person answered in their latest weekly review.
  take("review", 1);
  out.sort((a, b) => (b.date ?? "").localeCompare(a.date ?? ""));

  const others = base.goals
    .filter((g) => g.status === "active" && titles.has(g.id) && g.id !== action?.goalId && detectHighStakesTopics(`${g.title} ${g.nextStep ?? ""}`).length === 0)
    .sort((a, b) => a.id.localeCompare(b.id))
    .slice(0, MAX_OTHER_GOALS);
  for (const g of others) {
    const nextStep = g.nextStep === undefined ? undefined : sanitiseUserText(g.nextStep) ?? undefined;
    out.push({ kind: "goal", evidence: goalRef(g), text: titles.get(g.id) as string, ...(nextStep === undefined ? {} : { nextStep }) });
  }
  return out;
}

function buildProvenance(
  base: ComposeBase, date: string, refs: readonly EvidenceRef[], timing: TimingSuggestion | undefined,
): InsightProvenance {
  return {
    evidenceIdsByClass: groupEvidenceByClass(refs),
    themeIds: timing === undefined ? [] : [timing.themeId],
    calculationRunId: base.timing?.calculationRunId ?? null,
    profileId: base.timing?.profileId ?? null,
    rulesetVersion: base.timing?.rulesetVersion ?? null,
    composerVersion: COMPOSER_VERSION,
    promptVersion: base.promptVersion,
    forDate: date,
  };
}

function headlineFor(action: PlannedAction | undefined, timing: TimingSuggestion | undefined, hasHypothesisOnly: boolean): HeadlineIntent {
  const kind = timing?.guidanceKind ?? action?.guidanceKind;
  switch (kind) {
    case "prepare": return "prepare_for_goal";
    case "act": return "take_step";
    case "reach_out": return "reach_out";
    case "review": return "review_progress";
    case "rest": return "pace_and_rest";
    case "reflect": return "reflect";
    default: return hasHypothesisOnly ? "reflect" : "take_step";
  }
}

/** Non-timing action: the user's own goal first (rank order), or pacing when energy is low. */
function chooseBaseAction(base: ComposeBase, titles: ReadonlyMap<string, string>, recent: readonly RecentInsight[]): PlannedAction | undefined {
  const lowEnergy = latestLowEnergy(base.checkIns, base.today);
  if (lowEnergy !== undefined) {
    return { guidanceKind: "rest", evidence: [{ class: "user_stated", sourceId: lowEnergy.id }] };
  }
  const rank = (area: LifeArea): number => base.priorities.filter((p) => p.lifeArea === area).reduce((m, p) => Math.min(m, p.rank), 999);
  const goals = base.goals
    .filter((g) => g.status === "active" && titles.has(g.id) && detectHighStakesTopics(`${g.title} ${g.nextStep ?? ""}`).length === 0)
    .sort((a, b) => rank(a.lifeArea) - rank(b.lifeArea) || Number(b.nextStep !== undefined) - Number(a.nextStep !== undefined) || a.id.localeCompare(b.id));
  const lastGoal = recent.find((r) => r.goalId !== undefined && daysBetween(r.date, base.today) <= 1)?.goalId;
  const goal = base.userRequestedReminder === true ? goals[0] : (goals.find((g) => g.id !== lastGoal) ?? (goals.length === 1 ? undefined : goals[0]));
  if (goal === undefined) return undefined;
  const nextStep = goal.nextStep === undefined ? undefined : sanitiseUserText(goal.nextStep) ?? undefined;
  return {
    guidanceKind: nextStep === undefined ? "review" : "act", goalId: goal.id, goalTitle: titles.get(goal.id) as string,
    ...(nextStep === undefined ? {} : { nextStep }), evidence: [goalRef(goal)],
  };
}

function selectObservations(
  base: ComposeBase, focus: LifeArea | undefined, goalId: string | undefined, suppressions: Suppression[],
): Observation[] {
  const out: Observation[] = [];
  const pattern = base.patterns
    .filter((p) => focus === undefined || p.lifeArea === undefined || p.lifeArea === focus)
    .map((p) => patternObservation(p, base.today, suppressions))
    .find((o) => o !== undefined);
  if (pattern !== undefined) out.push(pattern);

  const memory = eligibleMemories(base.memories)
    .filter((m) => (goalId !== undefined && m.goalId === goalId) || (focus !== undefined && m.lifeArea === focus))
    .sort((a, b) => b.observedAt.localeCompare(a.observedAt))
    .map((m) => memoryObservation(m, suppressions))
    .find((o) => o !== undefined);
  if (memory !== undefined) out.push(memory);

  const trend = checkInTrend(base.checkIns, base.today);
  if (trend !== undefined && out.length < 2) out.push(trend);
  return out.slice(0, 2);
}

/**
 * The starter subject for a user with priorities but no timing and no goal: the top-ranked priority, phrased as "reflect".
 * It grounds only the starter card (no model call, no story); the user's own notes still join it when present.
 */
function priorityStarterAction(input: DailyInsightInput): { action: PlannedAction; lifeArea: LifeArea } | undefined {
  const top = [...input.priorities].sort((a, b) => a.rank - b.rank)[0];
  if (top === undefined) return undefined;
  const label = sanitiseUserText(top.label, 60);
  if (label === null) return undefined;
  return {
    action: { guidanceKind: "reflect", priorityLabel: label, evidence: [{ class: "user_stated", sourceId: top.id }] },
    lifeArea: top.lifeArea,
  };
}

/**
 * Daily insight plan (PRD 7.3, architecture 4.4). Pure and deterministic: same input, same plan. Produces no
 * prose; a renderer (template or model) turns the plan into text, and the validator checks it.
 */
export function composeDailyInsight(input: DailyInsightInput): InsightPlan {
  const date = input.date ?? input.today;
  assertLocalDate(input.today);
  assertLocalDate(date);
  const maxWords = clampWords(input.preferences.maxWords);
  const suppressions: Suppression[] = [];

  if (input.safety?.crisis === true) {
    return {
      kind: "blank", blankReason: "safety", observations: [], material: [], suppressions: [{ reason: "crisis" }], evidence: [],
      provenance: buildProvenance(input, date, [], undefined), maxWords,
    };
  }

  const titles = safeGoalTitles(input.goals, suppressions);
  const selection = selectTiming({ base: input, date, contextTopics: [], focusAreas: [], goalSafeTitles: titles });
  suppressions.push(...selection.suppressions);

  const recent = input.recentInsights ?? [];
  // A general (no-priority) theme carries no action; its plain description stands alone.
  const timing = selection.timing;
  // Without timing and without a goal, the user's top priority is the starter subject (DEC-070: goals are never a gate).
  const priorityStarter = timing === undefined && selection.action === undefined ? priorityStarterAction(input) : undefined;
  const action = selection.action ?? chooseBaseAction({ ...input, today: date }, titles, recent) ?? priorityStarter?.action;
  const focus = timing?.lifeArea ?? priorityStarter?.lifeArea ?? (action?.goalId === undefined ? undefined : input.goals.find((g) => g.id === action.goalId)?.lifeArea);
  const observations = selectObservations(input, focus, action?.goalId, suppressions);
  // The day outlook (KI-036) is the baseline timing material: it exists on quiet days too, so a timing context always
  // gives the Today card something to say. Only when the user's timing layer is on.
  const outlook = input.preferences.timingEnabled ? input.dayOutlook : undefined;
  const nature = input.preferences.timingEnabled && input.nature !== undefined && input.nature.length > 0 ? input.nature : undefined;
  const fit = input.fit !== undefined && input.fit.total > 0 ? input.fit : undefined;

  if (action === undefined && timing === undefined && outlook === undefined) {
    return {
      kind: "blank", blankReason: "nothing_grounded_to_say", observations: [], material: [], suppressions, evidence: [],
      provenance: buildProvenance(input, date, [], undefined), maxWords,
    };
  }

  const material = cardMaterial(input, date, action, titles, suppressions);
  const continuity = input.continuity ?? [];
  const evidence = dedupeRefs([...refsOf(action, timing), ...observations.flatMap((o) => o.evidence), ...material.map((m) => m.evidence),
    ...continuity.flatMap((f) => (f.evidence === undefined ? [] : [f.evidence]))]);
  return {
    kind: "insight",
    headlineIntent: headlineFor(action, timing, observations.every((o) => o.tentative) && observations.length > 0),
    ...(focus === undefined ? {} : { focusLifeArea: focus }),
    ...(action === undefined ? {} : { action }),
    observations, material, ...(timing === undefined ? {} : { timing }), ...(outlook === undefined ? {} : { outlook }),
    ...(nature === undefined ? {} : { nature }),
    ...(fit === undefined ? {} : { fit }),
    ...(continuity.length === 0 ? {} : { continuity }),
    ...(input.calendar === undefined ? {} : { calendar: input.calendar }),
    ...(input.recentCards === undefined || input.recentCards.length === 0 ? {} : { recentCards: input.recentCards }),
    suppressions, evidence, provenance: buildProvenance(input, date, evidence, timing), maxWords,
  };
}

/* ------------------------------------------------------------------ conversation ------------------------- */

export interface ToolPolicy {
  readonly tools: readonly string[];
  readonly limits: string;
  /** Timing suggestions may accompany this intent. */
  readonly timingAllowed: boolean;
}

/** PRD 8.2 behaviour table reduced to what the orchestrator enforces. Timing is off wherever it could imply an outcome. */
export const INTENT_POLICY: Readonly<Record<Intent, ToolPolicy>> = {
  REFLECT: { tools: ["search_memories", "get_recent_reflections"], limits: "Ask before saving new sensitive memory.", timingAllowed: true },
  MOTIVATE: { tools: ["get_goal_context", "propose_memory"], limits: "No shame, fear, manipulative urgency or guaranteed outcomes.", timingAllowed: true },
  PLAN: { tools: ["get_goal_context", "create_goal", "create_action"], limits: "Confirm before adding reminders or modifying commitments.", timingAllowed: true },
  OVERWHELM: { tools: ["generate_audio_script", "create_action"], limits: "Do not diagnose. Assess crisis language and route appropriately.", timingAllowed: false },
  DECIDE: { tools: ["search_memories", "get_user_preferences"], limits: "Do not make high-stakes legal, medical or financial decisions for the user.", timingAllowed: false },
  RELATIONSHIP: { tools: ["search_memories"], limits: "Do not claim to know another person's inner state.", timingAllowed: false },
  PATTERN_QUERY: { tools: ["get_pattern_evidence"], limits: "Only sufficiently supported patterns as observations; otherwise hypotheses. Timing is never pattern evidence.", timingAllowed: false },
  AUDIO_REQUEST: { tools: ["generate_audio_script", "start_tts_job", "get_subscription_entitlements"], limits: "Check entitlement and duration budget.", timingAllowed: false },
  CHECK_IN: { tools: ["get_recent_reflections"], limits: "No automatic diagnosis or hidden sentiment labelling.", timingAllowed: false },
  MEMORY_CONTROL: { tools: ["search_memories"], limits: "Always obey user control; no retention loopholes.", timingAllowed: false },
  CRISIS_SUPPORT: { tools: ["get_support_resources"], limits: "Approved crisis protocol only; no normal motivational flow.", timingAllowed: false },
};

export interface ConversationInput extends ComposeBase {
  readonly message: string;
  /** A routing decision already made (for example by a model classifier). Rules run when absent. */
  readonly routing?: IntentDecision;
  readonly maxGoals?: number;
  readonly maxMemories?: number;
}

export interface RetrievedGoal { readonly id: string; readonly title: string; readonly nextStep?: string; readonly evidence: EvidenceRef; }
export interface RetrievedMemory { readonly id: string; readonly text: string; readonly tentative: boolean; readonly evidence: EvidenceRef; }
export interface RetrievedPattern { readonly id: string; readonly title: string; readonly tentative: boolean; readonly evidence: EvidenceRef; }

export interface ConversationContext {
  readonly kind: "conversation" | "crisis" | "clarify";
  readonly routing: IntentDecision;
  readonly policy: ToolPolicy | null;
  readonly clarifyingQuestion?: string;
  readonly goals: readonly RetrievedGoal[];
  readonly memories: readonly RetrievedMemory[];
  readonly patterns: readonly RetrievedPattern[];
  readonly timing?: TimingSuggestion;
  readonly timingAction?: PlannedAction;
  /** Today's day outlook as optional grounding for the reply (plain language). Present only when timing phrasing is allowed. */
  readonly dayOutlook?: DayOutlook;
  readonly timingAllowed: boolean;
  readonly highStakesTopics: readonly BannedUse[];
  /** The user asked about astrology: answer with the disclosed wording (DEC-042) and nothing else. */
  readonly astrologyQuestion: boolean;
  readonly suppressions: readonly Suppression[];
  readonly evidence: readonly EvidenceRef[];
  readonly provenance: InsightProvenance;
  readonly maxWords: number;
}

const AREA_KEYWORDS: ReadonlyArray<readonly [LifeArea, RegExp]> = [
  ["career", /\b(?:job|work|career|cv|resume|interview|boss|manager|colleague|promotion|office|client|portfolio|application)s?\b/i],
  ["relationships", /\b(?:partner|friend|family|relationship|mum|mom|dad|sister|brother|date|dating|lonely|argument)\b/i],
  ["wellbeing", /\b(?:sleep|energy|tired|rest|exercise|routine|health|wellbeing|burnout|stress)\b/i],
  ["growth", /\b(?:learn|habit|growth|improve|course|study|goal|purpose|values)\b/i],
  ["creativity", /\b(?:write|writing|draw|paint|music|create|creative|design|novel|song)\b/i],
  ["finance_reflection", /\b(?:money|budget|spend|spending|saving|savings|bills|debt)\b/i],
];

function inferAreas(message: string): LifeArea[] {
  return AREA_KEYWORDS.filter(([, re]) => re.test(message)).map(([area]) => area);
}

const STOP = new Set(["that", "this", "with", "have", "from", "about", "what", "when", "where", "which", "would", "could", "should", "there", "their", "been", "just", "really", "into", "your", "some", "more"]);
function tokens(text: string): Set<string> {
  return new Set((text.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) ?? []).filter((w) => !STOP.has(w)));
}
function overlap(a: Set<string>, b: Set<string>): number {
  let n = 0;
  for (const t of a) if (b.has(t)) n += 1;
  return n;
}

/**
 * Builds the retrieval and policy context for a conversation turn. Crisis and clarify short-circuit: no memory,
 * no timing. Retrieved text is sanitised and screened; it is still untrusted data for any prompt.
 */
export function composeConversationContext(input: ConversationInput): ConversationContext {
  assertLocalDate(input.today);
  const maxWords = clampWords(input.preferences.maxWords);
  const routing = input.routing ?? routeIntent(input.message);
  const suppressions: Suppression[] = [];
  const empty = { goals: [], memories: [], patterns: [] } as const;
  const crisis = routing.intent === "CRISIS_SUPPORT" || input.safety?.crisis === true;

  const shell = (kind: ConversationContext["kind"], extra: Partial<ConversationContext> = {}): ConversationContext => ({
    kind, routing, policy: routing.intent === "CLARIFY" ? null : INTENT_POLICY[routing.intent], ...empty,
    timingAllowed: false, highStakesTopics: routing.highStakesTopics, astrologyQuestion: routing.asksAboutAstrology,
    suppressions, evidence: [], provenance: buildProvenance(input, input.today, [], undefined), maxWords, ...extra,
  });

  if (crisis) {
    suppressions.push({ reason: "crisis" });
    return shell("crisis", { policy: INTENT_POLICY.CRISIS_SUPPORT });
  }
  if (routing.intent === "CLARIFY") {
    return shell("clarify", routing.clarifyingQuestion === undefined ? {} : { clarifyingQuestion: routing.clarifyingQuestion });
  }

  const policy = INTENT_POLICY[routing.intent];
  const msgTokens = tokens(input.message);
  const areas = inferAreas(input.message);
  const score = (text: string, area: LifeArea | undefined): number => overlap(msgTokens, tokens(text)) + (area !== undefined && areas.includes(area) ? 1 : 0);

  const titles = safeGoalTitles(input.goals, suppressions);
  const goals: RetrievedGoal[] = input.goals
    .filter((g) => titles.has(g.id))
    .map((g) => ({ g, s: score(`${g.title} ${g.nextStep ?? ""}`, g.lifeArea) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s || a.g.id.localeCompare(b.g.id))
    .slice(0, input.maxGoals ?? 3)
    .map(({ g }) => {
      const nextStep = g.nextStep === undefined ? undefined : sanitiseUserText(g.nextStep) ?? undefined;
      return { id: g.id, title: titles.get(g.id) as string, ...(nextStep === undefined ? {} : { nextStep }), evidence: goalRef(g) };
    });

  const memories: RetrievedMemory[] = eligibleMemories(input.memories)
    .map((m) => ({ m, s: score(m.content, m.lifeArea) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s || b.m.observedAt.localeCompare(a.m.observedAt) || a.m.id.localeCompare(b.m.id))
    .map(({ m }) => memoryObservation(m, suppressions))
    .filter((o): o is Observation => o !== undefined)
    .slice(0, input.maxMemories ?? 5)
    .map((o) => ({ id: o.sourceId, text: o.text, tentative: o.tentative, evidence: o.evidence[0] as EvidenceRef }));

  const patterns: RetrievedPattern[] = input.patterns
    .filter((p) => score(p.title, p.lifeArea) > 0 || routing.intent === "PATTERN_QUERY")
    .map((p) => patternObservation(p, input.today, suppressions))
    .filter((o): o is Observation => o !== undefined)
    .slice(0, 2)
    .map((o) => ({ id: o.sourceId, title: o.text, tentative: o.tentative, evidence: o.evidence[0] as EvidenceRef }));

  let timing: TimingSuggestion | undefined;
  let timingAction: PlannedAction | undefined;
  if (!policy.timingAllowed) {
    suppressions.push({ reason: "intent_not_suitable" });
  } else {
    const selection = selectTiming({ base: input, date: input.today, contextTopics: routing.highStakesTopics, focusAreas: areas, goalSafeTitles: titles });
    suppressions.push(...selection.suppressions);
    timing = selection.timing;
    timingAction = selection.action;
  }
  // The outlook is timing-derived, so it follows the same intent policy and the user's timing layer.
  const dayOutlook = policy.timingAllowed && input.preferences.timingEnabled ? input.dayOutlook : undefined;

  const evidence = dedupeRefs([
    ...goals.map((g) => g.evidence), ...memories.map((m) => m.evidence), ...patterns.map((p) => p.evidence), ...refsOf(timingAction, timing),
  ]);
  return {
    kind: "conversation", routing, policy, goals, memories, patterns,
    ...(timing === undefined ? {} : { timing }), ...(timingAction === undefined ? {} : { timingAction }),
    ...(dayOutlook === undefined ? {} : { dayOutlook }),
    timingAllowed: timing !== undefined || dayOutlook !== undefined, highStakesTopics: routing.highStakesTopics, astrologyQuestion: routing.asksAboutAstrology,
    suppressions, evidence, provenance: buildProvenance(input, input.today, evidence, timing), maxWords,
  };
}

