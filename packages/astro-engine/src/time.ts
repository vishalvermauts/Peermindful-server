import { fail, ok, type Result } from "./errors.js";
import { instantFromEpochMs, type Instant, type WallClock } from "./types.js";

/**
 * Wall-clock -> Instant conversion using the runtime's IANA tz database through Intl.
 *
 * Why Intl and not a dependency: Node 24 ships ICU with the full IANA database (historical rules
 * included, `process.versions.tz` reports its version), Temporal is not yet available unflagged
 * in Node 24, and a polyfill would add a large runtime dependency for one conversion.
 * The tz database version is returned so results can be reproduced (standards section 2).
 */

const LOCAL_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const formatterCache = new Map<string, Intl.DateTimeFormat>();

export interface LocalFields {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
}

export type AmbiguityChoice = "earlier" | "later";

export interface ResolvedWallClock {
  readonly instant: Instant;
  /** Offset from UTC in seconds applied at this instant (local = UTC + offset). */
  readonly utcOffsetSeconds: number;
  readonly tzdbVersion: string;
  /** True when the caller supplied an explicit choice for a repeated (fold) local time. */
  readonly ambiguityResolvedByCaller: boolean;
}

export function tzdbVersion(): string {
  return process.versions.tz ?? "unknown";
}

export function isValidIanaTz(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return tz.length > 0;
  } catch {
    return false;
  }
}

function formatter(tz: string): Intl.DateTimeFormat {
  let f = formatterCache.get(tz);
  if (f === undefined) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    });
    formatterCache.set(tz, f);
  }
  return f;
}

/** UTC offset in seconds in force at an instant (exact to the second, including LMT-era offsets). */
export function utcOffsetSecondsAt(instant: Instant, tz: string): number {
  const whole = Math.floor(instant / 1000) * 1000;
  const parts = formatter(tz).formatToParts(new Date(whole));
  const get = (type: string): number => {
    const p = parts.find((x) => x.type === type);
    if (p === undefined) throw new Error(`Intl did not return ${type}`);
    return Number(p.value);
  };
  const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
  return Math.round((asUtc - whole) / 1000);
}

export function parseLocalDateTime(s: string): LocalFields | null {
  const m = LOCAL_RE.exec(s);
  if (m === null) return null;
  const [year, month, day, hour, minute, second] = [m[1], m[2], m[3], m[4], m[5], m[6] ?? "0"].map(Number) as [
    number, number, number, number, number, number,
  ];
  if (!isRealCivilDateTime({ year, month, day, hour, minute, second })) return null;
  return { year, month, day, hour, minute, second };
}

export function parseLocalDate(s: string): { year: number; month: number; day: number } | null {
  const m = DATE_RE.exec(s);
  if (m === null) return null;
  const [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])] as [number, number, number];
  return isRealCivilDateTime({ year, month, day, hour: 0, minute: 0, second: 0 }) ? { year, month, day } : null;
}

function isRealCivilDateTime(f: LocalFields): boolean {
  if (f.month < 1 || f.month > 12 || f.day < 1 || f.hour > 23 || f.minute > 59 || f.second > 59) return false;
  const d = new Date(Date.UTC(f.year, f.month - 1, f.day));
  d.setUTCFullYear(f.year); // Date.UTC maps years 0-99 to 1900+; keep the literal year
  return d.getUTCMonth() === f.month - 1 && d.getUTCDate() === f.day;
}

function fieldsToPseudoUtcMs(f: LocalFields): number {
  const d = new Date(Date.UTC(2000, f.month - 1, f.day, f.hour, f.minute, f.second));
  d.setUTCFullYear(f.year);
  return d.getTime();
}

/** All instants whose local reading in `tz` equals the given fields (0 = gap, 1 = normal, 2 = fold). */
function candidateInstants(fields: LocalFields, tz: string): Instant[] {
  const pseudo = fieldsToPseudoUtcMs(fields);
  const day = 86_400_000;
  const offsets = new Set<number>();
  for (const probe of [pseudo - day, pseudo, pseudo + day]) {
    offsets.add(utcOffsetSecondsAt(instantFromEpochMs(probe), tz));
  }
  const found: Instant[] = [];
  for (const off of offsets) {
    const t = instantFromEpochMs(pseudo - off * 1000);
    if (utcOffsetSecondsAt(t, tz) === off) found.push(t);
  }
  return found.sort((a, b) => a - b);
}

/**
 * Convert wall-clock to an instant. Never guesses:
 * - nonexistent local time (DST gap) -> NONEXISTENT_LOCAL_TIME
 * - repeated local time (DST fold) -> AMBIGUOUS_LOCAL_TIME with both candidates, unless the caller
 *   passes an explicit `choice` obtained from the user.
 */
export function wallClockToInstant(wc: WallClock, choice?: AmbiguityChoice): Result<ResolvedWallClock> {
  if (!isValidIanaTz(wc.ianaTz)) return fail("INVALID_INPUT", `Unknown IANA timezone: ${wc.ianaTz}`);
  const fields = parseLocalDateTime(wc.localDateTime);
  if (fields === null) return fail("INVALID_INPUT", `Invalid localDateTime: ${wc.localDateTime}`);

  const candidates = candidateInstants(fields, wc.ianaTz);
  const version = tzdbVersion();
  if (candidates.length === 0) {
    return fail("NONEXISTENT_LOCAL_TIME", "This local time does not exist (clock moved forward); ask the user to correct it.", {
      localDateTime: wc.localDateTime,
      ianaTz: wc.ianaTz,
    });
  }
  const first = candidates[0] as Instant;
  if (candidates.length === 1) {
    return ok({ instant: first, utcOffsetSeconds: utcOffsetSecondsAt(first, wc.ianaTz), tzdbVersion: version, ambiguityResolvedByCaller: false });
  }
  const second = candidates[candidates.length - 1] as Instant;
  if (choice === undefined) {
    return fail("AMBIGUOUS_LOCAL_TIME", "This local time occurs twice (clock moved back); ask the user which one.", {
      localDateTime: wc.localDateTime,
      ianaTz: wc.ianaTz,
      earlier: new Date(first).toISOString(),
      later: new Date(second).toISOString(),
    });
  }
  const chosen = choice === "earlier" ? first : second;
  return ok({ instant: chosen, utcOffsetSeconds: utcOffsetSecondsAt(chosen, wc.ianaTz), tzdbVersion: version, ambiguityResolvedByCaller: true });
}

/** Local calendar date (YYYY-MM-DD) of an instant in a zone. */
export function localDateOf(instant: Instant, tz: string): string {
  const off = utcOffsetSecondsAt(instant, tz);
  const d = new Date(instant + off * 1000);
  const y = String(d.getUTCFullYear()).padStart(4, "0");
  return `${y}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
}

export function addDaysToDate(date: string, days: number): string {
  const p = parseLocalDate(date);
  if (p === null) throw new RangeError(`Invalid date ${date}`);
  const d = new Date(Date.UTC(2000, p.month - 1, p.day));
  d.setUTCFullYear(p.year);
  d.setUTCDate(d.getUTCDate() + days);
  return `${String(d.getUTCFullYear()).padStart(4, "0")}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
}

/**
 * First instant of a local calendar day. Normally 00:00; if midnight does not exist (some zones
 * skip it on DST change) the day starts at the transition instant, found by bisection.
 */
export function startOfLocalDay(date: string, tz: string): Result<Instant> {
  if (!isValidIanaTz(tz)) return fail("INVALID_INPUT", `Unknown IANA timezone: ${tz}`);
  if (parseLocalDate(date) === null) return fail("INVALID_INPUT", `Invalid date: ${date}`);
  const midnight = `${date}T00:00`;
  // A repeated midnight means the day starts at its first occurrence.
  const r = wallClockToInstant({ localDateTime: midnight, ianaTz: tz }, "earlier");
  if (r.ok) return ok(r.value.instant);
  if (r.error.code !== "NONEXISTENT_LOCAL_TIME") return r;
  const pseudo = fieldsToPseudoUtcMs(parseLocalDateTime(midnight) as LocalFields);
  let lo = pseudo - 2 * 86_400_000;
  let hi = pseudo + 2 * 86_400_000;
  const offLo = utcOffsetSecondsAt(instantFromEpochMs(lo), tz);
  while (hi - lo > 1000) {
    const mid = Math.floor((lo + hi) / 2000) * 1000;
    if (utcOffsetSecondsAt(instantFromEpochMs(mid), tz) === offLo) lo = mid;
    else hi = mid;
  }
  return ok(instantFromEpochMs(hi));
}

/** [start, end) of a user-local calendar day; length is 23/24/25 h (or other) as the zone dictates. */
export function localDayWindow(date: string, tz: string): Result<{ start: Instant; end: Instant }> {
  const s = startOfLocalDay(date, tz);
  if (!s.ok) return s;
  const e = startOfLocalDay(addDaysToDate(date, 1), tz);
  if (!e.ok) return e;
  return ok({ start: s.value, end: e.value });
}

/** ISO-8601 local time with numeric offset, e.g. 2026-12-20T00:00:00+11:00. */
export function formatInstantInZone(instant: Instant, tz: string): string {
  const off = utcOffsetSecondsAt(instant, tz);
  const local = new Date(instant + off * 1000).toISOString().slice(0, 19);
  const sign = off < 0 ? "-" : "+";
  const abs = Math.abs(off);
  const hh = String(Math.floor(abs / 3600)).padStart(2, "0");
  const mm = String(Math.floor((abs % 3600) / 60)).padStart(2, "0");
  const ss = abs % 60;
  return `${local}${sign}${hh}:${mm}${ss === 0 ? "" : `:${String(ss).padStart(2, "0")}`}`;
}
