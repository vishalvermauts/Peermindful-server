import type { EngineProfileId } from "@peermindful/contracts/internal";
import type * as Astro from "@peermindful/astro-engine";

/**
 * The API's view of the hidden timing engine. Everything astrology-specific stays behind this interface and the
 * vault: callers get expression-safe themes, plain provenance, and (for the Engine Lab only) the internal trace.
 *
 * `@peermindful/astro-engine` is loaded lazily so the API process can run (and its tests can fake the engine)
 * without the native Swiss Ephemeris binding. The binding is AGPL: dev/internal use only until DEC-041.
 */
export type EngineErrorCode = "INVALID_INPUT" | "NONEXISTENT_LOCAL_TIME" | "AMBIGUOUS_LOCAL_TIME" | "OUT_OF_EPHEMERIS_RANGE" | "LOCATION_REQUIRED";
export type EngineResult<T> = { ok: true; value: T } | { ok: false; code: EngineErrorCode };

export interface BirthInput {
  date: string;
  ianaTz: string;
  timePrecision: "exact" | "approximate" | "unknown";
  localTime?: string;
  location?: { latitudeDeg: number; longitudeDeg: number };
  /** The user's answer when the birth time happened twice (clocks went back). */
  ambiguityChoice?: "earlier" | "later";
  /** Date only and no known zone: anything that changes across every zone's version of the date is unknown. */
  anyTimezone?: boolean;
}

/** What may leave the vault: ids, strengths and plain catalogue text. */
export interface SafeTheme {
  id: string;
  strength: number;
  lifeArea: string;
  guidanceKind: string;
  allowedGuidanceKinds: readonly string[];
  description: string;
  bannedUses: readonly string[];
}
export interface DayProvenance {
  engine_id: string;
  engine_version: string;
  data_version: string;
  profile_id: string;
  ruleset_version: string;
  settings_hash: string;
  instant_utc: string;
  tzdb_version: string;
}
export interface DayOutput {
  themes: SafeTheme[];
  window: { start: string; end: string; tz: string };
  provenance: DayProvenance;
  /** Internal vocabulary. Engine Lab only; never persisted, never returned to consumers. */
  internalTrace: { themeId: string; strength: number; factor: string }[];
  skippedRules: string[];
}
/** Opaque handle for the computed natal factors of one profile. */
export interface PreparedNatal {
  readonly profile: EngineProfileId;
  readonly suppressed: readonly string[];
  /** Engine specific payload; only the engine that made it reads it. */
  readonly handle: unknown;
}
export interface ProfileMeta {
  rulesetVersion: string;
  settingsHash: string;
}

export interface TimingEngine {
  /** Throws when the engine cannot be loaded (treated as a transient failure by the worker). */
  ready(): Promise<void>;
  engineId(): { name: string; version: string; dataVersion: string };
  profileMeta(profile: EngineProfileId): ProfileMeta;
  prepare(profile: EngineProfileId, birth: BirthInput): EngineResult<PreparedNatal>;
  /** May be async so a remote or worker-thread engine fits the same interface. */
  day(prepared: PreparedNatal, day: { date: string; ianaTz: string }): EngineResult<DayOutput> | Promise<EngineResult<DayOutput>>;
  /** Nature factors of a prepared natal (the static layer; no date). Internal ids only, never returned to consumers. */
  nature(prepared: PreparedNatal): EngineResult<Astro.NatureFactors>;
  /** Season timeline from `fromDate` (inclusive) for `months` months (1 to 12). Internal shapes; map before use. */
  seasons(prepared: PreparedNatal, fromDate: string, months: number): EngineResult<Astro.Season[]>;
  /** Pair factors for two prepared natals of the same profile (People). Internal ids only, never returned to consumers. */
  pair(first: PreparedNatal, second: PreparedNatal): EngineResult<Astro.PairFactors>;
  /** Pair factors for two prepared natals of the same profile (People). Internal ids only, never returned to consumers. */
  pair(first: PreparedNatal, second: PreparedNatal): EngineResult<Astro.PairFactors>;
  /** Calendar date of an instant in an IANA zone. */
  localDate(epochMs: number, tz: string): string;
  addDays(date: string, days: number): string;
  isValidTimezone(tz: string): boolean;
}

export class EngineUnavailableError extends Error {
  constructor(cause: unknown) {
    super("timing engine could not be loaded", { cause });
    this.name = "EngineUnavailableError";
  }
}

/** Real engine: wraps `@peermindful/astro-engine`. Engine faults (EphemerisFailure ENGINE_FAILURE) propagate as throws. */
export class AstroTimingEngine implements TimingEngine {
  private mod: typeof Astro | undefined;
  private adapter: Astro.EphemerisAdapter | undefined;

  async ready(): Promise<void> {
    if (this.mod) return;
    try {
      const m = await import("@peermindful/astro-engine");
      const adapter = new m.SwissEphemerisAdapter();
      const health = adapter.healthCheck();
      if (!health.ok) throw new Error("ephemeris health check failed");
      this.mod = m;
      this.adapter = adapter;
    } catch (e) {
      throw new EngineUnavailableError(e);
    }
  }
  private need(): { m: typeof Astro; a: Astro.EphemerisAdapter } {
    if (!this.mod || !this.adapter) throw new EngineUnavailableError(new Error("ready() was not awaited"));
    return { m: this.mod, a: this.adapter };
  }

  engineId() {
    return this.need().a.engineId();
  }
  profileMeta(profile: EngineProfileId): ProfileMeta {
    const { m } = this.need();
    const s = m.PROFILES[profile];
    return { rulesetVersion: s.rulesetVersion, settingsHash: m.settingsHash(s) };
  }

  prepare(profile: EngineProfileId, birth: BirthInput): EngineResult<PreparedNatal> {
    const { m, a } = this.need();
    try {
      const r = m.computeNatal(a, m.PROFILES[profile], birth);
      if (!r.ok) return { ok: false, code: r.error.code };
      return { ok: true, value: { profile, suppressed: r.value.suppressed, handle: r.value } };
    } catch (e) {
      if (e instanceof m.EphemerisFailure && e.code === "OUT_OF_EPHEMERIS_RANGE") return { ok: false, code: "OUT_OF_EPHEMERIS_RANGE" };
      throw e;
    }
  }

  day(prepared: PreparedNatal, day: { date: string; ianaTz: string }): EngineResult<DayOutput> {
    const { m, a } = this.need();
    try {
      const r = m.computeDayThemes(a, m.PROFILES[prepared.profile], prepared.handle as Astro.NatalFactors, day);
      if (!r.ok) return { ok: false, code: r.error.code };
      const { context, internalTrace, skippedRules } = r.value;
      return {
        ok: true,
        value: {
          themes: m.toExpressionThemes(context) as SafeTheme[],
          window: { start: context.window.start, end: context.window.end, tz: context.window.tz },
          provenance: { ...context.provenance },
          internalTrace: internalTrace.map((t) => ({ themeId: t.themeId, strength: t.strength, factor: t.factor })),
          skippedRules: [...skippedRules],
        },
      };
    } catch (e) {
      if (e instanceof m.EphemerisFailure && e.code === "OUT_OF_EPHEMERIS_RANGE") return { ok: false, code: "OUT_OF_EPHEMERIS_RANGE" };
      throw e;
    }
  }

  nature(prepared: PreparedNatal): EngineResult<Astro.NatureFactors> {
    const { m } = this.need();
    return { ok: true, value: m.computeNatureFactors(prepared.handle as Astro.NatalFactors) };
  }

  seasons(prepared: PreparedNatal, fromDate: string, months: number): EngineResult<Astro.Season[]> {
    const { m, a } = this.need();
    try {
      const r = m.computeSeasons(a, m.PROFILES[prepared.profile], prepared.handle as Astro.NatalFactors, fromDate, months);
      if (!r.ok) return { ok: false, code: r.error.code };
      return { ok: true, value: [...r.value.seasons] };
    } catch (e) {
      if (e instanceof m.EphemerisFailure && e.code === "OUT_OF_EPHEMERIS_RANGE") return { ok: false, code: "OUT_OF_EPHEMERIS_RANGE" };
      throw e;
    }
  }

  pair(first: PreparedNatal, second: PreparedNatal): EngineResult<Astro.PairFactors> {
    const { m } = this.need();
    return { ok: true, value: m.computePairFactors(first.handle as Astro.NatalFactors, second.handle as Astro.NatalFactors) };
  }

  localDate(epochMs: number, tz: string): string {
    const { m } = this.need();
    return m.localDateOf(m.instantFromEpochMs(epochMs), tz);
  }
  addDays(date: string, days: number): string {
    return this.need().m.addDaysToDate(date, days);
  }
  isValidTimezone(tz: string): boolean {
    return this.need().m.isValidIanaTz(tz);
  }
}
