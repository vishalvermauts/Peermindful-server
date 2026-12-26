import { describe, expect, it } from "vitest";
import { cardKind, composeDailyInsight, validateTodayCard, type TodayCardDraft } from "../src/index.js";
import { baseInput, careerTheme, timingInput } from "./fixtures.js";

/**
 * DEC-070: a user with ready personal timing and a priority, and no goal, gets a full outlook card. Goals are optional.
 */

const outlookDraft = (over: Partial<TodayCardDraft> = {}): TodayCardDraft => ({
  area: "work",
  headline: "A day for getting ready, not starting",
  teaser: "Today could be a good day to get ready for something that matters at work, with the big decisions left for later. It might suit gathering materials and sorting what you already have.",
  highlight_phrase: "",
  highlight_source: "",
  story: [
    "Today could be a good day to get ready for something at work. Nothing needs to be finished, and the day does not need to be big. Steady preparation, such as gathering materials and sorting what is already done, tends to suit a day like this. Start where it feels easiest and stop when it stops being useful.",
    "These suggestions follow your personal timing profile and the priority you chose. It describes a suggested pace for the day, not a fact about you or a forecast of what will happen. You can set it aside at any time, and nothing here depends on goals you have not yet written down.",
    "One concrete suggestion for today: choose a single piece of work preparation and give it thirty minutes. You might find that a short, focused session is enough, and that the rest can wait for the next good window. Keep the aim small so the day feels usable rather than heavy.",
    "Context matters here, and the outlook is only a starting point for your own judgement about what the day needs. Think about the small preparation you could finish before the end of this week, and keep the list short enough to really complete. What is one piece of preparation you could finish before the end of this week?",
  ],
  try: ["Gather materials", "Sort old notes", "Plan one step"],
  skip: ["Overloading the list", "Starting everything", "Waiting for perfect"],
  area_lines: {
    work: "Worth gathering the materials for your next task.",
    people: "Try asking a colleague for a quick view.",
    home: "Leave room to clear one surface and set up your workspace.",
    energy: "Go easy on the preparation and keep it short and steady.",
  },
  ...over,
});
const codes = (d: TodayCardDraft): string[] => validateTodayCard(d, new Map(), { outlook: true }).map((v) => v.code);

describe("DEC-070: no-goal outlook", () => {
  it("a timing theme with no goal is a full-card plan with no goal action and no quotable material", () => {
    const plan = composeDailyInsight(baseInput({ goals: [], memories: [] }));
    expect(plan.kind).toBe("insight");
    expect(plan.timing?.themeId).toBe(careerTheme.id);
    expect(plan.action).toBeUndefined();
    expect(cardKind(plan)).toBe("full");
  });

  it("a priority with no timing and no notes is the starter card, not a blank page", () => {
    const plan = composeDailyInsight(baseInput({ goals: [], memories: [], timing: timingInput([]) }));
    expect(plan.kind).toBe("insight");
    expect(cardKind(plan)).toBe("starter");
  });

  it("the outlook draft passes the validator", () => {
    expect(codes(outlookDraft())).toEqual([]);
  });

  it("still rejects astrology vocabulary anywhere on the page", () => {
    expect(codes(outlookDraft({ teaser: "Mercury is in retrograde today, so it could be a slow day at work for planning." }))).toContain("astrology_term");
    expect(codes(outlookDraft({ area_lines: { ...outlookDraft().area_lines, energy: "Could be a good day for a sidereal rest." } }))).toContain("astrology_term");
  });

  it("still rejects deterministic predictions and outcomes", () => {
    const predicted = codes(outlookDraft({ teaser: "Today you will land the role at work, and it could be a good day for planning." }));
    expect(predicted.some((c) => c === "deterministic_prediction" || c === "high_stakes_outlook")).toBe(true);
    expect(codes(outlookDraft({ teaser: "Today is a guaranteed win for your work, and it could be a good day to plan." }))).not.toEqual([]);
  });

  it("an outlook that names a high-stakes outcome is refused", () => {
    expect(codes(outlookDraft({ teaser: "Today could be a good day to sign the investment at work, and it might suit a quick decision." }))).toContain("high_stakes_outlook");
  });

  it("an outlook with no suggestive phrasing is refused", () => {
    expect(codes(outlookDraft({ headline: "Work is happening today", teaser: "Work is happening, and the day is set for planning." }))).toContain("outlook_not_suggestive");
  });
});
