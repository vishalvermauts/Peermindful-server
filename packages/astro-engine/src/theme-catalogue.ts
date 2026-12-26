/**
 * Curated theme catalogue: theme id -> plain-language description, allowed guidance kinds and banned uses.
 * Content here is the ONLY text that may travel past the ruleset boundary (rule 16). It must contain
 * no astrology vocabulary; test/vocabulary.test.ts enforces a denylist over every entry.
 * v0 content is for founder evaluation and needs editorial review before any consumer use.
 */

export const LIFE_AREAS = ["career", "relationships", "wellbeing", "growth", "creativity", "finance_reflection"] as const;
export type LifeArea = (typeof LIFE_AREAS)[number];

export const GUIDANCE_KINDS = ["prepare", "act", "reach_out", "reflect", "rest", "review"] as const;
export type GuidanceKind = (typeof GUIDANCE_KINDS)[number];

/** High-stakes areas a timing theme must never be used to advise on (rule 16 section 11). */
export const BANNED_USES = [
  "health",
  "medication",
  "pregnancy",
  "death",
  "legal",
  "investment",
  "relationship_outcome",
  "employment_outcome",
] as const;
export type BannedUse = (typeof BANNED_USES)[number];

export interface ThemeDefinition {
  readonly id: string;
  readonly lifeArea: LifeArea;
  readonly description: string;
  readonly defaultGuidanceKind: GuidanceKind;
  readonly allowedGuidanceKinds: readonly GuidanceKind[];
  readonly bannedUses: readonly BannedUse[];
}

export const THEME_CATALOGUE_VERSION = "0.1.1";

function theme(
  id: string,
  lifeArea: LifeArea,
  defaultGuidanceKind: GuidanceKind,
  allowedGuidanceKinds: readonly GuidanceKind[],
  description: string,
): ThemeDefinition {
  return { id, lifeArea, description, defaultGuidanceKind, allowedGuidanceKinds, bannedUses: BANNED_USES };
}

export const THEME_CATALOGUE: readonly ThemeDefinition[] = [
  theme("career.preparation_window", "career", "prepare", ["prepare", "review"],
    "A good day to get ready for something that matters at work: organise your materials, plan the next steps or rehearse."),
  theme("career.visible_action", "career", "act", ["act", "reach_out"],
    "A day that suits taking a visible step at work, such as sharing progress, asking for feedback or sending in something you have prepared."),
  theme("career.review_progress", "career", "review", ["review", "reflect"],
    "A day for looking honestly at how your work goals are going and adjusting the plan if needed."),
  theme("relationships.reach_out_favourable", "relationships", "reach_out", ["reach_out", "act"],
    // 0.1.1: was "...someone you have been meaning to contact", a claim about the person's past that the reply check
    // rightly refuses without their own evidence; with no goal or priority it failed the whole day (A61, KI-108).
    "A good day to get in touch with someone or start a conversation."),
  theme("relationships.patience_needed", "relationships", "reflect", ["reflect", "rest"],
    "A day to go gently in conversations. Give people room, and consider waiting before raising something sensitive."),
  theme("communication.clear_exchange", "relationships", "reach_out", ["reach_out", "act"],
    "A day when conversations may feel easier to follow. A good time to explain yourself or sort out a misunderstanding."),
  theme("wellbeing.rest_and_pace", "wellbeing", "rest", ["rest", "reflect"],
    "A day to lower the pressure on yourself: protect your energy and leave some space in the schedule."),
  theme("wellbeing.steady_routine", "wellbeing", "prepare", ["prepare", "rest"],
    "A day that favours simple, steady routines, such as regular meals, movement you enjoy and a consistent bedtime."),
  theme("growth.reflection_window", "growth", "reflect", ["reflect", "review"],
    "A good day to pause and think about what you want more of and less of in the weeks ahead."),
  theme("growth.try_something_new", "growth", "act", ["act", "prepare"],
    "A day that suits a small experiment: try a new approach, route or habit for a short time and see how it feels."),
  theme("creativity.open_flow", "creativity", "act", ["act", "prepare"],
    "A day when making things may come more easily. Set aside time to draft, sketch, play or build."),
  theme("creativity.incubation", "creativity", "reflect", ["reflect", "rest"],
    "A day when ideas may need time. Capture rough notes, step away, and come back to them later."),
  theme("finance_reflection.review_commitments", "finance_reflection", "review", ["review", "reflect"],
    // 0.1.1: the old closing line named buying and selling, which the reply check rightly reads as investment advice (KI-108).
    "A good day to look over your regular spending and commitments and note what you want to revisit, purely as a reflection."),
  theme("finance_reflection.pause_before_committing", "finance_reflection", "review", ["review", "reflect"],
    "A day to slow down before agreeing to anything with a long-term cost. Gather the details first and sleep on it."),
];

const BY_ID: ReadonlyMap<string, ThemeDefinition> = new Map(THEME_CATALOGUE.map((t) => [t.id, t]));

export function getThemeDefinition(id: string): ThemeDefinition {
  const def = BY_ID.get(id);
  if (def === undefined) throw new Error(`Unknown theme id: ${id}`);
  return def;
}

export function isKnownThemeId(id: string): boolean {
  return BY_ID.has(id);
}
