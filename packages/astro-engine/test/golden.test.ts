import * as Astronomy from "astronomy-engine";
import { describe, expect, it } from "vitest";
import { norm360, signedDiff } from "../src/angles.js";
import type { BodyId } from "../src/types.js";
import { CROSS_CHECK_INSTANTS, J2000_FIXTURES, J2000_UTC } from "./fixtures.js";
import { adapter, utc } from "./helpers.js";

const BODY_TO_AE: Record<string, Astronomy.Body> = {
  mercury: Astronomy.Body.Mercury,
  venus: Astronomy.Body.Venus,
  mars: Astronomy.Body.Mars,
  jupiter: Astronomy.Body.Jupiter,
  saturn: Astronomy.Body.Saturn,
  uranus: Astronomy.Body.Uranus,
  neptune: Astronomy.Body.Neptune,
  pluto: Astronomy.Body.Pluto,
};

/** Apparent geocentric longitude on the true ecliptic of date, from astronomy-engine. */
function aeLongitude(body: string, iso: string): number {
  const t = Astronomy.MakeTime(new Date(iso));
  if (body === "sun") return Astronomy.SunPosition(t).elon;
  const rot = Astronomy.Rotation_EQJ_ECT(t);
  const vec = body === "moon" ? Astronomy.GeoMoon(t) : Astronomy.GeoVector(BODY_TO_AE[body] as Astronomy.Body, t, true);
  return Astronomy.SphereFromVector(Astronomy.RotateVector(rot, vec)).lon;
}

describe("adapter vs published values at J2000.0", () => {
  const f = J2000_FIXTURES;
  it("Sun apparent longitude (note: 280.46 is the MEAN longitude, apparent is ~280.37)", () => {
    const sun = adapter.positions(utc(J2000_UTC), ["sun"])[0];
    expect(Math.abs(signedDiff(sun?.longitudeDeg ?? NaN, f.sunApparentLongitudeDeg.value))).toBeLessThan(f.sunApparentLongitudeDeg.toleranceDeg);
    expect(Math.abs((sun?.longitudeDeg ?? 0) - 280.4665)).toBeGreaterThan(0.05); // not the mean longitude
  });
  it("sidereal time at Greenwich", () => {
    const st = adapter.siderealTime(utc("2000-01-01T12:00:00Z"), { latitudeDeg: 0, longitudeDeg: 0 });
    expect(Math.abs(signedDiff(st, f.siderealTimeGreenwichDeg.value))).toBeLessThan(f.siderealTimeGreenwichDeg.toleranceDeg);
  });
  it("local sidereal time adds east longitude", () => {
    const g = adapter.siderealTime(utc("2000-01-01T12:00:00Z"), { latitudeDeg: 0, longitudeDeg: 0 });
    const e = adapter.siderealTime(utc("2000-01-01T12:00:00Z"), { latitudeDeg: 0, longitudeDeg: 15 });
    expect(norm360(e - g)).toBeCloseTo(15, 9);
  });
  it("mean node", () => {
    const n = adapter.positions(utc(J2000_UTC), ["mean_node"])[0];
    expect(Math.abs(signedDiff(n?.longitudeDeg ?? NaN, f.meanNodeLongitudeDeg.value))).toBeLessThan(f.meanNodeLongitudeDeg.toleranceDeg);
  });
  it("Lahiri ayanamsa at J2000", () => {
    expect(Math.abs(adapter.ayanamsa(utc("2000-01-01T12:00:00Z"), "lahiri") - f.lahiriAyanamsaDeg.value)).toBeLessThan(f.lahiriAyanamsaDeg.toleranceDeg);
  });
});

describe("ayanamsa sanity", () => {
  it("Lahiri is about 24.2 degrees in 2026 and grows ~50-55 arcsec/year", () => {
    const a2026 = adapter.ayanamsa(utc("2026-12-17T00:00:00Z"), "lahiri");
    expect(a2026).toBeGreaterThan(24.1);
    expect(a2026).toBeLessThan(24.35);
    const a2027 = adapter.ayanamsa(utc("2027-12-17T00:00:00Z"), "lahiri");
    // Precession is ~50.3 arcsec/year; the value includes nutation in longitude (as Swiss Ephemeris's own sidereal mode does),
    // which adds a few arcsec/year of variation on top, so a 48-58 band is the honest expectation.
    expect((a2027 - a2026) * 3600).toBeGreaterThan(48);
    expect((a2027 - a2026) * 3600).toBeLessThan(58);
  });
});

describe("cross-check against astronomy-engine (independent MIT implementation)", () => {
  const bodies: BodyId[] = ["sun", "moon", "mercury", "venus", "mars", "jupiter", "saturn", "uranus", "neptune", "pluto"];
  // Tolerance: observed agreement is <= 0.0035 deg (Uranus is the worst); 0.01 deg leaves headroom without hiding real errors.
  for (const iso of CROSS_CHECK_INSTANTS) {
    it(`all bodies at ${iso}`, () => {
      const pos = adapter.positions(utc(iso), bodies);
      for (const p of pos) {
        const expected = aeLongitude(p.body, iso);
        expect(Math.abs(signedDiff(p.longitudeDeg, expected)), `${p.body} at ${iso}`).toBeLessThan(0.01);
      }
    });
  }
});

describe("position output invariants", () => {
  it("returns longitudes in [0,360), reports retrograde as negative speed, true node differs from mean node", () => {
    const pos = adapter.positions(utc("2026-12-17T00:00:00Z"), ["sun", "moon", "mercury", "mean_node", "true_node"]);
    for (const p of pos) {
      expect(p.longitudeDeg).toBeGreaterThanOrEqual(0);
      expect(p.longitudeDeg).toBeLessThan(360);
    }
    const mean = pos.find((p) => p.body === "mean_node")?.longitudeDeg ?? NaN;
    const tru = pos.find((p) => p.body === "true_node")?.longitudeDeg ?? NaN;
    expect(Math.abs(signedDiff(mean, tru))).toBeGreaterThan(0.001);
    expect(Math.abs(signedDiff(mean, tru))).toBeLessThan(2); // true node oscillates within ~1.7 deg of the mean
    // Mean node moves retrograde (about -0.053 deg/day).
    expect(pos.find((p) => p.body === "mean_node")?.speedLongitudeDegPerDay).toBeLessThan(0);
  });

  it("detects a known retrograde: Mercury is retrograde in late Nov 2026 per its negative speed vs positive at other times", () => {
    const speeds = ["2026-11-01", "2026-11-20", "2026-12-17", "2027-01-15"].map(
      (d) => adapter.positions(utc(`${d}T00:00:00Z`), ["mercury"])[0]?.speedLongitudeDegPerDay ?? NaN,
    );
    expect(speeds.some((s) => s < 0)).toBe(true);
    expect(speeds.some((s) => s > 0)).toBe(true);
  });

  it("handles the 0/360 wraparound at the March equinox 2026 (Sun crosses 0 degrees)", () => {
    // 2026 March equinox ~ 14:46 UTC on 20 March.
    const before = adapter.positions(utc("2026-03-20T13:00:00Z"), ["sun"])[0];
    const after = adapter.positions(utc("2026-03-20T17:00:00Z"), ["sun"])[0];
    expect(before?.longitudeDeg).toBeGreaterThan(359.9);
    expect(after?.longitudeDeg).toBeLessThan(0.1);
    expect(signedDiff(after?.longitudeDeg ?? NaN, before?.longitudeDeg ?? NaN)).toBeGreaterThan(0.1);
  });

  it("refuses instants outside the built-in ephemeris range rather than degrading", () => {
    expect(() => adapter.positions(utc("1100-01-01T00:00:00Z"), ["sun"])).toThrow(/range/);
    expect(() => adapter.positions(utc("2500-01-01T00:00:00Z"), ["sun"])).toThrow(/range/);
  });

  it("health check reports engine identity", () => {
    const h = adapter.healthCheck();
    expect(h.ok).toBe(true);
    if (h.ok) {
      expect(h.engine.name).toBe("swisseph3");
      expect(h.engine.version).toMatch(/^3\./);
    }
  });
});

describe("angle helpers", () => {
  it("norm360 and signedDiff handle negatives and the boundary", () => {
    expect(norm360(-0.0000001)).toBeCloseTo(360 - 0.0000001, 9);
    expect(norm360(360)).toBe(0);
    expect(norm360(720.5)).toBeCloseTo(0.5, 9);
    expect(Object.is(norm360(-0), 0)).toBe(true);
    expect(signedDiff(359.5, 0.5)).toBeCloseTo(-1, 9);
    expect(signedDiff(0.5, 359.5)).toBeCloseTo(1, 9);
  });
});
