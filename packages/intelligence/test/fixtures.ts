import type { ExpressionTheme } from "@peermindful/astro-engine";
import type { DailyInsightInput, Goal, MemoryItem, TimingInput } from "../src/index.js";

/** All content below is SYNTHETIC test data. */

export const careerGoal: Goal = {
  id: "goal-career", title: "Move into a product role", lifeArea: "career", status: "active",
  epistemicStatus: "user_stated", nextStep: "Update the projects section of my CV",
};
export const wellbeingGoal: Goal = {
  id: "goal-well", title: "Sleep at a regular time", lifeArea: "wellbeing", status: "active", epistemicStatus: "user_confirmed",
};
export const relationshipsGoal: Goal = {
  id: "goal-rel", title: "Call my sister more often", lifeArea: "relationships", status: "active", epistemicStatus: "user_stated",
  nextStep: "Book a Sunday call",
};

export const careerMemory: MemoryItem = {
  id: "mem-1", content: "Applications feel easier after I draft them the night before", epistemicStatus: "user_stated",
  sensitivity: "normal", observedAt: "2026-12-10T09:00:00Z", lifeArea: "career",
};

export function theme(id: string, overrides: Partial<ExpressionTheme> = {}): ExpressionTheme {
  const base: ExpressionTheme = {
    id, strength: 0.7, lifeArea: "career", guidanceKind: "prepare", allowedGuidanceKinds: ["prepare", "review"],
    description: "A good day to get ready for something that matters at work: organise your materials, plan the next steps or rehearse.",
    bannedUses: ["health", "medication", "pregnancy", "death", "legal", "investment", "relationship_outcome", "employment_outcome"],
  };
  return { ...base, ...overrides };
}

export const careerTheme = theme("career.preparation_window");

export const timingInput = (themes: readonly ExpressionTheme[], windowDate = "2026-12-20"): TimingInput => ({
  themes, calculationRunId: "run-123", profileId: "internal_profile_x", rulesetVersion: "9.9.9", windowDate,
});

type Overrides = { [K in keyof DailyInsightInput]?: DailyInsightInput[K] | undefined };

/** 2026-12-20 is a Sunday. Passing `undefined` for a key removes it from the defaults. */
export function baseInput(overrides: Overrides = {}): DailyInsightInput {
  const merged: Record<string, unknown> = {
    today: "2026-12-20",
    priorities: [{ id: "pri-career", lifeArea: "career", label: "Career", rank: 1 }],
    goals: [careerGoal],
    memories: [careerMemory],
    patterns: [],
    checkIns: [],
    preferences: { timingEnabled: true },
    timing: timingInput([careerTheme]),
    promptVersion: "prompt-test-1",
    ...overrides,
  };
  for (const key of Object.keys(merged)) if (merged[key] === undefined) delete merged[key];
  return merged as unknown as DailyInsightInput;
}
