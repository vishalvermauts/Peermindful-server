import type { EphemerisAdapter } from "./adapter.js";
import { norm360, segment30, signedDiff } from "./angles.js";
import { fail, ok, type Result } from "./errors.js";
import { dashaAt, houseOf, nakshatraIndexOf, type NatalFactors } from "./natal.js";
import { buildProvenance, type Provenance } from "./provenance.js";
import type { AspectDef, ProfileSettings, VedicSettings, WesternSettings } from "./settings.js";
import { getThemeDefinition, type GuidanceKind, type LifeArea } from "./theme-catalogue.js";
import { formatInstantInZone, isValidIanaTz, localDayWindow } from "./time.js";
import type { BodyId, Instant } from "./types.js";
import { instantFromEpochMs } from "./types.js";

export interface DayWindowInput {
  /** User-local calendar date, YYYY-MM-DD (the viewer's day, not the birthplace day). */
  readonly date: string;
  /** Viewer's IANA timezone. */
  readonly ianaTz: string;
}

/** The only part of a day result that may travel past the ruleset boundary. */
export interface ThemeOut {
  readonly id: string;
  readonly strength: number;
  readonly life_area: LifeArea;
  readonly guidance_kind: GuidanceKind;
}

export interface ThemeContext {
  readonly profile: string;
  readonly ruleset_version: string;
  readonly window: { readonly start: string; readonly end: string; readonly tz: string };
  readonly themes: readonly ThemeOut[];
  /** Assigned by the caller's persistence layer; the engine never invents it. */
  readonly calculation_run_id: string | null;
  readonly provenance: Provenance;
}

/** Internal-only explanation (uses internal vocabulary). Never send to consumers or to the LLM. */
export interface TraceEntry {
  readonly themeId: string;
  readonly strength: number;
  readonly factor: string;
}

export interface DayResult {
  readonly context: ThemeContext;
  readonly internalTrace: readonly TraceEntry[];
  /** Rule groups skipped because inputs were unavailable (for example unknown birth time). */
  readonly skippedRules: readonly string[];
}

interface Candidate {
  readonly themeId: string;
  readonly strength: number;
  readonly factor: string;
}

const round2 = (x: number): number => Math.round(x * 100) / 100;
const clamp01 = (x: number): number => Math.min(1, Math.max(0, x));

function sampleTimes(start: Instant, end: Instant, n: number): { edges: Instant[]; mids: Instant[] } {
  const step = (end - start) / n;
  const edges = Array.from({ length: n + 1 }, (_, k) => instantFromEpochMs(Math.round(start + k * step)));
  const mids = Array.from({ length: n }, (_, k) => instantFromEpochMs(Math.round(start + (k + 0.5) * step)));
  return { edges, mids };
}

function lonOf(adapter: EphemerisAdapter, t: Instant, body: BodyId): number {
  const p = adapter.positions(t, [body])[0];
  if (p === undefined) throw new RangeError(`no position for ${body}`);
  return p.longitudeDeg;
}

/** Merge candidates per theme (max strength), order by strength then id, cap, round. */
function finalise(candidates: readonly Candidate[], maxThemes: number): { themes: ThemeOut[]; trace: TraceEntry[] } {
  const best = new Map<string, Candidate>();
  for (const c of candidates) {
    const cur = best.get(c.themeId);
    if (cur === undefined || c.strength > cur.strength) best.set(c.themeId, c);
  }
  const ranked = [...best.values()]
    .map((c) => ({ ...c, strength: round2(clamp01(c.strength)) }))
    .filter((c) => c.strength > 0)
    .sort((a, b) => b.strength - a.strength || (a.themeId < b.themeId ? -1 : 1))
    .slice(0, maxThemes);
  const themes = ranked.map((c) => {
    const def = getThemeDefinition(c.themeId);
    return { id: def.id, strength: c.strength, life_area: def.lifeArea, guidance_kind: def.defaultGuidanceKind };
  });
  return { themes, trace: ranked.map((c) => ({ themeId: c.themeId, strength: c.strength, factor: c.factor })) };
}

function minimise(f: (t: number) => number, lo: number, hi: number): { t: number; v: number } {
  let a = lo;
  let b = hi;
  for (let i = 0; i < 40; i++) {
    const m1 = a + (b - a) / 3;
    const m2 = b - (b - a) / 3;
    if (f(m1) <= f(m2)) b = m2;
    else a = m1;
  }
  const t = (a + b) / 2;
  return { t, v: f(t) };
}

function westernCandidates(
  adapter: EphemerisAdapter,
  s: WesternSettings,
  natal: NatalFactors,
  edges: readonly Instant[],
  mids: readonly Instant[],
  skipped: string[],
): Candidate[] {
  const out: Candidate[] = [];
  const weights = new Map(s.transitBodies.map((b) => [b.body, b.weight]));
  const transitLon = new Map<BodyId, number[]>();
  for (const tb of s.transitBodies) transitLon.set(tb.body, edges.map((t) => lonOf(adapter, t, tb.body)));

  for (const rule of s.aspectRules) {
    const weight = weights.get(rule.transit);
    const series = transitLon.get(rule.transit);
    if (weight === undefined || series === undefined) throw new RangeError(`rule uses unconfigured transit body ${rule.transit}`);
    for (const target of rule.targets) {
      let targetLon: number | null = null;
      if (target === "ascendant") {
        targetLon = natal.angles?.ascendantDeg ?? null;
        if (targetLon === null) skipped.push("aspect_to_ascendant:birth_time_not_exact");
      } else {
        const nb = natal.bodies.find((b) => b.body === target);
        if (nb === undefined) throw new RangeError(`natal target ${target} missing`);
        if (nb.usable) targetLon = nb.longitudeDeg;
        else skipped.push(`aspect_to_${target}:position_uncertain_without_exact_birth_time`);
      }
      if (targetLon === null) continue;
      const tl: number = targetLon;
      for (const asp of s.aspects.filter((a) => a.nature === rule.nature)) {
        const hit = bestAspectHit(adapter, rule.transit, series, edges, tl, asp);
        if (hit === null || hit.minOrb > asp.orbDeg) continue;
        const status = hit.minOrb <= s.exactToleranceDeg ? "exact" : hit.applying ? "applying" : "separating";
        out.push({
          themeId: rule.themeId,
          strength: weight * (1 - hit.minOrb / asp.orbDeg),
          factor: `transit ${rule.transit} ${asp.id} natal ${target}: min orb ${hit.minOrb.toFixed(3)} deg at ${new Date(hit.t).toISOString()} (${status}), orb limit ${asp.orbDeg}`,
        });
      }
    }
  }

  if (natal.angles === null) {
    skipped.push("moon_house_rules:birth_time_not_exact");
  } else {
    const cusps = natal.angles.cuspsDeg;
    const share = new Map<number, number>();
    for (const t of mids) {
      const h = houseOf(lonOf(adapter, t, "moon"), cusps);
      share.set(h, (share.get(h) ?? 0) + 1 / mids.length);
    }
    for (const rule of s.moonHouseRules) {
      const f = share.get(rule.house) ?? 0;
      if (f >= s.minDayFraction) {
        out.push({ themeId: rule.themeId, strength: rule.weight * f, factor: `transit moon in natal house ${rule.house} for ${(f * 100).toFixed(0)}% of the day` });
      }
    }
  }
  return out;
}

/** Closest approach of a transiting body to an exact aspect angle within the window. */
function bestAspectHit(
  adapter: EphemerisAdapter,
  body: BodyId,
  series: readonly number[],
  edges: readonly Instant[],
  targetLon: number,
  asp: AspectDef,
): { minOrb: number; t: number; applying: boolean } | null {
  const angles = asp.angleDeg === 0 || asp.angleDeg === 180 ? [asp.angleDeg] : [asp.angleDeg, 360 - asp.angleDeg];
  let best: { minOrb: number; t: number; applying: boolean } | null = null;
  for (const angle of angles) {
    const dev = (lon: number): number => Math.abs(signedDiff(lon - targetLon, angle));
    const devs = series.map(dev);
    const k = devs.indexOf(Math.min(...devs));
    const lo = edges[Math.max(0, k - 1)] as Instant;
    const hi = edges[Math.min(edges.length - 1, k + 1)] as Instant;
    const r = minimise((t) => dev(lonOf(adapter, instantFromEpochMs(t), body)), lo, hi);
    const probeMs = 60_000;
    const before = dev(lonOf(adapter, instantFromEpochMs(Math.max(lo, r.t - probeMs)), body));
    const after = dev(lonOf(adapter, instantFromEpochMs(Math.min(hi, r.t + probeMs)), body));
    const applying = r.t >= hi - probeMs ? before >= r.v : r.t <= lo + probeMs ? false : after > before;
    if (best === null || r.v < best.minOrb) best = { minOrb: r.v, t: r.t, applying };
  }
  return best;
}

function vedicCandidates(
  adapter: EphemerisAdapter,
  s: VedicSettings,
  natal: NatalFactors,
  mids: readonly Instant[],
  windowMid: Instant,
  skipped: string[],
): Candidate[] {
  const out: Candidate[] = [];
  const v = natal.vedic;
  if (v === null) throw new RangeError("vedic profile needs vedic natal factors");
  const natalMoon = natal.bodies.find((b) => b.body === "moon");
  if (natalMoon === undefined) throw new RangeError("natal moon missing");

  const moonTrack = mids.map((t) => norm360(lonOf(adapter, t, "moon") - adapter.ayanamsa(t, s.ayanamsa)));

  if (v.moonNakshatra === null) {
    skipped.push("tara_rules:natal_moon_nakshatra_unknown_without_exact_birth_time");
  } else {
    const natalIdx = v.moonNakshatra.index;
    const share = new Map<number, number>();
    for (const lon of moonTrack) {
      const count = (((nakshatraIndexOf(lon) - natalIdx) % 27) + 27) % 27 % 9;
      share.set(count, (share.get(count) ?? 0) + 1 / moonTrack.length);
    }
    for (const [count, f] of share) {
      const themeId = s.tara.themeByCount[count];
      if (themeId === undefined) throw new RangeError(`no tara theme for count ${count}`);
      if (f >= s.minDayFraction) out.push({ themeId, strength: s.tara.weight * f, factor: `transit moon nakshatra count ${count + 1} (mod 9) from natal moon nakshatra for ${(f * 100).toFixed(0)}% of the day` });
    }
  }

  if (natalMoon.signIndex === null) {
    skipped.push("chandra_rules:natal_moon_sign_unknown_without_exact_birth_time");
  } else {
    const natalSign = natalMoon.signIndex;
    const share = new Map<number, number>();
    for (const lon of moonTrack) {
      const count = (((segment30(lon) - natalSign) % 12) + 12) % 12 + 1;
      share.set(count, (share.get(count) ?? 0) + 1 / moonTrack.length);
    }
    for (const [count, f] of share) {
      if (f < s.minDayFraction) continue;
      const fav = s.chandra.favourableCounts.includes(count);
      const unfav = s.chandra.unfavourableCounts.includes(count);
      if (!fav && !unfav) continue;
      out.push({
        themeId: fav ? s.chandra.favourableThemeId : s.chandra.unfavourableThemeId,
        strength: s.chandra.weight * f,
        factor: `transit moon in sign ${count} counted from natal moon sign for ${(f * 100).toFixed(0)}% of the day (${fav ? "favourable" : "unfavourable"} set)`,
      });
    }
  }

  if (v.dashaTimeline === null) {
    skipped.push("dasha_rules:birth_time_not_exact");
  } else {
    const cur = dashaAt(s, v.dashaTimeline, windowMid);
    if (cur === null) {
      skipped.push("dasha_rules:instant_outside_timeline");
    } else {
      out.push({ themeId: s.dasha.lordThemes[cur.major.lord], strength: s.dasha.mahaWeight, factor: `major period ${cur.major.lord} (${cur.major.startUtc} to ${cur.major.endUtc})` });
      out.push({ themeId: s.dasha.lordThemes[cur.sub.lord], strength: s.dasha.antarWeight, factor: `sub-period ${cur.sub.lord} within major ${cur.major.lord}` });
    }
  }
  return out;
}

export function computeDayThemes(
  adapter: EphemerisAdapter,
  settings: ProfileSettings,
  natal: NatalFactors,
  day: DayWindowInput,
  calculationRunId: string | null = null,
): Result<DayResult> {
  if (!isValidIanaTz(day.ianaTz)) return fail("INVALID_INPUT", `Unknown IANA timezone: ${day.ianaTz}`);
  if (natal.profileId !== settings.profileId) return fail("INVALID_INPUT", "Natal factors belong to a different profile");
  const w = localDayWindow(day.date, day.ianaTz);
  if (!w.ok) return w;
  const { start, end } = w.value;
  if (end <= natal.referenceInstant - 86_400_000) return fail("INVALID_INPUT", "Window is before the birth date");
  const { edges, mids } = sampleTimes(start, end, settings.daySamples);
  const skipped: string[] = [];
  const windowMid = instantFromEpochMs(Math.round((start + end) / 2));
  const candidates =
    settings.profileId === "western_tropical_v0"
      ? westernCandidates(adapter, settings, natal, edges, mids, skipped)
      : settings.profileId === "vedic_sidereal_v0"
        ? vedicCandidates(adapter, settings, natal, mids, windowMid, skipped)
        : [
            ...westernCandidates(adapter, settings.western, natal, edges, mids, skipped),
            ...(natal.vedic !== null ? vedicCandidates(adapter, settings.vedic, natal, mids, windowMid, skipped) : []),
          ];
  const { themes, trace } = finalise(candidates, settings.maxThemes);
  return ok({
    context: {
      profile: settings.profileId,
      ruleset_version: settings.rulesetVersion,
      window: { start: formatInstantInZone(start, day.ianaTz), end: formatInstantInZone(end, day.ianaTz), tz: day.ianaTz },
      themes,
      calculation_run_id: calculationRunId,
      provenance: buildProvenance(adapter, settings, start),
    },
    internalTrace: trace,
    skippedRules: [...new Set(skipped)],
  });
}
