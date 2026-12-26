import { dedupeRefs, type EvidenceRef } from "./evidence.js";
import type {
  CheckIn, ComposeBase, Goal, LocalDate, PlannedAction, RecentInsight, Suppression, TimingSuggestion, UserDirective, UserPriority,
} from "./types.js";
import { isUnsafeToQuote } from "./validator.js";
import { detectHighStakesTopics, GUIDANCE_KINDS, LIFE_AREAS, type BannedUse, type GuidanceKind, type LifeArea } from "./vocab.js";

export const MIN_THEME_STRENGTH = 0.3;
/** A theme repeated within this many days is suppressed unless its strength moved by REPEAT_STRENGTH_DELTA. */
export const REPEAT_LOOKBACK_DAYS = 3;
export const REPEAT_STRENGTH_DELTA = 0.2;
const LOW_ENERGY = 2;

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"] as const;
/** Guidance that names a goal when the user has one. Without a goal it is phrased as the day's outlook only (DEC-070). */
const GOAL_REQUIRED: readonly GuidanceKind[] = ["prepare", "act", "reach_out", "review"];

export function assertLocalDate(value: string): void {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(`${value}T00:00:00Z`))) {
    throw new RangeError(`Invalid local date: ${value}`);
  }
}

export function weekdayOf(date: LocalDate): string {
  assertLocalDate(date);
  return WEEKDAYS[new Date(`${date}T00:00:00Z`).getUTCDay()] as string;
}

export function daysBetween(earlier: LocalDate, later: LocalDate): number {
  return Math.round((Date.parse(`${later}T00:00:00Z`) - Date.parse(`${earlier}T00:00:00Z`)) / 86_400_000);
}

/** Collapses whitespace, strips control characters, caps length. Returns null when the text is unsafe to quote. */
export function sanitiseUserText(text: string, maxLength = 140): string | null {
  const flat = text.normalize("NFKC").replace(/[\u0000-\u001F\u007F\u200B-\u200F\u2028\u2029]/g, " ").replace(/\s+/g, " ").trim();
  if (flat.length === 0) return null;
  const capped = flat.length > maxLength ? `${flat.slice(0, maxLength - 1).trimEnd()}…` : flat;
  return isUnsafeToQuote(capped) ? null : capped;
}

export function directiveActive(d: UserDirective, today: LocalDate): boolean {
  return d.expiresAt === undefined || d.expiresAt.slice(0, 10) >= today;
}

export interface TimingSelection {
  readonly timing?: TimingSuggestion;
  readonly action?: PlannedAction;
  readonly suppressions: Suppression[];
}

export interface SelectionContext {
  readonly base: ComposeBase;
  readonly date: LocalDate;
  /** Topics from the current user message (conversation) that make timing framing unsafe. */
  readonly contextTopics: readonly BannedUse[];
  /** Restrict to these life areas (conversation). Empty means all priorities. */
  readonly focusAreas: readonly LifeArea[];
  readonly goalSafeTitles: ReadonlyMap<string, string>;
}

function recentWithin(recent: readonly RecentInsight[] | undefined, date: LocalDate): RecentInsight[] {
  return (recent ?? []).filter((r) => {
    const d = daysBetween(r.date, date);
    return d >= 0 && d <= REPEAT_LOOKBACK_DAYS;
  });
}

export function latestLowEnergy(checkIns: readonly CheckIn[], today: LocalDate): CheckIn | undefined {
  const dated = checkIns
    .filter((c) => c.energy !== undefined && /^\d{4}-\d{2}-\d{2}/.test(c.at))
    .sort((a, b) => b.at.localeCompare(a.at));
  const latest = dated[0];
  if (latest === undefined || latest.energy === undefined) return undefined;
  const age = daysBetween(latest.at.slice(0, 10), today);
  return age >= 0 && age <= 1 && latest.energy <= LOW_ENERGY ? latest : undefined;
}

export function goalRef(goal: Goal): EvidenceRef {
  return { class: goal.epistemicStatus, sourceId: goal.id };
}

function pickGoal(
  goals: readonly Goal[], area: LifeArea, kind: GuidanceKind, ctx: SelectionContext, recent: readonly RecentInsight[],
  topicsOut: Set<BannedUse>,
): Goal | undefined {
  const candidates = goals
    .filter((g) => g.status === "active" && g.lifeArea === area && ctx.goalSafeTitles.has(g.id))
    .sort((a, b) => Number(b.nextStep !== undefined) - Number(a.nextStep !== undefined) || a.id.localeCompare(b.id));
  const fresh = candidates.filter((g) => !recent.some((r) => r.goalId === g.id && r.guidanceKind === kind));
  // Theme-level repetition is handled by the caller; with no fresh goal left, reuse a goal rather than invent one.
  const pool = ctx.base.userRequestedReminder === true || fresh.length === 0 ? candidates : fresh;
  for (const goal of pool) {
    const text = `${goal.title} ${goal.nextStep ?? ""}`;
    const topics = detectHighStakesTopics(text);
    if (topics.length > 0) {
      topics.forEach((t) => topicsOut.add(t));
      continue;
    }
    return goal;
  }
  return undefined;
}

/**
 * Chooses at most one timing suggestion and the practical action it is paired with.
 * Precedence: safety (checked by the caller) -> user directives -> goals and check-in evidence -> timing.
 * Every rejected theme is recorded with its reason.
 */
export function selectTiming(ctx: SelectionContext): TimingSelection {
  const { base, date } = ctx;
  const suppressions: Suppression[] = [];
  const input = base.timing;

  if (!base.preferences.timingEnabled) return { suppressions: [{ reason: "layer_off" }] };
  if (input === undefined || input.themes.length === 0) return { suppressions: [{ reason: "no_timing_input" }] };
  if (input.windowDate !== date) return { suppressions: [{ reason: "window_mismatch" }] };

  const recent = recentWithin(base.recentInsights, date);
  const directives = (base.directives ?? []).filter((d) => directiveActive(d, base.today));
  const lowEnergy = latestLowEnergy(base.checkIns, base.today);
  const muted = new Set(base.preferences.mutedLifeAreas ?? []);
  const priorities: readonly UserPriority[] = base.priorities.filter((p) => !muted.has(p.lifeArea));

  interface Candidate { score: number; timing: TimingSuggestion; action: PlannedAction | undefined; }
  const candidates: Candidate[] = [];

  const themes = [...input.themes].sort((a, b) => b.strength - a.strength || a.id.localeCompare(b.id));
  for (const theme of themes) {
    const reject = (reason: Suppression["reason"], evidence?: EvidenceRef): void => {
      suppressions.push({ reason, themeId: theme.id, ...(evidence === undefined ? {} : { evidence }) });
    };
    if (
      !(LIFE_AREAS as readonly string[]).includes(theme.lifeArea) ||
      !(GUIDANCE_KINDS as readonly string[]).includes(theme.guidanceKind) ||
      !Number.isFinite(theme.strength)
    ) { reject("invalid_theme"); continue; }
    if (!theme.allowedGuidanceKinds.includes(theme.guidanceKind)) { reject("guidance_not_allowed"); continue; }
    if (theme.strength < MIN_THEME_STRENGTH) { reject("low_strength"); continue; }
    if (muted.has(theme.lifeArea)) { reject("muted_area"); continue; }

    const blocking = directives.find(
      (d) => d.blocks.themeIds?.includes(theme.id) === true || d.blocks.lifeAreas?.includes(theme.lifeArea) === true || d.blocks.guidanceKinds?.includes(theme.guidanceKind) === true,
    );
    if (blocking !== undefined) { reject("user_directive", { class: "user_stated", sourceId: blocking.id }); continue; }

    const bannedByContext = ctx.contextTopics.filter((t) => theme.bannedUses.includes(t));
    if (bannedByContext.length > 0) { reject("banned_use"); continue; }

    if (ctx.focusAreas.length > 0 && !ctx.focusAreas.includes(theme.lifeArea)) { reject("no_matching_priority"); continue; }
    const priority = priorities.filter((p) => p.lifeArea === theme.lifeArea).sort((a, b) => a.rank - b.rank)[0];
    const general = priority === undefined;
    if (general && base.preferences.allowGeneralThemes !== true) { reject("no_matching_priority"); continue; }
    // A general theme is rendered from its catalogue description alone, so the description must itself be safe.
    if (general && (isUnsafeToQuote(theme.description) || detectHighStakesTopics(theme.description).length > 0)) { reject("invalid_theme"); continue; }

    if (lowEnergy !== undefined && (theme.guidanceKind === "act" || theme.guidanceKind === "reach_out")) {
      reject("contradicted_by_check_in", { class: "user_stated", sourceId: lowEnergy.id });
      continue;
    }

    if (base.userRequestedReminder !== true) {
      const repeat = recent.find((r) => r.themeIds.includes(theme.id) && Math.abs((r.themeStrengths?.[theme.id] ?? theme.strength) - theme.strength) < REPEAT_STRENGTH_DELTA);
      if (repeat !== undefined) { reject("repeated_recently"); continue; }
    }

    let action: PlannedAction | undefined;
    if (!general) {
      const topicsFromGoals = new Set<BannedUse>();
      const goal = pickGoal(base.goals, theme.lifeArea, theme.guidanceKind, ctx, recent, topicsFromGoals);
      if (goal !== undefined) {
        const title = ctx.goalSafeTitles.get(goal.id) as string;
        const nextStep = goal.nextStep === undefined ? undefined : sanitiseUserText(goal.nextStep) ?? undefined;
        action = {
          guidanceKind: theme.guidanceKind, goalId: goal.id, goalTitle: title,
          ...(nextStep === undefined ? {} : { nextStep }), evidence: [goalRef(goal)],
        };
      } else if (topicsFromGoals.size > 0) {
        reject("banned_use");
        continue;
      } else if (!GOAL_REQUIRED.includes(theme.guidanceKind)) {
        const label = sanitiseUserText(priority.label, 60);
        if (label === null) { reject("no_grounded_action"); continue; }
        action = { guidanceKind: theme.guidanceKind, priorityLabel: label, evidence: [{ class: "user_stated", sourceId: priority.id }] };
      }
      // Otherwise there is no goal: the day's outlook stands on the timing context alone (DEC-070, goals are optional).
    }

    const dayRelation = date === base.today ? "today" : "later";
    const timing: TimingSuggestion = {
      themeId: theme.id, strength: theme.strength, guidanceKind: theme.guidanceKind, lifeArea: theme.lifeArea,
      description: theme.description, date, dayRelation, weekday: weekdayOf(date), general,
      evidence: { class: "symbolic_timing", sourceId: theme.id },
    };
    const rankWeight = priority === undefined ? 0.5 : 1 + 1 / (1 + Math.max(0, priority.rank - 1));
    candidates.push({ score: theme.strength * rankWeight, timing, action });
  }

  candidates.sort((a, b) => b.score - a.score || a.timing.themeId.localeCompare(b.timing.themeId));
  const best = candidates[0];
  if (best === undefined) return { suppressions };
  return { timing: best.timing, ...(best.action === undefined ? {} : { action: best.action }), suppressions };
}

export function refsOf(action: PlannedAction | undefined, timing: TimingSuggestion | undefined): EvidenceRef[] {
  return dedupeRefs([...(action?.evidence ?? []), ...(timing === undefined ? [] : [timing.evidence])]);
}
