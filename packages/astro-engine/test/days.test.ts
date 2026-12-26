import { describe, expect, it } from "vitest";
import { signedDiff } from "../src/angles.js";
import { compareProfiles } from "../src/compare.js";
import { computeDayThemes } from "../src/day.js";
import { toExpressionThemes } from "../src/expression.js";
import { computeNatal, type BirthInput } from "../src/natal.js";
import { canonicalJson, PROFILES, settingsHash, VEDIC_SIDEREAL_V0, WESTERN_TROPICAL_V0 } from "../src/settings.js";
import { getThemeDefinition } from "../src/theme-catalogue.js";
import { adapter, utc } from "./helpers.js";

const EXACT: BirthInput = {
  date: "1990-07-04",
  ianaTz: "Australia/Brisbane",
  timePrecision: "exact",
  localTime: "13:25",
  location: { latitudeDeg: -27.47, longitudeDeg: 153.03 },
};
const UNKNOWN: BirthInput = { date: "1990-07-04", ianaTz: "Australia/Brisbane", timePrecision: "unknown" };
const DAY = { date: "2026-12-20", ianaTz: "Australia/Sydney" };

function compare(b: BirthInput, d = DAY) {
  const r = compareProfiles(b, d, adapter);
  if (!r.ok) throw new Error(`${r.error.code}: ${r.error.message}`);
  return r.value;
}

describe("compareProfiles", () => {
  it("returns both profiles side by side with the documented theme JSON shape", () => {
    const c = compare(EXACT);
    for (const id of ["western_tropical_v0", "vedic_sidereal_v0"] as const) {
      const ctx = c[id].day.context;
      expect(ctx.profile).toBe(id);
      expect(ctx.ruleset_version).toBe("0.5.0");
      expect(ctx.window).toEqual({ start: "2026-12-20T00:00:00+11:00", end: "2026-12-21T00:00:00+11:00", tz: "Australia/Sydney" });
      expect(ctx.themes.length).toBeGreaterThan(0);
      expect(ctx.themes.length).toBeLessThanOrEqual(PROFILES[id].maxThemes);
      expect(ctx.calculation_run_id).toBeNull();
      for (const t of ctx.themes) {
        const def = getThemeDefinition(t.id);
        expect(t.strength).toBeGreaterThan(0);
        expect(t.strength).toBeLessThanOrEqual(1);
        expect(t.life_area).toBe(def.lifeArea);
        expect(def.allowedGuidanceKinds).toContain(t.guidance_kind);
      }
      const s = ctx.themes.map((t) => t.strength);
      expect([...s].sort((a, b) => b - a)).toEqual(s);
    }
  });

  it("includes full provenance on natal and day results", () => {
    const c = compare(EXACT);
    const p = c.vedic_sidereal_v0.day.context.provenance;
    expect(p.engine_id).toBe("swisseph3");
    expect(p.engine_version).toMatch(/^3\./);
    expect(p.data_version).toContain("DE441");
    expect(p.profile_id).toBe("vedic_sidereal_v0");
    expect(p.ruleset_version).toBe("0.5.0");
    expect(p.settings_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(p.instant_utc).toBe("2026-12-19T13:00:00.000Z");
    expect(p.tzdb_version).not.toBe("unknown");
    expect(c.western_tropical_v0.natal.provenance.settings_hash).toBe(settingsHash(WESTERN_TROPICAL_V0));
    expect(c.western_tropical_v0.natal.provenance.settings_hash).not.toBe(c.vedic_sidereal_v0.natal.provenance.settings_hash);
  });

  it("is deterministic", () => {
    expect(JSON.stringify(compare(EXACT))).toBe(JSON.stringify(compare(EXACT)));
  });

  it("is identical regardless of the process timezone", () => {
    const original = process.env.TZ;
    const out = new Set<string>();
    try {
      for (const tz of ["UTC", "Pacific/Kiritimati", "America/Anchorage"]) {
        process.env.TZ = tz;
        out.add(JSON.stringify(compare(EXACT)));
      }
    } finally {
      if (original === undefined) delete process.env.TZ;
      else process.env.TZ = original;
    }
    expect(out.size).toBe(1);
  });

  it("the forecast window follows the viewer zone, not the birth zone", () => {
    const sydney = compare(EXACT, DAY).western_tropical_v0.day.context;
    const la = compare(EXACT, { date: "2026-12-20", ianaTz: "America/Los_Angeles" }).western_tropical_v0.day.context;
    expect(sydney.window.start).toBe("2026-12-20T00:00:00+11:00");
    expect(la.window.start).toBe("2026-12-20T00:00:00-08:00");
    expect(sydney.provenance.instant_utc).not.toBe(la.provenance.instant_utc);
  });

  it("copes with a 23-hour DST day", () => {
    const c = compare(EXACT, { date: "2026-10-04", ianaTz: "Australia/Sydney" });
    expect(c.western_tropical_v0.day.context.window.end).toBe("2026-10-05T00:00:00+11:00");
    expect(c.western_tropical_v0.day.context.window.start).toBe("2026-10-04T00:00:00+10:00");
  });

  it("passes time-resolution errors through instead of guessing", () => {
    const r = compareProfiles({ ...EXACT, ianaTz: "Australia/Sydney", date: "2026-10-04", localTime: "02:30" }, DAY, adapter);
    expect(!r.ok && r.error.code).toBe("NONEXISTENT_LOCAL_TIME");
  });
});

describe("unknown birth time", () => {
  it("only uses stable natal factors and records skipped rule groups", () => {
    const c = compare(UNKNOWN);
    const w = c.western_tropical_v0.day;
    expect(w.skippedRules).toEqual(expect.arrayContaining(["aspect_to_ascendant:birth_time_not_exact", "moon_house_rules:birth_time_not_exact"]));
    expect(w.internalTrace.some((t) => /natal moon|natal ascendant|natal house/.test(t.factor))).toBe(false);
    const v = c.vedic_sidereal_v0.day;
    expect(v.skippedRules).toContain("dasha_rules:birth_time_not_exact");
    expect(v.internalTrace.some((t) => t.factor.startsWith("major period"))).toBe(false);
  });

  it("an exact-time run for the same person has more contributing rules", () => {
    const exact = compare(EXACT).vedic_sidereal_v0.day.internalTrace.length;
    const unknown = compare(UNKNOWN).vedic_sidereal_v0.day.internalTrace.length;
    expect(exact).toBeGreaterThan(unknown);
  });
});

describe("aspect timing is computed to a perfection instant, not a midnight snapshot", () => {
  it("the reported instant really has the stated separation (independent re-evaluation)", () => {
    const natalR = computeNatal(adapter, WESTERN_TROPICAL_V0, EXACT);
    if (!natalR.ok) throw new Error("natal failed");
    const d = computeDayThemes(adapter, WESTERN_TROPICAL_V0, natalR.value, DAY);
    if (!d.ok) throw new Error("day failed");
    const hit = d.value.internalTrace.find((t) => /transit venus trine natal sun/.test(t.factor));
    expect(hit).toBeDefined();
    const m = /min orb ([\d.]+) deg at (\S+)/.exec(hit?.factor ?? "");
    const at = utc(m?.[2] ?? "");
    const venus = adapter.positions(at, ["venus"])[0]?.longitudeDeg ?? NaN;
    const natalSun = natalR.value.bodies.find((b) => b.body === "sun")?.longitudeDeg ?? NaN;
    const sep = Math.min(Math.abs(signedDiff(venus - natalSun, 120)), Math.abs(signedDiff(venus - natalSun, 240)));
    expect(sep).toBeLessThan(0.002);
    expect(Math.abs(sep - Number(m?.[1]))).toBeLessThan(0.002);
  });

  it("slow bodies are capped so they cannot swamp the day", () => {
    const cap = Math.max(...WESTERN_TROPICAL_V0.transitBodies.filter((b) => b.body === "jupiter" || b.body === "saturn").map((b) => b.weight));
    expect(cap).toBeLessThan(0.5);
  });
});

describe("window and profile guards", () => {
  it("rejects a profile mismatch, an unknown zone and a window before birth", () => {
    const natalR = computeNatal(adapter, WESTERN_TROPICAL_V0, EXACT);
    if (!natalR.ok) throw new Error("natal failed");
    expect(computeDayThemes(adapter, VEDIC_SIDEREAL_V0, natalR.value, DAY).ok).toBe(false);
    expect(computeDayThemes(adapter, WESTERN_TROPICAL_V0, natalR.value, { ...DAY, ianaTz: "No/Where" }).ok).toBe(false);
    expect(computeDayThemes(adapter, WESTERN_TROPICAL_V0, natalR.value, { date: "1980-01-01", ianaTz: "UTC" }).ok).toBe(false);
  });

  it("passes the calculation run id through unchanged", () => {
    const natalR = computeNatal(adapter, WESTERN_TROPICAL_V0, EXACT);
    if (!natalR.ok) throw new Error("natal failed");
    const d = computeDayThemes(adapter, WESTERN_TROPICAL_V0, natalR.value, DAY, "run-123");
    expect(d.ok && d.value.context.calculation_run_id).toBe("run-123");
  });
});

describe("settings hash", () => {
  it("is stable, key-order independent and sensitive to settings changes", () => {
    expect(settingsHash(WESTERN_TROPICAL_V0)).toBe(settingsHash({ ...WESTERN_TROPICAL_V0 }));
    expect(canonicalJson({ b: 1, a: [2, { d: 1, c: 2 }] })).toBe(canonicalJson({ a: [2, { c: 2, d: 1 }], b: 1 }));
    const base = settingsHash(WESTERN_TROPICAL_V0);
    expect(settingsHash({ ...WESTERN_TROPICAL_V0, houses: { ...WESTERN_TROPICAL_V0.houses, fallbackAbsLatitudeDeg: 65 } })).not.toBe(base);
    expect(settingsHash({ ...WESTERN_TROPICAL_V0, rulesetVersion: "0.1.1" })).not.toBe(base);
    expect(settingsHash({ ...WESTERN_TROPICAL_V0, aspects: WESTERN_TROPICAL_V0.aspects.map((a) => (a.id === "trine" ? { ...a, orbDeg: 4 } : a)) })).not.toBe(base);
  });

  it("states the proposed profile settings explicitly (ADR-001 section 5)", () => {
    expect(WESTERN_TROPICAL_V0.zodiac).toBe("tropical");
    expect(WESTERN_TROPICAL_V0.houses).toEqual({ primary: "placidus", fallback: "whole_sign", fallbackAbsLatitudeDeg: 66 });
    expect(WESTERN_TROPICAL_V0.nodeType).toBe("true");
    expect(VEDIC_SIDEREAL_V0.zodiac).toBe("sidereal");
    expect(VEDIC_SIDEREAL_V0.ayanamsa).toBe("lahiri");
    expect(VEDIC_SIDEREAL_V0.houses.primary).toBe("whole_sign");
    expect(VEDIC_SIDEREAL_V0.nodeType).toBe("mean");
    expect(VEDIC_SIDEREAL_V0.nakshatra.count).toBe(27);
    expect(VEDIC_SIDEREAL_V0.dasha.system).toBe("vimshottari");
    expect(VEDIC_SIDEREAL_V0.dasha.sequence.reduce((a, d) => a + d.years, 0)).toBe(120);
    expect(VEDIC_SIDEREAL_V0.tara.themeByCount).toHaveLength(9);
    expect(WESTERN_TROPICAL_V0.moonHouseRules.map((r) => r.house)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    expect(VEDIC_SIDEREAL_V0.settingsStatus).toContain("NOT_APPROVED");
  });
});

describe("expression context", () => {
  it("exposes only ids, strengths, plain descriptions and banned uses (no profile, no provenance)", () => {
    const ctx = compare(EXACT).western_tropical_v0.day.context;
    const ex = toExpressionThemes(ctx);
    expect(ex.map((e) => e.id)).toEqual(ctx.themes.map((t) => t.id));
    expect(JSON.stringify(ex)).not.toMatch(/western|vedic|tropical|sidereal|provenance|settings_hash/i);
    for (const e of ex) {
      expect(e.bannedUses).toEqual(expect.arrayContaining(["health", "medication", "pregnancy", "death", "legal", "investment", "relationship_outcome"]));
    }
  });
});
