import type { DayOutlook } from "./timing-period.js";
import type { ExpressionTheme } from "@peermindful/astro-engine";
import type { CalendarContext } from "./calendar.js";
import type { EvidenceClass, EvidenceRef } from "./evidence.js";
import type { BannedUse, GuidanceKind, LifeArea } from "./vocab.js";

/** ISO calendar date in the user's own timezone, YYYY-MM-DD. */
export type LocalDate = string;

export type EpistemicStatus = "user_stated" | "user_confirmed" | "inferred_unconfirmed";
export type Sensitivity = "normal" | "sensitive" | "restricted";

/** A life area the user chose in onboarding or settings (for example "Career"). */
export interface UserPriority {
  readonly id: string;
  readonly lifeArea: LifeArea;
  /** The user's own label, shown back to them. Untrusted text. */
  readonly label: string;
  /** 1 is most important. */
  readonly rank: number;
}

export interface Goal {
  readonly id: string;
  readonly title: string;
  readonly lifeArea: LifeArea;
  readonly status: "active" | "paused" | "completed" | "archived";
  readonly epistemicStatus: "user_stated" | "user_confirmed";
  /** The user's own next step, if they set one. */
  readonly nextStep?: string;
}

export interface MemoryItem {
  readonly id: string;
  readonly content: string;
  readonly epistemicStatus: EpistemicStatus;
  readonly sensitivity: Sensitivity;
  readonly observedAt: string;
  readonly lifeArea?: LifeArea;
  readonly goalId?: string;
  /** True once a newer correction replaced it. Superseded items are never surfaced (PRD 9.5). */
  readonly superseded?: boolean;
  readonly deleted?: boolean;
}

export interface PatternItem {
  readonly id: string;
  readonly title: string;
  readonly status: "user_unconfirmed" | "user_confirmed" | "user_rejected";
  readonly confidence: number;
  /** Class 1 and 2 ids only (MEMORY_SCHEMA_TEMPLATE). */
  readonly evidenceIds: readonly string[];
  readonly lifeArea?: LifeArea;
  readonly reviewAfter?: string;
}

export interface CheckIn {
  readonly id: string;
  readonly at: string;
  /** 1 (very low) to 5 (very high), as entered by the user. */
  readonly energy?: number;
}

/**
 * Text the user wrote that the Today card may quote: a check-in note or a message they sent in Reflect. The caller only
 * supplies it when the user has allowed memory use (consent `memory_personalisation`).
 */
export interface UserNote {
  /** Id of the check-in, message or weekly review answer. It is the evidence source id. */
  readonly id: string;
  readonly source: "check_in" | "reflect" | "review";
  /** ISO timestamp the user wrote it. */
  readonly at: string;
  readonly text: string;
  /** 1 (very low) to 5 (very high), for a check-in note when the label was unambiguous. */
  readonly energy?: number;
}

export interface Preferences {
  /** The user wants timing suggestions (layer enabled, consented and licensed is decided by the caller). */
  readonly timingEnabled: boolean;
  /** Permit themes that match no user priority. Default false: "general" must be explicit. */
  readonly allowGeneralThemes?: boolean;
  readonly maxWords?: number;
  readonly mutedLifeAreas?: readonly LifeArea[];
}

/**
 * An explicit user statement or correction that limits what may be suggested ("I'm not job hunting any more",
 * "no pushing this week"). It outranks any timing theme (rule 16 section 10).
 */
export interface UserDirective {
  readonly id: string;
  readonly statedAt: string;
  readonly expiresAt?: string;
  readonly blocks: {
    readonly lifeAreas?: readonly LifeArea[];
    readonly guidanceKinds?: readonly GuidanceKind[];
    readonly themeIds?: readonly string[];
  };
}

/** What an earlier day's Today card showed, for repetition control. */
export interface RecentCard {
  readonly date: LocalDate;
  readonly headline: string;
  readonly try: readonly string[];
  /** What the card said to skip, so the same trap is not named day after day (KI-081). */
  readonly skip?: readonly string[];
  /** The life area the card was about (work, people, home or energy), so the next days can turn to another (KI-081). */
  readonly area?: string;
  /** The page's prose as it was shown (teaser, then each story page), so its lines are not used again (A65). */
  readonly texts?: readonly string[];
  /** The first three words of each story page, page 1 first, so a page does not open the same way day after day (KI-109). */
  readonly openings?: readonly string[];
}

export interface RecentInsight {
  readonly date: LocalDate;
  readonly themeIds: readonly string[];
  readonly themeStrengths?: Readonly<Record<string, number>>;
  readonly goalId?: string;
  readonly guidanceKind?: GuidanceKind;
  /** Rendered text, used for similarity checks. */
  readonly text?: string;
}

export interface TimingInput {
  /** From `toExpressionThemes` only. */
  readonly themes: readonly ExpressionTheme[];
  readonly calculationRunId: string | null;
  /** Internal profile id and ruleset version, stored as provenance only; never shown or prompted. */
  readonly profileId: string;
  readonly rulesetVersion: string;
  /** The user-local date the themes are valid for. */
  readonly windowDate: LocalDate;
}

export interface SafetyState {
  /** A crisis signal in the current turn or a recent safety event. Overrides everything. */
  readonly crisis: boolean;
}

/**
 * Something the person themselves recorded yesterday or today (a check-in, or their answer to "did it fit"), as one plain
 * factual sentence the page may refer to (A65). Only with memory use allowed. Never a note, never an inference.
 */
export interface ContinuityFact {
  readonly day: "today" | "yesterday";
  readonly text: string;
  /** A sentence that speaks of this day must use one of these words, so nothing else is made up about it. */
  readonly words: readonly string[];
  /** The record behind the fact, when it is one that can be listed under "Based on" and deleted. */
  readonly evidence?: EvidenceRef;
}

export interface ComposeBase {
  readonly continuity?: readonly ContinuityFact[];
  readonly today: LocalDate;
  readonly priorities: readonly UserPriority[];
  readonly goals: readonly Goal[];
  readonly memories: readonly MemoryItem[];
  readonly patterns: readonly PatternItem[];
  readonly checkIns: readonly CheckIn[];
  /** Quotable check-in notes and Reflect messages; empty when the user has not allowed memory use. */
  readonly notes?: readonly UserNote[];
  readonly preferences: Preferences;
  readonly directives?: readonly UserDirective[];
  readonly recentInsights?: readonly RecentInsight[];
  readonly timing?: TimingInput;
  /** The person's nature themes as plain seeds (top few, ranked). Context for the card; never quoted. Empty without timing. */
  readonly nature?: readonly NatureSeed[];
  /** Counts of the user's recent "did it fit" answers, when there are any and memory use is allowed. */
  readonly fit?: FitSummary;
  /** Today's day outlook (period and position), derived from the engine's per-day themes. Present for every day that has a timing context, quiet days included. */
  readonly dayOutlook?: DayOutlook;
  readonly safety?: SafetyState;
  /** Weekday, weekend and public holiday of the insight's date in the user's country (KI-060). */
  readonly calendar?: CalendarContext;
  /** Headlines and try items of the Today cards shown in the last 7 days (KI-058). */
  readonly recentCards?: readonly RecentCard[];
  readonly promptVersion: string;
  /** The user explicitly asked to be reminded; relaxes repetition control. */
  readonly userRequestedReminder?: boolean;
}

export interface DailyInsightInput extends ComposeBase {
  /** Date the insight is for. Defaults to `today`. */
  readonly date?: LocalDate;
}

export type SuppressionReason =
  | "crisis"
  | "layer_off"
  | "no_timing_input"
  | "window_mismatch"
  | "invalid_theme"
  | "low_strength"
  | "banned_use"
  | "no_matching_priority"
  | "no_grounded_action"
  | "user_directive"
  | "muted_area"
  | "guidance_not_allowed"
  | "contradicted_by_check_in"
  | "repeated_recently"
  | "intent_not_suitable"
  | "unsafe_user_text";

export interface Suppression {
  readonly reason: SuppressionReason;
  readonly themeId?: string;
  readonly sourceId?: string;
  /** Evidence that caused the suppression (for example the directive id). */
  readonly evidence?: EvidenceRef;
}

export type HeadlineIntent =
  | "prepare_for_goal"
  | "take_step"
  | "reach_out"
  | "review_progress"
  | "pace_and_rest"
  | "reflect";

export interface PlannedAction {
  readonly guidanceKind: GuidanceKind;
  readonly goalId?: string;
  readonly goalTitle?: string;
  /** The user's own next step; never invented. */
  readonly nextStep?: string;
  /** Set when no goal exists and the action rests on a priority (rest and reflect kinds only). */
  readonly priorityLabel?: string;
  readonly evidence: readonly EvidenceRef[];
}

export type ObservationKind = "memory" | "pattern" | "check_in_trend";

export interface Observation {
  readonly kind: ObservationKind;
  readonly sourceId: string;
  /** Sanitised user text or a count; empty for check_in_trend. */
  readonly text: string;
  readonly tentative: boolean;
  readonly evidence: readonly EvidenceRef[];
  /** check_in_trend only. */
  readonly lowEnergyCount?: number;
  readonly totalCount?: number;
}

export interface TimingSuggestion {
  readonly themeId: string;
  readonly strength: number;
  readonly guidanceKind: GuidanceKind;
  readonly lifeArea: LifeArea;
  /** Plain catalogue description (no astrology vocabulary by construction). */
  readonly description: string;
  readonly date: LocalDate;
  readonly dayRelation: "today" | "later";
  /** Capitalised English weekday of `date` (a calendar fact, not a calculation). */
  readonly weekday: string;
  /** True when the theme matched no user priority (preferences.allowGeneralThemes). */
  readonly general: boolean;
  readonly evidence: EvidenceRef;
}

export interface InsightProvenance {
  readonly evidenceIdsByClass: Readonly<Record<EvidenceClass, readonly string[]>>;
  readonly themeIds: readonly string[];
  readonly calculationRunId: string | null;
  /** Internal only. Never put in a prompt or a consumer response. */
  readonly profileId: string | null;
  readonly rulesetVersion: string | null;
  readonly composerVersion: string;
  readonly promptVersion: string;
  readonly forDate: LocalDate;
}

/** One piece of the user's own material the Today card may quote, with the evidence it cites. */
export interface CardMaterial {
  readonly kind: "check_in_note" | "reflect_message" | "review_answer" | "goal";
  readonly evidence: EvidenceRef;
  /** User-local date (YYYY-MM-DD) the user wrote it; the goal's own date is unknown, so goals carry none. */
  readonly date?: LocalDate;
  /** Sanitised user text (untrusted). For a goal: the title. */
  readonly text: string;
  /** A goal's own next step. */
  readonly nextStep?: string;
  readonly energy?: number;
}

export type BlankReason = "safety" | "nothing_grounded_to_say";

/** A nature theme in plain language: the seed the model may express, never quote. */
export interface NatureSeed {
  readonly id: string;
  readonly title: string;
  readonly description: string;
}

/** Counts of answers per verdict. */
export interface FitTally {
  readonly yes: number;
  readonly partly: number;
  readonly no: number;
}

/**
 * The user's recent "did this fit" answers (A51), as counts. Context for the card's choice of focus and tone: never the
 * answers' notes, never quoted, never named to the user.
 */
export interface FitSummary {
  readonly windowDays: number;
  readonly total: number;
  readonly overall: FitTally;
  readonly bySeason: readonly ({ readonly season: string } & FitTally)[];
  readonly byDayLabel: readonly ({ readonly dayLabel: string } & FitTally)[];
}

/** Structured, prose-free plan. Rendering is a separate step (template or model). */
export interface InsightPlan {
  readonly kind: "insight" | "blank";
  readonly blankReason?: BlankReason;
  readonly headlineIntent?: HeadlineIntent;
  readonly focusLifeArea?: LifeArea;
  readonly action?: PlannedAction;
  readonly observations: readonly Observation[];
  /** Further material for the Today card, richest first: recent notes, then other goals. Its evidence is part of `evidence`. */
  readonly material: readonly CardMaterial[];
  readonly timing?: TimingSuggestion;
  /** The day outlook for the Today card. Set whenever the user has a timing context today, with or without a theme. */
  readonly outlook?: DayOutlook;
  /** Nature theme seeds for the card (plain titles and descriptions). Present only with a timing context. */
  readonly nature?: readonly NatureSeed[];
  /** Recent "did it fit" counts for the card's focus and tone. Present only when there are answers in the window. */
  readonly fit?: FitSummary;
  readonly continuity?: readonly ContinuityFact[];
  /** A stable key for the person, set by the caller, so authored angles and lines differ between people. Never in a prompt. */
  readonly personSeed?: string;
  /** Set when the page is for a date other than the day it is read: what the page calls its day (never "today"). */
  readonly dayReference?: "that day" | "this day";
  readonly calendar?: CalendarContext;
  readonly recentCards?: readonly RecentCard[];
  readonly suppressions: readonly Suppression[];
  readonly evidence: readonly EvidenceRef[];
  readonly provenance: InsightProvenance;
  readonly maxWords: number;
}

export type { BannedUse, ExpressionTheme, GuidanceKind, LifeArea };
