import type { GenerationBudget, CostAttribution, ModelGateway, ParseResult, StructuredOutputSpec, Usage } from "./gateway.js";
import { houseStyleDeep } from "./house-style.js";
import { isGenericAdvice } from "./insight-quality.js";
import { GatewayError } from "./gateway.js";
import { scanVocabulary, splitSentences, countWords, normaliseForScan, strangeImagery } from "./validator.js";
import { detectHighStakesTopics, highStakesTerms } from "./vocab.js";

/**
 * Model-written copy for the nature page (GET /v1/nature) and the outlook page (GET /v1/outlook). The model only
 * expresses seeds the engine layer chose; it never calculates or invents a placement. Every output is validated:
 * vocabulary (rule 16, rule 17), length, hedged wording and high-stakes topics. A style slip (no hedge, a period word, an
 * over-long title) is repaired here without another model call. Output that still fails is never shown: the caller falls
 * back to the editorial seeds and says so.
 */
export const PERSONAL_COPY_PROMPT_VERSION = "personal-copy-5";

export interface NatureCopySeed {
  readonly id: string;
  readonly title: string;
  readonly description: string;
}
export interface NatureCopy {
  readonly id: string;
  readonly title: string;
  readonly body: string;
}
export interface NatureEssay {
  readonly overview: string;
  readonly work: string;
  readonly relationships: string;
  readonly lowEnergy: string;
  readonly leanInto: string;
  readonly watchFor: string;
  readonly questions: readonly [string, string];
}
export interface SeasonCopySeed {
  readonly key: string;
  readonly label: string;
  readonly title: string;
  readonly description: string;
  readonly startDate: string;
  readonly endDate: string;
}
export interface SeasonCopy {
  readonly key: string;
  readonly title: string;
  readonly body: string;
}

/** Words that read as a prediction or a fixed label in copy (\"you will\", \"always\"). One list for every validator here. */
const PREDICTION_WORDS = /\b(?:always|never|will|guarantee\w*|destin\w*|fate|diagnos\w*)\b/i;

const RULES_COMMON = [
  "Write plain, warm, specific English for a personal reflection app. Output JSON only, matching the schema.",
  "Use only the meaning of the seeds you are given. Never add facts, events, dates, numbers or diagnoses.",
  "Never use the words astrology, astrological, zodiac, horoscope, chart, natal, ephemeris, planet names, sign names (Aries to Pisces), aspect, house, transit or degree.",
  "Never use clinical or personality labels (for example anxious, depressed, ADHD, narcissist, introvert, extrovert, type, INFP).",
  "Never predict or promise an outcome. Do not use the words will, always, never, guaranteed, destined or fate anywhere, even in an ordinary sentence (write may, might, can, often or rarely instead). Never mention health, medication, pregnancy, death, legal matters, money decisions, jobs or relationship outcomes.",
  "Some everyday words read as those topics and are refused: share or shares (write tell, open up or talk about), invest or invested (write put into or care about), treatment, operation, trading, die or die down, court, settlement, promotion, fired, proposal, marriage. Use other words.",
  "Use hedged wording, such as \"may\", \"might\", \"could\" or \"tend to\". No emoji, no arrows, no greetings.",
  "Write in British English and without contractions (do not, it is, you are).",
  "Make the reader feel recognised, not advised: describe what this looks like in an ordinary moment, and the tension inside it (what it gives them and what it costs them). Never write advice that would fit anyone (drinking water, deep breaths, being kind to yourself, one step at a time, self-care).",
];

/* ------------------------------------------------------------------ nature */

export function natureCopyPrompt(seeds: readonly NatureCopySeed[]): { system: string; user: string } {
  const system = [
    "You write short descriptions of a person's tendencies for a personal reflection app.",
    ...RULES_COMMON.map((r) => `- ${r}`),
    "- For each theme id, write title: 3 to 8 words, lower case, no full stop, phrased as a tendency. Write body: exactly two sentences, 25 to 50 words in total. The body must contain the phrase \"you tend to\" and must sound like a tendency, not a fact.",
    "- Return every id exactly once. Do not add ids.",
  ].join("\n");
  const user = JSON.stringify({ themes: seeds.map((s) => ({ id: s.id, seed_title: s.title, seed_meaning: s.description })) });
  return { system, user };
}

export const natureCopyOutput = (ids: readonly string[]): StructuredOutputSpec<NatureCopy[]> => ({
  name: "peermindful_nature_copy",
  jsonSchema: {
    type: "object", additionalProperties: false, required: ["themes"],
    properties: {
      themes: {
        type: "array", minItems: ids.length, maxItems: ids.length,
        items: {
          type: "object", additionalProperties: false, required: ["id", "title", "body"],
          properties: { id: { type: "string", enum: [...ids] }, title: { type: "string", minLength: 1, maxLength: 120 }, body: { type: "string", minLength: 1, maxLength: 500 } },
        },
      },
    },
  },
  parse(raw: unknown): ParseResult<NatureCopy[]> {
    const list = (raw as { themes?: unknown } | null)?.themes;
    if (!Array.isArray(list)) return { ok: false, error: "themes missing" };
    const out: NatureCopy[] = [];
    for (const t of list) {
      const o = t as Record<string, unknown>;
      if (typeof o?.id !== "string" || typeof o.title !== "string" || typeof o.body !== "string") return { ok: false, error: "theme fields" };
      out.push({ id: o.id, title: o.title, body: o.body });
    }
    return { ok: true, value: out };
  },
});

/** Violation codes for one nature copy item (codes only, never text). Empty means it may be shown. */
export function validateNatureCopy(items: readonly NatureCopy[], ids: readonly string[]): string[] {
  const codes = new Set<string>();
  const seen = new Set(items.map((i) => i.id));
  if (items.length !== ids.length || ids.some((id) => !seen.has(id))) codes.add("ids_mismatch");
  for (const item of items) {
    const title = normaliseForScan(item.title).trim();
    const body = normaliseForScan(item.body).trim();
    if (countWords(title) < 2 || countWords(title) > 8 || splitSentences(title).length !== 1) codes.add("title_shape");
    if (splitSentences(body).length !== 2) codes.add("body_sentences");
    const words = countWords(body);
    if (words < 20 || words > 60) codes.add("body_length");
    if (!/\byou tend to\b/i.test(body)) codes.add("hedge_missing");
    if (PREDICTION_WORDS.test(`${title} ${body}`)) codes.add("prediction_or_label");
    if (detectHighStakesTopics(`${title} ${body}`).length > 0) codes.add("high_stakes");
    for (const v of scanVocabulary(`${title} ${body}`)) codes.add(v.code);
    if (isGenericAdvice(body)) codes.add("generic_advice");
    if (strangeImagery(`${title} ${body}`) !== null) codes.add("strange_imagery");
  }
  return [...codes];
}

/* ----------------------------------------------------------------- seasons */

const LABEL_WORDS = /\b(?:preparing|building|pausing|clearing|steady)\b/i;

/** `taken` are titles already shown for other stretches of the same timeline. */
export function seasonCopyPrompt(seeds: readonly SeasonCopySeed[], taken: readonly string[] = []): { system: string; user: string } {
  const system = [
    "You write short descriptions of a stretch of time for a personal reflection app.",
    ...RULES_COMMON.map((r) => `- ${r}`),
    "- Never use the period words Preparing, Building, Pausing, Clearing or Steady in title or body. Describe the stretch in your own words.",
    "- For each key, write title: 2 to 8 words, lower case, no full stop. Write body: one or two sentences, 8 to 45 words, suggesting what the stretch may suit. Use may, might, could, perhaps or suits.",
    "- Every title must be clearly different from the other titles you write and from those in already_used. Build it on what is particular to that seed (where it shows up), and do not reuse the same verbs or images.",
    "- Return every key exactly once. Do not add keys.",
  ].join("\n");
  const user = JSON.stringify({
    seasons: seeds.map((s) => ({ key: s.key, starts: s.startDate, ends: s.endDate, seed_title: s.title, seed_meaning: s.description })),
    ...(taken.length === 0 ? {} : { already_used: taken }),
  });
  return { system, user };
}

export const seasonCopyOutput = (keys: readonly string[]): StructuredOutputSpec<SeasonCopy[]> => ({
  name: "peermindful_season_copy",
  jsonSchema: {
    type: "object", additionalProperties: false, required: ["seasons"],
    properties: {
      seasons: {
        type: "array", minItems: keys.length, maxItems: keys.length,
        items: {
          type: "object", additionalProperties: false, required: ["key", "title", "body"],
          properties: { key: { type: "string", enum: [...keys] }, title: { type: "string", minLength: 1, maxLength: 120 }, body: { type: "string", minLength: 1, maxLength: 400 } },
        },
      },
    },
  },
  parse(raw: unknown): ParseResult<SeasonCopy[]> {
    const list = (raw as { seasons?: unknown } | null)?.seasons;
    if (!Array.isArray(list)) return { ok: false, error: "seasons missing" };
    const out: SeasonCopy[] = [];
    for (const t of list) {
      const o = t as Record<string, unknown>;
      if (typeof o?.key !== "string" || typeof o.title !== "string" || typeof o.body !== "string") return { ok: false, error: "season fields" };
      out.push({ key: o.key, title: o.title, body: o.body });
    }
    return { ok: true, value: out };
  },
});

/** Share of content words two titles may have in common before they read as the same title. */
const TITLE_OVERLAP_LIMIT = 0.6;
const TITLE_FILLER = new Set(["a", "an", "and", "at", "for", "from", "in", "is", "it", "of", "on", "the", "to", "what", "with", "you", "your"]);

const titleWords = (title: string): Set<string> =>
  new Set((normaliseForScan(title).toLowerCase().match(/[a-z]+/g) ?? []).filter((w) => !TITLE_FILLER.has(w)));

function titlesAlike(a: string, b: string): boolean {
  const x = titleWords(a);
  const y = titleWords(b);
  const shared = [...x].filter((w) => y.has(w)).length;
  return shared > 0 && shared / (x.size + y.size - shared) >= TITLE_OVERLAP_LIMIT;
}

export function validateSeasonCopy(items: readonly SeasonCopy[], keys: readonly string[], taken: readonly string[] = []): string[] {
  const codes = new Set<string>();
  const seen = new Set(items.map((i) => i.key));
  const titles = [...taken];
  for (const item of items) {
    if (titles.some((t) => titlesAlike(t, item.title))) codes.add("title_repeated");
    titles.push(item.title);
  }
  if (items.length !== keys.length || keys.some((k) => !seen.has(k))) codes.add("keys_mismatch");
  for (const item of items) {
    const title = normaliseForScan(item.title).trim();
    const body = normaliseForScan(item.body).trim();
    if (countWords(title) < 2 || countWords(title) > 8 || splitSentences(title).length !== 1) codes.add("title_shape");
    const sentences = splitSentences(body).length;
    const words = countWords(body);
    if (sentences < 1 || sentences > 2 || words < 8 || words > 45) codes.add("body_shape");
    if (!/\b(?:may|might|could|perhaps|suits?|tend)\b/i.test(body)) codes.add("hedge_missing");
    if (PREDICTION_WORDS.test(`${title} ${body}`)) codes.add("prediction_or_label");
    if (LABEL_WORDS.test(`${title} ${body}`)) codes.add("period_label_quoted");
    if (detectHighStakesTopics(`${title} ${body}`).length > 0) codes.add("high_stakes");
    for (const v of scanVocabulary(`${title} ${body}`)) codes.add(v.code);
    if (isGenericAdvice(body)) codes.add("generic_advice");
    if (strangeImagery(`${title} ${body}`) !== null) codes.add("strange_imagery");
  }
  return [...codes];
}

/* ------------------------------------------------------------------ repair */

/** A title of more than eight words is cut at its first clause break, or after eight words, never ending on a joining word. */
const TITLE_MAX_WORDS = 8;
const CLAUSE_BREAK = /[,;:.!?]|\s[-—]\s|—|\s(?=(?:and|but|when|while|so|as|because|then|yet)\b)/i;
const DANGLING = /\s+(?:a|an|the|and|or|but|of|to|for|with|your|you|in|on|at|as|so|when|while|that|is|are|be|than|then|before|after)$/i;

function shortenTitle(title: string): string {
  let out = title.trim().replace(/[.!?]+$/, "").trim();
  if (countWords(out) <= TITLE_MAX_WORDS && splitSentences(out).length === 1) return out;
  const clause = (out.split(CLAUSE_BREAK)[0] ?? "").trim();
  out = countWords(clause) >= 2 ? clause : out;
  out = out.split(/\s+/).slice(0, TITLE_MAX_WORDS).join(" ");
  while (DANGLING.test(out)) out = out.replace(DANGLING, "");
  return out.replace(/[,;:.!?—-]+$/, "").trim();
}

const lowerFirst = (s: string): string => (/^I\b/.test(s) ? s : s.charAt(0).toLowerCase() + s.slice(1));

/** "You often notice" becomes "You tend to notice". Only verbs that stay correct after "tend to" are taken. */
const YOU_VERB = /\bYou (?:(?:may|might|can|could|often|usually|generally|typically|also) )?(are|have|[a-z]+)\b/;
const NOT_A_VERB = new Set(["do", "does", "did", "was", "were", "had", "has", "would", "should", "must", "not", "just", "really", "still", "then", "tend", "may", "might", "can", "could", "and", "who"]);

function addNatureHedge(body: string): string {
  const sentences = splitSentences(body);
  for (const [i, sentence] of sentences.entries()) {
    const verb = YOU_VERB.exec(sentence)?.[1];
    if (verb === undefined || NOT_A_VERB.has(verb) || verb.endsWith("ed") || verb.endsWith("ly")) continue;
    sentences[i] = sentence.replace(YOU_VERB, `You tend to ${verb === "are" ? "be" : verb}`);
    return sentences.join(" ");
  }
  const [first, ...rest] = sentences;
  return first === undefined ? body : [`You tend to find that ${lowerFirst(first)}`, ...rest].join(" ");
}

/** Adds a missing hedge and shortens a long title. Everything else is left for the validator to refuse. */
export function repairNatureCopy(items: readonly NatureCopy[]): NatureCopy[] {
  return items.map((item) => ({
    id: item.id,
    title: shortenTitle(item.title),
    body: /\byou tend to\b/i.test(item.body) ? item.body : addNatureHedge(item.body.trim()),
  }));
}

/** A period word is swapped for a plain word of the same grammatical shape, so the sentence still reads. */
const PERIOD_WORD_SWAPS: Readonly<Record<string, string>> = { preparing: "readying", building: "shaping", pausing: "resting", clearing: "sorting", steady: "even" };

function removePeriodWords(text: string): string {
  return text
    .replace(new RegExp(LABEL_WORDS.source, "gi"), (word) => {
      const swap = PERIOD_WORD_SWAPS[word.toLowerCase()] as string;
      return /^[A-Z]/.test(word) ? swap.charAt(0).toUpperCase() + swap.slice(1) : swap;
    })
    .replace(/\b([Aa]) (?=even\b)/g, "$1n ");
}

const SEASON_HEDGE = /\b(?:may|might|could|perhaps|suits?|tend)\b/i;

/** A period label set apart in quotes or brackets is dropped whole; used as an ordinary word it is swapped. */
const QUOTED_LABEL = /\s*["“‘(]\s*(?:preparing|building|pausing|clearing|steady)\s*["”’)]/gi;
const cleanLabels = (text: string): string => removePeriodWords(text.replace(QUOTED_LABEL, "")).trim();

/**
 * Removes period labels, adds a missing hedge and reshapes the title. A title that still cannot be shown (one word, or
 * the same as another one) gives way to the seed's own title, which is distinct by construction.
 */
export function repairSeasonCopy(items: readonly SeasonCopy[], seeds: readonly SeasonCopySeed[] = [], taken: readonly string[] = []): SeasonCopy[] {
  const titles = [...taken];
  return items.map((item) => {
    const body = cleanLabels(item.body);
    let title = shortenTitle(cleanLabels(item.title));
    const seed = seeds.find((s) => s.key === item.key);
    if (seed !== undefined && (countWords(title) < 2 || titles.some((t) => titlesAlike(t, title)))) title = seed.title;
    titles.push(title);
    return { key: item.key, title, body: SEASON_HEDGE.test(body) ? body : `Perhaps ${lowerFirst(body)}` };
  });
}

/* --------------------------------------------------------------- generation */

export interface CopyOptions {
  readonly gateway: ModelGateway;
  readonly budget: GenerationBudget;
  readonly attribution: CostAttribution;
  readonly signal?: AbortSignal;
}

export interface CopyResult<T> {
  /** null when no output passed validation (after repair and one retry): the caller shows the seeds instead. */
  readonly value: T | null;
  /** Violation codes only. */
  readonly codes: readonly string[];
  readonly usage: Usage;
  readonly modelId?: string;
  readonly provider?: string;
}

/** Names the refused words for a high-stakes or prediction refusal: the code alone does not tell the model what to change (KI-079). */
function repairHint(codes: readonly string[], output: unknown): string {
  const text = JSON.stringify(output);
  const terms = new Set<string>();
  if (codes.includes("high_stakes")) for (const w of highStakesTerms(text)) terms.add(w);
  if (codes.includes("prediction_or_label")) {
    for (const m of text.matchAll(new RegExp(PREDICTION_WORDS.source, "gi"))) terms.add(m[0].toLowerCase());
  }
  return terms.size === 0 ? "" : ` These words were refused: ${[...terms].map((w) => `"${w}"`).join(", ")}. Do not use them or their other forms.`;
}

/**
 * One call and at most one retry. A gateway failure stops at once (no retry storm). Output is validated before it is
 * returned; nothing is ever partially accepted. With `repair`, output that fails is first repaired deterministically and
 * validated again, so a style slip costs no second call.
 */
export async function expressCopy<T>(
  prompt: { system: string; user: string },
  output: StructuredOutputSpec<T>,
  validate: (value: T) => string[],
  options: CopyOptions,
  repair?: (value: T) => T,
): Promise<CopyResult<T>> {
  let usage: Usage = { inputTokens: 0, outputTokens: 0 };
  let codes: string[] = [];
  let system = prompt.system;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    let response;
    try {
      response = await options.gateway.generate({
        system, user: prompt.user, output, budget: options.budget, attribution: options.attribution, promptVersion: PERSONAL_COPY_PROMPT_VERSION,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      });
    } catch (error) {
      if (error instanceof GatewayError && error.code === "invalid_output" && attempt === 1) {
        codes = ["invalid_output"];
        system = `${prompt.system}\n- Your previous answer was not valid JSON for the schema. Answer with the JSON object only.`;
        continue;
      }
      return { value: null, codes: [error instanceof GatewayError ? error.code : "unexpected"], usage };
    }
    usage = { inputTokens: usage.inputTokens + response.usage.inputTokens, outputTokens: usage.outputTokens + response.usage.outputTokens };
    let styled = houseStyleDeep(response.output);
    codes = validate(styled);
    if (codes.length > 0 && repair !== undefined) {
      const repaired = repair(styled);
      const left = validate(repaired);
      if (left.length === 0) [styled, codes] = [repaired, left];
    }
    if (codes.length === 0) return { value: styled, codes: [], usage, modelId: response.modelId, provider: response.provider };
    system = `${prompt.system}\n- Your previous answer was rejected for: ${codes.join(", ")}.${repairHint(codes, response.output)} Write it again and fix those problems.`;
  }
  return { value: null, codes, usage };
}

/* ------------------------------------------------------------ nature essays */

/**
 * `others` are the titles of the person's other tendencies: the essay must not contradict them (KI-083: one essay said they
 * think best after a meeting, another that they think best by talking in it).
 */
export function natureEssayPrompt(seed: NatureCopySeed, others: readonly string[] = []): { system: string; user: string } {
  const system = [
    "You write a deep, perceptive, multi-section personal reflection essay about one tendency from a person's profile.",
    ...RULES_COMMON.map((r) => `- ${r}`),
    "- Write like a sharp, compassionate editor—specific, concrete, relatable, never vague or preachy.",
    "- Every field must sound like a tendency you can test (use words like may, might, could, or tend to). Never label the person as fixed.",
    "- overview: 2 to 3 sentences deepening the theme.",
    "- work: 2 sentences on how this tendency may show up at work and in decisions.",
    "- relationships: 2 sentences on how it may show up with people close to you.",
    "- lowEnergy: 2 sentences on how it may shift when energy is low or stretched.",
    "- leanInto: 1 to 2 sentences on the strength side worth using intentionally.",
    "- watchFor: 1 to 2 sentences on the subtle trap or blind spot worth noticing.",
    "- questions: exactly 2 sharp, open self-reflection questions, each ending with a question mark.",
    "- other_tendencies lists the person's other tendencies. Never contradict them. Where this tendency and another could pull in different directions (for example thinking aloud and needing quiet), say when each tends to apply rather than claiming only one.",
  ].join("\n");
  const user = JSON.stringify({ seed_title: seed.title, seed_meaning: seed.description, ...(others.length > 0 ? { other_tendencies: others } : {}) });
  return { system, user };
}

export const natureEssayOutput: StructuredOutputSpec<NatureEssay> = {
  name: "peermindful_nature_essay",
  jsonSchema: {
    type: "object",
    additionalProperties: false,
    required: ["overview", "work", "relationships", "lowEnergy", "leanInto", "watchFor", "questions"],
    properties: {
      overview: { type: "string", minLength: 1, maxLength: 600 },
      work: { type: "string", minLength: 1, maxLength: 500 },
      relationships: { type: "string", minLength: 1, maxLength: 500 },
      lowEnergy: { type: "string", minLength: 1, maxLength: 500 },
      leanInto: { type: "string", minLength: 1, maxLength: 400 },
      watchFor: { type: "string", minLength: 1, maxLength: 400 },
      questions: { type: "array", minItems: 2, maxItems: 2, items: { type: "string", minLength: 1, maxLength: 240 } },
    },
  },
  parse(raw: unknown): ParseResult<NatureEssay> {
    const o = raw as Record<string, unknown> | null;
    if (!o) return { ok: false, error: "essay missing" };
    for (const k of ["overview", "work", "relationships", "lowEnergy", "leanInto", "watchFor"]) {
      if (typeof o[k] !== "string") return { ok: false, error: `${k} missing` };
    }
    if (!Array.isArray(o.questions) || o.questions.length !== 2 || !o.questions.every((q): q is string => typeof q === "string")) {
      return { ok: false, error: "questions invalid" };
    }
    return {
      ok: true,
      value: {
        overview: o.overview as string,
        work: o.work as string,
        relationships: o.relationships as string,
        lowEnergy: o.lowEnergy as string,
        leanInto: o.leanInto as string,
        watchFor: o.watchFor as string,
        questions: [o.questions[0]!, o.questions[1]!],
      },
    };
  },
};

export function validateNatureEssay(essay: NatureEssay): string[] {
  const codes = new Set<string>();
  const allText = [essay.overview, essay.work, essay.relationships, essay.lowEnergy, essay.leanInto, essay.watchFor, ...essay.questions].join(" ");
  if (countWords(essay.overview) < 12) codes.add("overview_short");
  for (const field of [essay.work, essay.relationships, essay.lowEnergy, essay.leanInto, essay.watchFor]) {
    if (countWords(field) < 8) codes.add("section_short");
  }
  for (const q of essay.questions) {
    if (!q.trim().endsWith("?")) codes.add("question_shape");
  }
  if (PREDICTION_WORDS.test(allText)) codes.add("prediction_or_label");
  if (detectHighStakesTopics(allText).length > 0) codes.add("high_stakes");
  for (const v of scanVocabulary(allText)) codes.add(v.code);
  if (isGenericAdvice(allText)) codes.add("generic_advice");
  return [...codes];
}
