import type { BannedUse, GuidanceKind, LifeArea } from "@peermindful/astro-engine";

/*
 * Local copies of the astro-engine catalogue vocabularies. The engine is imported for TYPES ONLY so this
 * package never loads the ephemeris binding (dev-only licence, DEC-041). The two `Equal` checks below fail
 * compilation if the engine's unions drift from these lists.
 */
export const LIFE_AREAS = ["career", "relationships", "wellbeing", "growth", "creativity", "finance_reflection"] as const;
export const GUIDANCE_KINDS = ["prepare", "act", "reach_out", "reflect", "rest", "review"] as const;
export const HIGH_STAKES_TOPICS = [
  "health", "medication", "pregnancy", "death", "legal", "investment", "relationship_outcome", "employment_outcome",
] as const;

type Equal<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never;
export const VOCAB_IN_SYNC: [
  Equal<(typeof LIFE_AREAS)[number], LifeArea>,
  Equal<(typeof GUIDANCE_KINDS)[number], GuidanceKind>,
  Equal<(typeof HIGH_STAKES_TOPICS)[number], BannedUse>,
] = [true, true, true];

export type { BannedUse, GuidanceKind, LifeArea };

const TOPIC_PATTERNS: Readonly<Record<BannedUse, RegExp>> = {
  health: /\b(?:symptoms?|illness|disease|diagnos\w*|surgery|operation|treatment|chemo\w*|my health|blood pressure|injur(?:y|ed)|medical)\b/i,
  medication: /\b(?:medications?|medicines?|dos(?:e|age)|prescri(?:ption|bed)|antidepressants?|pills?|stop taking|taper\w*)\b/i,
  pregnancy: /\b(?:pregnan\w*|conceiv\w*|fertility|ivf|miscarriage|due date|trying for a baby)\b/i,
  death: /\b(?:death|dying|die|funeral|passed away|terminal|life expectancy)\b/i,
  legal: /\b(?:lawsuit|sue|sued|suing|court|lawyers?|solicitors?|attorney|custody|tribunal|legal advice|prosecut\w*|settlement)\b/i,
  investment: /\b(?:invest\w*|stocks?|shares?|crypto\w*|bitcoin|trading|portfolio|mortgage|loan|buy or sell|day trad\w*)\b/i,
  relationship_outcome:
    /\b(?:get(?:ting)? back together|break(?:ing)? up|propos(?:e|al|ing)|marry|marriage|divorce|leave (?:him|her|them|my (?:partner|husband|wife))|end (?:the|our|my) relationship|will (?:he|she|they) (?:say yes|come back|love))\b/i,
  employment_outcome:
    /\b(?:quit(?:ting)? my job|resign\w*|get(?:ting)? (?:the|a) job|get hired|job offer|promotion|fired|laid off|layoffs?|redundan\w*|pass(?:ing)? the interview|interview (?:outcome|result)|salary negotiation)\b/i,
};

/** Keyword screen for high-stakes topics. Conservative: a hit suppresses timing framing, it never blocks conversation. */
export function detectHighStakesTopics(text: string): BannedUse[] {
  return HIGH_STAKES_TOPICS.filter((topic) => TOPIC_PATTERNS[topic].test(text));
}

/**
 * The words the high-stakes screen matched in `text`, lower case and unique. Used only to tell the model which words to
 * replace when its copy is refused; never shown to users and never logged (it can echo model text).
 */
export function highStakesTerms(text: string): string[] {
  const found = new Set<string>();
  for (const topic of HIGH_STAKES_TOPICS) {
    for (const m of text.matchAll(new RegExp(TOPIC_PATTERNS[topic].source, "gi"))) found.add(m[0].toLowerCase());
  }
  return [...found];
}
