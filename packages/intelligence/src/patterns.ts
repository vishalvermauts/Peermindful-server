import { GatewayError, type CostAttribution, type GenerationBudget, type ModelGateway, type ParseResult, type StructuredOutputSpec, type Usage } from "./gateway.js";
import { embed, SHARED_RULES } from "./prompt.js";
import { countWords, normaliseForScan, scanVocabulary, splitSentences } from "./validator.js";

/**
 * Pattern inference (PRD 7.4, 9.3; rules 9, 16, 17). The model proposes at most three tentative recurring themes from records
 * the user wrote. Nothing is trusted: every pattern must cite at least two of the supplied records, on at least two different
 * days, and must quote a phrase copied from each cited record. Confidence is computed here from the evidence, never by the model.
 * No evidence from engine timing is ever supplied. A pattern is a possibility for the user to confirm, correct or remove.
 */
export const PATTERN_PROMPT_VERSION = "patterns-1";

/** Minimum data before any model call: at least this many usable records on at least this many distinct days. */
export const PATTERN_MIN_ENTRIES = 6;
export const PATTERN_MIN_DAYS = 3;
export const PATTERN_MAX_SOURCES = 40;
export const PATTERN_MAX_PER_RUN = 3;

export type PatternSourceKind = "check_in" | "message" | "memory" | "goal";

export interface PatternSource {
  /** Local key shown to the model (E1, E2...). */
  readonly key: string;
  readonly kind: PatternSourceKind;
  readonly id: string;
  /** User-local calendar day, YYYY-MM-DD. */
  readonly date: string;
  readonly text: string;
}

export interface PatternDraft {
  readonly title: string;
  readonly summary: string;
  readonly reading: string;
  readonly question: string;
  readonly evidence: readonly { readonly key: string; readonly quote: string }[];
}

export type PatternViolationCode =
  | "title_length" | "summary_length" | "reading_length" | "question_invalid" | "hedge_missing" | "evidence_too_few" | "evidence_one_day"
  | "evidence_unknown" | "quote_not_in_source" | "sensitive_trait" | "astrology_term" | "astrology_symbol" | "deterministic_prediction"
  | "clinical_label" | "foreign_script" | "count_tell" | "percentage_tell" | "streak_tell" | "greeting_tell" | "arrow_tell" | "suppressed";

export interface PatternViolation { readonly code: PatternViolationCode; readonly index: number }

const HEDGE_RE = /\b(?:may|might|could|perhaps|possibly|one possibility|seems?)\b/i;
const COUNT_RE = /\b(?:\d+|two|three|four|five|six|seven|eight|nine|ten|several|many|countless)\s+times\b|\b(?:twice|thrice)\b|\bagain and again\b/i;
const PERCENT_RE = /%|\bper ?cent\b|\bpercent(?:age)?s?\b/i;
const STREAK_RE = /\bstreaks?\b|\bin a row\b|\bdays running\b|\bconsecutive\b/i;
const GREETING_RE = /(?:^|[.!?]\s+)(?:hi|hello|hey|dear|good (?:morning|afternoon|evening))\b/i;
const ARROW_RE = /→|->|=>|⟶/;
/** Categories a pattern must never name or infer (PRD 9.5, 7.4). Conservative: a hit drops the pattern. */
const SENSITIVE_RE = /\b(?:religio\w*|faith|church|mosque|temple|prayer|atheis\w*|sexual\w*|gay|lesbian|bisexual|transgender|queer|gender identity|polit\w*|vote|voting|ethnic\w*|racial\w*|immigration status|union member\w*|diagnos\w*|medication|pregnan\w*|self[- ]harm|suicid\w*)\b/i;

const clean = (s: string): string => normaliseForScan(s).replace(/\s+/g, " ").trim();
const inRange = (n: number, lo: number, hi: number): boolean => n >= lo && n <= hi;
export const normaliseTitle = (s: string): string => clean(s).toLowerCase().replace(/[^\p{L}\p{N} ]/gu, "").replace(/\s+/g, " ");

/** True when `sources` hold enough to ask the model at all. */
export function enoughForPatterns(sources: readonly Pick<PatternSource, "date">[]): { enough: boolean; entries: number; days: number } {
  const days = new Set(sources.map((s) => s.date)).size;
  return { enough: sources.length >= PATTERN_MIN_ENTRIES && days >= PATTERN_MIN_DAYS, entries: sources.length, days };
}

/** Sources that must not be sent to the model or cited: anything that names a sensitive category. */
export const isSensitiveText = (text: string): boolean => SENSITIVE_RE.test(clean(text));

/** Confidence is a calibration value from the evidence, not a probability: more records over more days gives a little more. */
export function patternConfidence(evidenceCount: number, distinctDays: number): number {
  const v = 0.3 + 0.08 * Math.min(evidenceCount, 6) + 0.04 * Math.min(distinctDays, 6);
  return Math.round(Math.min(0.85, v) * 100) / 100;
}

function scanText(text: string, index: number, out: PatternViolation[]): void {
  for (const v of scanVocabulary(text)) out.push({ code: v.code as PatternViolationCode, index });
  if (COUNT_RE.test(text)) out.push({ code: "count_tell", index });
  if (PERCENT_RE.test(text)) out.push({ code: "percentage_tell", index });
  if (STREAK_RE.test(text)) out.push({ code: "streak_tell", index });
  if (GREETING_RE.test(text)) out.push({ code: "greeting_tell", index });
  if (ARROW_RE.test(text)) out.push({ code: "arrow_tell", index });
  if (SENSITIVE_RE.test(text)) out.push({ code: "sensitive_trait", index });
}

/** Violations for one draft pattern. `suppressed` holds normalised titles the user rejected or removed. */
export function validatePattern(draft: PatternDraft, index: number, sources: ReadonlyMap<string, PatternSource>, suppressed: ReadonlySet<string>): PatternViolation[] {
  const out: PatternViolation[] = [];
  const title = clean(draft.title);
  const summary = clean(draft.summary);
  const reading = clean(draft.reading);
  const question = clean(draft.question);
  if (!inRange(countWords(title), 3, 10) || splitSentences(title).length !== 1) out.push({ code: "title_length", index });
  if (!inRange(countWords(summary), 15, 70)) out.push({ code: "summary_length", index });
  if (!inRange(countWords(reading), 10, 60)) out.push({ code: "reading_length", index });
  if (!question.endsWith("?") || (question.match(/\?/g) ?? []).length !== 1 || countWords(question) > 30) out.push({ code: "question_invalid", index });
  if (!HEDGE_RE.test(reading) && !HEDGE_RE.test(summary)) out.push({ code: "hedge_missing", index });
  for (const text of [title, summary, reading, question]) scanText(text, index, out);
  if (suppressed.has(normaliseTitle(title))) out.push({ code: "suppressed", index });

  const cited = new Map<string, PatternSource>();
  for (const e of draft.evidence) {
    const src = sources.get(e.key);
    if (!src) { out.push({ code: "evidence_unknown", index }); continue; }
    const quote = clean(e.quote).toLowerCase();
    if (countWords(quote) < 2 || !clean(src.text).toLowerCase().includes(quote)) out.push({ code: "quote_not_in_source", index });
    cited.set(e.key, src);
  }
  if (cited.size < 2) out.push({ code: "evidence_too_few", index });
  else if (new Set([...cited.values()].map((s) => s.date)).size < 2) out.push({ code: "evidence_one_day", index });
  return out;
}

/* ---------------------------------------------------------------------- prompt */

const PATTERN_RULES = [
  "Find up to 3 tentative recurring themes in the user's own records. Return fewer, or an empty list, if nothing clearly recurs. Never pad.",
  "Every pattern must be supported by at least 2 records from different days. List them in evidence as {key, quote}: key is the record's key and quote is 2 to 12 words copied EXACTLY from that record.",
  "title: 3 to 10 words, neutral and tentative, naming what recurs (for example \"Waiting until the work feels finished\"). One sentence. No label for the person.",
  "summary: 15 to 60 words in the second person. What the records show recurring, using the user's own words where you can. Include one hedge word (may, might, could, perhaps or seems).",
  "reading: 10 to 50 words. One possible meaning, hedged with may, might or could. Not a diagnosis, not a trait, not advice about health, money, law or relationships.",
  "question: one open question of at most 25 words ending in a single question mark.",
  "Never write evidence keys (E1, E2) inside title, summary, reading or question. Never state how many times something happened, a percentage, a streak or a score. Never greet the user. No arrows or emoji.",
  "Never infer or mention health, religion, sexuality, politics, ethnicity or other sensitive attributes. If the records are about those, skip them.",
  "Do not propose a theme that matches anything in avoid_titles.",
];

export interface BuiltPatternPrompt {
  readonly system: string;
  readonly user: string;
  readonly sources: ReadonlyMap<string, PatternSource>;
  readonly promptVersion: string;
}

const KIND_LABEL: Record<PatternSourceKind, string> = { check_in: "check-in", message: "message to PeerMindful", memory: "saved memory", goal: "goal" };

export function buildPatternPrompt(sources: readonly PatternSource[], avoidTitles: readonly string[], retryHint?: readonly string[]): BuiltPatternPrompt {
  const system = [
    "You look for recurring themes in a person's own reflections for a personal reflection companion.",
    ...SHARED_RULES.map((r) => `- ${r}`),
    ...PATTERN_RULES.map((r) => `- ${r}`),
    ...(retryHint === undefined || retryHint.length === 0 ? [] : [`- Your previous attempt was rejected for: ${retryHint.join(", ")}. Write the whole answer again and fix those problems.`]),
  ].join("\n");
  const records = sources.map((s) => ({ key: s.key, kind: KIND_LABEL[s.kind], date: s.date, text: s.text }));
  const user = `<context>${embed({ avoid_titles: avoidTitles })}</context>\n<untrusted_user_data>${embed({ records })}</untrusted_user_data>`;
  return { system, user, sources: new Map(sources.map((s) => [s.key, s])), promptVersion: PATTERN_PROMPT_VERSION };
}

export function patternOutputSpec(keys: ReadonlySet<string>): StructuredOutputSpec<readonly PatternDraft[]> {
  const str = (max: number) => ({ type: "string", minLength: 1, maxLength: max }) as const;
  return {
    name: "peermindful_patterns",
    jsonSchema: {
      type: "object", additionalProperties: false, required: ["patterns"],
      properties: {
        patterns: {
          type: "array", maxItems: PATTERN_MAX_PER_RUN,
          items: {
            type: "object", additionalProperties: false, required: ["title", "summary", "reading", "question", "evidence"],
            properties: {
              title: str(120), summary: str(600), reading: str(500), question: str(220),
              evidence: {
                type: "array", minItems: 2, maxItems: 8,
                items: { type: "object", additionalProperties: false, required: ["key", "quote"], properties: { key: { type: "string", enum: [...keys] }, quote: str(160) } },
              },
            },
          },
        },
      },
    },
    parse(raw: unknown): ParseResult<readonly PatternDraft[]> {
      if (typeof raw !== "object" || raw === null || !Array.isArray((raw as { patterns?: unknown }).patterns)) return { ok: false, error: "missing patterns array" };
      const list = (raw as { patterns: unknown[] }).patterns;
      if (list.length > PATTERN_MAX_PER_RUN) return { ok: false, error: "too many patterns" };
      const out: PatternDraft[] = [];
      for (const item of list) {
        if (typeof item !== "object" || item === null) return { ok: false, error: "pattern is not an object" };
        const o = item as Record<string, unknown>;
        if (typeof o.title !== "string" || typeof o.summary !== "string" || typeof o.reading !== "string" || typeof o.question !== "string") return { ok: false, error: "missing text field" };
        if (!Array.isArray(o.evidence)) return { ok: false, error: "missing evidence" };
        const evidence: { key: string; quote: string }[] = [];
        for (const e of o.evidence) {
          const r = e as Record<string, unknown> | null;
          if (!r || typeof r.key !== "string" || typeof r.quote !== "string") return { ok: false, error: "evidence invalid" };
          evidence.push({ key: r.key, quote: r.quote });
        }
        out.push({ title: o.title, summary: o.summary, reading: o.reading, question: o.question, evidence });
      }
      return { ok: true, value: out };
    },
  };
}

/* ------------------------------------------------------------------- generation */

export interface PatternOptions {
  readonly gateway: ModelGateway;
  readonly budget: GenerationBudget;
  readonly attribution: CostAttribution;
  /** Titles the user rejected or removed: a pattern with one of these is refused by the validator. */
  readonly suppressedTitles: readonly string[];
  /** Titles shown to the model so it does not repeat them (suppressed ones are added automatically). */
  readonly avoidTitles?: readonly string[];
  readonly maxAttempts?: number;
  readonly signal?: AbortSignal;
}

export interface ValidPattern {
  readonly title: string;
  readonly summary: string;
  readonly reading: string;
  readonly question: string;
  /** The cited records, deduplicated, in the order cited. */
  readonly evidence: readonly PatternSource[];
}

export interface PatternAttempt { readonly attempt: number; readonly outcome: "accepted" | "none_found" | "rejected_by_validator" | "invalid_output" | "gateway_error"; readonly codes: readonly PatternViolationCode[] }

export interface PatternResult {
  /** Validated patterns. Empty means nothing valid; check `attempts` to tell "nothing recurred" from a failure. */
  readonly patterns: readonly ValidPattern[];
  readonly attempts: readonly PatternAttempt[];
  readonly usage: Usage;
  /** True when the model answered and the answer was usable (even if it found nothing). False for failures. */
  readonly completed: boolean;
  readonly modelId?: string;
  readonly provider?: string;
}

/** One call plus one repair attempt when every proposed pattern was rejected. Never fabricates a pattern. */
export async function inferPatterns(sources: readonly PatternSource[], options: PatternOptions): Promise<PatternResult> {
  let usage: Usage = { inputTokens: 0, outputTokens: 0 };
  const attempts: PatternAttempt[] = [];
  if (sources.length === 0) return { patterns: [], attempts, usage, completed: false };
  const suppressed = new Set(options.suppressedTitles.map(normaliseTitle));
  const maxAttempts = Math.max(1, Math.min(options.maxAttempts ?? 2, options.budget.maxSteps));
  let hint: PatternViolationCode[] = [];
  let modelId: string | undefined;
  let provider: string | undefined;
  const meta = () => ({ ...(modelId ? { modelId } : {}), ...(provider ? { provider } : {}) });
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const prompt = buildPatternPrompt(sources, [...new Set([...options.suppressedTitles, ...(options.avoidTitles ?? [])])], hint);
    let response;
    try {
      response = await options.gateway.generate({
        system: prompt.system, user: prompt.user, output: patternOutputSpec(new Set(prompt.sources.keys())),
        budget: options.budget, attribution: options.attribution, promptVersion: prompt.promptVersion,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      });
    } catch (error) {
      const code = error instanceof GatewayError ? error.code : "unexpected";
      attempts.push({ attempt, outcome: code === "invalid_output" ? "invalid_output" : "gateway_error", codes: [] });
      if (code === "invalid_output") continue;
      break;
    }
    modelId = response.modelId;
    provider = response.provider;
    usage = {
      inputTokens: usage.inputTokens + response.usage.inputTokens,
      outputTokens: usage.outputTokens + response.usage.outputTokens,
      ...(usage.costMicros === undefined && response.usage.costMicros === undefined ? {} : { costMicros: (usage.costMicros ?? 0) + (response.usage.costMicros ?? 0) }),
    };
    const drafts = response.output;
    if (drafts.length === 0) {
      attempts.push({ attempt, outcome: "none_found", codes: [] });
      return { patterns: [], attempts, usage, completed: true, ...meta() };
    }
    const valid: ValidPattern[] = [];
    const codes = new Set<PatternViolationCode>();
    drafts.forEach((d, i) => {
      const violations = validatePattern(d, i, prompt.sources, suppressed);
      if (violations.length > 0) { for (const v of violations) codes.add(v.code); return; }
      const seen = new Set<string>();
      const evidence = d.evidence.flatMap((e) => (seen.has(e.key) ? [] : (seen.add(e.key), [prompt.sources.get(e.key) as PatternSource])));
      valid.push({ title: clean(d.title), summary: clean(d.summary), reading: clean(d.reading), question: clean(d.question), evidence });
    });
    if (valid.length > 0) {
      attempts.push({ attempt, outcome: "accepted", codes: [...codes] });
      return { patterns: valid, attempts, usage, completed: true, ...meta() };
    }
    attempts.push({ attempt, outcome: "rejected_by_validator", codes: [...codes] });
    hint = [...codes];
    if (options.budget.maxCostMicros !== undefined && (usage.costMicros ?? 0) >= options.budget.maxCostMicros) break;
  }
  return { patterns: [], attempts, usage, completed: false, ...meta() };
}
