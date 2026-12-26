import { describe, expect, it } from "vitest";
import { signedDiff, norm360 } from "../src/angles.js";
import { computeNatal, type NatalFactors } from "../src/natal.js";
import { computeSeasons, contactTier, SEASON_ALSO_MAX, SEASON_NODE_RETURN_ORB_DEG, SEASON_CYCLE_GAP_DAYS, SEASON_MIN_DAYS, SEASON_ORB_DEG, SEASON_MAX_MONTHS, type Season, type SlowBody, SLOW_BODIES } from "../src/seasons.js";
import { PROFILES } from "../src/settings.js";
import { instantFromEpochMs, type BodyId } from "../src/types.js";
import { A45_PEOPLE } from "./a45-people.js";
import { adapter } from "./helpers.js";

const settings = PROFILES.western_tropical_v0;
const FROM = "2026-12-19";
const MONTHS = 12;

function natalOf(index: number): { name: string; natal: NatalFactors } {
  const person = A45_PEOPLE[index];
  if (person === undefined) throw new RangeError("no person");
  const r = computeNatal(adapter, settings, person.birth);
  if (!r.ok) throw new Error(`${person.name}: ${r.error.code}`);
  return { name: person.name, natal: r.value };
}

function timelineOf(index: number): { name: string; seasons: readonly Season[]; toDate: string } {
  const { name, natal } = natalOf(index);
  const r = computeSeasons(adapter, settings, natal, FROM, MONTHS);
  if (!r.ok) throw new Error(`${name}: ${r.error.code}`);
  return { name, seasons: r.value.seasons, toDate: r.value.toDate };
}

const dayMs = 86_400_000;
const msOf = (iso: string): number => Date.parse(`${iso}T00:00:00Z`);
const boundaries = (seasons: readonly Season[]): string[] => seasons.slice(1).map((s) => s.startDate);

describe("seasons: shape", () => {
  it("cover the 12-month horizon with no gaps or overlaps, keeping each season's true start and end", () => {
    for (let i = 0; i < A45_PEOPLE.length; i += 1) {
      const { name, seasons, toDate } = timelineOf(i);
      const first = seasons[0] as Season;
      const last = seasons[seasons.length - 1] as Season;
      expect(first.startDate <= FROM && FROM <= first.endDate, name).toBe(true);
      expect(last.startDate < toDate && last.endDate >= new Date(msOf(toDate) - dayMs).toISOString().slice(0, 10), name).toBe(true);
      for (let k = 1; k < seasons.length; k += 1) {
        const prev = seasons[k - 1] as Season;
        const cur = seasons[k] as Season;
        expect(cur.startDate, `${name} season ${k}`).toBe(new Date(msOf(prev.endDate) + dayMs).toISOString().slice(0, 10));
      }
      for (const s of seasons) expect(s.days, name).toBe((msOf(s.endDate) - msOf(s.startDate)) / dayMs + 1);
    }
  });

  it("every season is at least 14 days long", () => {
    expect(SEASON_MIN_DAYS).toBe(14);
    for (let i = 0; i < A45_PEOPLE.length; i += 1) {
      const { name, seasons } = timelineOf(i);
      for (const s of seasons) expect(s.days, `${name} ${s.startDate}`).toBeGreaterThanOrEqual(14);
    }
  });

  it("has at most about fourteen seasons a year for each person (includes both waxing and waning squares/trines)", () => {
    for (let i = 0; i < A45_PEOPLE.length; i += 1) {
      const { name, seasons } = timelineOf(i);
      expect(seasons.length, name).toBeLessThanOrEqual(14);
    }
  });

  it("detects waning square (270 deg) and waning trine (240 deg) slow-body contacts", () => {
    // Regression: buildContacts previously checked only +90/+120 and missed -90 (270) and -120 (240).
    let foundWaning = false;
    for (let i = 0; i < A45_PEOPLE.length; i += 1) {
      const { name, natal } = natalOf(i);
      const { seasons } = timelineOf(i);
      for (const s of seasons.filter((x) => x.kind === "contact" && (x.aspect === "square" || x.aspect === "trine"))) {
        const nb = natal.bodies.find((b) => b.body === s.natalPoint);
        const natalLon = nb?.longitudeDeg;
        const pos = adapter.positions(instantFromEpochMs(msOf(s.exactDate as string)), [s.body as BodyId])[0];
        if (natalLon === undefined || pos === undefined) continue;
        const delta = norm360(pos.longitudeDeg - natalLon);
        if (delta > 200) foundWaning = true;
        expect(name).toBeTruthy();
      }
    }
    expect(foundWaning).toBe(true);
  });

  it("quiet stretches are Steady seasons with no contact fields", () => {
    for (let i = 0; i < A45_PEOPLE.length; i += 1) {
      for (const s of timelineOf(i).seasons) {
        if (s.kind === "quiet") {
          expect(s.body).toBeNull();
          expect(s.natalPoint).toBeNull();
          expect(s.entryDate).toBeNull();
        } else {
          expect(s.body).not.toBeNull();
          expect(s.natalPoint).not.toBeNull();
          expect(s.entryDate !== null && s.exactDate !== null && s.exitDate !== null).toBe(true);
        }
      }
    }
  });

  it("entry, exact and exit dates are ordered and the exact date is within the orb", () => {
    for (let i = 0; i < A45_PEOPLE.length; i += 1) {
      const { name, seasons } = timelineOf(i);
      for (const s of seasons.filter((x) => x.kind === "contact")) {
        const { entryDate, exactDate, exitDate, body, natalPoint } = s;
        if (entryDate === null || exactDate === null || exitDate === null || body === null || natalPoint === null) throw new Error("contact fields");
        expect(entryDate <= exactDate && exactDate <= exitDate, `${name} ${body} ${natalPoint}`).toBe(true);
        // A cycle has one exact day per pass, in order, all within the cycle. The season's peak is one of them, and it
        // falls inside the season whenever any of them does.
        expect(s.exactDates).toContain(exactDate);
        expect([...s.exactDates].sort(), `${name} exact days in order`).toEqual(s.exactDates);
        for (const e of s.exactDates) expect(entryDate <= e && e <= exitDate, `${name} exact ${e} in its cycle`).toBe(true);
        if (s.exactDates.some((e) => e >= s.startDate && e <= s.endDate)) {
          expect(exactDate >= s.startDate && exactDate <= s.endDate, `${name} peak inside its season`).toBe(true);
        }
        // The deviation on the exact date must be inside the orb of the body.
        const dev = contactDevAt(name, i, body, natalPoint, s.aspect ?? "conjunction", exactDate);
        expect(Math.abs(dev), `${name} ${body} ${natalPoint} ${s.aspect}`).toBeLessThanOrEqual(SEASON_ORB_DEG[body] + 1e-9);
      }
    }
  });

  it("the exact date is the closest approach: no neighbouring day is closer", () => {
    for (let i = 0; i < A45_PEOPLE.length; i += 1) {
      const { name, seasons } = timelineOf(i);
      for (const s of seasons.filter((x) => x.kind === "contact")) {
        const body = s.body as SlowBody;
        const exact = s.exactDate as string;
        const at = Math.abs(contactDevAt(name, i, body, s.natalPoint as string, s.aspect ?? "conjunction", exact));
        // Samples are at 00:00 UTC, so the true minimum can sit up to a day away: allow one day of the body's motion.
        const speed = Math.abs(signedDiff(movingLon(natalOf(i).natal, body, msOf(exact) + dayMs), movingLon(natalOf(i).natal, body, msOf(exact))));
        for (const offset of [-1, 1]) {
          const near = new Date(msOf(exact) + offset * dayMs).toISOString().slice(0, 10);
          const d = Math.abs(contactDevAt(name, i, body, s.natalPoint as string, s.aspect ?? "conjunction", near));
          expect(at, `${name} ${body} exact ${exact}`).toBeLessThanOrEqual(d + speed + 1e-9);
        }
      }
    }
  });
});

describe("seasons: cycles and other cycles in play (KI-068)", () => {
  it("a contact's passes within the cycle gap are one cycle, each exact day within the orb", () => {
    for (let i = 0; i < A45_PEOPLE.length; i += 1) {
      const { name, seasons } = timelineOf(i);
      for (const s of seasons.filter((x) => x.kind === "contact")) {
        for (const cycle of [s, ...s.also]) {
          const exacts = cycle.exactDates;
          expect(exacts.length, `${name} at least one pass`).toBeGreaterThan(0);
          for (let k = 1; k < exacts.length; k += 1) {
            const gap = (msOf(exacts[k] as string) - msOf(exacts[k - 1] as string)) / dayMs;
            // Passes of one loop: closer than a full cycle gap plus the passes themselves.
            expect(gap, `${name} ${cycle.body} passes`).toBeLessThan(SEASON_CYCLE_GAP_DAYS + 400);
          }
          for (const e of exacts) {
            const dev = contactDevAt(name, i, cycle.body as SlowBody, cycle.natalPoint as string, cycle.aspect ?? "conjunction", e);
            expect(Math.abs(dev), `${name} ${cycle.body} ${cycle.natalPoint} exact ${e}`).toBeLessThanOrEqual(SEASON_ORB_DEG[cycle.body as SlowBody] + 1e-9);
          }
        }
      }
    }
  });

  it("other cycles in play overlap the season, are distinct and are capped; quiet seasons have none", () => {
    let seen = 0;
    for (let i = 0; i < A45_PEOPLE.length; i += 1) {
      const { name, seasons } = timelineOf(i);
      for (const s of seasons) {
        if (s.kind === "quiet") {
          expect(s.also, name).toEqual([]);
          continue;
        }
        expect(s.also.length).toBeLessThanOrEqual(SEASON_ALSO_MAX);
        const ids = s.also.map((c) => `${c.body}:${c.natalPoint}`);
        expect(new Set(ids).size, name).toBe(ids.length);
        expect(ids, name).not.toContain(`${s.body}:${s.natalPoint}`);
        for (const c of s.also) {
          seen += 1;
          expect(c.entryDate <= s.endDate && c.exitDate >= s.startDate, `${name} ${c.body} ${c.natalPoint} overlaps`).toBe(true);
          expect(c.exitDate >= c.entryDate).toBe(true);
          // In play on at least SEASON_MIN_DAYS days of the season, so the overlap is at least that long.
          const overlap = (Math.min(msOf(c.exitDate), msOf(s.endDate)) - Math.max(msOf(c.entryDate), msOf(s.startDate))) / dayMs + 1;
          expect(overlap, `${name} ${c.body} ${c.natalPoint}`).toBeGreaterThanOrEqual(SEASON_MIN_DAYS);
        }
      }
    }
    expect(seen, "the personas have some overlapping cycles").toBeGreaterThan(0);
  });
});

describe("seasons: the date asked from (KI-054, KI-055)", () => {
  // Synthetic persona from the A58 evaluation: the app announced "until 2027-01-07" and switched on 2026-12-26.
  const birth = { date: "1988-07-02", ianaTz: "Asia/Kolkata", timePrecision: "exact", localTime: "14:30", location: { latitudeDeg: 19.076, longitudeDeg: 72.8777 } } as const;
  const day = (i: number): string => new Date(msOf("2026-12-22") + i * dayMs).toISOString().slice(0, 10);

  it("the current season keeps its start, end and label as the days pass", () => {
    const r = computeNatal(adapter, PROFILES.hybrid_western_vedic_v0, birth);
    if (!r.ok) throw new Error(r.error.code);
    const from = (date: string): readonly Season[] => {
      const t = computeSeasons(adapter, PROFILES.hybrid_western_vedic_v0, r.value, date, MONTHS);
      if (!t.ok) throw new Error(t.error.code);
      return t.value.seasons;
    };
    const known = new Map<string, Season>();
    // Every fourth day for half a year, plus the two days either side of each boundary seen on the way.
    const days = new Set<number>(Array.from({ length: 46 }, (_, i) => i * 4));
    for (const s of from(day(0))) {
      const at = (msOf(s.startDate) - msOf(day(0))) / dayMs;
      for (const d of [at - 1, at]) if (d >= 0 && d < 180) days.add(d);
    }
    for (const i of [...days].sort((a, b) => a - b)) {
      const today = day(i);
      for (const s of from(today)) {
        const before = known.get(s.startDate);
        if (before === undefined) known.set(s.startDate, s);
        else expect(s, `asked on ${today}`).toEqual(before);
      }
    }
    // No two seasons seen from different days overlap.
    const all = [...known.values()].sort((a, b) => a.startDate.localeCompare(b.startDate));
    for (let k = 1; k < all.length; k += 1) expect((all[k] as Season).startDate > (all[k - 1] as Season).endDate).toBe(true);
  });
});

describe("seasons: repeat count (KI-064)", () => {
  it("counts only earlier seasons with the same label and natal point", () => {
    for (let i = 0; i < A45_PEOPLE.length; i += 1) {
      const { name, seasons } = timelineOf(i);
      const kind = (s: Season): string => `${s.body}:${s.nature}:${s.natalPoint}`;
      seasons.forEach((s, k) => {
        const inList = seasons.slice(0, k).filter((p) => kind(p) === kind(s) && msOf(s.startDate) - msOf(p.startDate) <= 365 * dayMs).length;
        // Seasons before the returned list may add to the count, never take from it.
        expect(s.repeat, `${name} ${s.startDate}`).toBeGreaterThanOrEqual(inList);
        if (s.kind === "contact" && msOf(s.startDate) - msOf(seasons[0]?.startDate ?? FROM) > 365 * dayMs) expect(s.repeat, `${name} ${s.startDate}`).toBe(inList);
      });
    }
  });
});

describe("seasons: sensitivity to the birth time (KI-056)", () => {
  it("a birth time 15 minutes off never brings in the angles and changes few days", () => {
    for (const [date, lat, lon, tz] of [["1988-07-02", 19.076, 72.8777, "Asia/Kolkata"], ["1975-11-20", 51.5074, -0.1278, "Europe/London"]] as const) {
      const labels = (localTime: string): Map<number, string> => {
        const n = computeNatal(adapter, settings, { date, ianaTz: tz, timePrecision: "exact", localTime, location: { latitudeDeg: lat, longitudeDeg: lon } });
        if (!n.ok) throw new Error(n.error.code);
        const t = computeSeasons(adapter, settings, n.value, FROM, MONTHS);
        if (!t.ok) throw new Error(t.error.code);
        const out = new Map<number, string>();
        for (const s of t.value.seasons) {
          expect(["ascendant", "midheaven"]).not.toContain(s.natalPoint);
          for (let d = Math.max(msOf(s.startDate), msOf(FROM)); d <= Math.min(msOf(s.endDate), msOf(FROM) + 364 * dayMs); d += dayMs) out.set(d, `${s.body}:${s.nature}`);
        }
        return out;
      };
      const ref = labels("14:30");
      for (const time of ["14:15", "14:45"]) {
        const other = labels(time);
        const changed = [...ref].filter(([d, v]) => other.get(d) !== v).length;
        expect(changed, `${tz} ${time}`).toBeLessThanOrEqual(30);
      }
    }
  });
});

const TIME_SENSITIVE = ["moon", "ascendant", "descendant", "midheaven", "ic", "vertex"];
const EXACT_CHARTS = [
  ["1988-07-02", "14:30", 19.076, 72.8777, "Asia/Kolkata"],
  ["1975-11-20", "08:05", 51.5074, -0.1278, "Europe/London"],
  ["1992-03-14", "22:40", -33.8688, 151.2093, "Australia/Sydney"],
  ["1969-09-03", "06:15", 40.7128, -74.006, "America/New_York"],
  ["2001-12-25", "11:50", 35.6762, 139.6503, "Asia/Tokyo"],
] as const;

describe("seasons: points that need the minute of birth (KI-068)", () => {
  it("the angles, the vertex and the progressed Moon never decide a season, and appear among other cycles", () => {
    const sensitive = new Set(["ascendant", "descendant", "midheaven", "ic", "vertex"]);
    let inAlso = 0;
    for (const [date, localTime, lat, lon, tz] of EXACT_CHARTS) {
      const n = computeNatal(adapter, settings, { date, ianaTz: tz, timePrecision: "exact", localTime, location: { latitudeDeg: lat, longitudeDeg: lon } });
      if (!n.ok) throw new Error(n.error.code);
      const t = computeSeasons(adapter, settings, n.value, FROM, MONTHS);
      if (!t.ok) throw new Error(t.error.code);
      for (const s of t.value.seasons) {
        expect(sensitive.has(s.natalPoint ?? ""), `${tz} ${s.startDate}`).toBe(false);
        expect(s.body, `${tz} ${s.startDate}`).not.toBe("progressed_moon");
        inAlso += s.also.filter((c) => sensitive.has(c.natalPoint) || c.body === "progressed_moon").length;
      }
    }
    expect(inAlso, "some charts show an angle, vertex or progressed-Moon cycle").toBeGreaterThan(0);
  });

  it("the nodal return is a long background cycle: wide window around its exact day, never the season itself", () => {
    // A birth 18.6 years before mid-2026 puts the nodal return inside the horizon (date only: the node needs no birth time).
    const n = computeNatal(adapter, settings, { date: "2007-12-20", ianaTz: "Europe/London", timePrecision: "unknown" });
    if (!n.ok) throw new Error(n.error.code);
    const t = computeSeasons(adapter, settings, n.value, "2026-06-01", MONTHS);
    if (!t.ok) throw new Error(t.error.code);
    for (const s of t.value.seasons) expect(`${s.body}:${s.natalPoint}`).not.toBe("node:node");
    const ret = t.value.seasons.flatMap((s) => s.also).find((c) => c.body === "node" && c.natalPoint === "node" && c.aspect === "conjunction");
    expect(ret, "nodal return listed among other cycles").toBeDefined();
    if (ret === undefined) return;
    const exact = ret.exactDates[0] as string;
    // About nine months on each side of the exact day (the mean node moves about 0.053 degrees a day).
    for (const [from, to] of [[ret.entryDate, exact], [exact, ret.exitDate]] as const) {
      const days = (msOf(to) - msOf(from)) / dayMs;
      expect(days).toBeGreaterThan(SEASON_NODE_RETURN_ORB_DEG / 0.06);
      expect(days).toBeLessThan(SEASON_NODE_RETURN_ORB_DEG / 0.045);
    }
  });

  it("ranks life-stage cycles first: slow points to the Sun, the Moon, the angles or their own place, then the rest, then Jupiter", () => {
    expect(contactTier("saturn", "saturn")).toBe(0);
    expect(contactTier("uranus", "sun")).toBe(0);
    expect(contactTier("node", "node")).toBe(0);
    expect(contactTier("chiron", "ic")).toBe(0);
    expect(contactTier("progressed_moon", "ic")).toBe(0);
    expect(contactTier("saturn", "mars")).toBe(1);
    expect(contactTier("jupiter", "jupiter")).toBe(1);
    expect(contactTier("jupiter", "vertex")).toBe(1);
    expect(contactTier("jupiter", "mars")).toBe(2);
  });
});

describe("seasons: between people", () => {
  it("the five people do not share season boundaries (pairwise shared start dates <= 2 in 12 months)", () => {
    const all = A45_PEOPLE.map((_, i) => new Set(boundaries(timelineOf(i).seasons)));
    for (let a = 0; a < all.length; a += 1) {
      for (let b = a + 1; b < all.length; b += 1) {
        const sa = all[a] as Set<string>;
        const sb = all[b] as Set<string>;
        const shared = [...sa].filter((d) => sb.has(d)).length;
        expect(shared, `pair ${a}-${b}`).toBeLessThanOrEqual(2);
      }
    }
  });

  it("the same birth data always gives the same timeline", () => {
    const first = timelineOf(2).seasons;
    expect(timelineOf(2).seasons).toEqual(first);
  });
});

describe("seasons: birth time unknown", () => {
  it("works and never uses the Moon, the ascendant or the midheaven", () => {
    for (const i of [0, 1, 3]) {
      const { name, natal } = natalOf(i);
      expect(natal.timePrecision, name).toBe("unknown");
      const r = computeSeasons(adapter, settings, natal, FROM, MONTHS);
      if (!r.ok) throw new Error(r.error.code);
      expect(r.value.seasons.length, name).toBeGreaterThan(0);
      for (const s of r.value.seasons) {
        expect(["moon", "ascendant", "midheaven"], name).not.toContain(s.natalPoint);
        for (const c of s.also) {
          expect(TIME_SENSITIVE, `${name} other cycle`).not.toContain(c.natalPoint);
          expect(c.body, name).not.toBe("progressed_moon");
        }
      }
    }
  });
});

describe("seasons: input validation", () => {
  it("rejects horizons outside 1 to 12 months and malformed dates", () => {
    const { natal } = natalOf(0);
    expect(computeSeasons(adapter, settings, natal, FROM, 0).ok).toBe(false);
    expect(computeSeasons(adapter, settings, natal, FROM, SEASON_MAX_MONTHS + 1).ok).toBe(false);
    expect(computeSeasons(adapter, settings, natal, "2026-02-30", 3).ok).toBe(false);
    expect(computeSeasons(adapter, settings, natal, "19/12/2026", 3).ok).toBe(false);
  });
});

describe("seasons: runtime", () => {
  it("computes a 12-month timeline in under 200 ms per person (median of five people)", () => {
    const times: number[] = [];
    for (let rep = 0; rep < 2; rep += 1) {
      for (let i = 0; i < A45_PEOPLE.length; i += 1) {
        const { natal } = natalOf(i);
        const t0 = performance.now();
        const r = computeSeasons(adapter, settings, natal, FROM, MONTHS);
        times.push(performance.now() - t0);
        expect(r.ok).toBe(true);
      }
    }
    times.sort((a, b) => a - b);
    const median = times[Math.floor(times.length / 2)] as number;
    expect(median).toBeLessThan(200);
  });
});

/** Longitude of a season's moving point on a given instant, computed independently of the engine. */
function movingLon(natal: NatalFactors, body: SlowBody, ms: number): number {
  if (!SLOW_BODIES.includes(body)) throw new Error(`not a moving point: ${body}`);
  if (body === "progressed_moon") {
    const birth = natal.referenceInstant as number;
    const p = adapter.positions(instantFromEpochMs(birth + (ms - birth) / 365.2422), ["moon"])[0];
    if (p === undefined) throw new Error("no progressed moon");
    return p.longitudeDeg;
  }
  const id: BodyId = body === "node" ? "mean_node" : body;
  const p = adapter.positions(instantFromEpochMs(ms), [id])[0];
  if (p === undefined) throw new Error(`no position for ${body}`);
  return p.longitudeDeg;
}

/** Longitude of a season natal point, computed independently of the engine. */
function natalPointLon(natal: NatalFactors, point: string): number | undefined {
  const a = natal.angles;
  switch (point) {
    case "node":
      return adapter.positions(natal.referenceInstant, ["mean_node"])[0]?.longitudeDeg;
    case "chiron":
      return adapter.positions(natal.referenceInstant, ["chiron"])[0]?.longitudeDeg;
    case "ascendant":
      return a?.ascendantDeg;
    case "descendant":
      return a === null ? undefined : norm360(a.ascendantDeg + 180);
    case "midheaven":
      return a?.midheavenDeg;
    case "ic":
      return a === null ? undefined : norm360(a.midheavenDeg + 180);
    case "vertex":
      return a?.vertexDeg;
    default:
      return natal.bodies.find((b) => b.body === point)?.longitudeDeg;
  }
}

/** Smallest signed deviation of a natal point +/- aspect from the moving point's longitude on a given calendar day (00:00 UTC). */
function contactDevAt(name: string, index: number, body: SlowBody, point: string, aspect: string, isoDay: string): number {
  const { natal } = natalOf(index);
  const lon = natalPointLon(natal, point);
  if (lon === undefined) throw new Error(`${name}: no natal point ${point}`);
  const offsets = aspect === "trine" ? [120, 240] : aspect === "square" ? [90, 270] : aspect === "opposition" ? [180] : [0];
  const pos = movingLon(natal, body, msOf(isoDay));
  let best = signedDiff(pos, norm360(lon + (offsets[0] as number)));
  for (const angle of offsets.slice(1)) {
    const d = signedDiff(pos, norm360(lon + angle));
    if (Math.abs(d) < Math.abs(best)) best = d;
  }
  return best;
}
