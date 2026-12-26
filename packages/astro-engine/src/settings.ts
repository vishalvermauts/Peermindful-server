import { createHash } from "node:crypto";
import type { AyanamsaModel, BodyId, HouseSystemId } from "./types.js";

/**
 * Versioned, explicit profile settings. There are no hidden defaults: everything that can change a
 * result (including the mapping tables) lives in these objects and feeds the settings hash.
 * STATUS: PROPOSED TEST DEFAULTS from ADR-001 section 5. Not approved (DEC-045). Evaluation only.
 * Words such as "moon" here are internal computation vocabulary; only theme ids leave the boundary.
 */

export type ProfileId = "western_tropical_v0" | "vedic_sidereal_v0" | "hybrid_western_vedic_v0";
export type AspectNature = "harmonious" | "challenging" | "blending";
export type AspectId = "conjunction" | "sextile" | "square" | "trine" | "opposition";

export interface AspectDef {
  readonly id: AspectId;
  readonly angleDeg: number;
  /** Orb for DAILY triggers (deliberately tighter than natal-style orbs, which are far too wide per day). */
  readonly orbDeg: number;
  readonly nature: AspectNature;
}

export interface TransitBodyDef {
  readonly body: BodyId;
  /** Maximum strength a hit by this body can produce. Slow bodies are capped lower so they cannot swamp the day. */
  readonly weight: number;
}

export interface AspectRule {
  readonly transit: BodyId;
  readonly targets: readonly (BodyId | "ascendant")[];
  readonly nature: AspectNature;
  readonly themeId: string;
}

export interface HouseRule {
  readonly house: number;
  readonly themeId: string;
  readonly weight: number;
}

export interface CommonSettings {
  readonly profileId: ProfileId;
  readonly rulesetVersion: string;
  readonly settingsStatus: "PROPOSED_TEST_DEFAULTS_ADR001_S5_DEC045_NOT_APPROVED";
  readonly natalBodies: readonly BodyId[];
  /** Number of equal sub-intervals the user-local day is split into for sampling. */
  readonly daySamples: number;
  /** Minimum share of the day a state must last to produce a theme. */
  readonly minDayFraction: number;
  readonly maxThemes: number;
  /** When birth time is not exact, a natal body is usable only if it moves less than this over the birth day. */
  readonly nonExactMaxDailyRangeDeg: number;
}

export interface WesternSettings extends CommonSettings {
  readonly profileId: "western_tropical_v0";
  readonly zodiac: "tropical";
  readonly houses: { readonly primary: HouseSystemId; readonly fallback: HouseSystemId; readonly fallbackAbsLatitudeDeg: number };
  readonly nodeType: "true";
  readonly aspects: readonly AspectDef[];
  readonly exactToleranceDeg: number;
  readonly transitBodies: readonly TransitBodyDef[];
  readonly aspectRules: readonly AspectRule[];
  readonly moonHouseRules: readonly HouseRule[];
}

export interface DashaPeriodDef {
  readonly lord: DashaLord;
  readonly years: number;
}
export type DashaLord = "ketu" | "venus" | "sun" | "moon" | "mars" | "rahu" | "jupiter" | "saturn" | "mercury";

export interface VedicSettings extends CommonSettings {
  readonly profileId: "vedic_sidereal_v0";
  readonly zodiac: "sidereal";
  readonly ayanamsa: AyanamsaModel;
  readonly houses: { readonly primary: HouseSystemId };
  readonly nodeType: "mean";
  readonly nakshatra: { readonly count: 27; readonly boundaryNearDeg: number };
  readonly dasha: {
    readonly system: "vimshottari";
    /** Civil-style year used to convert dasha years to days (a convention; documented, not universal). */
    readonly yearLengthDays: number;
    readonly sequence: readonly DashaPeriodDef[];
    readonly lordThemes: Readonly<Record<DashaLord, string>>;
    readonly mahaWeight: number;
    readonly antarWeight: number;
  };
  /** Nine-fold nakshatra-count cycle from the natal Moon nakshatra (index 0 = count 1). */
  readonly tara: { readonly themeByCount: readonly string[]; readonly weight: number };
  /** Moon sign counted from natal Moon sign (1 = same sign). */
  readonly chandra: {
    readonly favourableCounts: readonly number[];
    readonly unfavourableCounts: readonly number[];
    readonly favourableThemeId: string;
    readonly unfavourableThemeId: string;
    readonly weight: number;
  };
}

export interface HybridSettings extends CommonSettings {
  readonly profileId: "hybrid_western_vedic_v0";
  /** Baseline Western tropical settings (always computed, including DOB-only). */
  readonly western: WesternSettings;
  /** Secondary Vedic Dasha / Moon timing settings (computed ONLY with exact birth time + birthplace). */
  readonly vedic: VedicSettings;
}

export type ProfileSettings = WesternSettings | VedicSettings | HybridSettings;

const WESTERN_ASPECT_RULES: readonly AspectRule[] = [
  // transit body, natal targets, aspect nature -> theme. Each row is one documented trigger.
  { transit: "moon", targets: ["sun"], nature: "harmonious", themeId: "career.visible_action" },
  { transit: "moon", targets: ["sun"], nature: "challenging", themeId: "wellbeing.rest_and_pace" },
  { transit: "moon", targets: ["moon"], nature: "harmonious", themeId: "wellbeing.steady_routine" },
  { transit: "moon", targets: ["moon"], nature: "challenging", themeId: "growth.reflection_window" },
  { transit: "moon", targets: ["moon"], nature: "blending", themeId: "growth.reflection_window" },
  { transit: "moon", targets: ["ascendant"], nature: "harmonious", themeId: "communication.clear_exchange" },
  { transit: "moon", targets: ["ascendant"], nature: "challenging", themeId: "relationships.patience_needed" },
  { transit: "sun", targets: ["sun"], nature: "blending", themeId: "growth.reflection_window" },
  { transit: "sun", targets: ["sun", "moon"], nature: "harmonious", themeId: "career.preparation_window" },
  { transit: "sun", targets: ["sun", "moon"], nature: "challenging", themeId: "career.review_progress" },
  { transit: "mercury", targets: ["sun", "moon"], nature: "harmonious", themeId: "communication.clear_exchange" },
  { transit: "mercury", targets: ["sun", "moon"], nature: "challenging", themeId: "career.review_progress" },
  { transit: "venus", targets: ["sun", "moon"], nature: "harmonious", themeId: "relationships.reach_out_favourable" },
  { transit: "venus", targets: ["sun", "moon"], nature: "challenging", themeId: "relationships.patience_needed" },
  { transit: "mars", targets: ["sun", "moon"], nature: "harmonious", themeId: "growth.try_something_new" },
  { transit: "mars", targets: ["sun", "moon"], nature: "challenging", themeId: "wellbeing.rest_and_pace" },
  { transit: "jupiter", targets: ["sun", "moon"], nature: "harmonious", themeId: "creativity.open_flow" },
  { transit: "jupiter", targets: ["sun", "moon"], nature: "blending", themeId: "creativity.open_flow" },
  { transit: "saturn", targets: ["sun", "moon"], nature: "challenging", themeId: "career.review_progress" },
  { transit: "saturn", targets: ["sun", "moon"], nature: "harmonious", themeId: "wellbeing.steady_routine" },
  { transit: "saturn", targets: ["sun", "moon"], nature: "blending", themeId: "finance_reflection.pause_before_committing" },
];

export const WESTERN_TROPICAL_V0: WesternSettings = {
  profileId: "western_tropical_v0",
  rulesetVersion: "0.5.0",
  settingsStatus: "PROPOSED_TEST_DEFAULTS_ADR001_S5_DEC045_NOT_APPROVED",
  zodiac: "tropical",
  houses: { primary: "placidus", fallback: "whole_sign", fallbackAbsLatitudeDeg: 66 },
  nodeType: "true",
  natalBodies: ["sun", "moon", "mercury", "venus", "mars", "jupiter", "saturn", "uranus", "neptune", "pluto", "true_node"],
  aspects: [
    { id: "conjunction", angleDeg: 0, orbDeg: 3, nature: "blending" },
    { id: "sextile", angleDeg: 60, orbDeg: 2, nature: "harmonious" },
    { id: "square", angleDeg: 90, orbDeg: 3, nature: "challenging" },
    { id: "trine", angleDeg: 120, orbDeg: 3, nature: "harmonious" },
    { id: "opposition", angleDeg: 180, orbDeg: 3, nature: "challenging" },
  ],
  exactToleranceDeg: 0.01,
  transitBodies: [
    { body: "moon", weight: 0.8 },
    { body: "sun", weight: 0.7 },
    { body: "mercury", weight: 0.6 },
    { body: "venus", weight: 0.6 },
    { body: "mars", weight: 0.6 },
    { body: "jupiter", weight: 0.4 },
    { body: "saturn", weight: 0.4 },
  ],
  aspectRules: WESTERN_ASPECT_RULES,
  moonHouseRules: [
    { house: 1, themeId: "growth.reflection_window", weight: 0.5 },
    { house: 2, themeId: "finance_reflection.review_commitments", weight: 0.5 },
    { house: 3, themeId: "communication.clear_exchange", weight: 0.5 },
    { house: 4, themeId: "creativity.incubation", weight: 0.5 },
    { house: 5, themeId: "creativity.open_flow", weight: 0.5 },
    { house: 6, themeId: "wellbeing.steady_routine", weight: 0.5 },
    { house: 7, themeId: "relationships.reach_out_favourable", weight: 0.5 },
    { house: 8, themeId: "finance_reflection.pause_before_committing", weight: 0.5 },
    { house: 9, themeId: "growth.try_something_new", weight: 0.5 },
    { house: 10, themeId: "career.visible_action", weight: 0.5 },
    { house: 11, themeId: "relationships.reach_out_favourable", weight: 0.5 },
    { house: 12, themeId: "wellbeing.rest_and_pace", weight: 0.5 },
  ],
  daySamples: 24,
  minDayFraction: 0.2,
  maxThemes: 5,
  nonExactMaxDailyRangeDeg: 1.5,
};

export const VEDIC_SIDEREAL_V0: VedicSettings = {
  profileId: "vedic_sidereal_v0",
  rulesetVersion: "0.5.0",
  settingsStatus: "PROPOSED_TEST_DEFAULTS_ADR001_S5_DEC045_NOT_APPROVED",
  zodiac: "sidereal",
  ayanamsa: "lahiri",
  houses: { primary: "whole_sign" },
  nodeType: "mean",
  natalBodies: ["sun", "moon", "mercury", "venus", "mars", "jupiter", "saturn", "mean_node"],
  nakshatra: { count: 27, boundaryNearDeg: 0.25 },
  dasha: {
    system: "vimshottari",
    yearLengthDays: 365.25,
    sequence: [
      { lord: "ketu", years: 7 },
      { lord: "venus", years: 20 },
      { lord: "sun", years: 6 },
      { lord: "moon", years: 10 },
      { lord: "mars", years: 7 },
      { lord: "rahu", years: 18 },
      { lord: "jupiter", years: 16 },
      { lord: "saturn", years: 19 },
      { lord: "mercury", years: 17 },
    ],
    lordThemes: {
      ketu: "growth.reflection_window",
      venus: "relationships.reach_out_favourable",
      sun: "career.visible_action",
      moon: "wellbeing.steady_routine",
      mars: "growth.try_something_new",
      rahu: "creativity.incubation",
      jupiter: "career.preparation_window",
      saturn: "career.review_progress",
      mercury: "communication.clear_exchange",
    },
    mahaWeight: 0.3,
    antarWeight: 0.2,
  },
  tara: {
    // Index = (transit nakshatra - natal nakshatra) mod 9. Nine documented categories -> theme.
    themeByCount: [
      "growth.reflection_window",
      "career.preparation_window",
      "wellbeing.rest_and_pace",
      "wellbeing.steady_routine",
      "relationships.patience_needed",
      "career.visible_action",
      "career.review_progress",
      "relationships.reach_out_favourable",
      "communication.clear_exchange",
    ],
    weight: 0.7,
  },
  chandra: {
    favourableCounts: [1, 3, 6, 7, 10, 11],
    unfavourableCounts: [4, 8, 12],
    favourableThemeId: "creativity.open_flow",
    unfavourableThemeId: "finance_reflection.pause_before_committing",
    weight: 0.5,
  },
  daySamples: 24,
  minDayFraction: 0.2,
  maxThemes: 5,
  nonExactMaxDailyRangeDeg: 1.5,
};

/** Canonical JSON (sorted keys) so the hash never depends on property order. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** SHA-256 of the full settings object. Covers every convention and mapping table that affects results. */
export function settingsHash(settings: ProfileSettings): string {
  return createHash("sha256").update(canonicalJson(settings)).digest("hex");
}

export const HYBRID_WESTERN_VEDIC_V0: HybridSettings = {
  profileId: "hybrid_western_vedic_v0",
  rulesetVersion: "0.5.0",
  settingsStatus: "PROPOSED_TEST_DEFAULTS_ADR001_S5_DEC045_NOT_APPROVED",
  natalBodies: WESTERN_TROPICAL_V0.natalBodies,
  western: WESTERN_TROPICAL_V0,
  vedic: VEDIC_SIDEREAL_V0,
  daySamples: WESTERN_TROPICAL_V0.daySamples,
  minDayFraction: WESTERN_TROPICAL_V0.minDayFraction,
  maxThemes: WESTERN_TROPICAL_V0.maxThemes,
  nonExactMaxDailyRangeDeg: WESTERN_TROPICAL_V0.nonExactMaxDailyRangeDeg,
};

export const PROFILES: Readonly<Record<ProfileId, ProfileSettings>> = {
  western_tropical_v0: WESTERN_TROPICAL_V0,
  vedic_sidereal_v0: VEDIC_SIDEREAL_V0,
  hybrid_western_vedic_v0: HYBRID_WESTERN_VEDIC_V0,
};
