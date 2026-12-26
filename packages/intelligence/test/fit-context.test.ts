import { describe, expect, it } from "vitest";
import { buildInsightPrompt, buildTodayCardPrompt, composeDailyInsight, starterCard, type FitSummary } from "../src/index.js";
import { baseInput } from "./fixtures.js";

/** A51: the "did it fit" summary is context for the card. Counts only; the prompt must not carry anything else. */
const fit: FitSummary = {
  windowDays: 14,
  total: 3,
  overall: { yes: 1, partly: 1, no: 1 },
  bySeason: [{ season: "Building", yes: 1, partly: 0, no: 1 }, { season: "Pausing", yes: 0, partly: 1, no: 0 }],
  byDayLabel: [{ dayLabel: "Steady", yes: 1, partly: 1, no: 0 }],
};

function contextOf(user: string): Record<string, unknown> {
  const match = /<context>([\s\S]*?)<\/context>/.exec(user);
  if (!match) throw new Error("no context block");
  return JSON.parse(match[1]!) as Record<string, unknown>;
}

describe("the fit summary in the card prompt (A51)", () => {
  it("is included as recent_fit, with counts by season and day label and no other fields", () => {
    const plan = composeDailyInsight(baseInput({ fit, preferences: { timingEnabled: true, allowGeneralThemes: true }, dayOutlook: undefined }));
    expect(plan.kind).toBe("insight");
    const prompt = buildTodayCardPrompt(plan);
    const recent = contextOf(prompt.user).recent_fit as Record<string, unknown>;
    expect(recent).toEqual({
      window_days: 14,
      answers: 3,
      overall: { yes: 1, partly: 1, no: 1 },
      by_season: [{ season: "Building", yes: 1, partly: 0, no: 1 }, { season: "Pausing", yes: 0, partly: 1, no: 0 }],
      by_day_label: [{ day_label: "Steady", yes: 1, partly: 1, no: 0 }],
    });
    expect(prompt.system).toContain("recent_fit");
    expect(prompt.system).toMatch(/Never mention the counts/);
  });

  it("is absent when there are no answers in the window", () => {
    const plan = composeDailyInsight(baseInput({ fit: { ...fit, total: 0, overall: { yes: 0, partly: 0, no: 0 }, bySeason: [], byDayLabel: [] } }));
    expect(plan.kind).toBe("insight");
    expect(plan.kind === "insight" && plan.fit).toBeUndefined();
    expect(contextOf(buildTodayCardPrompt(plan).user)).not.toHaveProperty("recent_fit");
  });

  it("the general insight prompt carries the same summary", () => {
    const plan = composeDailyInsight(baseInput({ fit }));
    expect(plan.kind).toBe("insight");
    if (plan.kind !== "insight") return;
    expect(buildInsightPrompt(plan).user).toContain("recent_fit");
  });
});

describe("starter card copy (A51)", () => {
  it("asks for a two-line check-in or Companion and never for a goal", () => {
    const plan = composeDailyInsight(baseInput({ goals: [], memories: [], timing: undefined, priorities: [{ id: "pri-1", lifeArea: "career", label: "Career", rank: 1 }] }));
    expect(plan.kind).toBe("insight");
    if (plan.kind !== "insight") return;
    const card = starterCard(plan);
    expect(card.teaser).toMatch(/tomorrow's page will start from your words\.$/);
    expect(card.teaser).toContain("Write a two-line check-in, or talk with Companion");
    expect(card.teaser).not.toMatch(/add one goal/i);
  });
});
