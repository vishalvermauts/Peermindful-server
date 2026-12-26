import {
  compareProfiles, SwissEphemerisAdapter, toExpressionThemes, type BirthInput, type ExpressionTheme,
} from "@peermindful/astro-engine";
import { describe, expect, it } from "vitest";
import {
  buildInsightPrompt, composeDailyInsight, containsAstrologyTerm, renderInsightTemplate, validateReply,
  type DailyInsightInput, type Goal, type RecentInsight, type UserPriority,
} from "../src/index.js";

/**
 * Property-style loop over REAL engine output (dev-only Swiss binding). Births and users are synthetic.
 * Everything the engine returns passes through `toExpressionThemes`; internalTrace is never touched.
 */
const adapter = new SwissEphemerisAdapter();
const BIRTHS: BirthInput[] = [
  { date: "1990-07-04", ianaTz: "Australia/Brisbane", timePrecision: "exact", localTime: "13:25", location: { latitudeDeg: -27.47, longitudeDeg: 153.03 } },
  { date: "1975-12-31", ianaTz: "Europe/London", timePrecision: "exact", localTime: "23:58", location: { latitudeDeg: 51.5, longitudeDeg: -0.12 } },
  { date: "2001-02-28", ianaTz: "Asia/Kolkata", timePrecision: "exact", localTime: "06:10", location: { latitudeDeg: 28.6, longitudeDeg: 77.2 } },
  { date: "1983-09-09", ianaTz: "America/New_York", timePrecision: "unknown" },
];
const VIEW_TZ = "Australia/Sydney";
const DATES = Array.from({ length: 10 }, (_, i) => `2026-12-${String(17 + i).padStart(2, "0")}`);

const PRIORITIES: UserPriority[] = [
  { id: "p1", lifeArea: "career", label: "Career", rank: 1 },
  { id: "p2", lifeArea: "relationships", label: "Relationships", rank: 2 },
  { id: "p3", lifeArea: "wellbeing", label: "Wellbeing", rank: 3 },
  { id: "p4", lifeArea: "growth", label: "Growth", rank: 4 },
  { id: "p5", lifeArea: "creativity", label: "Creativity", rank: 5 },
  { id: "p6", lifeArea: "finance_reflection", label: "Money", rank: 6 },
];
const GOALS: Goal[] = [
  { id: "g-career", title: "Move into a product role", lifeArea: "career", status: "active", epistemicStatus: "user_stated", nextStep: "Update the projects section of my CV" },
  { id: "g-rel", title: "Call my sister more often", lifeArea: "relationships", status: "active", epistemicStatus: "user_stated", nextStep: "Book a Sunday call" },
  { id: "g-well", title: "Sleep at a regular time", lifeArea: "wellbeing", status: "active", epistemicStatus: "user_confirmed" },
  { id: "g-grow", title: "Finish the online course", lifeArea: "growth", status: "active", epistemicStatus: "user_stated", nextStep: "Watch one lesson" },
  { id: "g-cre", title: "Write a short story", lifeArea: "creativity", status: "active", epistemicStatus: "user_stated", nextStep: "Draft the opening scene" },
  { id: "g-fin", title: "Tidy up my monthly subscriptions", lifeArea: "finance_reflection", status: "active", epistemicStatus: "user_stated", nextStep: "List what I pay for each month" },
];

function themesFor(birth: BirthInput, date: string): { themes: ExpressionTheme[]; run: string; profile: string; ruleset: string }[] {
  const res = compareProfiles(birth, { date, ianaTz: VIEW_TZ }, adapter);
  if (!res.ok) throw new Error(`engine error: ${res.error.code} ${res.error.message}`);
  return [res.value.western_tropical_v0, res.value.vedic_sidereal_v0].map((p) => ({
    themes: toExpressionThemes(p.day.context), run: `run-${date}`, profile: p.day.context.profile, ruleset: p.day.context.ruleset_version,
  }));
}

function inputFor(date: string, t: ReturnType<typeof themesFor>[number], extra: Partial<DailyInsightInput> = {}): DailyInsightInput {
  return {
    today: date, priorities: PRIORITIES, goals: GOALS,
    memories: [{ id: "m1", content: "I do my best writing early in the morning", epistemicStatus: "user_stated", sensitivity: "normal", observedAt: "2026-12-01T08:00:00Z", lifeArea: "creativity" }],
    patterns: [], checkIns: [], preferences: { timingEnabled: true, allowGeneralThemes: true },
    timing: { themes: t.themes, calculationRunId: t.run, profileId: t.profile, rulesetVersion: t.ruleset, windowDate: date },
    promptVersion: "prompt-prop-1", ...extra,
  };
}

describe("template renderer over real engine output", () => {
  const plans: Array<{ date: string; plan: ReturnType<typeof composeDailyInsight>; strengths: number[]; profile: string; run: string }> = [];
  for (const birth of BIRTHS) {
    for (const date of DATES) {
      for (const t of themesFor(birth, date)) {
        plans.push({ date, plan: composeDailyInsight(inputFor(date, t)), strengths: t.themes.map((x) => x.strength), profile: t.profile, run: t.run });
      }
    }
  }

  it("covers many plans, and a meaningful share carry a timing suggestion", () => {
    expect(plans.length).toBe(BIRTHS.length * DATES.length * 2);
    expect(plans.filter((p) => p.plan.timing !== undefined).length).toBeGreaterThan(5);
  });

  it("every rendered reply passes the validator (no astrology vocabulary, no predictions, grounded claims)", () => {
    let rendered = 0;
    for (const { plan } of plans) {
      const reply = renderInsightTemplate(plan);
      if (reply === null) continue;
      rendered += 1;
      const result = validateReply([...reply.sentences, ...reply.why], {
        allowedEvidence: plan.evidence, timingAllowed: plan.timing !== undefined, maxWords: plan.maxWords,
      });
      expect(result.violations, reply.text).toEqual([]);
      expect(containsAstrologyTerm(`${reply.text} ${reply.whyText}`)).toBe(false);
      expect(reply.text.split(/\s+/).length).toBeLessThanOrEqual(plan.maxWords);
    }
    expect(rendered).toBeGreaterThan(plans.length / 2);
  });

  it("plans never let timing evidence support observations, and every timing theme matches a user priority", () => {
    for (const { plan } of plans) {
      expect(plan.observations.flatMap((o) => o.evidence).some((r) => r.class === "symbolic_timing")).toBe(false);
      if (plan.timing !== undefined && !plan.timing.general) {
        expect(PRIORITIES.some((p) => p.lifeArea === plan.timing!.lifeArea)).toBe(true);
        expect(plan.action).toBeDefined();
      }
    }
  });

  it("prompts built from real engine output contain no astrology terms, strengths, run or profile ids", () => {
    for (const { plan, strengths, profile, run } of plans) {
      if (plan.kind === "blank") continue;
      const prompt = buildInsightPrompt(plan);
      const all = `${prompt.system}\n${prompt.user}`;
      expect(containsAstrologyTerm(all), all).toBe(false);
      expect(all).not.toContain(profile);
      expect(all).not.toContain(run);
      expect(all).not.toContain("internalTrace");
      for (const s of strengths) expect(all, `strength ${s}`).not.toContain(String(s));
    }
  });

  it("the full chain with repetition control never repeats a theme on consecutive days at similar strength", () => {
    for (const birth of BIRTHS) {
      const history: RecentInsight[] = [];
      let previous: string | undefined;
      for (const date of DATES) {
        const t = themesFor(birth, date)[0]!;
        const plan = composeDailyInsight(inputFor(date, t, { recentInsights: history }));
        const id = plan.timing?.themeId;
        const prior = history.at(-1);
        if (id !== undefined && previous === id && prior?.themeStrengths?.[id] !== undefined) {
          expect(Math.abs(prior.themeStrengths[id]! - plan.timing!.strength)).toBeGreaterThanOrEqual(0.2);
        }
        previous = id;
        const reply = renderInsightTemplate(plan);
        history.push({
          date, themeIds: plan.timing === undefined ? [] : [plan.timing.themeId],
          ...(plan.timing === undefined ? {} : { themeStrengths: { [plan.timing.themeId]: plan.timing.strength } }),
          ...(plan.action?.goalId === undefined ? {} : { goalId: plan.action.goalId }),
          ...(plan.timing === undefined ? {} : { guidanceKind: plan.timing.guidanceKind }),
          ...(reply === null ? {} : { text: reply.text }),
        });
      }
    }
  });

  it("with timing disabled no reply contains timing phrasing", () => {
    for (const date of DATES.slice(0, 4)) {
      const t = themesFor(BIRTHS[0]!, date)[0]!;
      const plan = composeDailyInsight(inputFor(date, t, { preferences: { timingEnabled: false } }));
      const reply = renderInsightTemplate(plan);
      if (reply !== null) {
        expect(reply.text + reply.whyText).not.toMatch(/good day to|timing profile|birth details/);
        expect(validateReply([...reply.sentences, ...reply.why], { timingAllowed: false, allowedEvidence: plan.evidence }).violations).toEqual([]);
      }
    }
  });
});
