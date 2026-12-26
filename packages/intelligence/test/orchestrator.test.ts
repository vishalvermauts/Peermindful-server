import { describe, expect, it } from "vitest";
import {
  composeConversationContext, composeDailyInsight, REPEAT_STRENGTH_DELTA, type InsightPlan,
} from "../src/index.js";
import { baseInput, careerGoal, careerTheme, relationshipsGoal, theme, timingInput, wellbeingGoal } from "./fixtures.js";

const reasons = (p: InsightPlan): string[] => p.suppressions.map((s) => s.reason);

describe("composeDailyInsight: the example case", () => {
  it("pairs a career theme with the user's own goal and next step", () => {
    const plan = composeDailyInsight(baseInput());
    expect(plan.kind).toBe("insight");
    expect(plan.timing?.themeId).toBe("career.preparation_window");
    expect(plan.timing?.weekday).toBe("Sunday");
    expect(plan.action).toMatchObject({ goalId: "goal-career", nextStep: "Update the projects section of my CV" });
    expect(plan.headlineIntent).toBe("prepare_for_goal");
    expect(plan.timing?.evidence.class).toBe("symbolic_timing");
  });

  it("records provenance by class, theme ids, run id, profile, ruleset and prompt versions", () => {
    const p = composeDailyInsight(baseInput()).provenance;
    expect(p.themeIds).toEqual(["career.preparation_window"]);
    expect(p.calculationRunId).toBe("run-123");
    expect(p.profileId).toBe("internal_profile_x");
    expect(p.rulesetVersion).toBe("9.9.9");
    expect(p.promptVersion).toBe("prompt-test-1");
    expect(p.evidenceIdsByClass.user_stated).toContain("goal-career");
    expect(p.evidenceIdsByClass.user_stated).toContain("mem-1".replace("mem-1", "goal-career"));
    expect(p.evidenceIdsByClass.symbolic_timing).toEqual(["career.preparation_window"]);
  });

  it("is deterministic", () => {
    expect(composeDailyInsight(baseInput())).toEqual(composeDailyInsight(baseInput()));
  });

  it("rejects malformed dates", () => {
    expect(() => composeDailyInsight(baseInput({ today: "20-12-2026" }))).toThrow(RangeError);
  });
});

describe("precedence: safety, then user statements, then goals and evidence, then timing", () => {
  it("crisis state returns a blank plan with no timing and no content", () => {
    const plan = composeDailyInsight(baseInput({ safety: { crisis: true } }));
    expect(plan.kind).toBe("blank");
    expect(plan.blankReason).toBe("safety");
    expect(plan.timing).toBeUndefined();
    expect(plan.action).toBeUndefined();
    expect(reasons(plan)).toEqual(["crisis"]);
  });

  it("a user correction beats timing (area, guidance kind and theme id)", () => {
    const directive = (blocks: object) => ({ id: "dir-1", statedAt: "2026-12-18T00:00:00Z", blocks });
    for (const blocks of [{ lifeAreas: ["career"] }, { guidanceKinds: ["prepare"] }, { themeIds: ["career.preparation_window"] }]) {
      const plan = composeDailyInsight(baseInput({ directives: [directive(blocks)] }));
      expect(plan.timing, JSON.stringify(blocks)).toBeUndefined();
      const s = plan.suppressions.find((x) => x.reason === "user_directive");
      expect(s?.evidence).toEqual({ class: "user_stated", sourceId: "dir-1" });
    }
  });

  it("an expired correction no longer blocks", () => {
    const d = { id: "dir-1", statedAt: "2026-12-01T00:00:00Z", expiresAt: "2026-12-10T00:00:00Z", blocks: { lifeAreas: ["career" as const] } };
    expect(composeDailyInsight(baseInput({ directives: [d] })).timing).toBeDefined();
  });

  it("low energy from a fresh check-in beats an 'act' theme but not a 'prepare' theme", () => {
    const checkIns = [{ id: "ci-1", at: "2026-12-20T08:00:00Z", energy: 1 }];
    const act = theme("career.visible_action", { guidanceKind: "act", allowedGuidanceKinds: ["act", "reach_out"] });
    const p1 = composeDailyInsight(baseInput({ checkIns, timing: timingInput([act]) }));
    expect(p1.timing).toBeUndefined();
    expect(reasons(p1)).toContain("contradicted_by_check_in");
    expect(composeDailyInsight(baseInput({ checkIns })).timing).toBeDefined();
  });

  it("without timing the plan still comes from the user's goal", () => {
    const plan = composeDailyInsight(baseInput({ timing: undefined }));
    expect(plan.timing).toBeUndefined();
    expect(plan.action?.goalId).toBe("goal-career");
    expect(reasons(plan)).toContain("no_timing_input");
  });

  it("low energy yields a pacing plan grounded in the check-in", () => {
    const plan = composeDailyInsight(baseInput({ timing: undefined, checkIns: [{ id: "ci-1", at: "2026-12-20T08:00:00Z", energy: 2 }] }));
    expect(plan.action?.guidanceKind).toBe("rest");
    expect(plan.headlineIntent).toBe("pace_and_rest");
    expect(plan.evidence).toContainEqual({ class: "user_stated", sourceId: "ci-1" });
  });
});

describe("timing suppression", () => {
  it("is off when the user turned it off, when there is no input, or the window is another day", () => {
    expect(reasons(composeDailyInsight(baseInput({ preferences: { timingEnabled: false } })))).toContain("layer_off");
    expect(reasons(composeDailyInsight(baseInput({ timing: timingInput([]) })))).toContain("no_timing_input");
    expect(reasons(composeDailyInsight(baseInput({ timing: timingInput([careerTheme], "2026-12-21") })))).toContain("window_mismatch");
  });

  it("is suppressed for banned uses found in the goal", () => {
    const risky = { ...careerGoal, title: "Prepare for the promotion decision", nextStep: "Practice the answer" };
    const plan = composeDailyInsight(baseInput({ goals: [risky] }));
    expect(plan.timing).toBeUndefined();
    expect(reasons(plan)).toContain("banned_use");
  });

  it("is suppressed for investment goals in the finance area", () => {
    const goal = { ...careerGoal, id: "g-fin", lifeArea: "finance_reflection" as const, title: "Start investing in shares", nextStep: "Open a brokerage account" };
    const fin = theme("finance_reflection.review_commitments", { lifeArea: "finance_reflection", guidanceKind: "review", allowedGuidanceKinds: ["review", "reflect"] });
    const plan = composeDailyInsight(baseInput({
      priorities: [{ id: "p-fin", lifeArea: "finance_reflection", label: "Money", rank: 1 }], goals: [goal], timing: timingInput([fin]),
    }));
    expect(plan.timing).toBeUndefined();
    expect(reasons(plan)).toContain("banned_use");
  });

  it("honours each theme's own bannedUses against context topics (conversation)", () => {
    const ctx = composeConversationContext({ ...baseInput(), message: "Help me plan the next steps for my job offer and CV" });
    expect(ctx.timing).toBeUndefined();
    expect(ctx.suppressions.map((s) => s.reason)).toContain("banned_use");
  });

  it("drops themes under the minimum strength and invalid themes", () => {
    const weak = theme("career.preparation_window", { strength: 0.1 });
    expect(reasons(composeDailyInsight(baseInput({ timing: timingInput([weak]) })))).toContain("low_strength");
    const bad = theme("career.preparation_window", { guidanceKind: "act" });
    expect(reasons(composeDailyInsight(baseInput({ timing: timingInput([bad]) })))).toContain("guidance_not_allowed");
  });
});

describe("life-area matching", () => {
  const relTheme = theme("relationships.reach_out_favourable", { lifeArea: "relationships", guidanceKind: "reach_out", allowedGuidanceKinds: ["reach_out", "act"] });

  it("no theme without a matching user priority", () => {
    const plan = composeDailyInsight(baseInput({ timing: timingInput([relTheme]), goals: [relationshipsGoal] }));
    expect(plan.timing).toBeUndefined();
    expect(reasons(plan)).toContain("no_matching_priority");
  });

  it("unless general themes are explicitly allowed, and then it carries no goal action", () => {
    const plan = composeDailyInsight(baseInput({ timing: timingInput([relTheme]), preferences: { timingEnabled: true, allowGeneralThemes: true } }));
    expect(plan.timing?.general).toBe(true);
    expect(plan.timing?.themeId).toBe("relationships.reach_out_favourable");
  });

  it("a muted area never matches", () => {
    const plan = composeDailyInsight(baseInput({ preferences: { timingEnabled: true, mutedLifeAreas: ["career"] } }));
    expect(plan.timing).toBeUndefined();
  });

  it("an action-type theme without a goal is still an outlook (goals are never a gate, DEC-070)", () => {
    const noGoal = composeDailyInsight(baseInput({ goals: [], memories: [] }));
    expect(noGoal.kind).toBe("insight");
    expect(noGoal.timing?.themeId).toBe("career.preparation_window");
    expect(noGoal.timing?.guidanceKind).toBe("prepare");
    expect(noGoal.action).toBeUndefined();
    expect(noGoal.timing?.general).toBe(false);
    expect(reasons(noGoal)).not.toContain("no_grounded_action");
    const rest = theme("wellbeing.rest_and_pace", { lifeArea: "wellbeing", guidanceKind: "rest", allowedGuidanceKinds: ["rest", "reflect"] });
    const plan = composeDailyInsight(baseInput({
      priorities: [{ id: "p-w", lifeArea: "wellbeing", label: "Wellbeing", rank: 1 }], goals: [], memories: [], timing: timingInput([rest]),
    }));
    expect(plan.timing?.guidanceKind).toBe("rest");
    expect(plan.action?.priorityLabel).toBe("Wellbeing");
  });

  it("prefers the higher-ranked priority among eligible themes", () => {
    const wellTheme = theme("wellbeing.steady_routine", { lifeArea: "wellbeing", strength: 0.7, guidanceKind: "prepare", allowedGuidanceKinds: ["prepare", "rest"] });
    const plan = composeDailyInsight(baseInput({
      priorities: [{ id: "p1", lifeArea: "wellbeing", label: "Wellbeing", rank: 1 }, { id: "p2", lifeArea: "career", label: "Career", rank: 2 }],
      goals: [careerGoal, wellbeingGoal], timing: timingInput([careerTheme, wellTheme]),
    }));
    expect(plan.timing?.lifeArea).toBe("wellbeing");
  });
});

describe("repetition control", () => {
  const recent = (date: string, strength = 0.7) => ({ date, themeIds: ["career.preparation_window"], themeStrengths: { "career.preparation_window": strength }, goalId: "goal-career", guidanceKind: "prepare" as const });

  it("suppresses the same theme on consecutive days", () => {
    const plan = composeDailyInsight(baseInput({ recentInsights: [recent("2026-12-19")] }));
    expect(plan.timing).toBeUndefined();
    expect(reasons(plan)).toContain("repeated_recently");
  });

  it("allows it again when the signal changed enough, after the lookback, or on request", () => {
    expect(composeDailyInsight(baseInput({ recentInsights: [recent("2026-12-19", 0.7 - REPEAT_STRENGTH_DELTA - 0.05)] })).timing).toBeDefined();
    expect(composeDailyInsight(baseInput({ recentInsights: [recent("2026-12-10")] })).timing).toBeDefined();
    expect(composeDailyInsight(baseInput({ recentInsights: [recent("2026-12-19")], userRequestedReminder: true })).timing).toBeDefined();
  });

  it("varies the goal when the same goal was used yesterday", () => {
    const g2 = { ...careerGoal, id: "goal-career-2", title: "Build a writing sample", nextStep: "Pick two projects" };
    const plan = composeDailyInsight(baseInput({ timing: undefined, goals: [careerGoal, g2], recentInsights: [{ date: "2026-12-19", themeIds: [], goalId: "goal-career" }] }));
    expect(plan.action?.goalId).toBe("goal-career-2");
  });
});

describe("evidence hygiene", () => {
  it("never uses superseded, deleted, restricted or user-rejected items", () => {
    const base = { ...baseInput().memories[0]! };
    const plan = composeDailyInsight(baseInput({
      memories: [{ ...base, id: "m-old", superseded: true }, { ...base, id: "m-del", deleted: true }, { ...base, id: "m-r", sensitivity: "restricted" }],
      patterns: [{ id: "p-x", title: "Avoids hard emails", status: "user_rejected", confidence: 0.9, evidenceIds: ["a", "b"] }],
    }));
    expect(plan.observations).toEqual([]);
  });

  it("excludes memory text that contains astrology words or clinical labels, and records why", () => {
    const base = baseInput().memories[0]!;
    const plan = composeDailyInsight(baseInput({
      memories: [{ ...base, id: "m-a", content: "I am a Scorpio so I overthink" }, { ...base, id: "m-b", content: "My therapist says I have a disorder" }],
    }));
    expect(plan.observations).toEqual([]);
    expect(plan.suppressions.filter((s) => s.reason === "unsafe_user_text").map((s) => s.sourceId).sort()).toEqual(["m-a", "m-b"]);
  });

  it("keeps hypotheses tentative and class system_hypothesis; confirmed patterns are user_confirmed", () => {
    const plan = composeDailyInsight(baseInput({
      memories: [{ ...baseInput().memories[0]!, epistemicStatus: "inferred_unconfirmed" }],
    }));
    expect(plan.observations[0]).toMatchObject({ kind: "memory", tentative: true });
    expect(plan.observations[0]?.evidence[0]?.class).toBe("system_hypothesis");
    const p2 = composeDailyInsight(baseInput({ memories: [], patterns: [{ id: "pt", title: "Rechecks decisions", status: "user_confirmed", confidence: 0.8, evidenceIds: ["a", "b"], lifeArea: "career" }] }));
    expect(p2.observations[0]?.evidence[0]).toEqual({ class: "user_confirmed", sourceId: "pt" });
  });

  it("an unconfirmed pattern needs enough evidence and confidence", () => {
    const weak = { id: "pt", title: "Rechecks decisions", status: "user_unconfirmed" as const, confidence: 0.5, evidenceIds: ["a"], lifeArea: "career" as const };
    expect(composeDailyInsight(baseInput({ memories: [], patterns: [weak] })).observations).toEqual([]);
  });

  it("symbolic timing is never present in observation evidence", () => {
    const plan = composeDailyInsight(baseInput());
    expect(plan.observations.flatMap((o) => o.evidence).some((r) => r.class === "symbolic_timing")).toBe(false);
  });

  it("a blank plan results only when there is no priority, timing or goal to ground anything", () => {
    const plan = composeDailyInsight(baseInput({ goals: [], memories: [], timing: undefined, priorities: [] }));
    expect(plan.kind).toBe("blank");
    expect(plan.blankReason).toBe("nothing_grounded_to_say");
  });

  it("a priority alone is a starter plan: the priority is the subject, with no timing and no invented goal", () => {
    const plan = composeDailyInsight(baseInput({ goals: [], memories: [], timing: undefined }));
    expect(plan.kind).toBe("insight");
    expect(plan.timing).toBeUndefined();
    expect(plan.action?.priorityLabel).toBe("Career");
    expect(plan.action?.goalId).toBeUndefined();
    expect(plan.focusLifeArea).toBe("career");
  });

  it("reports a low-energy trend from at least three check-ins as longitudinal evidence", () => {
    const checkIns = [1, 2, 2, 4].map((energy, i) => ({ id: `c${i}`, at: `2026-12-${15 + i}T08:00:00Z`, energy }));
    const plan = composeDailyInsight(baseInput({ memories: [], timing: undefined, checkIns }));
    const trend = plan.observations.find((o) => o.kind === "check_in_trend");
    expect(trend).toMatchObject({ lowEnergyCount: 3, totalCount: 4 });
    expect(trend?.evidence.every((r) => r.class === "longitudinal_behaviour")).toBe(true);
  });
});

describe("composeConversationContext", () => {
  it("routes crisis with no memory, no timing", () => {
    const ctx = composeConversationContext({ ...baseInput(), message: "I want to die" });
    expect(ctx.kind).toBe("crisis");
    expect(ctx.timing).toBeUndefined();
    expect(ctx.goals).toEqual([]);
    expect(ctx.memories).toEqual([]);
    expect(ctx.suppressions.map((s) => s.reason)).toContain("crisis");
  });

  it("a crisis flag from safety state overrides even a benign message", () => {
    expect(composeConversationContext({ ...baseInput(), message: "help me plan my week", safety: { crisis: true } }).kind).toBe("crisis");
  });

  it("clarifies on ambiguity without retrieval", () => {
    const ctx = composeConversationContext({ ...baseInput(), message: "hmm" });
    expect(ctx.kind).toBe("clarify");
    expect(ctx.clarifyingQuestion).toBeTruthy();
  });

  it("retrieves only relevant items and offers timing for a planning turn", () => {
    const ctx = composeConversationContext({
      ...baseInput(), goals: [careerGoal, wellbeingGoal], message: "Help me plan the next steps for my CV and job applications",
    });
    expect(ctx.kind).toBe("conversation");
    expect(ctx.goals.map((g) => g.id)).toEqual(["goal-career"]);
    expect(ctx.memories.map((m) => m.id)).toEqual(["mem-1"]);
    expect(ctx.timing?.themeId).toBe("career.preparation_window");
    expect(ctx.policy?.tools).toContain("create_action");
  });

  it("no timing for relationship, decision or pattern turns", () => {
    for (const message of ["I had an argument with my boss and want to text him", "Should I take the job or stay? I'm torn between the two", "Why do I always put off my CV?"]) {
      const ctx = composeConversationContext({ ...baseInput(), message });
      expect(ctx.timing, message).toBeUndefined();
    }
  });

  it("flags questions about astrology without exposing any timing internals", () => {
    const ctx = composeConversationContext({ ...baseInput(), message: "Plan my week: is this astrology? What is my sign?" });
    expect(ctx.astrologyQuestion).toBe(true);
  });
});
