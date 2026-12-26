import { describe, expect, it } from "vitest";
import {
  computeDayThemes,
  computeNatal,
  computeNatureFactors,
  computeSeasons,
  PROFILES,
  SwissEphemerisAdapter,
} from "../src/index.js";

const adapter = new SwissEphemerisAdapter();

describe("hybrid_western_vedic_v0 (DEC-044)", () => {
  const dobOnly = { date: "1985-11-02", ianaTz: "Australia/Sydney", timePrecision: "unknown" as const };
  const exactBirth = {
    date: "1992-03-14",
    localTime: "09:30",
    ianaTz: "Asia/Kolkata",
    timePrecision: "exact" as const,
    location: { latitudeDeg: 19.076, longitudeDeg: 72.8777 },
  };
  const window = { date: "2026-12-20", ianaTz: "Australia/Sydney" };

  it("for DOB-only users, keeps Western baseline and suppresses Vedic Dasha/Moon", () => {
    const hNatal = computeNatal(adapter, PROFILES.hybrid_western_vedic_v0, dobOnly);
    const wNatal = computeNatal(adapter, PROFILES.western_tropical_v0, dobOnly);
    expect(hNatal.ok && wNatal.ok).toBe(true);
    if (!hNatal.ok || !wNatal.ok) return;

    expect(hNatal.value.profileId).toBe("hybrid_western_vedic_v0");
    expect(hNatal.value.vedic).toBeNull();
    expect(hNatal.value.suppressed).toContain("vedic_dasha_moon");

    const hDay = computeDayThemes(adapter, PROFILES.hybrid_western_vedic_v0, hNatal.value, window);
    const wDay = computeDayThemes(adapter, PROFILES.western_tropical_v0, wNatal.value, window);
    expect(hDay.ok && wDay.ok).toBe(true);
    if (!hDay.ok || !wDay.ok) return;
    expect(hDay.value.context.themes).toEqual(wDay.value.context.themes);
  });

  it("for exact birth time + birthplace, adds Vedic Dasha/Moon timing on top of Western baseline", () => {
    const hNatal = computeNatal(adapter, PROFILES.hybrid_western_vedic_v0, exactBirth);
    const wNatal = computeNatal(adapter, PROFILES.western_tropical_v0, exactBirth);
    expect(hNatal.ok && wNatal.ok).toBe(true);
    if (!hNatal.ok || !wNatal.ok) return;

    expect(hNatal.value.vedic).not.toBeNull();
    expect(hNatal.value.suppressed).not.toContain("vedic_dasha_moon");

    const hDay = computeDayThemes(adapter, PROFILES.hybrid_western_vedic_v0, hNatal.value, window);
    const wDay = computeDayThemes(adapter, PROFILES.western_tropical_v0, wNatal.value, window);
    expect(hDay.ok && wDay.ok).toBe(true);
    if (!hDay.ok || !wDay.ok) return;

    const hTrace = hDay.value.internalTrace.map((t) => t.factor).join(" | ");
    expect(hTrace).toMatch(/major period|sub-period/i);
    // Still carries Western nature & season layers seamlessly.
    expect(computeNatureFactors(hNatal.value).factors.length).toBeGreaterThan(0);
    const seasons = computeSeasons(adapter, PROFILES.hybrid_western_vedic_v0, hNatal.value, "2026-12-20", 6);
    expect(seasons.ok && seasons.value.seasons.length > 0).toBe(true);
    expect(wDay.value.internalTrace.map((t) => t.factor).join(" | ")).not.toMatch(/major period/i);
  });
});
