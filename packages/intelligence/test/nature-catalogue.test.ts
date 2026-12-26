import { describe, expect, it } from "vitest";
import { computeNatal, computeNatureFactors, PROFILES, SwissEphemerisAdapter, type BirthInput, type NatureFactors } from "@peermindful/astro-engine";
import {
  containsAstrologyTerm, NATURE_AXES, NATURE_TENSIONS, NATURE_THEMES, natureThemesFor, validateNatureCopy, type NatureAxis, type NatureTheme,
} from "../src/index.js";

/** The trait library: distinct titles, the same checks as written copy, no contradiction, and different people differ. */

const ALL: readonly NatureTheme[] = [...NATURE_THEMES, ...Object.values(NATURE_TENSIONS)];
const BY_ID = new Map(ALL.map((t) => [t.id, t]));
const AXES = Object.keys(NATURE_AXES) as NatureAxis[];
const adapter = new SwissEphemerisAdapter();

function natureOf(birth: BirthInput): NatureFactors {
  const natal = computeNatal(adapter, PROFILES.western_tropical_v0, birth);
  if (!natal.ok) throw new Error(natal.error.code);
  return computeNatureFactors(natal.value);
}

/** Both poles of one axis, or a pole beside that axis's tension trait, among the given trait ids. */
function contradictions(ids: readonly string[]): string[] {
  const poles = new Set(ids.map((id) => BY_ID.get(id)?.pole).filter((p) => p !== undefined));
  return AXES.filter((axis) => {
    const [a, b] = NATURE_AXES[axis];
    return (poles.has(a) && poles.has(b)) || (ids.includes(`tension.${axis}`) && (poles.has(a) || poles.has(b)));
  });
}

/** Seeded generator, so a failure can be run again. Synthetic birth records only. */
function samples(count: number, exact: boolean): BirthInput[] {
  let seed = 20261224;
  const next = (n: number): number => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor((seed / 4294967296) * n);
  };
  const two = (n: number): string => String(n).padStart(2, "0");
  return Array.from({ length: count }, () => {
    const date = `${1950 + next(58)}-${two(1 + next(12))}-${two(1 + next(28))}`;
    if (!exact) return { date, ianaTz: "UTC", timePrecision: "unknown" as const };
    return {
      date, ianaTz: "UTC", timePrecision: "exact" as const, localTime: `${two(next(24))}:${two(next(60))}`,
      location: { latitudeDeg: next(110) - 50, longitudeDeg: next(360) - 180 },
    };
  });
}

describe("nature trait library", () => {
  it("has a distinct title and description for every trait", () => {
    expect(new Set(ALL.map((t) => t.title.toLowerCase())).size).toBe(ALL.length);
    expect(new Set(ALL.map((t) => t.description)).size).toBe(ALL.length);
    expect(new Set(ALL.map((t) => t.id)).size).toBe(ALL.length);
  });

  it("holds every seed to the checks for written copy", () => {
    for (const t of ALL) {
      expect(validateNatureCopy([{ id: t.id, title: t.title, body: t.description }], [t.id]), t.id).toEqual([]);
      expect(containsAstrologyTerm(`${t.title}. ${t.description}`), t.id).toBe(false);
      expect(`${t.title} ${t.description}`, t.id).not.toMatch(/n['’]t\b|['’](?:re|ve|ll|m|d)\b|\bit['’]s\b/i);
    }
  });

  it("names both sides of every opposed pair in the library", () => {
    for (const axis of AXES) {
      for (const pole of NATURE_AXES[axis]) expect(NATURE_THEMES.some((t) => t.pole === pole), pole).toBe(true);
      expect(NATURE_TENSIONS[axis].id).toBe(`tension.${axis}`);
    }
  });

  it("turns two opposed traits into one tension trait, in the first one's place", () => {
    for (const axis of AXES) {
      const [x, y] = NATURE_AXES[axis];
      const a = NATURE_THEMES.find((t) => t.pole === x)!;
      const b = NATURE_THEMES.find((t) => t.pole === y)!;
      const other = NATURE_THEMES.find((t) => t.pole === undefined)!;
      const factors = [a, other, b].map((t, i) => ({ id: t.id, weight: 1 - i / 10, sources: [] }));
      const shown = natureThemesFor({ profileId: "western_tropical_v0", timePrecision: "exact", excluded: [], factors });
      expect(shown.map((t) => t.id), axis).toEqual([`tension.${axis}`, other.id]);
    }
  });
});

describe("sketches across many synthetic people", () => {
  for (const exact of [true, false]) {
    const label = exact ? "with birth time and place" : "with a birth date only";
    it(`never contradict themselves and do not repeat the same top three, ${label}`, () => {
      const people = samples(1500, exact).map((b) => natureThemesFor(natureOf(b)));
      const counts = new Map<string, number>();
      for (const shown of people) {
        const ids = shown.map((t) => t.id);
        expect(contradictions(ids), ids.join()).toEqual([]);
        expect(shown.length, ids.join()).toBeGreaterThanOrEqual(2);
        for (const t of shown.slice(0, 3)) counts.set(t.title, (counts.get(t.title) ?? 0) + 1);
      }
      const [title, most] = [...counts].sort((a, b) => b[1] - a[1])[0]!;
      // Without a birth time the Mercury, Venus and Mars traits are four-way, so more people share one.
      expect(most / people.length, title).toBeLessThan(exact ? 0.2 : 0.3);
      expect(new Set(people.map((p) => p.slice(0, 3).map((t) => t.id).join())).size / people.length).toBeGreaterThan(exact ? 0.9 : 0.5);
    }, 30_000);
  }

  it("gives the six golden personas different top traits", () => {
    // The synthetic birth records of astro-engine/test/golden-personas.ts that the golden evaluation runs.
    const exact = (date: string, localTime: string, ianaTz: string, latitudeDeg: number, longitudeDeg: number): BirthInput =>
      ({ date, localTime, ianaTz, timePrecision: "exact", location: { latitudeDeg, longitudeDeg } });
    const personas: Readonly<Record<string, BirthInput>> = {
      london: exact("1990-01-15", "08:20", "Europe/London", 51.5074, -0.1278),
      sydney: exact("1985-07-22", "16:45", "Australia/Sydney", -33.8688, 151.2093),
      mumbai: exact("1993-11-05", "05:50", "Asia/Kolkata", 19.076, 72.8777),
      newyork: exact("1998-04-05", "03:15", "America/New_York", 40.7128, -74.006),
      reykjavik: exact("1996-06-21", "23:10", "Atlantic/Reykjavik", 64.1466, -21.9426),
      auckland: { date: "1993-03-21", ianaTz: "Pacific/Auckland", timePrecision: "unknown" },
    };
    const top = Object.entries(personas).map(([key, birth]) => {
      const titles = natureThemesFor(natureOf(birth)).slice(0, 3).map((t) => t.title);
      if (process.env.GOLDEN_REPORT) process.stdout.write(`${key}: ${titles.join(" | ")}\n`);
      return titles;
    });
    // Two of the six were born a month apart and truly share a first trait, so the whole top three must differ.
    expect(new Set(top.map((t) => [...t].sort().join("|"))).size).toBe(top.length);
    expect(new Set(top.map((t) => t[0])).size).toBeGreaterThanOrEqual(5);
    expect(new Set(top.flat()).size).toBeGreaterThanOrEqual(14);
  });
});
