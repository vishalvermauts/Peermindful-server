/**
 * "Your nature, in depth": the long chapters about the member. One model call writes one chapter from the member's own
 * trait seeds and their Fits or Not me answers; the model never calculates or invents anything, and internal factor ids
 * never reach the prompt (rule 16). The page is validated (length, plain vocabulary, hedged tendencies, second person,
 * house style, no high-stakes topics), repaired deterministically where that is safe, and asked for once more at most.
 * Two model calls is the limit for one chapter, chain fall-through included (rule 18). Otherwise the authored page from
 * library-chapters.ts is shown with the member's seeds inside it.
 */
import { GatewayError, type CostAttribution, type GenerationBudget, type ModelGateway, type ParseResult, type StructuredOutputSpec, type Usage } from "./gateway.js";
import { houseStyleDeep } from "./house-style.js";
import { hasContraction, isGenericAdvice } from "./insight-quality.js";
import { LIBRARY_CHAPTERS, type LibraryChapter } from "./library-chapters.js";
import { NATURE_AXES, NATURE_THEMES, type NatureAxis } from "./nature-catalogue.js";
import { countWords, normaliseForScan, scanVocabulary, splitSentences, strangeImagery } from "./validator.js";
import { detectHighStakesTopics, highStakesTerms } from "./vocab.js";

export * from "./library-chapters.js";

export const LIBRARY_PROMPT_VERSION = "library-3";
export const LIBRARY_MIN_WORDS = 300;
export const LIBRARY_MAX_WORDS = 500;
/** Model calls allowed to write one chapter, a fall-through to the next model included (rule 18). */
export const LIBRARY_MAX_CALLS = 2;
/** Trait seeds one chapter is written from. */
const CHAPTER_FACTORS = 4;

export interface LibraryTrait {
  /** Internal factor id. Used to choose traits; never sent to the model and never shown. */
  readonly id: string;
  readonly title: string;
  readonly description: string;
}
export type LibraryVerdict = "fits" | "not_me";
export interface ChapterFactor extends LibraryTrait {
  /** "softened": the member said it is not them, and nothing else is left to write from. */
  readonly feedback: "fits" | "unanswered" | "softened";
}
export interface ChapterSection {
  readonly heading: string;
  readonly paragraphs: readonly string[];
}
export interface ChapterText {
  readonly highlight: string;
  readonly sections: readonly ChapterSection[];
  readonly question: string;
}

/* ------------------------------------------------------------------ traits */

const POLE_AXIS = new Map<string, NatureAxis>(
  (Object.entries(NATURE_AXES) as [NatureAxis, readonly string[]][]).flatMap(([axis, poles]) => poles.map((p) => [p, axis] as const)),
);
const axisOfId = (id: string): { axis: NatureAxis; pole: string } | null => {
  if (id.startsWith("tension.")) return { axis: id.slice("tension.".length) as NatureAxis, pole: "tension" };
  const pole = NATURE_THEMES.find((t) => t.id === id)?.pole;
  return pole === undefined ? null : { axis: POLE_AXIS.get(pole) as NatureAxis, pole };
};

/**
 * The traits a chapter may draw on: the ones the member is shown on their nature page, then the rest of their profile.
 * A further trait that pulls against a shown one is left out, so a chapter never contradicts the nature page.
 */
export function libraryTraits(shown: readonly LibraryTrait[], all: readonly LibraryTrait[]): LibraryTrait[] {
  const out: LibraryTrait[] = [...shown];
  const taken = new Map<NatureAxis, string>();
  for (const t of shown) {
    const a = axisOfId(t.id);
    if (a !== null) taken.set(a.axis, a.pole);
  }
  for (const t of all) {
    if (out.some((o) => o.id === t.id)) continue;
    const a = axisOfId(t.id);
    if (a !== null) {
      const held = taken.get(a.axis);
      if (held !== undefined && held !== a.pole) continue;
      taken.set(a.axis, a.pole);
    }
    out.push(t);
  }
  return out;
}

/**
 * Up to four traits for one chapter, most relevant first. A trait marked Not me is left out; only when nothing else is
 * left is it used, softened, so the chapter still says whose profile it came from.
 */
export function chapterFactors(chapter: LibraryChapter, traits: readonly LibraryTrait[], verdicts: ReadonlyMap<string, LibraryVerdict>): ChapterFactor[] {
  const rank = (id: string): number => {
    const i = chapter.prefer.findIndex((p) => id.startsWith(p));
    return i < 0 ? chapter.prefer.length : i;
  };
  const ordered = traits.map((t, i) => ({ t, i })).sort((a, b) => rank(a.t.id) - rank(b.t.id) || a.i - b.i).map((x) => x.t);
  const open = ordered.filter((t) => verdicts.get(t.id) !== "not_me");
  const relevant = open.filter((t) => rank(t.id) < chapter.prefer.length);
  const chosen = relevant.slice(0, CHAPTER_FACTORS);
  for (const t of open) {
    if (chosen.length >= 2) break;
    if (!chosen.includes(t)) chosen.push(t);
  }
  if (chosen.length === 0) return ordered.slice(0, 2).map((t) => ({ id: t.id, title: t.title, description: t.description, feedback: "softened" }));
  return chosen.map((t) => ({ id: t.id, title: t.title, description: t.description, feedback: verdicts.get(t.id) === "fits" ? "fits" : "unanswered" }));
}

/* ------------------------------------------------------------------ prompt */

/** One example paragraph shows the voice. A page that copies it is refused. */
export const LIBRARY_EXAMPLE =
  "You may be the person who rereads a short message twice before answering, because the tone matters to you as much as the words. That care can make others feel heard, and it can also leave you holding a reply for far longer than the question deserved.";

export function libraryPrompt(chapter: LibraryChapter, factors: readonly ChapterFactor[]): { system: string; user: string } {
  const system = [
    "You write one chapter of a long personal reflection about the reader for a self-discovery app. Output JSON only, matching the schema.",
    "- Use only the meaning of the traits you are given. Never add facts, events, dates, numbers, places, past history or diagnoses, and never invent anything about the reader.",
    "- Length is strict and matters most: about 420 words in total, never under 350 and never over 480. A short answer is refused.",
    "- Exactly 4 sections. Headings of 2 to 5 words. Use \"How it shows\", \"What helps\" and \"What to watch for\", then one more heading of your own that suits this chapter.",
    "- Every section has exactly 2 paragraphs, and every paragraph has 3 full sentences (45 to 60 words). That makes 8 paragraphs. Count them before you answer.",
    "- highlight: one memorable sentence of 8 to 20 words about the reader for this chapter, hedged with may or might.",
    "- question: one open reflective question of at most 30 words, ending with a question mark.",
    "- The trait meanings are notes, not text to reuse: say each in fresh words and through a concrete moment. Never copy a sentence from them.",
    "- Write to the reader as \"you\". Describe tendencies, not facts: use may, might, can, could, often or tend to in every section. Never write \"you are a ...\".",
    "- Be specific and concrete: ordinary moments, what the tendency gives and what it costs, and how two of the traits may pull against or support each other. No filler, no praise for its own sake, no advice that would fit anyone (drinking water, deep breaths, self-care, one step at a time, be kind to yourself).",
    "- British spelling. No contractions (write do not, it is, you are). No emoji, no lists, no greetings.",
    "- Never use the words will, always, never, guaranteed, destined or fate.",
    "- Never mention health, medication, pregnancy, death, legal matters, money or pay, job offers or losses, or how a relationship turns out. Words such as share, invest, treatment, operation, court, settlement, promotion, fired, proposal, marriage and die are refused: use other words.",
    "- Never use astrology words (zodiac, horoscope, chart, planet or sign names, aspect, house, transit) and never clinical or personality-type labels (anxious, depressed, ADHD, narcissist, introvert, extrovert, type).",
    "- A trait with feedback \"fits\" has been confirmed by the reader: lean on it. A trait with feedback \"softened\" was rejected by the reader: mention it only lightly, as something they may not recognise.",
    `- Voice example only, never copy or reuse it: "${LIBRARY_EXAMPLE}"`,
  ].join("\n");
  const user = JSON.stringify({
    chapter: chapter.title,
    about: chapter.brief,
    traits: factors.map((f) => ({ title: f.title, meaning: f.description, feedback: f.feedback })),
  });
  return { system, user };
}

export const libraryOutput: StructuredOutputSpec<ChapterText> = {
  name: "peermindful_library_chapter",
  jsonSchema: {
    type: "object", additionalProperties: false, required: ["highlight", "sections", "question"],
    properties: {
      highlight: { type: "string", minLength: 1, maxLength: 240 },
      sections: {
        type: "array", minItems: 4, maxItems: 4,
        items: {
          type: "object", additionalProperties: false, required: ["heading", "paragraphs"],
          properties: {
            heading: { type: "string", minLength: 1, maxLength: 60 },
            paragraphs: { type: "array", minItems: 2, maxItems: 3, items: { type: "string", minLength: 1, maxLength: 700 } },
          },
        },
      },
      question: { type: "string", minLength: 1, maxLength: 260 },
    },
  },
  parse(raw: unknown): ParseResult<ChapterText> {
    const o = raw as { highlight?: unknown; sections?: unknown; question?: unknown } | null;
    if (!o || typeof o.highlight !== "string" || typeof o.question !== "string" || !Array.isArray(o.sections)) return { ok: false, error: "chapter fields" };
    const sections: ChapterSection[] = [];
    for (const s of o.sections as { heading?: unknown; paragraphs?: unknown }[]) {
      if (typeof s?.heading !== "string" || !Array.isArray(s.paragraphs) || !s.paragraphs.every((p): p is string => typeof p === "string")) {
        return { ok: false, error: "section fields" };
      }
      sections.push({ heading: s.heading, paragraphs: [...s.paragraphs] });
    }
    return { ok: true, value: { highlight: o.highlight, sections, question: o.question } };
  },
};

/* --------------------------------------------------------------- validator */

/** Body words: the highlight, every paragraph and the question. Headings are not counted. */
export function chapterWords(text: ChapterText): number {
  return countWords([text.highlight, ...text.sections.flatMap((s) => s.paragraphs), text.question].join(" "));
}

const PREDICTION_RE = /\b(?:always|never|will|guarantee\w*|destin\w*|fate|diagnos\w*)\b/i;
/** Health, money, legal and outcome talk the shared high-stakes screen does not name. */
const OFF_LIMITS_RE = /\b(?:health\w*|illness|therap\w*|doctor|money|salary|income|financ\w*|budget\w*|debts?|savings|afford\w*|law|legal\w*|(?:relationship|partnership) (?:is going to|is bound to|may not) (?:last|survive|work))\b/i;
const STATED_AS_FACT_RE = /\byou are (?:a|an|the|very|so|naturally|deeply|clearly)\b/i;
const HEDGE_RE = /\b(?:may|might|can|could|often|tend|tends|sometimes|perhaps|likely|usually)\b/i;
const FILLER_RE = /\b(?:journey|tapestry|delve|authentic self|true self|unlock\w*|in today's|at the end of the day|navigat\w+ the complexit\w+|it is important to|remember that you|embrace your|unique individual|superpower)\b/i;
const AMERICAN_RE = /\b(?:practicing|skeptic\w*|defense|offense|catalog|dialog|favorite|color\w*|behavior\w*)\b/i;

/** A whole sentence: opens with a capital or a quotation mark and closes with . ! or ? A model that drops text leaves neither. */
const WHOLE_SENTENCE_RE = /^["“‘']?[A-Z].*[.!?]["”’']?$/s;

const wordList = (text: string): string[] => normaliseForScan(text).toLowerCase().match(/[a-z']+/g) ?? [];
const runsOf = (words: readonly string[], n: number): string[] => (words.length < n ? [] : Array.from({ length: words.length - n + 1 }, (_, i) => words.slice(i, i + n).join(" ")));
const EXAMPLE_RUNS = new Set(runsOf(wordList(LIBRARY_EXAMPLE), 8));
const copiesExample = (text: string): boolean => runsOf(wordList(text), 8).some((r) => EXAMPLE_RUNS.has(r));

/** Why one sentence may not be shown. */
function sentenceCodes(sentence: string): string[] {
  const codes = new Set<string>();
  const t = normaliseForScan(sentence).replace(/\u2019/g, "'");
  for (const v of scanVocabulary(t)) codes.add(v.code);
  if (PREDICTION_RE.test(t)) codes.add("prediction_or_label");
  if (detectHighStakesTopics(t).length > 0 || OFF_LIMITS_RE.test(t)) codes.add("high_stakes");
  if (STATED_AS_FACT_RE.test(t)) codes.add("stated_as_fact");
  if (hasContraction(t)) codes.add("contraction");
  if (AMERICAN_RE.test(t)) codes.add("us_spelling");
  if (FILLER_RE.test(t)) codes.add("filler");
  if (isGenericAdvice(t)) codes.add("generic_advice");
  if (strangeImagery(t) !== null) codes.add("strange_imagery");
  if (copiesExample(t)) codes.add("copied_example");
  return [...codes];
}

/** Violation codes only (never text). Empty means the chapter may be shown. */
export function validateChapter(text: ChapterText): string[] {
  const codes = new Set<string>();
  if (text.sections.length < 2 || text.sections.length > 4) codes.add("section_count");
  const headings = new Set<string>();
  const seen = new Set<string>();
  for (const s of text.sections) {
    const n = countWords(s.heading);
    if (n < 1 || n > 7) codes.add("heading_shape");
    headings.add(s.heading.trim().toLowerCase());
    if (s.paragraphs.length < 1 || s.paragraphs.length > 3) codes.add("paragraph_count");
    for (const p of s.paragraphs) {
      const words = countWords(p);
      if (words < 8 || words > 100) codes.add("paragraph_length");
      if (!splitSentences(p).every((x) => WHOLE_SENTENCE_RE.test(x))) codes.add("broken_sentence");
    }
    if (!HEDGE_RE.test(s.paragraphs.join(" "))) codes.add("hedge_missing");
    for (const sentence of [s.heading, ...s.paragraphs.flatMap((p) => splitSentences(p))]) {
      for (const c of sentenceCodes(sentence)) codes.add(c);
      const key = wordList(sentence).join(" ");
      if (countWords(sentence) >= 6 && seen.has(key)) codes.add("repeated_sentence");
      seen.add(key);
    }
  }
  if (headings.size !== text.sections.length) codes.add("heading_repeated");
  for (const sentence of [...splitSentences(text.highlight), ...splitSentences(text.question)]) {
    for (const c of sentenceCodes(sentence)) codes.add(c);
  }
  const highlight = countWords(text.highlight);
  if (highlight < 5 || highlight > 28) codes.add("highlight_shape");
  if (!text.question.trim().endsWith("?") || countWords(text.question) > 40) codes.add("question_shape");
  const words = chapterWords(text);
  if (words < LIBRARY_MIN_WORDS) codes.add("too_short");
  if (words > LIBRARY_MAX_WORDS) codes.add("too_long");
  const you = (wordList([text.highlight, ...text.sections.flatMap((s) => s.paragraphs), text.question].join(" ")).filter((w) => /^you(?:r|rs|rself)?$/.test(w))).length;
  if (words > 0 && you / words < 0.025) codes.add("not_about_you");
  return [...codes];
}

/* ------------------------------------------------------------------ repair */

/** "will" as a verb becomes "may", which keeps the sentence and removes the promise. */
const softenWill = (s: string): string => s.replace(/(?<!\b(?:the|a|your|own|free|strong|of) )\bwill\b/g, "may").replace(/(?<!\b(?:the|a|your|own|free|strong|of) )\bWill\b(?= you\b)/g, "May");

/**
 * Fixes what can be fixed without another call: "will" becomes "may", a sentence that may not be shown is dropped, a
 * weak highlight or question is replaced with the authored one, and an over-long page loses its last sentences. Anything
 * still wrong (too short after that, wrong shape) is left for the validator to refuse.
 */
export function repairChapter(text: ChapterText, chapter: LibraryChapter): ChapterText {
  const clean = (p: string): string => splitSentences(softenWill(p)).filter((s) => WHOLE_SENTENCE_RE.test(s) && sentenceCodes(s).length === 0).join(" ");
  const sections = text.sections.slice(0, 4)
    .map((s) => ({ heading: s.heading.trim().replace(/[.:]+$/, ""), paragraphs: s.paragraphs.map(clean).filter((p) => countWords(p) >= 8).slice(0, 3) }))
    .filter((s) => s.paragraphs.length > 0);
  const highlight = clean(text.highlight);
  const question = softenWill(text.question).trim();
  const questionOk = question.endsWith("?") && countWords(question) <= 40 && splitSentences(question).every((s) => sentenceCodes(s).length === 0);
  let out: ChapterText = {
    highlight: countWords(highlight) >= 5 && countWords(highlight) <= 28 ? highlight : chapter.highlight,
    sections,
    question: questionOk ? question : chapter.question,
  };
  while (chapterWords(out) > LIBRARY_MAX_WORDS) {
    const shorter = dropLastSentence(out);
    if (shorter === null) break;
    out = shorter;
  }
  return out;
}

/** Removes the last sentence of the longest paragraph that has more than one. */
function dropLastSentence(text: ChapterText): ChapterText | null {
  let best: { s: number; p: number; words: number } | null = null;
  text.sections.forEach((section, s) => section.paragraphs.forEach((p, i) => {
    const words = countWords(p);
    if (splitSentences(p).length > 1 && (best === null || words > best.words)) best = { s, p: i, words };
  }));
  if (best === null) return null;
  const at = best as { s: number; p: number };
  return {
    ...text,
    sections: text.sections.map((section, s) => (s !== at.s ? section : {
      heading: section.heading,
      paragraphs: section.paragraphs.map((p, i) => (i !== at.p ? p : splitSentences(p).slice(0, -1).join(" "))),
    })),
  };
}

/* ---------------------------------------------------------------- fallback */

/** Added only when a profile gives too few traits to reach a full page. */
const READING_NOTE =
  "Read this as a set of questions rather than a portrait that is finished. Some of it may fit closely, some only in certain company and some not at all. You might mark it Not me where it misses, because your own experience counts for more than any description here.";
const SOFTENED_NOTE = "Hold the next lines lightly, since you have said this may not be you.";

/** The authored page with the member's own trait seeds inside it. Always passes the validator. */
export function fallbackChapter(chapter: LibraryChapter, factors: readonly ChapterFactor[]): ChapterText {
  const seeds = factors.map((f) => f.description);
  const softened = factors.some((f) => f.feedback === "softened");
  const build = (n: number, note: boolean): ChapterText => {
    const own = seeds.slice(0, n);
    const first = own.length > 0 ? [`${softened ? `${SOFTENED_NOTE} ` : ""}${own.slice(0, 2).join(" ")}`] : [];
    const second = own.slice(2);
    return {
      highlight: chapter.highlight,
      sections: [
        { heading: "How it shows", paragraphs: [chapter.how, ...first] },
        { heading: "What helps", paragraphs: chapter.helps },
        { heading: "What to watch for", paragraphs: [chapter.watch, ...(second.length > 0 ? [second.join(" ")] : [])] },
        { heading: "Something to try", paragraphs: [chapter.experiment, ...(note ? [READING_NOTE] : [])] },
      ],
      question: chapter.question,
    };
  };
  for (let n = seeds.length; n >= 0; n -= 1) {
    for (const note of [false, true]) {
      const page = build(n, note);
      const words = chapterWords(page);
      if (words >= LIBRARY_MIN_WORDS && words <= LIBRARY_MAX_WORDS) return page;
    }
  }
  return build(seeds.length, true);
}

/* -------------------------------------------------------------- generation */

export interface ChapterOptions {
  readonly gateway: ModelGateway;
  readonly budget: GenerationBudget;
  readonly attribution: CostAttribution;
  readonly signal?: AbortSignal;
}
export interface ChapterResult {
  /** null when no page passed: the caller shows the authored one. */
  readonly text: ChapterText | null;
  /** Violation codes only. */
  readonly codes: readonly string[];
  readonly usage: Usage;
  readonly calls: number;
  readonly modelId?: string;
  readonly provider?: string;
}

export async function generateChapter(chapter: LibraryChapter, factors: readonly ChapterFactor[], options: ChapterOptions): Promise<ChapterResult> {
  const prompt = libraryPrompt(chapter, factors);
  let usage: Usage = { inputTokens: 0, outputTokens: 0 };
  let codes: string[] = [];
  let system = prompt.system;
  let calls = 0;
  const tried: string[] = [];
  while (calls < LIBRARY_MAX_CALLS) {
    let response;
    try {
      response = await options.gateway.generate({
        system, user: prompt.user, output: libraryOutput, budget: options.budget, attribution: options.attribution,
        promptVersion: LIBRARY_PROMPT_VERSION, maxCalls: LIBRARY_MAX_CALLS - calls, skipModels: [...tried],
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      });
    } catch (error) {
      const code = error instanceof GatewayError ? error.code : "unexpected";
      const failed = error instanceof GatewayError ? error.tried ?? [] : [];
      calls += Math.max(1, failed.length);
      tried.push(...failed);
      codes = [code];
      if (code !== "invalid_output") break;
      system = `${prompt.system}\n- Your previous answer was not valid JSON for the schema. Answer with the JSON object only.`;
      continue;
    }
    const used = response.tried ?? [response.modelId];
    calls += used.length;
    tried.push(...used);
    usage = { inputTokens: usage.inputTokens + response.usage.inputTokens, outputTokens: usage.outputTokens + response.usage.outputTokens };
    const styled = houseStyleDeep(response.output);
    codes = validateChapter(styled);
    let page = styled;
    if (codes.length > 0) {
      page = repairChapter(styled, chapter);
      codes = validateChapter(page);
    }
    if (codes.length === 0) return { text: page, codes: [], usage, calls, modelId: response.modelId, provider: response.provider };
    const terms = highStakesTerms(JSON.stringify(response.output));
    system = [
      prompt.system,
      `- Your previous answer had ${chapterWords(styled)} words and was rejected for: ${codes.join(", ")}. Write it again, fix those problems and write 4 sections of 2 paragraphs, each paragraph 3 sentences, about 420 words.`,
      ...(terms.length > 0 ? [`- These words were refused: ${terms.map((w) => `"${w}"`).join(", ")}.`] : []),
    ].join("\n");
  }
  return { text: null, codes, usage, calls };
}

/** Whole minutes to read a page at an unhurried 180 words a minute. */
export const readingMinutes = (words: number): number => Math.max(1, Math.round(words / 180));

export const LIBRARY_CHAPTER_COUNT = LIBRARY_CHAPTERS.length;
