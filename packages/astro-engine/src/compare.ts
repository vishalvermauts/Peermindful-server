import type { EphemerisAdapter } from "./adapter.js";
import { computeDayThemes, type DayResult, type DayWindowInput } from "./day.js";
import { computeNatal, type BirthInput, type NatalFactors } from "./natal.js";
import { ok, type Result } from "./errors.js";
import { PROFILES, type ProfileId } from "./settings.js";
import { SwissEphemerisAdapter } from "./swiss-adapter.js";

export interface ProfileOutput {
  readonly natal: NatalFactors;
  readonly day: DayResult;
}

export interface ProfileComparison {
  readonly western_tropical_v0: ProfileOutput;
  readonly vedic_sidereal_v0: ProfileOutput;
}

/**
 * Engine Lab entry point: both profiles for the same birth input and user-local day, side by side.
 * Output includes internal natal factors and traces: INTERNAL ONLY (never consumer or LLM).
 */
export function compareProfiles(
  input: BirthInput,
  dayWindow: DayWindowInput,
  adapter: EphemerisAdapter = new SwissEphemerisAdapter(),
): Result<ProfileComparison> {
  const out: Partial<Record<ProfileId, ProfileOutput>> = {};
  for (const id of ["western_tropical_v0", "vedic_sidereal_v0"] as const) {
    const settings = PROFILES[id];
    const natal = computeNatal(adapter, settings, input);
    if (!natal.ok) return natal;
    const day = computeDayThemes(adapter, settings, natal.value, dayWindow);
    if (!day.ok) return day;
    out[id] = { natal: natal.value, day: day.value };
  }
  return ok({
    western_tropical_v0: out.western_tropical_v0 as ProfileOutput,
    vedic_sidereal_v0: out.vedic_sidereal_v0 as ProfileOutput,
  });
}
