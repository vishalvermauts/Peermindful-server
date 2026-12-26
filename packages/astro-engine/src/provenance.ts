import type { EphemerisAdapter } from "./adapter.js";
import { settingsHash, type ProfileSettings } from "./settings.js";
import { tzdbVersion } from "./time.js";
import { instantToIso, type Instant } from "./types.js";

/** Reproducibility metadata attached to every result (standards section 1 and 6). */
export interface Provenance {
  readonly engine_id: string;
  readonly engine_version: string;
  readonly data_version: string;
  readonly profile_id: string;
  readonly ruleset_version: string;
  readonly settings_hash: string;
  /** The instant the result is about: birth reference instant for natal, window start for a day. */
  readonly instant_utc: string;
  readonly tzdb_version: string;
}

export function buildProvenance(adapter: EphemerisAdapter, settings: ProfileSettings, instant: Instant): Provenance {
  const e = adapter.engineId();
  return {
    engine_id: e.name,
    engine_version: e.version,
    data_version: e.dataVersion,
    profile_id: settings.profileId,
    ruleset_version: settings.rulesetVersion,
    settings_hash: settingsHash(settings),
    instant_utc: instantToIso(instant),
    tzdb_version: tzdbVersion(),
  };
}
