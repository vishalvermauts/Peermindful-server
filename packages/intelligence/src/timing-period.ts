import type { ExpressionTheme } from "@peermindful/astro-engine";
import { daysBetween, MIN_THEME_STRENGTH } from "./timing.js";
import type { GuidanceKind, LocalDate } from "./types.js";
import type { SeasonLabel, SeasonView } from "./timing-layers.js";

/**
 * Deterministic "current period" and "day outlook" for the Today and Profile screens (V3 plan F15, rule 16 item 4). The
 * model never sees or invents them. Input is the engine's per-day expression themes; output is one of four plain labels, a
 * position inside the period and a plain-language description.
 *
 * MAPPING (internal guidance kind of the day's strongest theme, strength >= MIN_THEME_STRENGTH, ties by theme id):
 *   prepare            -> Preparing
 *   act, reach_out     -> Building
 *   rest, reflect      -> Pausing   (except a reflection window, which is looking back: Clearing, so that half the themes
 *                                    do not all read as "slow down", A65)
 *   review             -> Clearing
 *
 * QUIET DAYS (baseline, KI-036): a day with no theme at or above the threshold has no label of its own. It takes the label of
 * the next themed day in the computed window, so every day from today onward is inside a period. Themes add nothing to that
 * rule: a themed day always uses its own label. The period is the run of consecutive days from today with the same label.
 * `until` is the LAST day of that run (inclusive). When the run reaches the end of the computed days (or a day has no data),
 * the real end is unknown and `until` is null: an end date is never guessed.
 *
 * POSITION: how many days remain before the next period (`until` minus today). Last = today is the final day; late = 1 or 2
 * days left; middle = 3 to 5 days left; early = 6 or more days left, or the end is not yet computed.
 */
export type TimingPeriodLabel = SeasonLabel;

export const PERIOD_LABEL_OF: Readonly<Record<GuidanceKind, TimingPeriodLabel>> = {
  prepare: "Preparing", act: "Building", reach_out: "Building", rest: "Pausing", reflect: "Pausing", review: "Clearing",
};

/** Themes whose "reflect" is a looking-back, not a slowing down. */
const REVIEWING_THEMES: ReadonlySet<string> = new Set(["growth.reflection_window"]);

export interface TimingDay {
  readonly date: LocalDate;
  readonly themes: readonly ExpressionTheme[];
}
export interface TimingPeriod {
  readonly label: TimingPeriodLabel;
  readonly until: LocalDate;
}

export type OutlookPosition = "early" | "middle" | "late" | "last";
/**
 * "season": the period is the current season from the slow-cycle layer (the normal path). "theme": legacy day-based
 * path, today has its own strong theme. "baseline": legacy day-based path, today is quiet and takes the period of the
 * next themed day.
 */
export type OutlookSource = "season" | "theme" | "baseline";

export interface DayOutlook {
  readonly label: TimingPeriodLabel;
  readonly position: OutlookPosition;
  readonly source: OutlookSource;
  /** Last day of the period when the computed days show its end; null when the period runs past the computed days. */
  readonly until: LocalDate | null;
  /** Plain-language description for the model and the card. No engine vocabulary, never stated as a fact. */
  readonly plainDescription: string;
  /** Flavour from today's own strongest theme (a label), or null when today has no strong theme. Never changes the period. */
  readonly dayLabel: TimingPeriodLabel | null;
  /** Theme id of the season that gives the period (season source only). */
  readonly seasonThemeId: string | null;
  /** The current season in plain terms (season source only): its theme seed, days left and what follows it. */
  readonly season?: SeasonContext;
}

export interface SeasonContext {
  /** Plain theme seed of the season (for example "steady structure is paying off"). Context for the model, never a label. */
  readonly title: string;
  /** Days after today until the season ends (0 on its last day). */
  readonly daysLeft: number;
  /** Label of the season that follows, or null when the computed timeline ends here. */
  readonly nextLabel: TimingPeriodLabel | null;
  readonly nextTitle: string | null;
  /** Plain titles of the other longer cycles running today, most significant first (KI-068, KI-081). */
  readonly also?: readonly string[];
  /** First day of the longer cycle behind this stretch when it began well before the stretch (see SeasonView.since). */
  readonly since?: LocalDate;
  /** Exact days of that cycle up to today, and the next one after today (null when none is left). */
  readonly strongest?: { readonly past: readonly LocalDate[]; readonly next: LocalDate | null };
}

const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
/** "2027-09-09" to "September 2027": the precision the app uses for a cycle's history. */
export function monthYear(date: LocalDate): string {
  return `${MONTH_NAMES[Number(date.slice(5, 7)) - 1] ?? ""} ${date.slice(0, 4)}`;
}

/** The sentence the outlook adds when the theme behind a stretch began before it; the card prompt leaves it out on most days. */
export const SINCE_NOTE_RE = / The longer theme behind it has been building since [A-Z][a-z]+ \d{4}\./;

/** Plain flavour of a day's own label, for the week strip and the card. Never a claim: a suggestion about the day. */
export const DAY_FLAVOUR: Readonly<Record<TimingPeriodLabel, string>> = {
  Preparing: "good for getting ready and gathering what you need",
  Building: "good for taking a step or making contact",
  Pausing: "good for slowing down and recovering energy",
  Clearing: "good for reviewing and tidying loose ends",
  Steady: "a steady day for routines and small, regular steps",
};

/** Longest look-ahead the derivation reads (the engine computes about a month ahead). */
const MAX_LOOKAHEAD_DAYS = 366;

const PERIOD_MEANING: Readonly<Record<TimingPeriodLabel, string>> = {
  Preparing: "a stretch for getting ready and gathering what you need",
  Building: "a stretch for taking steps and making contact",
  Pausing: "a stretch for slowing down and recovering energy",
  Clearing: "a stretch for reviewing and tidying up loose ends",
  Steady: "a steady stretch for routines and small, regular steps",
};

const POSITION_NOTE: Readonly<Record<OutlookPosition, string>> = {
  early: "The next stretch is still some way off.",
  middle: "The next stretch is a few days away.",
  late: "The next stretch is one or two days away.",
  last: "Today is the last day before the next stretch.",
};

const addDays = (date: LocalDate, n: number): LocalDate => new Date(Date.parse(`${date}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

/** Label from a day's own themes. undefined: no data for the day. null: data, but no theme at or above the threshold. */
function labelOfDay(day: TimingDay | undefined): TimingPeriodLabel | null | undefined {
  if (day === undefined) return undefined;
  const top = [...day.themes]
    .filter((t) => Number.isFinite(t.strength) && t.strength >= MIN_THEME_STRENGTH && PERIOD_LABEL_OF[t.guidanceKind] !== undefined)
    .sort((a, b) => b.strength - a.strength || a.id.localeCompare(b.id))[0];
  if (top === undefined) return null;
  return top.guidanceKind === "reflect" && REVIEWING_THEMES.has(top.id) ? "Clearing" : PERIOD_LABEL_OF[top.guidanceKind];
}

/**
 * Each day's effective label. A quiet day takes the label of the nearest themed day after it (the period it leads into). A
 * quiet day with no themed day after it inside the computed days has no label: undefined.
 */
function effectiveLabels(raw: readonly (TimingPeriodLabel | null)[]): (TimingPeriodLabel | undefined)[] {
  const out: (TimingPeriodLabel | undefined)[] = new Array<TimingPeriodLabel | undefined>(raw.length);
  let next: TimingPeriodLabel | undefined;
  for (let i = raw.length - 1; i >= 0; i -= 1) {
    const own = raw[i];
    if (own !== null && own !== undefined) next = own;
    out[i] = own ?? next;
  }
  return out;
}

/**
 * Where today sits in a season (KI-082): by the share of the season already gone, so day 31 of 36 is late and not "the middle",
 * and day 20 of 65 is still early. The last five days are always late.
 */
export function seasonPosition(today: LocalDate, start: LocalDate, end: LocalDate): OutlookPosition {
  const left = daysBetween(today, end);
  if (left <= 0) return "last";
  const share = daysBetween(start, today) / (daysBetween(start, end) + 1);
  if (left <= 5 || share >= 2 / 3) return "late";
  return share >= 1 / 3 ? "middle" : "early";
}

/** What the position means in plain words, for a season. The days-only notes below serve the legacy day-based path. */
function seasonPositionNote(position: OutlookPosition, daysLeft: number): string {
  if (position === "last") return POSITION_NOTE.last;
  if (position === "late") return daysLeft <= 5 ? "This stretch is in its last few days." : "This stretch is in its later part.";
  return position === "middle" ? "This stretch is around its middle." : "This stretch began recently.";
}

export function positionFor(daysLeft: number | null): OutlookPosition {
  if (daysLeft === null || daysLeft >= 6) return "early";
  if (daysLeft >= 3) return "middle";
  if (daysLeft >= 1) return "late";
  return "last";
}

/**
 * The day outlook for `today`.
 *
 * With `seasons` (the slow-cycle layer, normal path): the PERIOD (label, end, days left) is the season that contains today.
 * The day's own themes add only `dayLabel` flavour; they never change the period.
 *
 * Without `seasons` (legacy day-based path, kept until seasons are stored for the API): the period is derived from the
 * day themes, see the functions below. Returns null when no computed day exists for today, or when no season covers today.
 */
export function deriveDayOutlook(days: readonly TimingDay[], today: LocalDate, seasons?: readonly SeasonView[]): DayOutlook | null {
  if (seasons !== undefined) return seasonOutlook(days, today, seasons);
  const byDate = new Map(days.map((d) => [d.date, d]));
  const todayRaw = labelOfDay(byDate.get(today));
  if (todayRaw === undefined) return null;

  // Raw labels from today on, up to the first day with no computed data (the end of what is known).
  const raw: (TimingPeriodLabel | null)[] = [];
  for (let i = 0; i <= MAX_LOOKAHEAD_DAYS; i += 1) {
    const day = byDate.get(addDays(today, i));
    if (day === undefined) break;
    raw.push(labelOfDay(day) ?? null);
  }
  const effective = effectiveLabels(raw);
  const label = effective[0];
  if (label === undefined) return null;

  // The run of the same label from today. Ends at the last day before a different label; unknown when it runs off the data.
  let runEnd = 0;
  while (runEnd + 1 < effective.length && effective[runEnd + 1] === label) runEnd += 1;
  const endKnown = runEnd + 1 < effective.length && effective[runEnd + 1] !== undefined;
  const until = endKnown ? addDays(today, runEnd) : null;
  const position = positionFor(until === null ? null : daysBetween(today, until));
  const meaning = PERIOD_MEANING[label];
  return {
    label,
    position,
    source: todayRaw === null ? "baseline" : "theme",
    until,
    plainDescription: `${meaning[0]?.toUpperCase()}${meaning.slice(1)}. ${POSITION_NOTE[position]}`,
    dayLabel: todayRaw ?? null,
    seasonThemeId: null,
  };
}

function seasonOutlook(days: readonly TimingDay[], today: LocalDate, seasons: readonly SeasonView[]): DayOutlook | null {
  const index = seasons.findIndex((s) => s.startDate <= today && today <= s.endDate);
  const season = seasons[index];
  if (season === undefined) return null;
  const next = seasons[index + 1];
  const todayRaw = labelOfDay(days.find((d) => d.date === today));
  const position = seasonPosition(today, season.startDate, season.endDate);
  const exact = season.strongest ?? [];
  const history = season.since === undefined
    ? {}
    : { since: season.since, strongest: { past: exact.filter((d) => d <= today), next: exact.find((d) => d > today) ?? null } };
  // The stretch may be new while the theme behind it is not (debate, A61): say both, so no page calls it new.
  const sinceNote = season.since === undefined ? "" : ` The longer theme behind it has been building since ${monthYear(season.since)}.`;
  return {
    season: {
      title: season.title,
      daysLeft: daysBetween(today, season.endDate),
      nextLabel: next?.label ?? null,
      nextTitle: next?.title ?? null,
      also: season.also.filter((a) => a.startDate <= today && today <= a.endDate).map((a) => a.title),
      ...history,
    },
    label: season.label,
    position,
    source: "season",
    until: season.endDate,
    plainDescription: `${season.description} ${seasonPositionNote(position, daysBetween(today, season.endDate))}${sinceNote}`,
    dayLabel: todayRaw ?? null,
    seasonThemeId: season.themeId,
  };
}

/** The current period with its end date, or null when the end is not computed. Kept for callers that need the end date. */
export function deriveTimingPeriod(days: readonly TimingDay[], today: LocalDate): TimingPeriod | null {
  const outlook = deriveDayOutlook(days, today);
  if (outlook === null || outlook.until === null) return null;
  return { label: outlook.label, until: outlook.until };
}
