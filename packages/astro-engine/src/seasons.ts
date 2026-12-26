import type { EphemerisAdapter } from "./adapter.js";
import { norm360, signedDiff } from "./angles.js";
import { fail, ok, type Result } from "./errors.js";
import { toZodiac, type NatalFactors } from "./natal.js";
import { buildProvenance, type Provenance } from "./provenance.js";
import type { ProfileSettings } from "./settings.js";
import { instantFromEpochMs, type BodyId, type Instant } from "./types.js";

/**
 * SEASON layer (DEC-070 direction): the slow stretches of a person's period, weeks to months long.
 *
 * A season is driven by contacts between the slow moving points (Jupiter to Pluto, Chiron, the lunar node and, with an
 * exact birth time, the progressed Moon) and the person's own natal points (the Sun, Moon, Mercury, Venus, Mars, Jupiter,
 * Saturn, the natal node and Chiron, and with an exact birth time the four angles and the vertex). A contact is a window
 * in which the moving point is within its orb of the exact aspect angle. When a slow body turns back and forth over the same point (a retrograde loop), its passes are one
 * cycle: the window runs from the first entry to the last exit, and the days between passes count only when no other
 * contact is within its orb. The full method, orbs and dominance rule are in
 * docs/architecture/EPHEMERIS_CALCULATION_STANDARDS.md section 9. Summary:
 *
 * - Samples are taken every UTC day at 00:00. A contact window opens on the UTC day before its first in-orb sample (the
 *   crossing falls inside that day) and closes on the day of its last in-orb sample. Each pass's exact instant is found
 *   by golden-section search, then reduced to its UTC calendar day.
 * - Contacts that depend on the minute of birth (the angles, the vertex and the progressed Moon) never decide a season:
 *   a birth time a few minutes off would move them by weeks (KI-056). They are reported as other cycles in play.
 * - On each day, the active contact that wins is one within its orb before one between passes, then the one with the
 *   lower tier (life-stage cycles first: a slow point to the Sun, the Moon or its own birth position), then the one whose
 *   body ranks higher, then the tighter contact (smaller |deviation| / orb), then the contact key. A day with no active
 *   contact is quiet.
 * - A run of the same label (body and aspect nature, or quiet) that lasts at least SEASON_MIN_DAYS starts a season.
 *   Shorter runs never start one: the season already under way continues through them. A season therefore ends the day
 *   before the next long run with a different label begins.
 * - That rule reads only the calendar around a boundary, never the date the timeline is asked from. The engine computes
 *   past both ends of the requested horizon and returns every season that overlaps it, with its true start and end.
 *
 * The result is pure arithmetic over the adapter's positions. It never names a consumer label: intelligence maps the
 * body and nature to labels, themes and plain-language seeds.
 */

/**
 * Moving points that drive seasons. "node" is the mean lunar node, as a moving point and as a natal point: the true node
 * wobbles about 1.5 degrees over two weeks, so its window edges would jump by weeks for a small change in the birth data.
 * "progressed_moon" is the Moon by secondary progression (one day after birth for each year of life) and needs an exact
 * birth time.
 */
export const SLOW_BODIES = ["jupiter", "saturn", "uranus", "neptune", "pluto", "chiron", "node", "progressed_moon"] as const;
export type SlowBody = (typeof SLOW_BODIES)[number];

/** Orb of a contact window, in degrees, on each side of the exact angle. Documented in EPHEMERIS_CALCULATION_STANDARDS.md section 9. */
export const SEASON_ORB_DEG: Readonly<Record<SlowBody, number>> = {
  jupiter: 2,
  saturn: 2,
  uranus: 1,
  neptune: 0.5,
  pluto: 0.5,
  chiron: 1.5,
  node: 5,
  progressed_moon: 3,
};

/**
 * Orb of the node to its own birth position (the nodal return and the half-way reversal), in degrees. The node takes
 * about 18.6 years round, and this cycle is read as a whole stretch of life rather than a few weeks around the exact day:
 * 15 degrees is about nine months on each side, which matches The Pattern's nodal return window ending when the node is
 * about 14.5 degrees past its birth position (section 9.8). A window that long would hold one season label for well over
 * a year, so the cycle never decides a season and is shown among the other cycles in play.
 */
export const SEASON_NODE_RETURN_ORB_DEG = 15;

/** Rank inside a tier (lower wins). Faster bodies give shorter, more actionable stretches, so they win overlaps. */
export const SLOW_BODY_RANK: Readonly<Record<SlowBody, number>> = { jupiter: 0, node: 1, saturn: 2, chiron: 3, uranus: 4, neptune: 5, pluto: 6, progressed_moon: 7 };

export const SEASON_ASPECTS = [
  { id: "conjunction", angleDeg: 0, nature: "blending" },
  { id: "trine", angleDeg: 120, nature: "harmonious" },
  { id: "square", angleDeg: 90, nature: "challenging" },
  { id: "opposition", angleDeg: 180, nature: "challenging" },
] as const;
export type SeasonAspectId = (typeof SEASON_ASPECTS)[number]["id"];
export type SeasonNature = (typeof SEASON_ASPECTS)[number]["nature"];

/**
 * Natal points used by seasons. Jupiter and Saturn are included so the long life-stage cycles (a slow body returning to,
 * squaring or opposing its own birth position) are seen; they need only the birth date (KI-068). The node and Chiron add
 * the nodal and Chiron cycles. The four angles and the vertex need an exact birth time: they move about 1 degree for every
 * 4 minutes of birth time, so they appear only as other cycles in play and never decide a season (section 9.6).
 */
export const SEASON_NATAL_POINTS = ["sun", "moon", "mercury", "venus", "mars", "jupiter", "saturn", "node", "chiron", "ascendant", "descendant", "midheaven", "ic", "vertex"] as const;
export type SeasonNatalPoint = (typeof SEASON_NATAL_POINTS)[number];

/** Natal points taken from the natal bodies. The node and Chiron are placed separately (see natalSlowPoints). */
const PLANET_POINTS = ["sun", "moon", "mercury", "venus", "mars", "jupiter", "saturn"] as const satisfies readonly SeasonNatalPoint[];

/** Points that depend on the minute of birth. Contacts to them, and every contact of the progressed Moon, never decide a season. */
const TIME_SENSITIVE_POINTS: ReadonlySet<SeasonNatalPoint> = new Set(["ascendant", "descendant", "midheaven", "ic", "vertex"]);
const ANGLE_POINTS: ReadonlySet<SeasonNatalPoint> = new Set(["ascendant", "descendant", "midheaven", "ic"]);

/** Aspects each moving point makes. The node axis has two ends, so it makes only conjunctions and oppositions. */
const BODY_ASPECTS: Readonly<Record<SlowBody, readonly SeasonAspectId[]>> = {
  jupiter: ["conjunction", "trine", "square", "opposition"],
  saturn: ["conjunction", "trine", "square", "opposition"],
  uranus: ["conjunction", "trine", "square", "opposition"],
  neptune: ["conjunction", "trine", "square", "opposition"],
  pluto: ["conjunction", "trine", "square", "opposition"],
  chiron: ["conjunction", "square", "opposition"],
  node: ["conjunction", "opposition"],
  progressed_moon: ["conjunction"],
};

/**
 * Aspects each natal point receives. An opposition to an angle is the conjunction to the opposite angle, and a square to
 * the descendant or IC is the square to the ascendant or midheaven, so each is counted once under its own name.
 */
const POINT_ASPECTS: Readonly<Record<SeasonNatalPoint, readonly SeasonAspectId[]>> = {
  sun: ["conjunction", "trine", "square", "opposition"],
  moon: ["conjunction", "trine", "square", "opposition"],
  mercury: ["conjunction", "trine", "square", "opposition"],
  venus: ["conjunction", "trine", "square", "opposition"],
  mars: ["conjunction", "trine", "square", "opposition"],
  jupiter: ["conjunction", "trine", "square", "opposition"],
  saturn: ["conjunction", "trine", "square", "opposition"],
  node: ["conjunction", "opposition"],
  chiron: ["conjunction", "square", "opposition"],
  ascendant: ["conjunction", "square"],
  midheaven: ["conjunction", "square"],
  descendant: ["conjunction"],
  ic: ["conjunction"],
  vertex: ["conjunction", "opposition"],
};

const MAJOR_BODIES: ReadonlySet<SlowBody> = new Set(["saturn", "uranus", "neptune", "pluto", "chiron", "node", "progressed_moon"]);
const CORE_POINTS: ReadonlySet<SeasonNatalPoint> = new Set(["sun", "moon", "ascendant", "descendant", "midheaven", "ic", "vertex"]);

/**
 * Whether a moving point is paired with a natal point at all. The progressed Moon meets only the angles. The node and
 * Chiron meet only the core points and their own birth position: their windows are long (the node's about six months), so
 * pairing them with every planet would make them cover most of the year (measured in section 9.8). Natal Chiron and the
 * natal node are met only by their own moving point.
 */
function pairs(body: SlowBody, point: SeasonNatalPoint): boolean {
  if (body === "progressed_moon") return ANGLE_POINTS.has(point);
  if (point === "chiron" || point === "node") return (body as string) === point;
  if (body === "node" || body === "chiron") return CORE_POINTS.has(point);
  return true;
}

/**
 * Tier of a contact (lower is more significant). 0: a slow point to the Sun, the Moon, an angle, the vertex or its own birth
 * position (the life-stage cycles). 1: a slow point to another natal point, or Jupiter to a core point or to its own birth
 * position. 2: Jupiter to the other natal points.
 */
export function contactTier(body: SlowBody, point: SeasonNatalPoint): 0 | 1 | 2 {
  const own = (body as string) === point;
  if (MAJOR_BODIES.has(body)) return CORE_POINTS.has(point) || own ? 0 : 1;
  return CORE_POINTS.has(point) || own ? 1 : 2;
}

/** Minimum length of any season, in calendar days (inclusive). */
export const SEASON_MIN_DAYS = 14;
/**
 * Windows of the same contact this close (in days) belong to one cycle: the passes of a retrograde loop. The same contact
 * cannot recur outside a loop in under about 11 years (Jupiter's orbit), and the longest gap inside a loop is well
 * under this (section 9.2).
 */
export const SEASON_CYCLE_GAP_DAYS = 240;
/** At most this many other cycles are reported alongside a season's own contact. */
/** Five from ruleset 0.5.0 (three before): with three, a cycle shown elsewhere could be missing from the period it runs through. */
export const SEASON_ALSO_MAX = 5;
/** A season's `repeat` counts earlier seasons with the same label and natal point that started within this many days before it. */
const REPEAT_LOOKBACK_DAYS = 365;
/** Months computed before and after the horizon on the first attempt, the growth per retry and the hard limit. */
const PAD_BEFORE_MONTHS = 24;
const PAD_AFTER_MONTHS = 12;
const PAD_MAX_MONTHS = 96;
/** Horizon limit. Seasons are computed on demand for at most this many months. */
export const SEASON_MAX_MONTHS = 12;

const DAY_MS = 86_400_000;
const GOLDEN_ITERATIONS = 40;

export interface Season {
  /** First calendar day (YYYY-MM-DD, UTC day) of the season, inclusive. */
  readonly startDate: string;
  /** Last calendar day of the season, inclusive. */
  readonly endDate: string;
  readonly days: number;
  readonly kind: "contact" | "quiet";
  /** Driving slow body, or null for a quiet season. */
  readonly body: SlowBody | null;
  readonly nature: SeasonNature | null;
  /** Natal point of the representative contact (the contact active on the most days of the season). */
  readonly natalPoint: SeasonNatalPoint | null;
  readonly aspect: SeasonAspectId | null;
  /**
   * Entry and exit days of the representative contact's cycle (all its passes), and its peak for this season: the first
   * exact day inside the season, or the exact day nearest to it when none falls inside. Null for quiet seasons.
   */
  readonly entryDate: string | null;
  readonly exactDate: string | null;
  readonly exitDate: string | null;
  /**
   * The strongest day of each pass of the representative contact's cycle, in order: the day of closest approach. It is the
   * exact day when the pass completes the aspect, and the near miss when the planet turns back inside the orb first (A61:
   * Saturn square a birth Moon turning 1.5° short). Empty for quiet seasons.
   */
  readonly exactDates: readonly string[];
  /** True when the window was already open where the computation began (its true entry is earlier). */
  readonly windowOpenAtStart: boolean;
  /** True when the window is still open where the computation stopped. */
  readonly windowOpenAtEnd: boolean;
  /** Earlier seasons with the same body, nature and natal point (or quiet) that started in the year before this one. */
  readonly repeat: number;
  /**
   * Other cycles in play during this season: within their orb on at least SEASON_MIN_DAYS of its days, one per body and
   * natal point, lower tier first (see contactTier), then the most days. Contacts to the angles, the vertex and the
   * progressed Moon appear only here. At most SEASON_ALSO_MAX. A quiet season has none.
   */
  readonly also: readonly SeasonCycle[];
}

/** One contact cycle, from its first entry to its last exit. */
export interface SeasonCycle {
  readonly body: SlowBody;
  readonly nature: SeasonNature;
  readonly natalPoint: SeasonNatalPoint;
  readonly aspect: SeasonAspectId;
  readonly entryDate: string;
  readonly exitDate: string;
  readonly exactDates: readonly string[];
}

export interface SeasonTimeline {
  readonly profileId: string;
  /** Requested horizon, start inclusive and end exclusive, YYYY-MM-DD. The first and last season may extend past it. */
  readonly fromDate: string;
  readonly toDate: string;
  readonly seasons: readonly Season[];
  readonly provenance: Provenance;
}

interface Contact {
  readonly key: string;
  readonly body: SlowBody;
  readonly point: SeasonNatalPoint;
  readonly aspect: (typeof SEASON_ASPECTS)[number];
  readonly targetDeg: number;
  readonly orbDeg: number;
  readonly tier: 0 | 1 | 2;
  /** False for contacts that depend on the minute of birth: they never decide a season. */
  readonly leads: boolean;
}

interface Interval {
  readonly contact: Contact;
  /** Day indices from the start of the computed window, inclusive: first entry to last exit of the cycle. */
  readonly startDay: number;
  readonly endDay: number;
  /** Day ranges of each pass, inclusive. Days between them are in the cycle but outside the orb. */
  readonly passDays: readonly (readonly [number, number])[];
  readonly entryMs: number;
  /** Exact instant of each pass, in order. */
  readonly exactMs: readonly number[];
  readonly exitMs: number;
  readonly openAtStart: boolean;
  readonly openAtEnd: boolean;
}

interface Segment {
  startDay: number;
  endDay: number;
  /** "quiet" or `${body}:${nature}`. */
  key: string;
  body: SlowBody | null;
  nature: SeasonNature | null;
  /** Representative interval: the contact that wins on the most days of the segment. */
  rep: Interval | null;
  repDays: number;
  /** Other cycles in play (see Season.also). */
  also: Interval[];
}

const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function parseDay(date: string): number | null {
  const m = DAY_RE.exec(date);
  if (m === null) return null;
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return Number.isNaN(ms) || new Date(ms).toISOString().slice(0, 10) !== date ? null : ms;
}

const isoDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

function addMonthsUtc(ms: number, months: number): number {
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + months, d.getUTCDate());
}

export function computeSeasons(
  adapter: EphemerisAdapter,
  settings: ProfileSettings,
  natal: NatalFactors,
  fromDate: string,
  months: number,
): Result<SeasonTimeline> {
  if (!Number.isInteger(months) || months < 1 || months > SEASON_MAX_MONTHS) {
    return fail("INVALID_INPUT", `months must be an integer from 1 to ${SEASON_MAX_MONTHS}`);
  }
  const fromMs = parseDay(fromDate);
  if (fromMs === null) return fail("INVALID_INPUT", `Invalid date: ${fromDate}`);
  if (natal.profileId !== settings.profileId) return fail("INVALID_INPUT", "Natal factors belong to a different profile");

  const toMs = addMonthsUtc(fromMs, months);
  const lonAt = movingPoints(adapter, settings, natal);
  const contacts = buildContacts(natal, natalSlowPoints(adapter, settings, natal));
  // Positions depend only on the day, so a wider retry reuses the ones already computed.
  const cache = new Map<number, number[]>();
  const sample = (ms: number): number[] => {
    let v = cache.get(ms);
    if (v === undefined) cache.set(ms, (v = lonAt.all(ms)));
    return v;
  };

  let seasons: Season[] = [];
  for (let grow = 0; ; grow += 1) {
    const before = Math.min(PAD_MAX_MONTHS, PAD_BEFORE_MONTHS * (grow + 1));
    const after = Math.min(PAD_MAX_MONTHS, PAD_AFTER_MONTHS * (grow + 1));
    const window = computeWindow(lonAt, contacts, sample, addMonthsUtc(fromMs, -before), addMonthsUtc(toMs, after));
    const picked = pickOverlapping(window, fromMs, toMs);
    seasons = picked.seasons;
    // At the widest window a contact or quiet stretch longer than the padding is reported as far as it was computed.
    if (picked.settled || (before === PAD_MAX_MONTHS && after === PAD_MAX_MONTHS)) break;
  }

  return ok({
    profileId: settings.profileId,
    fromDate,
    toDate: isoDay(toMs),
    seasons,
    provenance: buildProvenance(adapter, settings, instantFromEpochMs(fromMs)),
  });
}

interface Window {
  readonly startMs: number;
  readonly dayCount: number;
  readonly segments: readonly Segment[];
}

/** Segments every day of [startMs, endMs). */
function computeWindow(
  lonAt: MovingPoints,
  contacts: readonly Contact[],
  sample: (ms: number) => number[],
  startMs: number,
  endMs: number,
): Window {
  const dayCount = Math.round((endMs - startMs) / DAY_MS);
  const samples: number[][] = [];
  for (let i = 0; i < dayCount; i += 1) samples.push(sample(startMs + i * DAY_MS));
  const bodyIndex = (body: SlowBody): number => SLOW_BODIES.indexOf(body);
  const devAtSample = (c: Contact, i: number): number => signedDiff(samples[i]?.[bodyIndex(c.body)] ?? NaN, c.targetDeg);
  const devAtMs = (c: Contact, ms: number): number => signedDiff(lonAt.one(c.body, ms), c.targetDeg);

  const intervals: Interval[] = [];
  const activeByDay: Interval[][] = Array.from({ length: dayCount }, () => []);
  for (const c of contacts) {
    const active = (i: number): boolean => Math.abs(devAtSample(c, i)) <= c.orbDeg;
    // Sampled runs of in-orb days. Output is in whole UTC days, so the samples fix each edge: the window opens during the
    // day before its first in-orb sample and closes during the day of its last one.
    const passes: { first: number; last: number; entryMs: number; exitMs: number }[] = [];
    let i = 0;
    while (i < dayCount) {
      if (!active(i)) {
        i += 1;
        continue;
      }
      const first = i;
      while (i + 1 < dayCount && active(i + 1)) i += 1;
      const last = i;
      i += 1;
      const entryMs = startMs + Math.max(0, first - 1) * DAY_MS;
      const exitMs = last === dayCount - 1 ? endMs - 1 : startMs + last * DAY_MS;
      passes.push({ first, last, entryMs, exitMs });
    }
    // Passes closer than SEASON_CYCLE_GAP_DAYS are one cycle.
    const cycles: (typeof passes)[] = [];
    for (const pass of passes) {
      const cur = cycles[cycles.length - 1];
      const prev = cur?.[cur.length - 1];
      if (cur !== undefined && prev !== undefined && pass.first - prev.last - 1 <= SEASON_CYCLE_GAP_DAYS) cur.push(pass);
      else cycles.push([pass]);
    }
    for (const cycle of cycles) {
      const head = cycle[0] as (typeof passes)[number];
      const tail = cycle[cycle.length - 1] as (typeof passes)[number];
      // The exact searches are only needed for a contact that can represent a season, so they run on first use.
      let exact: number[] | undefined;
      const interval: Interval = {
        contact: c,
        startDay: dayIndexOf(head.entryMs, startMs, dayCount),
        endDay: dayIndexOf(tail.exitMs, startMs, dayCount),
        passDays: cycle.map((p) => [dayIndexOf(p.entryMs, startMs, dayCount), dayIndexOf(p.exitMs, startMs, dayCount)] as const),
        entryMs: head.entryMs,
        get exactMs(): number[] {
          return (exact ??= cycle.map((p) =>
            goldenMin(Math.max(startMs, p.entryMs - DAY_MS), Math.min(endMs - 1, p.exitMs + 2 * DAY_MS), (ms) => Math.abs(devAtMs(c, ms))),
          ));
        },
        exitMs: tail.exitMs,
        openAtStart: head.first === 0,
        openAtEnd: tail.last === dayCount - 1,
      };
      intervals.push(interval);
      if (c.leads) for (let d = interval.startDay; d <= interval.endDay; d += 1) activeByDay[d]?.push(interval);
    }
  }

  // Winner per day, among the contacts that may lead: within the orb first, then tier, then body rank, then tightness, then key.
  const winners: (Interval | null)[] = [];
  for (let d = 0; d < dayCount; d += 1) {
    let best: Ranked | null = null;
    for (const iv of activeByDay[d] ?? []) {
      const ranked: Ranked = { interval: iv, inOrb: iv.passDays.some(([a, b]) => d >= a && d <= b), tightness: Math.abs(devAtSample(iv.contact, d)) / iv.contact.orbDeg };
      if (best === null || rankLess(ranked, best)) best = ranked;
    }
    winners.push(best?.interval ?? null);
  }

  const segments = segmentsFromWinners(winners);
  for (const seg of segments) if (seg.rep !== null) seg.also = alsoFor(seg, intervals);
  return { startMs, dayCount, segments };
}

/**
 * Cycles other than the segment's own whose window (first entry to last exit, as shown to the person) covers at least
 * SEASON_MIN_DAYS of its days. The whole window counts, not only the days within orb (ruleset 0.5.0, KI-084): a cycle shown
 * as running "until 9 September 2027" must not drop out of the list between its passes.
 */
function alsoFor(seg: Segment, intervals: readonly Interval[]): Interval[] {
  const own = seg.rep === null ? "" : `${seg.rep.contact.body}:${seg.rep.contact.point}`;
  const scored: { iv: Interval; days: number }[] = [];
  for (const iv of intervals) {
    const lo = Math.max(iv.startDay, seg.startDay);
    const hi = Math.min(iv.endDay, seg.endDay);
    const days = hi - lo + 1;
    if (days >= SEASON_MIN_DAYS) scored.push({ iv, days });
  }
  scored.sort((x, y) => x.iv.contact.tier - y.iv.contact.tier || y.days - x.days || (x.iv.contact.key < y.iv.contact.key ? -1 : 1));
  const seen = new Set<string>([own]);
  const out: Interval[] = [];
  for (const { iv } of scored) {
    const id = `${iv.contact.body}:${iv.contact.point}`;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(iv);
    if (out.length === SEASON_ALSO_MAX) break;
  }
  return out;
}

/**
 * The seasons that overlap [fromMs, toMs). `settled` is false when a wider window could still change one of them: its
 * start or end, or the dates of its representative contact, would then depend on where the computation was cut.
 */
function pickOverlapping(window: Window, fromMs: number, toMs: number): { seasons: Season[]; settled: boolean } {
  const { startMs, dayCount, segments } = window;
  const fromDay = Math.round((fromMs - startMs) / DAY_MS);
  const toDay = Math.round((toMs - startMs) / DAY_MS);
  const seasons: Season[] = [];
  let settled = segments.length > 0;
  segments.forEach((seg, i) => {
    if (seg.endDay < fromDay || seg.startDay >= toDay) return;
    let repeat = 0;
    for (let k = i - 1; k >= 0; k -= 1) {
      const prior = segments[k] as Segment;
      if (seg.startDay - prior.startDay > REPEAT_LOOKBACK_DAYS) break;
      if (prior.key === seg.key && prior.rep?.contact.point === seg.rep?.contact.point) repeat += 1;
    }
    // The first segment has no true start and the last no true end.
    if (i === 0 || i === segments.length - 1 || seg.startDay < REPEAT_LOOKBACK_DAYS || seg.startDay >= dayCount) settled = false;
    if (seg.rep !== null && (seg.rep.openAtStart || seg.rep.openAtEnd)) settled = false;
    if (seg.also.some((iv) => iv.openAtStart || iv.openAtEnd)) settled = false;
    seasons.push(toSeason(seg, startMs, repeat));
  });
  return { seasons, settled };
}

/**
 * Natal Chiron and the natal mean node in the profile zodiac. Each moves under a fifth of a degree a day, so the birth date
 * alone places it.
 */
function natalSlowPoints(adapter: EphemerisAdapter, settings: ProfileSettings, natal: NatalFactors): { chiron: number; node: number } {
  const base = settings.profileId === "hybrid_western_vedic_v0" ? settings.western : settings;
  const at = natal.referenceInstant;
  const aya = base.zodiac === "sidereal" ? adapter.ayanamsa(at, base.ayanamsa) : 0;
  const [chiron, node] = adapter.positions(at, ["chiron", "mean_node"]);
  if (chiron === undefined || node === undefined) throw new RangeError("no position for chiron or the node");
  return { chiron: toZodiac(settings, chiron.longitudeDeg, aya), node: toZodiac(settings, node.longitudeDeg, aya) };
}

/** Contacts from the moving points to every usable natal point. Pure function of the natal factors. */
function buildContacts(natal: NatalFactors, slow: { chiron: number; node: number }): Contact[] {
  const points: { point: SeasonNatalPoint; lon: number }[] = [];
  for (const b of natal.bodies) {
    if (!b.usable) continue;
    const point = PLANET_POINTS.find((p) => p === b.body);
    if (point !== undefined) points.push({ point, lon: b.longitudeDeg });
  }
  points.push({ point: "node", lon: slow.node }, { point: "chiron", lon: slow.chiron });
  if (natal.angles !== null) {
    const a = natal.angles;
    points.push(
      { point: "ascendant", lon: a.ascendantDeg },
      { point: "descendant", lon: norm360(a.ascendantDeg + 180) },
      { point: "midheaven", lon: a.midheavenDeg },
      { point: "ic", lon: norm360(a.midheavenDeg + 180) },
      { point: "vertex", lon: a.vertexDeg },
    );
  }
  const out: Contact[] = [];
  for (const body of SLOW_BODIES) {
    if (body === "progressed_moon" && natal.angles === null) continue;
    for (const p of points) {
      if (!pairs(body, p.point)) continue;
      const nodeReturn = body === "node" && p.point === "node";
      for (const aspect of SEASON_ASPECTS) {
        if (!BODY_ASPECTS[body].includes(aspect.id) || !POINT_ASPECTS[p.point].includes(aspect.id)) continue;
        // Check both waxing (+angle) and waning (360 - angle) contacts for trines (120/240) and squares (90/270).
        const offsets = aspect.angleDeg === 0 || aspect.angleDeg === 180 ? [aspect.angleDeg] : [aspect.angleDeg, 360 - aspect.angleDeg];
        for (const offset of offsets) {
          out.push({
            key: offsets.length === 1 ? `${body}:${p.point}:${aspect.id}` : `${body}:${p.point}:${aspect.id}:${offset}`,
            body,
            point: p.point,
            aspect,
            targetDeg: norm360(p.lon + offset),
            orbDeg: nodeReturn ? SEASON_NODE_RETURN_ORB_DEG : SEASON_ORB_DEG[body],
            tier: contactTier(body, p.point),
            leads: body !== "progressed_moon" && !TIME_SENSITIVE_POINTS.has(p.point) && !nodeReturn,
          });
        }
      }
    }
  }
  return out;
}

interface MovingPoints {
  /** Longitudes of every moving point, in SLOW_BODIES order (NaN for the progressed Moon without an exact birth time). */
  all(ms: number): number[];
  one(body: SlowBody, ms: number): number;
}

const DAYS_PER_YEAR = 365.2422;
/** Grid step for the progressed Moon, in progressed time (one hour). */
const PROGRESSED_GRID_MS = 3_600_000;

/** Longitudes of the moving points in the profile zodiac. Transits use the western settings of the hybrid profile. */
function movingPoints(adapter: EphemerisAdapter, settings: ProfileSettings, natal: NatalFactors): MovingPoints {
  const base = settings.profileId === "hybrid_western_vedic_v0" ? settings.western : settings;
  const nodeBody: BodyId = "mean_node";
  const engineBodies: readonly BodyId[] = ["jupiter", "saturn", "uranus", "neptune", "pluto", "chiron", nodeBody];
  const aya = (instant: Instant): number => (base.zodiac === "sidereal" ? adapter.ayanamsa(instant, base.ayanamsa) : 0);
  const birthMs = natal.referenceInstant as number;
  const progressed = natal.angles !== null;
  // Secondary progression: the sky one day after birth stands for each year of life. The progressed Moon is read on a grid
  // of one progressed hour (about 15 real days) and interpolated: it moves about half a degree in that hour, and the
  // straight-line error is under 0.001 degrees. Reading it daily would interleave old and current dates in the ephemeris.
  const grid = new Map<number, number>();
  const gridLon = (k: number): number => {
    let v = grid.get(k);
    if (v === undefined) {
      const at = instantFromEpochMs(k * PROGRESSED_GRID_MS);
      const p = adapter.positions(at, ["moon"])[0];
      if (p === undefined) throw new RangeError("no position for the progressed moon");
      grid.set(k, (v = toZodiac(settings, p.longitudeDeg, aya(at))));
    }
    return v;
  };
  const progressedMoon = (ms: number): number => {
    if (!progressed) return NaN;
    const at = birthMs + (ms - birthMs) / DAYS_PER_YEAR;
    const k = Math.floor(at / PROGRESSED_GRID_MS);
    const a0 = gridLon(k);
    const step = signedDiff(gridLon(k + 1), a0);
    return norm360(a0 + step * ((at - k * PROGRESSED_GRID_MS) / PROGRESSED_GRID_MS));
  };
  const engineIdOf = (body: SlowBody): BodyId => (body === "node" ? nodeBody : (body as BodyId));
  return {
    all(ms) {
      const instant = instantFromEpochMs(ms);
      const a = aya(instant);
      const positions = adapter.positions(instant, engineBodies);
      return SLOW_BODIES.map((body) => {
        if (body === "progressed_moon") return progressedMoon(ms);
        const p = positions.find((x) => x.body === engineIdOf(body));
        if (p === undefined) throw new RangeError(`no position for ${body}`);
        return toZodiac(settings, p.longitudeDeg, a);
      });
    },
    one(body, ms) {
      if (body === "progressed_moon") return progressedMoon(ms);
      const instant = instantFromEpochMs(ms);
      const p = adapter.positions(instant, [engineIdOf(body)])[0];
      if (p === undefined) throw new RangeError(`no position for ${body}`);
      return toZodiac(settings, p.longitudeDeg, aya(instant));
    },
  };
}

/** Golden-section search for the minimum of f on [loMs, hiMs]. */
function goldenMin(loMs: number, hiMs: number, f: (ms: number) => number): number {
  const phi = (Math.sqrt(5) - 1) / 2;
  let a = loMs;
  let b = hiMs;
  let c = b - phi * (b - a);
  let d = a + phi * (b - a);
  let fc = f(c);
  let fd = f(d);
  for (let i = 0; i < GOLDEN_ITERATIONS; i += 1) {
    if (fc < fd) {
      b = d;
      d = c;
      fd = fc;
      c = b - phi * (b - a);
      fc = f(c);
    } else {
      a = c;
      c = d;
      fc = fd;
      d = a + phi * (b - a);
      fd = f(d);
    }
  }
  return (a + b) / 2;
}

function dayIndexOf(ms: number, fromMs: number, dayCount: number): number {
  const idx = Math.floor((ms - fromMs) / DAY_MS);
  return Math.min(dayCount - 1, Math.max(0, idx));
}

interface Ranked {
  readonly interval: Interval;
  /** True on a day inside one of the cycle's passes; false between passes. */
  readonly inOrb: boolean;
  readonly tightness: number;
}

function rankLess(a: Ranked, b: Ranked): boolean {
  if (a.inOrb !== b.inOrb) return a.inOrb;
  if (a.interval.contact.tier !== b.interval.contact.tier) return a.interval.contact.tier < b.interval.contact.tier;
  const ra = SLOW_BODY_RANK[a.interval.contact.body];
  const rb = SLOW_BODY_RANK[b.interval.contact.body];
  if (ra !== rb) return ra < rb;
  if (a.tightness !== b.tightness) return a.tightness < b.tightness;
  return a.interval.contact.key < b.interval.contact.key;
}

/**
 * Season segments from the daily winners. Only a run of at least SEASON_MIN_DAYS starts a season, so a boundary never
 * depends on the length of a neighbour or on where the window was cut. Days before the first such run belong to no
 * segment (the window pads far enough that they are never returned).
 */
function segmentsFromWinners(winners: readonly (Interval | null)[]): Segment[] {
  const keyOf = (w: Interval | null): string => (w === null ? "quiet" : `${w.contact.body}:${w.contact.aspect.nature}`);
  const segments: Segment[] = [];
  let runStart = 0;
  for (let d = 1; d <= winners.length; d += 1) {
    const first = winners[runStart] ?? null;
    const key = keyOf(first);
    if (d < winners.length && keyOf(winners[d] ?? null) === key) continue;
    if (d - runStart >= SEASON_MIN_DAYS && segments[segments.length - 1]?.key !== key) {
      segments.push({ startDay: runStart, endDay: winners.length - 1, key, body: first?.contact.body ?? null, nature: first?.contact.aspect.nature ?? null, rep: null, repDays: 0, also: [] });
    }
    runStart = d;
  }
  segments.forEach((seg, i) => {
    const next = segments[i + 1];
    if (next !== undefined) seg.endDay = next.startDay - 1;
    const counts = new Map<Interval, number>();
    for (let d = seg.startDay; d <= seg.endDay; d += 1) {
      const w = winners[d] ?? null;
      if (w !== null && keyOf(w) === seg.key) counts.set(w, (counts.get(w) ?? 0) + 1);
    }
    for (const [iv, n] of counts) {
      if (n > seg.repDays || (n === seg.repDays && seg.rep !== null && iv.contact.key < seg.rep.contact.key)) {
        seg.rep = iv;
        seg.repDays = n;
      }
    }
  });
  return segments;
}

/** First exact instant inside [startMs, endMs + 1 day), else the one nearest to that range. */
function peakFor(exacts: readonly number[], startMs: number, endMs: number): number {
  const inside = exacts.find((ms) => ms >= startMs && ms < endMs + DAY_MS);
  if (inside !== undefined) return inside;
  const distance = (ms: number): number => (ms < startMs ? startMs - ms : ms - endMs);
  return exacts.reduce((best, ms) => (distance(ms) < distance(best) ? ms : best), exacts[0] as number);
}

function toSeason(seg: Segment, fromMs: number, repeat: number): Season {
  const startMs = fromMs + seg.startDay * DAY_MS;
  const endMs = fromMs + seg.endDay * DAY_MS;
  const days = seg.endDay - seg.startDay + 1;
  const rep = seg.rep;
  if (rep === null) {
    return {
      startDate: isoDay(startMs), endDate: isoDay(endMs), days, kind: "quiet",
      body: null, nature: null, natalPoint: null, aspect: null,
      entryDate: null, exactDate: null, exitDate: null, exactDates: [], windowOpenAtStart: false, windowOpenAtEnd: false, repeat, also: [],
    };
  }
  return {
    startDate: isoDay(startMs),
    endDate: isoDay(endMs),
    days,
    kind: "contact",
    body: rep.contact.body,
    nature: rep.contact.aspect.nature,
    natalPoint: rep.contact.point,
    aspect: rep.contact.aspect.id,
    entryDate: isoDay(rep.entryMs),
    exactDate: isoDay(peakFor(rep.exactMs, startMs, endMs)),
    exitDate: isoDay(rep.exitMs),
    exactDates: rep.exactMs.map(isoDay),
    windowOpenAtStart: rep.openAtStart,
    windowOpenAtEnd: rep.openAtEnd,
    repeat,
    also: seg.also.map(toCycle),
  };
}

function toCycle(iv: Interval): SeasonCycle {
  return {
    body: iv.contact.body,
    nature: iv.contact.aspect.nature,
    natalPoint: iv.contact.point,
    aspect: iv.contact.aspect.id,
    entryDate: isoDay(iv.entryMs),
    exitDate: isoDay(iv.exitMs),
    exactDates: iv.exactMs.map(isoDay),
  };
}
