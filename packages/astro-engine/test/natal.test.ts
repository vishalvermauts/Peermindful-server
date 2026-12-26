import { describe, expect, it } from "vitest";
import { signedDiff } from "../src/angles.js";
import { computeNatal, dashaAt, type BirthInput } from "../src/natal.js";
import { VEDIC_SIDEREAL_V0, WESTERN_TROPICAL_V0 } from "../src/settings.js";
import { instantFromEpochMs, type Instant } from "../src/types.js";
import { adapter } from "./helpers.js";

const BRISBANE: BirthInput = {
  date: "1990-07-04",
  ianaTz: "Australia/Brisbane",
  timePrecision: "exact",
  localTime: "13:25",
  location: { latitudeDeg: -27.47, longitudeDeg: 153.03 },
};

function western(b: BirthInput) {
  const r = computeNatal(adapter, WESTERN_TROPICAL_V0, b);
  if (!r.ok) throw new Error(`${r.error.code}: ${r.error.message}`);
  return r.value;
}
function vedic(b: BirthInput) {
  const r = computeNatal(adapter, VEDIC_SIDEREAL_V0, b);
  if (!r.ok) throw new Error(`${r.error.code}: ${r.error.message}`);
  return r.value;
}

describe("exact birth time", () => {
  it("produces angles, houses and no suppressed outputs", () => {
    const w = western(BRISBANE);
    expect(w.angles).not.toBeNull();
    expect(w.suppressed).toEqual([]);
    expect(w.angles?.houseSystemUsed).toBe("placidus");
    expect(w.angles?.cuspsDeg).toHaveLength(12);
    // Placidus cusp 1 is the ascendant; cusp 10 is the midheaven.
    expect(signedDiff(w.angles?.cuspsDeg[0] ?? NaN, w.angles?.ascendantDeg ?? NaN)).toBeCloseTo(0, 6);
    expect(signedDiff(w.angles?.cuspsDeg[9] ?? NaN, w.angles?.midheavenDeg ?? NaN)).toBeCloseTo(0, 6);
    expect(w.bodies.every((b) => b.house !== null && b.house >= 1 && b.house <= 12)).toBe(true);
    expect(w.provenance.profile_id).toBe("western_tropical_v0");
    expect(w.provenance.instant_utc).toBe("1990-07-04T03:25:00.000Z"); // Brisbane +10, no DST in 1990 winter
  });

  it("Vedic: sidereal longitudes equal tropical minus ayanamsa, Whole Sign houses, nakshatra and dasha present", () => {
    const w = western(BRISBANE);
    const v = vedic(BRISBANE);
    const aya = v.vedic?.ayanamsaDeg ?? NaN;
    expect(aya).toBeGreaterThan(23.6);
    expect(aya).toBeLessThan(23.8); // Lahiri in 1990
    for (const name of ["sun", "moon", "mars"] as const) {
      const t = w.bodies.find((b) => b.body === name)?.longitudeDeg ?? NaN;
      const s = v.bodies.find((b) => b.body === name)?.longitudeDeg ?? NaN;
      expect(signedDiff(t - aya, s)).toBeCloseTo(0, 9);
    }
    expect(v.angles?.houseSystemUsed).toBe("whole_sign");
    expect(v.angles?.cuspsDeg.every((c) => Math.abs(c / 30 - Math.round(c / 30)) < 1e-9)).toBe(true);
    expect(v.vedic?.moonNakshatra?.index).toBe(16);
    expect(v.vedic?.moonNakshatra?.lord).toBe("saturn"); // index 16 mod 9 = 7 -> saturn in the Vimshottari order
    expect(v.vedic?.dashaTimeline).toHaveLength(18);
    expect(v.bodies.find((b) => b.body === "south_node")?.longitudeDeg).toBeCloseTo(
      ((v.bodies.find((b) => b.body === "mean_node")?.longitudeDeg ?? 0) + 180) % 360,
      9,
    );
  });

  it("uses the true node for Western and the mean node for Vedic", () => {
    expect(western(BRISBANE).bodies.some((b) => b.body === "true_node")).toBe(true);
    expect(western(BRISBANE).bodies.some((b) => b.body === "mean_node")).toBe(false);
    expect(vedic(BRISBANE).bodies.some((b) => b.body === "mean_node")).toBe(true);
    expect(vedic(BRISBANE).bodies.some((b) => b.body === "true_node")).toBe(false);
  });

  it("requires time and location; never defaults them", () => {
    const { localTime: _lt, ...noTime } = BRISBANE;
    const { location: _loc, ...noLoc } = BRISBANE;
    const a = computeNatal(adapter, WESTERN_TROPICAL_V0, noTime as BirthInput);
    const b = computeNatal(adapter, WESTERN_TROPICAL_V0, noLoc as BirthInput);
    expect(!a.ok && a.error.code).toBe("INVALID_INPUT");
    expect(!b.ok && b.error.code).toBe("LOCATION_REQUIRED");
  });

  it("surfaces DST gap and fold as errors and honours an explicit choice", () => {
    const base = { ...BRISBANE, ianaTz: "Australia/Sydney" };
    const gap = computeNatal(adapter, WESTERN_TROPICAL_V0, { ...base, date: "2026-10-04", localTime: "02:30" });
    const fold = computeNatal(adapter, WESTERN_TROPICAL_V0, { ...base, date: "2026-04-05", localTime: "02:30" });
    expect(!gap.ok && gap.error.code).toBe("NONEXISTENT_LOCAL_TIME");
    expect(!fold.ok && fold.error.code).toBe("AMBIGUOUS_LOCAL_TIME");
    const e = computeNatal(adapter, WESTERN_TROPICAL_V0, { ...base, date: "2026-04-05", localTime: "02:30", ambiguityChoice: "earlier" });
    const l = computeNatal(adapter, WESTERN_TROPICAL_V0, { ...base, date: "2026-04-05", localTime: "02:30", ambiguityChoice: "later" });
    expect(e.ok && l.ok && l.value.referenceInstant - e.value.referenceInstant).toBe(3600_000);
  });
});

describe("unknown / approximate birth time suppresses time-dependent outputs", () => {
  const unknown: BirthInput = { date: "1990-07-04", ianaTz: "Australia/Brisbane", timePrecision: "unknown" };
  const approximate: BirthInput = { ...unknown, timePrecision: "approximate", localTime: "13:00" };

  for (const [label, input] of [["unknown", unknown], ["approximate", approximate]] as const) {
    it(`${label}: no ascendant, houses, nakshatra boundary flag or dasha`, () => {
      const w = western(input);
      expect(w.angles).toBeNull();
      expect(w.bodies.every((b) => b.house === null)).toBe(true);
      expect(w.suppressed).toEqual(expect.arrayContaining(["ascendant", "houses"]));
      const v = vedic(input);
      expect(v.angles).toBeNull();
      expect(v.vedic?.moonNakshatraBoundary).toBeNull();
      expect(v.vedic?.dashaTimeline).toBeNull();
      expect(v.suppressed).toEqual(expect.arrayContaining(["ascendant", "houses", "moon_nakshatra_boundary_flag", "dasha"]));
    });
  }

  it("does not use an approximate time: results are identical to unknown apart from the label", () => {
    const a = western(approximate);
    const u = western(unknown);
    expect(a.bodies).toEqual(u.bodies);
    expect(a.referenceInstant).toBe(u.referenceInstant);
    const changed = western({ ...approximate, localTime: "22:45" });
    expect(changed.bodies).toEqual(a.bodies);
  });

  it("flags the Moon as unusable (it moves ~12 degrees in a day) while slow bodies stay usable", () => {
    const w = western(unknown);
    expect(w.bodies.find((b) => b.body === "moon")?.usable).toBe(false);
    expect(w.bodies.find((b) => b.body === "moon")?.dailyRangeDeg).toBeGreaterThan(10);
    expect(w.bodies.find((b) => b.body === "saturn")?.usable).toBe(true);
  });

  it("works without a location (location is not needed for geocentric positions)", () => {
    expect(computeNatal(adapter, WESTERN_TROPICAL_V0, unknown).ok).toBe(true);
  });

  it("exact time, by contrast, has a defined Moon and no daily-range suppression", () => {
    const w = western(BRISBANE);
    expect(w.bodies.every((b) => b.usable && b.dailyRangeDeg === null)).toBe(true);
  });
});

describe("high-latitude house policy", () => {
  const at = (lat: number): BirthInput => ({ ...BRISBANE, location: { latitudeDeg: lat, longitudeDeg: 18.95 }, ianaTz: "UTC", date: "1995-03-10", localTime: "12:00" });

  it("falls back to Whole Sign above 66 degrees and reports it", () => {
    const north = western(at(69.65)); // Tromso
    expect(north.angles?.houseSystemUsed).toBe("whole_sign");
    expect(north.angles?.houseFallbackApplied).toBe(true);
    expect(north.angles?.cuspsDeg.every((c) => Math.abs(c / 30 - Math.round(c / 30)) < 1e-9)).toBe(true);
    const south = western(at(-78.5));
    expect(south.angles?.houseSystemUsed).toBe("whole_sign");
  });

  it("boundary: exactly 66 degrees still uses Placidus, 66.01 falls back", () => {
    expect(western(at(66)).angles?.houseSystemUsed).toBe("placidus");
    expect(western(at(-66)).angles?.houseSystemUsed).toBe("placidus");
    expect(western(at(66.01)).angles?.houseSystemUsed).toBe("whole_sign");
  });

  it("mid latitudes are untouched", () => {
    expect(western(at(51.5)).angles?.houseFallbackApplied).toBe(false);
  });
});

/** Find the instant (to 1 s) when the sidereal Moon crosses the start of nakshatra `k`, searching from `from`. */
function moonCrossing(k: number, from: Instant): Instant {
  const sid = (t: number): number => {
    const i = instantFromEpochMs(t);
    const m = adapter.positions(i, ["moon"])[0];
    return (m?.longitudeDeg ?? NaN) - adapter.ayanamsa(i, "lahiri");
  };
  const boundary = (k * 360) / 27;
  const dev = (t: number): number => signedDiff(sid(t), boundary);
  let t: number = from;
  while (dev(t) > 0 || dev(t + 3600_000) < 0) t += 3600_000; // find hour with a negative -> positive crossing
  let lo: number = t;
  let hi: number = t + 3600_000;
  while (hi - lo > 1000) {
    const mid = Math.floor((lo + hi) / 2000) * 1000;
    if (dev(mid) < 0) lo = mid;
    else hi = mid;
  }
  return instantFromEpochMs(hi);
}

describe("nakshatra boundaries and 0/360 wraparound", () => {
  const birthAt = (t: Instant): BirthInput => {
    const iso = new Date(t).toISOString();
    return { date: iso.slice(0, 10), ianaTz: "UTC", timePrecision: "exact", localTime: iso.slice(11, 19), location: { latitudeDeg: 0, longitudeDeg: 0 } };
  };
  for (const k of [5, 0]) {
    it(`flags and separates the two sides of the boundary into nakshatra ${k}${k === 0 ? " (26 -> 0 wrap)" : ""}`, () => {
      const t = moonCrossing(k, instantFromEpochMs(Date.UTC(2000, 0, 10)));
      const before = vedic(birthAt(instantFromEpochMs(t - 30_000)));
      const after = vedic(birthAt(instantFromEpochMs(t + 30_000)));
      expect(before.vedic?.moonNakshatra?.index).toBe(k === 0 ? 26 : k - 1);
      expect(after.vedic?.moonNakshatra?.index).toBe(k);
      expect(before.vedic?.moonNakshatraBoundary?.nearBoundary).toBe(true);
      expect(after.vedic?.moonNakshatraBoundary?.nearBoundary).toBe(true);
      expect(after.vedic?.moonNakshatra?.fractionElapsed).toBeLessThan(0.001);
      const moon = after.bodies.find((b) => b.body === "moon")?.longitudeDeg ?? NaN;
      expect(moon).toBeGreaterThanOrEqual((k * 360) / 27 - 1e-9);
      expect(moon).toBeLessThan(((k + 1) * 360) / 27);
    });
  }

  it("dasha timeline starts at birth for a Moon at the very start of a nakshatra and spans 120 years per cycle", () => {
    const t = moonCrossing(0, instantFromEpochMs(Date.UTC(2000, 0, 10)));
    const n = vedic(birthAt(instantFromEpochMs(t + 1000)));
    const tl = n.vedic?.dashaTimeline ?? [];
    expect(tl[0]?.lord).toBe("ketu"); // nakshatra 0 -> first lord in the order
    expect(Math.abs(Date.parse(tl[0]?.startUtc ?? "") - (t + 1000))).toBeLessThan(2 * 3600_000); // 2 s of Moon motion is ~1e-5 of a nakshatra = ~1 h of a 7-year period
    const days = (Date.parse(tl[8]?.endUtc ?? "") - Date.parse(tl[0]?.startUtc ?? "")) / 86_400_000;
    expect(days).toBeCloseTo(120 * 365.25, 3);
    const at = dashaAt(VEDIC_SIDEREAL_V0, tl, instantFromEpochMs(t + 86_400_000));
    expect(at?.major.lord).toBe("ketu");
    expect(at?.sub.lord).toBe("ketu"); // a major period opens with its own sub-period
    expect((Date.parse(at?.sub.endUtc ?? "") - Date.parse(at?.sub.startUtc ?? "")) / 86_400_000).toBeCloseTo((7 * 7 * 365.25) / 120, 3);
  });
});

describe("input validation", () => {
  it("rejects invalid date, zone and coordinates", () => {
    for (const bad of [
      { ...BRISBANE, date: "1990-02-31" },
      { ...BRISBANE, ianaTz: "Nowhere/Land" },
      { ...BRISBANE, location: { latitudeDeg: 91, longitudeDeg: 0 } },
      { ...BRISBANE, location: { latitudeDeg: 0, longitudeDeg: 181 } },
    ]) {
      const r = computeNatal(adapter, WESTERN_TROPICAL_V0, bad);
      expect(!r.ok && r.error.code).toBe("INVALID_INPUT");
    }
  });
});
