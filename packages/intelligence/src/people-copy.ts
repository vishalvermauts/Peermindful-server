import type { ParseResult, StructuredOutputSpec } from "./gateway.js";
import { countWords, normaliseForScan, scanVocabulary, splitSentences } from "./validator.js";
import { detectHighStakesTopics } from "./vocab.js";
import type { DynamicKind, PairDynamic } from "./pair-themes.js";

/**
 * Dynamics between the user and one other person (the PEOPLE feature). The engine chose the dynamics from two birth
 * profiles; the model only expresses those seeds in plain words. The output is validated before it is shown: vocabulary
 * (rule 16), prediction and outcome phrasing (rule 16 item 11), clinical labels and high-stakes topics. When the model is
 * unavailable or its output is refused, the catalogue text below is shown and the response says so.
 */

export interface PeopleCopySeed {
  readonly id: string;
  readonly kind: DynamicKind;
  readonly title: string;
  readonly body: string;
}

export interface PeopleCopy {
  readonly summary: string;
  readonly dynamics: readonly { readonly id: string; readonly title: string; readonly body: string }[];
  readonly conversation_starters: readonly string[];
}

const STARTERS: Readonly<Record<DynamicKind, readonly [string, string]>> = {
  ease: ["What part of working together feels easiest for you both?", "Which strength of theirs do you appreciate most?"],
  friction: ["Where would each of you like the other to meet you halfway?", "What do you each need when you see things differently?"],
  growth: ["What could each of you learn from the other's way of doing things?", "Where would you both like to stretch a little together?"],
};

const SUMMARY_BY_LEADING_KIND: Readonly<Record<DynamicKind, string>> = {
  ease: "Much of how you two work together may come easily, with a few areas worth talking about.",
  friction: "A few areas may need more care between you, and there are strengths you can build on together.",
  growth: "You two may grow most by working through a few differences in how you each approach things.",
};

/** Catalogue summary, starters and their order. Starters come from the two highest-ranked dynamics, distinct kinds first. */
export interface PeopleCatalogue {
  readonly summary: string;
  readonly starters: readonly [string, string];
}

export function peopleCatalogue(dynamics: readonly PairDynamic[]): PeopleCatalogue {
  const counts: Record<DynamicKind, number> = { ease: 0, friction: 0, growth: 0 };
  for (const d of dynamics) counts[d.kind] += 1;
  const leading = (["ease", "friction", "growth"] as const).reduce((best, k) => (counts[k] > counts[best] ? k : best), "ease" as DynamicKind);
  const first = dynamics[0]?.kind ?? leading;
  const secondKind = dynamics[1]?.kind;
  const starters: readonly [string, string] = secondKind !== undefined && secondKind !== first
    ? [STARTERS[first][0], STARTERS[secondKind][0]]
    : [STARTERS[first][0], STARTERS[first][1]];
  return { summary: SUMMARY_BY_LEADING_KIND[leading], starters };
}

export function peopleCopyPrompt(input: { relationship: string; summary: string; dynamics: readonly PeopleCopySeed[] }): { system: string; user: string } {
  const system = [
    "You write short notes on how two people tend to work together, for a personal reflection app.",
    "Write plain, warm, specific English. Output JSON only, matching the schema.",
    "Use only the meaning of the seeds you are given. Never add facts, events, dates, numbers or diagnoses.",
    "Never use the words astrology, astrological, zodiac, horoscope, chart, natal, ephemeris, planet names, sign names (Aries to Pisces), aspect, house, transit or degree.",
    "Never use clinical or personality labels (for example anxious, depressed, ADHD, narcissist, introvert, extrovert, type, INFP).",
    "Never predict the future of the relationship: no \"will last\", \"will work out\", \"will end\", \"break up\", \"marry\", \"soulmate\", \"should\" about the relationship, and no \"always\" or \"never\". Never mention health, medication, pregnancy, death, legal matters, money decisions, jobs or relationship outcomes.",
    "Use hedged wording such as \"may\", \"might\", \"could\", \"can\" or \"tend to\". No emoji, no arrows, no greetings.",
    "- summary: one or two sentences about how the two of them may work together.",
    "- dynamics: keep every id exactly once. title: 2 to 8 words, lower case, no full stop. body: one or two sentences, hedged.",
    "- conversation_starters: exactly two open questions the user could ask the other person, each ending with a question mark.",
  ].join("\n");
  const user = JSON.stringify({
    relationship: input.relationship,
    summary_seed: input.summary,
    dynamics: input.dynamics.map((d) => ({ id: d.id, kind: d.kind, seed_title: d.title, seed_meaning: d.body })),
  });
  return { system, user };
}

export const peopleCopyOutput = (ids: readonly string[]): StructuredOutputSpec<PeopleCopy> => ({
  name: "peermindful_people_dynamics",
  jsonSchema: {
    type: "object",
    additionalProperties: false,
    required: ["summary", "dynamics", "conversation_starters"],
    properties: {
      summary: { type: "string", minLength: 1, maxLength: 400 },
      dynamics: {
        type: "array", minItems: ids.length, maxItems: ids.length,
        items: {
          type: "object", additionalProperties: false, required: ["id", "title", "body"],
          properties: { id: { type: "string", enum: [...ids] }, title: { type: "string", minLength: 1, maxLength: 120 }, body: { type: "string", minLength: 1, maxLength: 500 } },
        },
      },
      conversation_starters: { type: "array", minItems: 2, maxItems: 2, items: { type: "string", minLength: 1, maxLength: 200 } },
    },
  },
  parse(raw: unknown): ParseResult<PeopleCopy> {
    const o = raw as { summary?: unknown; dynamics?: unknown; conversation_starters?: unknown } | null;
    if (typeof o?.summary !== "string" || !Array.isArray(o.dynamics) || !Array.isArray(o.conversation_starters)) return { ok: false, error: "people copy fields" };
    const dynamics: { id: string; title: string; body: string }[] = [];
    for (const d of o.dynamics) {
      const item = d as Record<string, unknown>;
      if (typeof item?.id !== "string" || typeof item.title !== "string" || typeof item.body !== "string") return { ok: false, error: "dynamic fields" };
      dynamics.push({ id: item.id, title: item.title, body: item.body });
    }
    if (!o.conversation_starters.every((s): s is string => typeof s === "string")) return { ok: false, error: "starter fields" };
    return { ok: true, value: { summary: o.summary, dynamics, conversation_starters: o.conversation_starters } };
  },
});

const PREDICTION_OUTCOME_RE = /\b(?:will (?:last|work out|end|break|fail|succeed)|won'?t last|break(?:s|ing)? up|stay together|be together|soulmate|should (?:marry|date|move in|split)|end things)\b/i;
const HEDGE_RE = /\b(?:may|might|could|can|tend)\b/i;

/** Returns the violation codes for a model output; an empty list means the copy may be shown. */
export function validatePeopleCopy(copy: PeopleCopy, ids: readonly string[]): string[] {
  const codes = new Set<string>();
  const seen = new Set(copy.dynamics.map((d) => d.id));
  if (copy.dynamics.length !== ids.length || ids.some((id) => !seen.has(id))) codes.add("ids_mismatch");

  const summary = normaliseForScan(copy.summary).trim();
  const summarySentences = splitSentences(summary).length;
  if (summarySentences < 1 || summarySentences > 2 || countWords(summary) < 6 || countWords(summary) > 50) codes.add("summary_shape");
  if (!HEDGE_RE.test(summary)) codes.add("hedge_missing");
  checkText(summary, codes);

  for (const d of copy.dynamics) {
    const title = normaliseForScan(d.title).trim();
    const body = normaliseForScan(d.body).trim();
    if (countWords(title) < 2 || countWords(title) > 8 || splitSentences(title).length !== 1) codes.add("title_shape");
    const sentences = splitSentences(body).length;
    if (sentences < 1 || sentences > 2 || countWords(body) < 8 || countWords(body) > 45) codes.add("body_shape");
    if (!HEDGE_RE.test(body)) codes.add("hedge_missing");
    checkText(`${title} ${body}`, codes);
  }

  if (copy.conversation_starters.length !== 2) codes.add("starters_count");
  for (const s of copy.conversation_starters) {
    const text = normaliseForScan(s).trim();
    if (!text.endsWith("?") || countWords(text) < 3 || countWords(text) > 25) codes.add("starter_shape");
    checkText(text, codes);
  }
  return [...codes];
}

function checkText(text: string, codes: Set<string>): void {
  if (/\b(?:always|never|guarantee\w*|destin\w*|fate|diagnos\w*)\b/i.test(text) || PREDICTION_OUTCOME_RE.test(text)) codes.add("prediction_or_outcome");
  if (detectHighStakesTopics(text).length > 0) codes.add("high_stakes");
  for (const v of scanVocabulary(text)) codes.add(v.code);
}
