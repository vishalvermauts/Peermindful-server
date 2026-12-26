/**
 * Golden persona checks. Expected values come from astronomy-engine (independent of the Swiss adapter), Meeus formulae
 * for sidereal time, obliquity and the angles, and hand-written UTC instants. Synthetic people only.
 * Set GOLDEN_REPORT=1 to print the compared numbers.
 */
import * as Astronomy from "astronomy-engine";
import { describe, expect, it } from "vitest";
import { norm360, signedDiff } from "../src/angles.js";
import { computeDayThemes } from "../src/day.js";
import { computeNatal, type BirthInput, type NatalFactors } from "../src/natal.js";
import { computeNatureFactors } from "../src/nature.js";
import { HYBRID_WESTERN_VEDIC_V0, VEDIC_SIDEREAL_V0, WESTERN_TROPICAL_V0, type ProfileSettings } from "../src/settings.js";
import { localDayWindow, wallClockToInstant } from "../src/time.js";
import { GOLDEN_PERSONAS, type GoldenPersona } from "./golden-personas.js";
import { adapter } from "./helpers.js";

const TOL = { bodyDeg: 0.01, angleDeg: 0.05, ayanamsaDeg: 0.01 };
const BODIES = ["sun", "moon", "mercury", "venus", "mars", "jupiter", "saturn", "uranus", "neptune", "pluto"] as const;
const AE: Record<string, Astronomy.Body> = {
  mercury: Astronomy.Body.Mercury, venus: Astronomy.Body.Venus, mars: Astronomy.Body.Mars, jupiter: Astronomy.Body.Jupiter,
  saturn: Astronomy.Body.Saturn, uranus: Astronomy.Body.Uranus, neptune: Astronomy.Body.Neptune, pluto: Astronomy.Body.Pluto,
};
const report = (line: string) => { if (process.env.GOLDEN_REPORT) process.stdout.write(`${line}\n`); };
const RAD = Math.PI / 180;

function aeLongitude(body: string, iso: string): number {
  const t = Astronomy.MakeTime(new Date(iso));
  if (body === "sun") return Astronomy.SunPosition(t).elon;
  const vec = body === "moon" ? Astronomy.GeoMoon(t) : Astronomy.GeoVector(AE[body] as Astronomy.Body, t, true);
  return Astronomy.SphereFromVector(Astronomy.RotateVector(Astronomy.Rotation_EQJ_ECT(t), vec)).lon;
}

/** Meeus (Astronomical Algorithms) 12.4, 22.2 and the leading nutation terms of ch. 22. UT is taken as UTC. */
function meeus(iso: string) {
  const jd = Date.parse(iso) / 86_400_000 + 2440587.5;
  const d = jd - 2451545.0;
  const T = d / 36525;
  const om = (125.04452 - 1934.136261 * T) * RAD;
  const ls = (280.4665 + 36000.7698 * T) * RAD;
  const lm = (218.3165 + 481267.8813 * T) * RAD;
  const dpsi = (-17.2 * Math.sin(om) - 1.32 * Math.sin(2 * ls) - 0.23 * Math.sin(2 * lm) + 0.21 * Math.sin(2 * om)) / 3600;
  const deps = (9.2 * Math.cos(om) + 0.57 * Math.cos(2 * ls) + 0.1 * Math.cos(2 * lm) - 0.09 * Math.cos(2 * om)) / 3600;
  const eps = 23.43929111 - (46.815 * T + 0.00059 * T * T - 0.001813 * T * T * T) / 3600 + deps;
  const gmst = 280.46061837 + 360.98564736629 * d + 0.000387933 * T * T - (T * T * T) / 38710000;
  const gast = norm360(gmst + dpsi * Math.cos(eps * RAD));
  // Lahiri: 23.85709 at J2000, IAU 2006 general precession, plus nutation in longitude.
  const ayanamsa = 23.857092 + (5028.796195 * T + 1.1054348 * T * T) / 3600 + dpsi;
  return { eps, gast, ayanamsa };
}

function angles(iso: string, latDeg: number, lonDeg: number) {
  const { eps, gast } = meeus(iso);
  const ramc = norm360(gast + lonDeg) * RAD;
  const e = eps * RAD;
  const asc = norm360(Math.atan2(Math.cos(ramc), -(Math.sin(ramc) * Math.cos(e) + Math.tan(latDeg * RAD) * Math.sin(e))) / RAD);
  const mc = norm360(Math.atan2(Math.sin(ramc), Math.cos(ramc) * Math.cos(e)) / RAD);
  return { asc, mc };
}

/** UTC offset in minutes read from Intl's own offset label (a different code path from src/time.ts). */
function intlOffsetMinutes(iso: string, tz: string): number {
  const name = new Intl.DateTimeFormat("en-US", { timeZone: tz, timeZoneName: "longOffset" }).formatToParts(new Date(iso)).find((p) => p.type === "timeZoneName")!.value;
  const m = /GMT(?:([+-])(\d{2}):(\d{2}))?/.exec(name)!;
  return m[1] ? (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3])) : 0;
}

const birthOf = (p: GoldenPersona): BirthInput =>
  p.time === null
    ? { date: p.date, ianaTz: p.timezone, timePrecision: "unknown" }
    : { date: p.date, ianaTz: p.timezone, timePrecision: "exact", localTime: p.time, location: { latitudeDeg: p.latitude, longitudeDeg: p.longitude } };

function natal(p: GoldenPersona, settings: ProfileSettings, birth = birthOf(p)): NatalFactors {
  const r = computeNatal(adapter, settings, birth);
  if (!r.ok) throw new Error(`${p.key}: ${r.error.code} ${r.error.message}`);
  return r.value;
}

describe.each(GOLDEN_PERSONAS.filter((p) => p.time !== null))("golden persona $key (exact time)", (p) => {
  const utc = p.expectedUtc as string;

  it("resolves the expected UTC instant", () => {
    const w = natal(p, WESTERN_TROPICAL_V0);
    expect(w.provenance.instant_utc).toBe(new Date(utc).toISOString());
    const local = Date.parse(`${p.date}T${p.time}:00Z`);
    expect((local - Date.parse(utc)) / 60_000).toBe(intlOffsetMinutes(utc, p.timezone));
    report(`${p.key} utc=${w.provenance.instant_utc} offsetMin=${intlOffsetMinutes(utc, p.timezone)}`);
  });

  it("body longitudes and signs match astronomy-engine", () => {
    const w = natal(p, HYBRID_WESTERN_VEDIC_V0);
    let worst = { body: "", diff: 0 };
    for (const b of BODIES) {
      const got = w.bodies.find((x) => x.body === b)!;
      const exp = aeLongitude(b, utc);
      const diff = Math.abs(signedDiff(got.longitudeDeg, exp));
      if (diff > worst.diff) worst = { body: b, diff };
      expect(diff, `${b}: ours ${got.longitudeDeg} expected ${exp}`).toBeLessThan(TOL.bodyDeg);
      expect(got.signIndex, `${b} sign`).toBe(Math.floor(exp / 30));
    }
    report(`${p.key} sun=${aeLongitude("sun", utc).toFixed(3)} moon=${aeLongitude("moon", utc).toFixed(3)} worstBody=${worst.body} diff=${worst.diff.toFixed(4)}`);
  });

  it("ascendant and midheaven match the Meeus calculation", () => {
    const w = natal(p, HYBRID_WESTERN_VEDIC_V0);
    const exp = angles(utc, p.latitude, p.longitude);
    const da = Math.abs(signedDiff(w.angles!.ascendantDeg, exp.asc));
    const dm = Math.abs(signedDiff(w.angles!.midheavenDeg, exp.mc));
    report(`${p.key} asc ours=${w.angles!.ascendantDeg.toFixed(3)} exp=${exp.asc.toFixed(3)} d=${da.toFixed(4)} mc d=${dm.toFixed(4)} houses=${w.angles!.houseSystemUsed}`);
    expect(da).toBeLessThan(TOL.angleDeg);
    expect(dm).toBeLessThan(TOL.angleDeg);
    expect(w.angles!.houseSystemUsed).toBe("placidus");
  });

  it("sidereal side: ayanamsa, Moon nakshatra and sign", () => {
    const v = natal(p, VEDIC_SIDEREAL_V0);
    const h = natal(p, HYBRID_WESTERN_VEDIC_V0);
    const aya = meeus(utc).ayanamsa;
    expect(Math.abs(v.vedic!.ayanamsaDeg - aya), `ayanamsa ours ${v.vedic!.ayanamsaDeg} expected ${aya}`).toBeLessThan(TOL.ayanamsaDeg);
    const moon = norm360(aeLongitude("moon", utc) - aya);
    expect(h.vedic!.moonNakshatra!.index).toBe(Math.floor(moon / (360 / 27)));
    expect(v.bodies.find((b) => b.body === "moon")!.signIndex).toBe(Math.floor(moon / 30));
    expect(h.vedic!.moonNakshatra).toEqual(v.vedic!.moonNakshatra);
    report(`${p.key} ayanamsa d=${Math.abs(v.vedic!.ayanamsaDeg - aya).toFixed(4)} nakshatra=${h.vedic!.moonNakshatra!.index}`);
  });
});

describe("golden persona edge inputs", () => {
  const ny = GOLDEN_PERSONAS.find((p) => p.key === "newyork")!;
  it("New York: 02:30 on the spring-forward night is refused, 01:30 on the fall-back night is ambiguous", () => {
    const gap = wallClockToInstant({ localDateTime: "1998-04-05T02:30", ianaTz: ny.timezone });
    const fold = wallClockToInstant({ localDateTime: "1998-10-25T01:30", ianaTz: ny.timezone });
    expect(!gap.ok && gap.error.code).toBe("NONEXISTENT_LOCAL_TIME");
    expect(!fold.ok && fold.error.code).toBe("AMBIGUOUS_LOCAL_TIME");
  });
});

describe.each(GOLDEN_PERSONAS.filter((p) => p.time === null))("golden persona $key (birth time unknown)", (p) => {
  const settings = [WESTERN_TROPICAL_V0, HYBRID_WESTERN_VEDIC_V0];

  it("uses no time-dependent facts in natal, nature or day output", () => {
    for (const s of settings) {
      const n = natal(p, s);
      expect(n.angles).toBeNull();
      expect(n.vedic).toBeNull();
      expect(n.bodies.every((b) => b.house === null)).toBe(true);
      expect(n.bodies.find((b) => b.body === "moon")!.usable).toBe(false);
      const nature = computeNatureFactors(n);
      expect(nature.factors.flatMap((f) => f.sources)).not.toEqual(expect.arrayContaining(["ascendant"]));
      expect(nature.factors.flatMap((f) => f.sources)).not.toContain("moon");
      for (let i = 0; i < 7; i++) {
        const day = computeDayThemes(adapter, s, n, { date: `2026-12-${24 + i}`, ianaTz: p.timezone });
        expect(day.ok).toBe(true);
        if (day.ok) expect(day.value.internalTrace.map((t) => t.factor).join("|")).not.toMatch(/natal (moon|ascendant)|house|period|nakshatra/);
      }
    }
  });

  it("a Sun that changes sign during the local birth day is reported as unknown", () => {
    const w = localDayWindow(p.date, p.timezone);
    if (!w.ok) throw new Error(w.error.message);
    const first = aeLongitude("sun", new Date(w.value.start).toISOString());
    const last = aeLongitude("sun", new Date(w.value.end).toISOString());
    expect(Math.floor(first / 30), `sun ${first} -> ${last}`).not.toBe(Math.floor(last / 30));
    const n = natal(p, WESTERN_TROPICAL_V0);
    expect(n.bodies.find((b) => b.body === "sun")!.signIndex).toBeNull();
    report(`${p.key} local day sun ${first.toFixed(3)} -> ${last.toFixed(3)} signIndex=${n.bodies.find((b) => b.body === "sun")!.signIndex}`);
  });

  it("API date-only input (no zone known) does not claim a Sun sign the local day does not support", () => {
    // apps/api/src/domain/birth-inputs.ts: the client sends no place with a date alone, so every zone's day is covered.
    const n = natal(p, WESTERN_TROPICAL_V0, { date: p.date, ianaTz: "UTC", timePrecision: "unknown", anyTimezone: true });
    const sun = n.bodies.find((b) => b.body === "sun")!;
    report(`${p.key} any-zone sun=${sun.longitudeDeg.toFixed(3)} signIndex=${sun.signIndex}`);
    expect(sun.signIndex).toBeNull();
    expect(computeNatureFactors(n).factors.flatMap((f) => f.sources)).not.toContain("sun");
  });

  it("the any-zone window keeps a Sun that does not change sign, and drops the fast Moon", () => {
    const n = natal(p, WESTERN_TROPICAL_V0, { date: "1993-05-05", ianaTz: "UTC", timePrecision: "unknown", anyTimezone: true });
    const sun = n.bodies.find((b) => b.body === "sun")!;
    expect(sun.signIndex).toBe(1);
    expect(sun.usable).toBe(true);
    expect(sun.dailyRangeDeg!).toBeGreaterThan(1.9); // 50 hours of movement, not 24
    expect(n.bodies.find((b) => b.body === "moon")!.usable).toBe(false);
  });
});
