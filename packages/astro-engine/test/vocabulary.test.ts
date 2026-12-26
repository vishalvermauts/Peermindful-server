import { describe, expect, it } from "vitest";
import { compareProfiles } from "../src/compare.js";
import { toExpressionThemes } from "../src/expression.js";
import type { BirthInput } from "../src/natal.js";
import { PROFILES } from "../src/settings.js";
import { BANNED_USES, GUIDANCE_KINDS, isKnownThemeId, LIFE_AREAS, THEME_CATALOGUE } from "../src/theme-catalogue.js";
import { addDaysToDate } from "../src/time.js";
import { adapter } from "./helpers.js";

/** Zero-tolerance astrology vocabulary denylist (rule 16). Word-boundary matching so "Sunday" is not a false positive. */
const DENY = [
  "astrolog\\w*", "horoscope\\w*", "zodiac\\w*", "planet\\w*", "sign", "signs", "house", "houses",
  "nakshatra\\w*", "aspect", "aspects", "transit\\w*", "dasha\\w*", "natal", "chart", "charts", "ephemeris",
  "sun", "moon", "mercury", "venus", "mars", "jupiter", "saturn", "uranus", "neptune", "pluto",
  "node", "nodes", "rahu", "ketu", "ascendant", "midheaven", "retrograde\\w*", "conjunction", "opposition",
  "trine", "sextile", "square", "tropical", "sidereal", "ayanamsa", "lahiri", "placidus", "whole.sign",
  "lunar", "solar", "celestial", "cosmic", "cosmos", "stars?", "constellation\\w*", "tara", "chandra",
  "western", "vedic", "vimshottari", "lagna", "rashi", "yoga", "karma", "kundli", "birth.?chart",
  "aries", "taurus", "gemini", "cancer", "leo", "virgo", "libra", "scorpio", "sagittarius", "capricorn", "aquarius", "pisces",
];
const DENY_RE = new RegExp(`\\b(?:${DENY.join("|")})\\b`, "i");
const SYMBOLS_RE = /[\u2600-\u26FF\u2648-\u2653]|\uD83C[\uDF11-\uDF18]/u;

const BIRTHS: BirthInput[] = [
  { date: "1990-07-04", ianaTz: "Australia/Brisbane", timePrecision: "exact", localTime: "13:25", location: { latitudeDeg: -27.47, longitudeDeg: 153.03 } },
  { date: "1975-12-31", ianaTz: "Europe/London", timePrecision: "exact", localTime: "23:58", location: { latitudeDeg: 51.5, longitudeDeg: -0.12 } },
  { date: "2001-02-28", ianaTz: "Asia/Kolkata", timePrecision: "exact", localTime: "06:10", location: { latitudeDeg: 28.6, longitudeDeg: 77.2 } },
  { date: "1983-09-09", ianaTz: "America/New_York", timePrecision: "unknown" },
];

describe("denylist self-check", () => {
  it("catches vocabulary but not ordinary words", () => {
    for (const bad of ["the Moon is in your fifth house", "Mercury retrograde", "a trine to your Sun", "nakshatra", "your birth chart"]) {
      expect(DENY_RE.test(bad), bad).toBe(true);
    }
    for (const fine of ["Sunday could be a good day to prepare your applications", "A good day to organise your materials", "Reach out to a friend"]) {
      expect(DENY_RE.test(fine), fine).toBe(false);
    }
  });
});

describe("theme catalogue", () => {
  it("has no astrology vocabulary or symbols in ids or descriptions", () => {
    for (const t of THEME_CATALOGUE) {
      expect(DENY_RE.test(t.id.replace(/[._]/g, " ")), t.id).toBe(false);
      expect(DENY_RE.test(t.description), `${t.id}: ${t.description}`).toBe(false);
      expect(SYMBOLS_RE.test(t.id + t.description), t.id).toBe(false);
    }
  });

  it("is structurally valid and makes no outcome promises", () => {
    expect(new Set(THEME_CATALOGUE.map((t) => t.id)).size).toBe(THEME_CATALOGUE.length);
    for (const t of THEME_CATALOGUE) {
      expect(LIFE_AREAS).toContain(t.lifeArea);
      expect(t.allowedGuidanceKinds).toContain(t.defaultGuidanceKind);
      for (const k of t.allowedGuidanceKinds) expect(GUIDANCE_KINDS).toContain(k);
      expect(t.bannedUses).toEqual([...BANNED_USES]);
      expect(t.description).not.toMatch(/\b(will|guarantee\w*|lucky|destiny|doomed|certain)\b/i);
    }
  });

  it("finance themes are framed as reflection only", () => {
    for (const t of THEME_CATALOGUE.filter((x) => x.lifeArea === "finance_reflection")) {
      expect(t.allowedGuidanceKinds.every((k) => k === "review" || k === "reflect")).toBe(true);
    }
  });
});

describe("every theme id referenced by a ruleset exists in the catalogue", () => {
  it("covers aspect, house, dasha, tara and chandra tables", () => {
    const w = PROFILES.western_tropical_v0;
    const v = PROFILES.vedic_sidereal_v0;
    if (w.profileId !== "western_tropical_v0" || v.profileId !== "vedic_sidereal_v0") throw new Error("profile mix-up");
    const ids = [
      ...w.aspectRules.map((r) => r.themeId),
      ...w.moonHouseRules.map((r) => r.themeId),
      ...Object.values(v.dasha.lordThemes),
      ...v.tara.themeByCount,
      v.chandra.favourableThemeId,
      v.chandra.unfavourableThemeId,
    ];
    for (const id of ids) expect(isKnownThemeId(id), id).toBe(true);
  });
});

describe("generated output sweep (60 days x 4 births x both profiles)", () => {
  it("every generated id and expression text passes the denylist", () => {
    const seen = new Set<string>();
    for (const birth of BIRTHS) {
      for (let i = 0; i < 60; i++) {
        const date = addDaysToDate("2026-12-01", i);
        const r = compareProfiles(birth, { date, ianaTz: "Australia/Sydney" }, adapter);
        if (!r.ok) throw new Error(`${r.error.code} ${r.error.message}`);
        for (const profile of [r.value.western_tropical_v0, r.value.vedic_sidereal_v0]) {
          for (const e of toExpressionThemes(profile.day.context)) {
            seen.add(e.id);
            expect(isKnownThemeId(e.id)).toBe(true);
            const text = `${e.id.replace(/[._]/g, " ")} ${e.description} ${e.lifeArea} ${e.guidanceKind}`;
            expect(DENY_RE.test(text), text).toBe(false);
            expect(SYMBOLS_RE.test(text)).toBe(false);
          }
        }
      }
    }
    expect(seen.size).toBeGreaterThanOrEqual(8); // the sweep must exercise a spread of themes
  });
});
