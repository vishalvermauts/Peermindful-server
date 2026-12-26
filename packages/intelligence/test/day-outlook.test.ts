import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { THEME_CATALOGUE, type ExpressionTheme } from "@peermindful/astro-engine";
import {
  cardKind, composeDailyInsight, containsAstrologyTerm, deriveDayOutlook, deriveTimingPeriod, renderInsightTemplate, validateReply, type TimingDay,
} from "../src/index.js";
import { baseInput, theme } from "./fixtures.js";

/**
 * KI-036: every day has a day outlook. A day with no theme at or above 0.3 takes the period of the next themed day, so a user
 * with personal timing always has timing material for the Today card. Themes add specifics on top; they never change the
 * period of a themed day.
 */

const day = (date: string, ...themes: ExpressionTheme[]): TimingDay => ({ date, themes });
const kind = (guidanceKind: ExpressionTheme["guidanceKind"], strength = 0.8): ExpressionTheme =>
  theme(`t.${guidanceKind}.${strength}`, { guidanceKind, strength });

interface EngineDay { date: string; themes: { id: string; strength: number; guidanceKind: ExpressionTheme["guidanceKind"] }[] }
const engineDays: EngineDay[] = JSON.parse(readFileSync(new URL("./fixtures/dob-only-engine-days.json", import.meta.url), "utf8")).days;
const asTimingDay = (d: EngineDay): TimingDay => ({
  date: d.date,
  themes: d.themes.map((t) => theme(t.id, { strength: t.strength, guidanceKind: t.guidanceKind })),
});

describe("deriveDayOutlook", () => {
  it("a themed day uses its own period and reports the theme as its source", () => {
    const outlook = deriveDayOutlook([day("2026-12-20", kind("act")), day("2026-12-21", kind("act"))], "2026-12-20");
    expect(outlook).toMatchObject({ label: "Building", source: "theme", until: null, position: "early" });
  });

  it("a quiet day takes the period of the next themed day (baseline)", () => {
    const days = [day("2026-12-18"), day("2026-12-19"), day("2026-12-20", kind("rest")), day("2026-12-21", kind("act"))];
    const outlook = deriveDayOutlook(days, "2026-12-18");
    expect(outlook).toMatchObject({ label: "Pausing", source: "baseline", until: "2026-12-20", position: "late" });
  });

  it("a quiet day with no themed day ahead inside the computed days has no outlook", () => {
    expect(deriveDayOutlook([day("2026-12-18"), day("2026-12-19")], "2026-12-18")).toBeNull();
  });

  it("no computed day for today means no outlook", () => {
    expect(deriveDayOutlook([day("2026-12-19", kind("act"))], "2026-12-18")).toBeNull();
  });

  it("a themed day keeps its own period even when the following days belong to another one", () => {
    const days = [day("2026-12-20", kind("prepare")), day("2026-12-21", kind("prepare")), day("2026-12-22", kind("rest"))];
    expect(deriveDayOutlook(days, "2026-12-20")).toMatchObject({ label: "Preparing", source: "theme", until: "2026-12-21" });
    expect(deriveDayOutlook(days, "2026-12-21")).toMatchObject({ label: "Preparing", source: "theme", until: "2026-12-21", position: "last" });
  });

  it("a quiet day before a themed day does not change that day's own period", () => {
    const days = [day("2026-12-19"), day("2026-12-20", kind("prepare")), day("2026-12-21", kind("review"))];
    expect(deriveDayOutlook(days, "2026-12-19")).toMatchObject({ label: "Preparing", source: "baseline", until: "2026-12-20" });
    expect(deriveDayOutlook(days, "2026-12-20")).toMatchObject({ label: "Preparing", source: "theme", until: "2026-12-20", position: "last" });
  });

  it("period boundaries: the last day of a run is the last day before the next period", () => {
    const days = [
      day("2026-12-20", kind("rest")), day("2026-12-21", kind("reflect")), day("2026-12-22", kind("rest")),
      day("2026-12-23", kind("act")), day("2026-12-24", kind("act")),
    ];
    expect(deriveDayOutlook(days, "2026-12-20")).toMatchObject({ label: "Pausing", until: "2026-12-22", position: "late" });
    expect(deriveDayOutlook(days, "2026-12-21")).toMatchObject({ label: "Pausing", until: "2026-12-22", position: "late" });
    expect(deriveDayOutlook(days, "2026-12-22")).toMatchObject({ label: "Pausing", until: "2026-12-22", position: "last" });
    expect(deriveDayOutlook(days, "2026-12-23")).toMatchObject({ label: "Building", until: null, position: "early" });
    const withEnd = [...days, day("2026-12-25", kind("review"))];
    expect(deriveDayOutlook(withEnd, "2026-12-23")).toMatchObject({ label: "Building", until: "2026-12-24", position: "late" });
    expect(deriveDayOutlook(withEnd, "2026-12-24")).toMatchObject({ label: "Building", until: "2026-12-24", position: "last" });
  });

  it("position follows the days left before the next period: early, middle, late, last", () => {
    const run = (n: number): TimingDay[] => [
      ...Array.from({ length: n }, (_, i) => day(`2026-12-${String(20 + i).padStart(2, "0")}`, kind("review"))),
      day(`2026-12-${String(20 + n).padStart(2, "0")}`, kind("act")),
    ];
    expect(deriveDayOutlook(run(8), "2026-12-20")?.position).toBe("early"); // 7 days left
    expect(deriveDayOutlook(run(4), "2026-12-20")?.position).toBe("middle"); // 4 days left
    expect(deriveDayOutlook(run(3), "2026-12-20")?.position).toBe("late"); // 2 days left
    expect(deriveDayOutlook(run(2), "2026-12-20")?.position).toBe("late"); // 1 day left
    expect(deriveDayOutlook(run(1), "2026-12-20")?.position).toBe("last"); // today is the last day
    expect(deriveDayOutlook(run(3), "2026-12-21")?.position).toBe("late"); // 1 day left from the second day
  });

  it("the end is unknown when the period runs past the computed days: no end date is guessed", () => {
    const outlook = deriveDayOutlook([day("2026-12-20", kind("review")), day("2026-12-21", kind("review"))], "2026-12-20");
    expect(outlook).toMatchObject({ label: "Clearing", until: null, position: "early" });
    expect(deriveTimingPeriod([day("2026-12-20", kind("review")), day("2026-12-21", kind("review"))], "2026-12-20")).toBeNull();
  });

  it("the plain description is non-empty, suggestive and free of engine vocabulary", () => {
    const outlook = deriveDayOutlook([day("2026-12-20", kind("prepare")), day("2026-12-21", kind("act"))], "2026-12-20");
    expect(outlook?.plainDescription.length ?? 0).toBeGreaterThan(20);
    expect(containsAstrologyTerm(outlook?.plainDescription ?? "")).toBe(false);
  });
});

describe("baseline outlook over real engine output (DOB-only user, 60 days)", () => {
  it("every day from the first day for 60 days has an outlook, with the window the API reads (31 days)", () => {
    const sources = new Set<string>();
    for (let start = 0; start < 60; start += 1) {
      const window = engineDays.slice(start, start + 31).map(asTimingDay);
      const outlook = deriveDayOutlook(window, window[0]?.date ?? "");
      expect(outlook, `day ${engineDays[start]?.date}`).not.toBeNull();
      expect(["Preparing", "Building", "Pausing", "Clearing"]).toContain(outlook?.label);
      expect(containsAstrologyTerm(outlook?.plainDescription ?? "")).toBe(false);
      sources.add(outlook?.source ?? "none");
    }
    // The fixture has quiet days (2026-12-18 and 12-19 are quiet), so the baseline is exercised, not only the themed path.
    expect(sources).toEqual(new Set(["theme", "baseline"]));
  });

  it("a quiet first day (2026-12-18) gets a baseline period and a position", () => {
    const window = engineDays.slice(0, 31).map(asTimingDay);
    expect(deriveDayOutlook(window, "2026-12-18")).toMatchObject({ label: "Pausing", source: "baseline", until: "2026-12-20", position: "late" });
  });
});

describe("the outlook reaches the insight plan for a user with no goal and no theme today", () => {
  it("a quiet day with a day outlook composes a full card, not a starter card", () => {
    const outlook = deriveDayOutlook([day("2026-12-19"), day("2026-12-20", kind("rest"))], "2026-12-19");
    const plan = composeDailyInsight(baseInput({
      goals: [], memories: [], timing: undefined, dayOutlook: outlook ?? undefined,
      preferences: { timingEnabled: true, allowGeneralThemes: false },
    }));
    expect(plan.kind).toBe("insight");
    expect(plan.timing).toBeUndefined();
    expect(plan.outlook?.label).toBe("Pausing");
    expect(cardKind(plan)).toBe("full");
  });

  it("the outlook is ignored when the user's timing layer is off", () => {
    const outlook = deriveDayOutlook([day("2026-12-19"), day("2026-12-20", kind("rest"))], "2026-12-19");
    const plan = composeDailyInsight(baseInput({ goals: [], memories: [], timing: undefined, dayOutlook: outlook ?? undefined, preferences: { timingEnabled: false, allowGeneralThemes: false } }));
    expect(plan.outlook).toBeUndefined();
  });

  it("renders and validates cleanly when the user has only a day outlook (no priorities, no goals, no day theme)", () => {
    const outlook = deriveDayOutlook([day("2026-12-19"), day("2026-12-20", kind("rest"))], "2026-12-19");
    const plan = composeDailyInsight(baseInput({
      priorities: [], goals: [], memories: [], patterns: [], checkIns: [], timing: undefined,
      dayOutlook: outlook ?? undefined,
      preferences: { timingEnabled: true, allowGeneralThemes: false },
    }));
    expect(plan.kind).toBe("insight");
    expect(plan.action).toBeUndefined();
    expect(plan.timing).toBeUndefined();
    expect(plan.observations).toEqual([]);
    const reply = renderInsightTemplate(plan, "2026-12-19:dob-only");
    expect(reply).not.toBeNull();
    expect(reply?.text.length ?? 0).toBeGreaterThan(20);
    expect(reply?.whyText).toContain("your Pausing stretch");
    const verdict = validateReply([...(reply?.sentences ?? []), ...(reply?.why ?? [])], {
      allowedEvidence: plan.evidence,
      timingAllowed: plan.timing !== undefined || plan.outlook !== undefined,
      maxWords: plan.maxWords,
    });
    expect(verdict.ok, JSON.stringify(verdict.violations)).toBe(true);
  });

  it("every catalogue description passes the reply check as the day's own sentence, with timing evidence only (KI-108)", () => {
    // With no goal or priority the insight is "Today: <description>." citing only the timing profile; a description that
    // reads as a claim about the person ("someone you have been meaning to contact") failed the whole day with HTTP 500.
    const timingRef = { class: "symbolic_timing" as const, sourceId: "tc_test" };
    for (const t of THEME_CATALOGUE) {
      const sentence = { text: `Today: ${t.description.replace(/[\s.!?;:,]+$/u, "")}.`, evidence: [timingRef] };
      const why = { text: "The timing comes from your birth details.", evidence: [timingRef] };
      const verdict = validateReply([sentence, why], { allowedEvidence: [timingRef], timingAllowed: true, maxWords: 80 });
      expect(verdict.ok, `${t.id}: ${JSON.stringify(verdict.violations)}`).toBe(true);
    }
  });
});
