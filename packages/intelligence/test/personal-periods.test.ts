import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { ExpressionTheme } from "@peermindful/astro-engine";
import { deriveDayOutlook, type TimingDay } from "../src/index.js";
import { theme } from "./fixtures.js";

/**
 * A45 (KI-038 follow-up): periods must come from each person's own engine output. The fixture holds 60 days of engine output
 * for five different birth dates (two unknown-time, one exact-time, two synthetic). Two people can share one period end by
 * chance, but the five together must not share the same period boundaries over 60 days.
 */

interface FixtureDay { date: string; themes: { id: string; strength: number; guidanceKind: ExpressionTheme["guidanceKind"] }[] }
interface FixtureFile { people: Record<string, { days: FixtureDay[] }> }
const fixture: FixtureFile = JSON.parse(readFileSync(new URL("./fixtures/five-dob-engine-days.json", import.meta.url), "utf8"));

const WINDOW_DAYS = 60;

function outlookSeries(days: readonly FixtureDay[]): { label: string; until: string | null }[] {
  const timingDays: TimingDay[] = days.map((d) => ({
    date: d.date,
    themes: d.themes.map((t) => theme(t.id, { strength: t.strength, guidanceKind: t.guidanceKind })),
  }));
  return days.slice(0, WINDOW_DAYS).map((d) => {
    const outlook = deriveDayOutlook(timingDays, d.date);
    return outlook === null ? { label: "none", until: null } : { label: outlook.label, until: outlook.until };
  });
}

const series = Object.fromEntries(Object.entries(fixture.people).map(([name, person]) => [name, outlookSeries(person.days)]));
const names = Object.keys(series);

describe("personal periods over 60 days", () => {
  it("the fixture covers five different people with 60 days each", () => {
    expect(names).toHaveLength(5);
    for (const name of names) expect(series[name]).toHaveLength(WINDOW_DAYS);
  });

  it("no two people share the same period boundaries on most days (both label and end)", () => {
    for (let i = 0; i < names.length; i += 1) {
      for (let j = i + 1; j < names.length; j += 1) {
        const a = series[names[i] as string] ?? [];
        const b = series[names[j] as string] ?? [];
        const sameBoth = a.filter((o, k) => o.label === b[k]?.label && o.until === b[k]?.until).length;
        expect(sameBoth, `${names[i]} vs ${names[j]}`).toBeLessThanOrEqual(WINDOW_DAYS / 3);
      }
    }
  });

  it("the five people do not all share one period sequence", () => {
    const sequences = new Set(names.map((name) => JSON.stringify(series[name])));
    expect(sequences.size).toBe(names.length);
  });
});
