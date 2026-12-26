import type { EphemerisAdapter } from "./adapter.js";
import { norm360, segment30, signedDiff } from "./angles.js";
import { fail, ok, type Result } from "./errors.js";
import { buildProvenance, type Provenance } from "./provenance.js";
import type { ProfileSettings, VedicSettings, DashaLord } from "./settings.js";
import {
  isValidIanaTz,
  localDayWindow,
  parseLocalDate,
  parseLocalDateTime,
  wallClockToInstant,
  type AmbiguityChoice,
} from "./time.js";
import type { BodyId, GeoPoint, Instant } from "./types.js";

export type BirthTimePrecision = "exact" | "approximate" | "unknown";

/** Validated birth inputs. Nothing is inferred: missing data yields errors or suppression, never defaults. */
export interface BirthInput {
  /** Local calendar date at the birthplace, YYYY-MM-DD. */
  readonly date: string;
  /** Birthplace IANA zone (a different input from the viewer zone used for forecasts). */
  readonly ianaTz: string;
  readonly timePrecision: BirthTimePrecision;
  /** Local time "HH:mm" or "HH:mm:ss". Required for `exact`; stored-but-unused for `approximate` in v0. */
  readonly localTime?: string;
  /** Required for `exact` (houses and angles). */
  readonly location?: GeoPoint;
  /** Explicit user choice if the birth time falls in a repeated (fold) hour. */
  readonly ambiguityChoice?: AmbiguityChoice;
  /**
   * Birth time not exact and the birthplace zone is not known: the birth could fall anywhere in the date's local day in
   * any zone (UTC+14 through UTC-12). `ianaTz` is then ignored for the window. Ignored for exact time.
   */
  readonly anyTimezone?: boolean;
}

export type SuppressedOutput = "ascendant" | "houses" | "moon_nakshatra_boundary_flag" | "dasha" | "moon_position" | "moon_nakshatra" | "moon_sign" | "vedic_dasha_moon";

export interface NatalBody {
  readonly body: BodyId | "south_node";
  /** Longitude in the profile zodiac (tropical or sidereal), degrees [0,360). */
  readonly longitudeDeg: number;
  /** 0..11, or null when the body changes segment during the (unknown-time) birth day. */
  readonly signIndex: number | null;
  readonly speedDegPerDay: number;
  readonly retrograde: boolean;
  /** 1..12 from the profile house system, or null when houses are suppressed. */
  readonly house: number | null;
  /** Movement over the window the birth could fall in; null when time is exact. */
  readonly dailyRangeDeg: number | null;
  /** Whether the body may be used by rules (always true for exact time). */
  readonly usable: boolean;
}

export interface NatalAngles {
  readonly ascendantDeg: number;
  readonly midheavenDeg: number;
  /** Vertex in the profile zodiac. Exact birth time only, like the other angles. */
  readonly vertexDeg: number;
  readonly houseSystemUsed: string;
  readonly houseFallbackApplied: boolean;
  /** Cusp longitudes in the profile zodiac, house 1..12. */
  readonly cuspsDeg: readonly number[];
}

export interface NakshatraPlacement {
  readonly index: number; // 0..26
  readonly pada: number; // 1..4
  readonly lord: DashaLord;
  readonly fractionElapsed: number; // 0..1 through the nakshatra
}

export interface DashaPeriod {
  readonly lord: DashaLord;
  readonly startUtc: string;
  readonly endUtc: string;
}

export interface VedicNatal {
  readonly ayanamsaDeg: number;
  readonly moonNakshatra: NakshatraPlacement | null;
  /** Only for exact time. */
  readonly moonNakshatraBoundary: { readonly distanceDeg: number; readonly nearBoundary: boolean } | null;
  /** Sequence of the full 120-year major-period cycle anchored at birth; null when suppressed. */
  readonly dashaTimeline: readonly DashaPeriod[] | null;
}

export interface NatalFactors {
  readonly profileId: string;
  readonly timePrecision: BirthTimePrecision;
  readonly referenceInstant: Instant;
  readonly bodies: readonly NatalBody[];
  readonly angles: NatalAngles | null;
  readonly vedic: VedicNatal | null;
  readonly suppressed: readonly SuppressedOutput[];
  readonly provenance: Provenance;
}

const NAKSHATRA_COUNT = 27;

export function nakshatraIndexOf(siderealLongitudeDeg: number): number {
  const idx = Math.floor((norm360(siderealLongitudeDeg) * NAKSHATRA_COUNT) / 360);
  if (idx < 0 || idx >= NAKSHATRA_COUNT) throw new RangeError(`nakshatra index out of range: ${idx}`);
  return idx;
}

export function houseOf(longitudeDeg: number, cusps: readonly number[]): number {
  for (let i = 0; i < 12; i++) {
    const start = cusps[i];
    const end = cusps[(i + 1) % 12];
    if (start === undefined || end === undefined) throw new RangeError("cusp array incomplete");
    const span = norm360(end - start);
    if (norm360(longitudeDeg - start) < (span === 0 ? 360 : span)) return i + 1;
  }
  throw new RangeError("longitude not inside any house");
}

/** Convert tropical longitude to the profile zodiac. */
export function toZodiac(settings: ProfileSettings, tropicalDeg: number, ayanamsaDeg: number): number {
  const base = settings.profileId === "hybrid_western_vedic_v0" ? settings.western : settings;
  return base.zodiac === "sidereal" ? norm360(tropicalDeg - ayanamsaDeg) : norm360(tropicalDeg);
}

function validateBirth(b: BirthInput): Result<true> {
  if (parseLocalDate(b.date) === null) return fail("INVALID_INPUT", `Invalid birth date: ${b.date}`);
  if (!isValidIanaTz(b.ianaTz)) return fail("INVALID_INPUT", `Unknown IANA timezone: ${b.ianaTz}`);
  if (b.location !== undefined) {
    const { latitudeDeg: la, longitudeDeg: lo } = b.location;
    if (!(la >= -90 && la <= 90) || !(lo >= -180 && lo <= 180)) return fail("INVALID_INPUT", "Location out of range");
  }
  if (b.timePrecision === "exact") {
    if (b.localTime === undefined) return fail("INVALID_INPUT", "Exact birth time requires localTime");
    if (parseLocalDateTime(`${b.date}T${b.localTime}`) === null) return fail("INVALID_INPUT", `Invalid localTime: ${b.localTime}`);
    if (b.location === undefined) return fail("LOCATION_REQUIRED", "Exact birth time requires a birth location for angles and houses");
  }
  return ok(true);
}

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/** Every instant that is `date` somewhere: from its start at UTC+14 to its end at UTC-12. */
function anyZoneWindow(date: string): Result<{ start: Instant; end: Instant }> {
  const utc = localDayWindow(date, "UTC");
  if (!utc.ok) return utc;
  return ok({ start: (utc.value.start - 14 * HOUR_MS) as Instant, end: (utc.value.end + 12 * HOUR_MS) as Instant });
}

/** Reference instant for the natal calculation, plus the day bounds used for uncertainty on non-exact time. */
function resolveReference(b: BirthInput): Result<{ instant: Instant; dayStart: Instant; dayEnd: Instant }> {
  const day = b.anyTimezone === true && b.timePrecision !== "exact" ? anyZoneWindow(b.date) : localDayWindow(b.date, b.ianaTz);
  if (!day.ok) return day;
  if (b.timePrecision === "exact") {
    const r = wallClockToInstant({ localDateTime: `${b.date}T${b.localTime as string}`, ianaTz: b.ianaTz }, b.ambiguityChoice);
    if (!r.ok) return r;
    return ok({ instant: r.value.instant, dayStart: day.value.start, dayEnd: day.value.end });
  }
  // Not exact: the birth time is NOT used. The reference is the midpoint of the window (a convention, not an inference).
  const mid = Math.round((day.value.start + day.value.end) / 2) as Instant;
  return ok({ instant: mid, dayStart: day.value.start, dayEnd: day.value.end });
}

export function computeNatal(adapter: EphemerisAdapter, settings: ProfileSettings, birth: BirthInput): Result<NatalFactors> {
  if (settings.profileId === "hybrid_western_vedic_v0") {
    const base = computeNatal(adapter, settings.western, birth);
    if (!base.ok) return base;
    const suppressed: SuppressedOutput[] = [...base.value.suppressed];
    let vedic: VedicNatal | null = null;
    if (birth.timePrecision === "exact" && birth.location !== undefined) {
      const v = computeNatal(adapter, settings.vedic, birth);
      if (v.ok) {
        vedic = v.value.vedic;
        if (v.value.suppressed.includes("moon_nakshatra_boundary_flag")) suppressed.push("moon_nakshatra_boundary_flag");
        if (v.value.suppressed.includes("dasha")) suppressed.push("dasha");
      }
    } else {
      suppressed.push("vedic_dasha_moon");
    }
    return ok({
      ...base.value,
      profileId: settings.profileId,
      vedic,
      suppressed: [...new Set(suppressed)],
      provenance: buildProvenance(adapter, settings, base.value.referenceInstant),
    });
  }
  const valid = validateBirth(birth);
  if (!valid.ok) return valid;
  const ref = resolveReference(birth);
  if (!ref.ok) return ref;
  const { instant, dayStart, dayEnd } = ref.value;
  const exact = birth.timePrecision === "exact";
  const suppressed: SuppressedOutput[] = [];

  const ayanamsaAt = (t: Instant): number => (settings.zodiac === "sidereal" ? adapter.ayanamsa(t, settings.ayanamsa) : 0);
  const aya = ayanamsaAt(instant);
  const positions = adapter.positions(instant, settings.natalBodies);

  // Daily movement of each body across the birth day, only needed when time is not exact.
  const dayEdges = exact ? null : [adapter.positions(dayStart, settings.natalBodies), adapter.positions(dayEnd, settings.natalBodies)];
  const ayaEdges = exact ? null : [ayanamsaAt(dayStart), ayanamsaAt(dayEnd)];

  let angles: NatalAngles | null = null;
  let cusps: readonly number[] | null = null;
  if (exact) {
    const location = birth.location as GeoPoint;
    const requested = settings.houses.primary;
    const h = adapter.houses(instant, location, requested, settings.profileId === "western_tropical_v0" ? settings.houses.fallbackAbsLatitudeDeg : 90);
    if (settings.zodiac === "sidereal") {
      // Whole Sign in the sidereal zodiac: house 1 is the whole sidereal sign holding the ascendant.
      const sidAsc = norm360(h.ascendantDeg - aya);
      const first = segment30(sidAsc) * 30;
      cusps = Array.from({ length: 12 }, (_, i) => norm360(first + 30 * i));
      angles = { ascendantDeg: sidAsc, midheavenDeg: norm360(h.midheavenDeg - aya), vertexDeg: norm360(h.vertexDeg - aya), houseSystemUsed: "whole_sign", houseFallbackApplied: false, cuspsDeg: cusps };
    } else {
      cusps = h.cuspsDeg;
      angles = { ascendantDeg: h.ascendantDeg, midheavenDeg: h.midheavenDeg, vertexDeg: h.vertexDeg, houseSystemUsed: h.systemUsed, houseFallbackApplied: h.fallbackApplied, cuspsDeg: cusps };
    }
  } else {
    suppressed.push("ascendant", "houses");
  }

  const bodies: NatalBody[] = positions.map((p, i) => {
    const lon = toZodiac(settings, p.longitudeDeg, aya);
    let range: number | null = null;
    let signIndex: number | null = segment30(lon);
    if (dayEdges !== null && ayaEdges !== null) {
      const s = dayEdges[0]?.[i];
      const e = dayEdges[1]?.[i];
      if (s === undefined || e === undefined) throw new RangeError("missing edge position");
      const lonS = toZodiac(settings, s.longitudeDeg, ayaEdges[0] as number);
      const lonE = toZodiac(settings, e.longitudeDeg, ayaEdges[1] as number);
      // A day's motion is far below 180 degrees, so the shortest signed difference is the true travel.
      range = Math.abs(signedDiff(lonE, lonS));
      // Start, middle and end of the window: a sign is reported only when all three agree.
      signIndex = segment30(lonS) === segment30(lon) && segment30(lonE) === segment30(lon) ? segment30(lon) : null;
    }
    return {
      body: p.body,
      longitudeDeg: lon,
      signIndex,
      speedDegPerDay: p.speedLongitudeDegPerDay,
      retrograde: p.speedLongitudeDegPerDay < 0,
      house: cusps === null ? null : houseOf(lon, cusps),
      dailyRangeDeg: range,
      // The limit is movement per 24 hours, so a wider window (unknown zone) does not drop slow points such as the Sun.
      usable: range === null || (range * DAY_MS) / (dayEnd - dayStart) <= settings.nonExactMaxDailyRangeDeg,
    };
  });

  if (!exact) suppressed.push("moon_position");

  let vedic: VedicNatal | null = null;
  if (settings.profileId === "vedic_sidereal_v0") {
    const south = bodies.find((b) => b.body === "mean_node");
    if (south !== undefined) {
      bodies.push({ ...south, body: "south_node", longitudeDeg: norm360(south.longitudeDeg + 180), signIndex: south.signIndex === null ? null : (south.signIndex + 6) % 12 });
    }
    vedic = vedicNatal(settings, bodies, aya, instant, dayStart, dayEnd, exact, adapter, suppressed);
  }

  return ok({
    profileId: settings.profileId,
    timePrecision: birth.timePrecision,
    referenceInstant: instant,
    bodies,
    angles,
    vedic,
    suppressed,
    provenance: buildProvenance(adapter, settings, instant),
  });
}

function nakshatraPlacement(settings: VedicSettings, siderealLongitudeDeg: number): NakshatraPlacement {
  const raw = (norm360(siderealLongitudeDeg) * NAKSHATRA_COUNT) / 360;
  const index = nakshatraIndexOf(siderealLongitudeDeg);
  const frac = raw - index;
  const lordDef = settings.dasha.sequence[index % settings.dasha.sequence.length];
  if (lordDef === undefined) throw new RangeError("dasha sequence lookup failed");
  return { index, pada: Math.min(4, Math.floor(frac * 4) + 1), lord: lordDef.lord, fractionElapsed: frac };
}

function vedicNatal(
  settings: VedicSettings,
  bodies: readonly NatalBody[],
  aya: number,
  instant: Instant,
  dayStart: Instant,
  dayEnd: Instant,
  exact: boolean,
  adapter: EphemerisAdapter,
  suppressed: SuppressedOutput[],
): VedicNatal {
  const moon = bodies.find((b) => b.body === "moon");
  if (moon === undefined) throw new RangeError("moon missing from natal bodies");
  let placement: NakshatraPlacement | null = null;
  let boundary: VedicNatal["moonNakshatraBoundary"] = null;
  let timeline: DashaPeriod[] | null = null;

  if (exact) {
    placement = nakshatraPlacement(settings, moon.longitudeDeg);
    const span = 360 / NAKSHATRA_COUNT;
    const intoNakshatra = placement.fractionElapsed * span;
    const distanceDeg = Math.min(intoNakshatra, span - intoNakshatra);
    boundary = { distanceDeg, nearBoundary: distanceDeg <= settings.nakshatra.boundaryNearDeg };
    timeline = dashaTimeline(settings, placement, instant);
  } else {
    suppressed.push("moon_nakshatra_boundary_flag", "dasha");
    // The nakshatra is known only if the Moon stays inside one nakshatra for the whole birth day.
    const moonSidereal = (t: Instant): number => {
      const m = adapter.positions(t, ["moon"])[0];
      if (m === undefined) throw new RangeError("moon position missing");
      return norm360(m.longitudeDeg - adapter.ayanamsa(t, settings.ayanamsa));
    };
    const lonS = moonSidereal(dayStart);
    const lonE = moonSidereal(dayEnd);
    if (nakshatraIndexOf(lonS) === nakshatraIndexOf(lonE)) {
      placement = nakshatraPlacement(settings, moon.longitudeDeg);
    } else {
      suppressed.push("moon_nakshatra");
    }
    if (moon.signIndex === null) suppressed.push("moon_sign");
  }
  return { ayanamsaDeg: aya, moonNakshatra: placement, moonNakshatraBoundary: boundary, dashaTimeline: timeline };
}

/** Full-cycle major-period timeline (Vimshottari) anchored so the Moon's elapsed nakshatra fraction is respected. */
function dashaTimeline(settings: VedicSettings, p: NakshatraPlacement, birth: Instant): DashaPeriod[] {
  const seq = settings.dasha.sequence;
  const startIdx = seq.findIndex((d) => d.lord === p.lord);
  const first = seq[startIdx];
  if (startIdx < 0 || first === undefined) throw new RangeError("dasha lord not in sequence");
  const dayMs = 86_400_000;
  const yearMs = settings.dasha.yearLengthDays * dayMs;
  // The running major period began (elapsed fraction x its length) before birth.
  let cursor = birth - p.fractionElapsed * first.years * yearMs;
  const out: DashaPeriod[] = [];
  // Two full cycles so lookups remain valid for any realistic lifespan (240 years).
  for (let n = 0; n < seq.length * 2; n++) {
    const d = seq[(startIdx + n) % seq.length] as (typeof seq)[number];
    const end = cursor + d.years * yearMs;
    out.push({ lord: d.lord, startUtc: new Date(Math.round(cursor)).toISOString(), endUtc: new Date(Math.round(end)).toISOString() });
    cursor = end;
  }
  return out;
}

/** Major and sub-period (Vimshottari) running at an instant, or null if outside the timeline. */
export function dashaAt(
  settings: VedicSettings,
  timeline: readonly DashaPeriod[],
  at: Instant,
): { major: DashaPeriod; sub: DashaPeriod } | null {
  const major = timeline.find((d) => Date.parse(d.startUtc) <= at && at < Date.parse(d.endUtc));
  if (major === undefined) return null;
  const seq = settings.dasha.sequence;
  const startIdx = seq.findIndex((d) => d.lord === major.lord);
  const majorStart = Date.parse(major.startUtc);
  const majorLen = Date.parse(major.endUtc) - majorStart;
  const total = seq.reduce((a, d) => a + d.years, 0);
  let cursor = majorStart;
  for (let n = 0; n < seq.length; n++) {
    const sub = seq[(startIdx + n) % seq.length] as (typeof seq)[number];
    const len = (majorLen * sub.years) / total;
    if (at < cursor + len || n === seq.length - 1) {
      return { major, sub: { lord: sub.lord, startUtc: new Date(Math.round(cursor)).toISOString(), endUtc: new Date(Math.round(cursor + len)).toISOString() } };
    }
    cursor += len;
  }
  return null;
}
