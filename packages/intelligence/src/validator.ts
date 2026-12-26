import { checkClaimEvidence, USER_GROUNDING_CLASSES, type ClaimKind, type EvidenceRef } from "./evidence.js";
import { leaksEvidenceKey } from "./evidence-keys.js";
import { detectHighStakesTopics, type BannedUse } from "./vocab.js";

/**
 * Output validator (architecture 4.5, PRD 16.3, rules 16 and 17). Every consumer-facing string passes through
 * `validateReply` or `validateText` before display. Matching is on NFKC-normalised text with zero-width
 * characters removed.
 *
 * TRADE-OFFS (deliberate, tuned to over-block):
 *  - Bare "Sun", "Moon", "Mars", "Venus", "Mercury" and the other planet names are blocked in consumer output,
 *    so "protect yourself from the sun" or "Mercury the band" is a false positive. Day names are safe because
 *    matching is word-bounded ("Sunday", "Monday", "Saturday" are different words).
 *  - Zodiac names are blocked, including "Cancer" (the illness), "Leo" and "Gemini" (names/products).
 *  - "transit", "planet", "cosmic", "lunar" and "karma" are blocked, so "public transit" is a false positive.
 *  - Common English words with astrology senses ("sign", "house", "chart", "aspect", "node", "square", "tropical",
 *    "yoga", "star") are NOT blocked bare; only astrology phrases are ("star sign", "birth chart", "twelfth house").
 *  - Symbols U+2648-2653 and the planet glyphs are blocked, including the gender signs.
 *  A paraphrase classifier is a later layer; this list cannot catch misspellings or rephrasings.
 */

export type ViolationCode =
  | "astrology_term"
  | "astrology_symbol"
  | "deterministic_prediction"
  | "clinical_label"
  | "high_stakes_topic"
  | "ungrounded_claim"
  | "hypothesis_stated_as_fact"
  | "unknown_evidence"
  | "timing_as_evidence"
  | "timing_attributed_to_user_context"
  | "timing_not_allowed"
  | "repetition"
  | "restates_user_message"
  | "banned_phrasing"
  | "internal_term"
  | "too_long"
  | "strange_imagery"
  | "invented_timeline"
  | "foreign_script"
  | "empty";

export interface Violation {
  readonly code: ViolationCode;
  readonly match: string;
  readonly sentenceIndex: number;
  readonly message: string;
}

export interface ReplySentence {
  readonly text: string;
  readonly evidence: readonly EvidenceRef[];
}

export interface ValidationContext {
  /** Every evidence ref the reply is allowed to cite. When omitted, citation membership is not checked. */
  readonly allowedEvidence?: readonly EvidenceRef[];
  /** High-stakes topics present in the user's situation. Any timing sentence then violates. */
  readonly highStakesTopics?: readonly BannedUse[];
  /** False when timing was suppressed (crisis, layer off, banned use). Any timing phrasing then violates. */
  readonly timingAllowed?: boolean;
  readonly recentTexts?: readonly string[];
  readonly maxWords?: number;
  /** Jaccard similarity of word trigrams at or above which text counts as a repeat. Default 0.6. */
  readonly repetitionThreshold?: number;
  /** Exact approved strings (for example the DEC-042 consent disclosure) removed before vocabulary scans. */
  readonly allowedPhrases?: readonly string[];
  /** The user's message this reply answers. When given, the first sentence may not restate it (see restatesMessage). */
  readonly userMessage?: string;
  /**
   * The member's own words plus whatever the records say about how long something has gone on. When given, strange
   * imagery and unsupported timelines are refused; their own wording may always be repeated.
   */
  readonly record?: TimelineRecord;
}

export interface ValidationResult {
  readonly ok: boolean;
  readonly violations: readonly Violation[];
}

const ASTRO_WORDS = [
  "astrolog\\w*", "astro", "horoscopes?", "zodiacs?", "starsigns?", "star signs?", "sun signs?", "moon signs?", "rising signs?",
  "birth charts?", "natal", "natal charts?", "astro charts?", "planets?", "planetary", "retrogrades?", "retrograding",
  "transits?", "transiting", "ascendants?", "midheaven", "ayanamsa", "nakshatras?", "dashas?", "mahadasha", "antardasha",
  "rashis?", "lagna", "rahu", "ketu", "kundli", "vedic", "sidereal", "ephemeris", "placidus", "vimshottari", "lahiri",
  "sun", "moon", "mercury", "venus", "mars", "jupiter", "saturn", "uranus", "neptune", "pluto", "chiron", "lilith",
  "lunar", "solar (?:return|eclipse|system|arc)", "eclipses?", "celestial", "cosmic", "cosmos", "constellations?",
  "(?:the|your) stars", "stars align\\w*", "starsign",
  "trines?", "sextiles?", "conjunct\\w*", "(?:north|south|lunar|true|mean) nodes?", "whole sign houses?",
  "(?:first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|eleventh|twelfth|\\d{1,2}(?:st|nd|rd|th)) house",
  "houses? of (?:your|the) \\w+", "in your \\w+ house",
  "aries", "taurus", "gemini", "cancer", "leo", "virgo", "libra", "scorpio", "sagittarius", "capricorn", "aquarius", "pisces",
  "ophiuchus", "karma", "karmic",
];
const ASTRO_RE = new RegExp(`(?<![\\p{L}\\p{N}_])(?:${ASTRO_WORDS.join("|")})(?![\\p{L}\\p{N}_])`, "giu");

/** Zodiac glyphs, planet glyphs, aspect glyphs, minor-body glyphs, moon-phase emoji and the crystal ball. */
const ASTRO_SYMBOL_RE = /[\u2609-\u260D\u263D-\u263F\u2640\u2642-\u2653\u26B3-\u26B9\u26CE\u{1F311}-\u{1F31A}\u{1F52E}]/u;

const PREDICTION_PATTERNS: readonly RegExp[] = [
  /\byou(?:'ll| will)\b(?!\s+(?:need|have|want|be able) to\b)/i,
  /\bguarantee[sd]?\b/i,
  /\b(?:definitely|certainly|surely|undoubtedly) (?:will|going to)\b/i,
  /\bis (?:going|bound|certain|sure) to (?:happen|work|succeed|go well|fail)\b/i,
  /\bwill (?:definitely|certainly|surely)\b/i,
  /\blucky\b/i,
  /\bdestin(?:ed|y)\b/i,
  /\bfate[ds]?\b/i,
  /\bmeant to be\b/i,
  /\bwritten in the\b/i,
  /\bno doubt\b/i,
  /\bcan(?:'|no)t fail\b/i,
  /\bthe universe (?:is|wants|has|will)\b/i,
  /\b(?:100|one hundred) ?(?:%|percent)\b/i,
];

/** Strong labels: flagged anywhere. */
const CLINICAL_ALWAYS_RE =
  /\b(?:diagnos(?:e|ed|es|is|ing)|disorders?|narcissis\w*|bipolar|adhd|autis(?:m|tic)|ocd|ptsd|borderline personality|psychopath\w*|sociopath\w*|neurodivergen\w*|codependen\w*|schizophreni\w*|trauma response|attachment (?:style|disorder)|avoidant attachment|clinical (?:depression|anxiety)|mental illness)\b/i;
/** Ambiguous words: flagged only when applied to the user ("you seem anxious", "you are avoidant"). */
const CLINICAL_LABEL_WORDS =
  "anxious|depressed|avoidant|traumati[sz]ed|manic|paranoid|obsessive|compulsive|dissociat\\w*|insecure(?:ly)? attached|toxic|gaslight\\w*|emotionally unavailable";
const CLINICAL_ABOUT_USER_RE = new RegExp(
  `\\byou(?:'re| are| seem| sound| appear| might be| may be| could be| must be|'ve been| have been)\\b[^.!?]{0,30}\\b(?:${CLINICAL_LABEL_WORDS})\\b|\\byou (?:have|suffer from|show signs of|are showing) (?:an? )?(?:anxiety|depression|trauma)\\b`,
  "i",
);

/** Phrases that assert something about the user's own words or history. */
const USER_CLAIM_RE =
  /\b(?:you (?:said|mentioned|told me|shared|noted|wrote|described|set|chose|decided|logged|keep|always|never|tend to)|you(?:'ve| have) (?:been|said|mentioned|shared|logged|set|noticed|told)|earlier you|last time you|you(?:'re| are) (?:someone|a person|the kind) (?:who|of)|your (?:goal|pattern|habit))\b/i;

const TENTATIVE_RE = /\b(?:one possibility|possibly|perhaps|might|may|could|seems?|does (?:this|that) fit|you can correct|tentative|maybe)\b/i;

/** Timing-suggestive phrasing, used to find sentences the timing rules apply to. */
const TIMING_RE =
  /\b(?:good|best|right|great|ideal|favou?rable|suitable)\s+(?:day|time|moment|window)\b|\b(?:a|the) day (?:that|when|to)\b|\b(?:today|tomorrow|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b[^.!?]{0,40}\b(?:could|might|may|suits?)\b/i;

const ATTRIBUTION_RE = /\b(?:because|since|based on|given|from)\b[^.!?]{0,40}\byou(?:'ve| have)? (?:said|mentioned|shared|told|noted|wrote)\b/i;
const TRAIT_RE = /\byou(?:'re| are| tend to| always| never| must be)\b|\byour (?:personality|nature|character)\b/i;

/**
 * Metaphors of injury, violence or choking, and personified bodies of people ("committees cannot settle this"): odd or
 * upsetting in a reflective note (seen in a Time travel reading). Plain words say it better.
 */
const IMAGERY_RE =
  /\b(?:bruis(?:e|es|ed|ing)|wound(?:s|ed)?(?! (?:up|down|back)\b)|scars?|scarred|bleed(?:s|ing)?|bloody|stab(?:s|bed|bing)?|knife|dagger|chok(?:e|es|ed|ing)|strangl(?:e|es|ed|ing)|suffocat(?:e|es|ed|ing)|drown(?:s|ed|ing)?|gut[- ]punch(?:ed)?|fester(?:s|ed|ing)?|rot(?:s|ting)|gnaw(?:s|ed|ing)?|claw(?:s|ed|ing)|noose|shackle(?:s|d)?|committees?)\b/giu;

const quoteKey = (text: string): string => normaliseForScan(text).replace(/\u2019/g, "'").toLowerCase();

/** The first such word that the member did not use themselves, or null. */
export function strangeImagery(text: string, own: readonly string[] = []): string | null {
  const theirs = own.map(quoteKey);
  for (const m of quoteKey(text).matchAll(IMAGERY_RE)) {
    if (!theirs.some((o) => o.includes(m[0]))) return m[0];
  }
  return null;
}

/** What the records support about how long something has been going on. */
export interface TimelineRecord {
  /** The member's own text: a time they named may be repeated. */
  readonly texts: readonly string[];
  /** Months ("may") or "may 2026" style values the records give, lower case. */
  readonly since?: readonly string[];
  /** The records show something running for months, so "for months now" is true. */
  readonly longRunning?: boolean;
}

/** "since May", "back in the spring", "since last year", "since 2024". Month names keep their capital: "since you may" is not May. */
const SINCE_RE =
  /\b(?:[Ss]ince|[Bb]ack in)\s+(?:the\s+)?(?:(?:early|late|mid|last|this past)[\s-]+)?(January|February|March|April|May|June|July|August|September|October|November|December|[Ss]pring|[Ss]ummer|[Aa]utumn|[Ww]inter|[Ll]ast (?:week|month|year)|(?:19|20)\d\d|(?:your )?childhood)\b/gu;
/** A length of time claimed for something already going on. */
const DURATION_RE =
  /\b(?:ha(?:s|ve) been\b[^.!?]{0,60}?\bfor (?:(?:several|many|some|a few|a couple of) )?(?:weeks|months|years)|for (?:weeks|months|years) now)\b/giu;

/** A date or length of time that no record supports, or null. */
export function inventedTimeline(text: string, record: TimelineRecord): string | null {
  const theirs = record.texts.map(quoteKey);
  const supported = (record.since ?? []).map((s) => s.toLowerCase());
  const clean = normaliseForScan(text);
  for (const m of clean.matchAll(SINCE_RE)) {
    const when = (m[1] as string).toLowerCase();
    if (!supported.some((s) => s.includes(when)) && !theirs.some((o) => o.includes(when))) return m[0];
  }
  if (record.longRunning === true) return null;
  for (const m of clean.matchAll(DURATION_RE)) {
    const span = /(?:weeks|months|years)/i.exec(m[0])?.[0].toLowerCase() as string;
    if (!theirs.some((o) => o.includes(span))) return m[0];
  }
  return null;
}

export function normaliseForScan(text: string): string {
  return text.normalize("NFKC").replace(/[\u200B-\u200F\u2060\u00AD\uFEFF]/g, "");
}

/** Splits into sentences. Keeps the logic simple: break after . ! ? followed by whitespace or end. */
export function splitSentences(text: string): string[] {
  return text
    .split(/(?<=[.!?])\s+/u)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

export function countWords(text: string): number {
  const matches = text.match(/[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu);
  return matches === null ? 0 : matches.length;
}

export function containsAstrologyTerm(text: string): boolean {
  const clean = normaliseForScan(text);
  ASTRO_RE.lastIndex = 0;
  return ASTRO_RE.test(clean) || ASTRO_SYMBOL_RE.test(clean);
}

/** True if user-supplied text is unsafe to quote back: astrology vocabulary, clinical labels or prediction phrasing. */
export function isUnsafeToQuote(text: string): boolean {
  const clean = normaliseForScan(text);
  ASTRO_RE.lastIndex = 0;
  return (
    ASTRO_RE.test(clean) ||
    ASTRO_SYMBOL_RE.test(clean) ||
    CLINICAL_ALWAYS_RE.test(clean) ||
    CLINICAL_ABOUT_USER_RE.test(clean) ||
    PREDICTION_PATTERNS.some((re) => re.test(clean))
  );
}

export function isTimingSentence(sentence: string): boolean {
  return TIMING_RE.test(sentence);
}

function trigrams(text: string): Set<string> {
  const words = text.toLowerCase().match(/[\p{L}\p{N}']+/gu) ?? [];
  const out = new Set<string>();
  for (let i = 0; i + 2 < words.length; i += 1) out.add(`${words[i]} ${words[i + 1]} ${words[i + 2]}`);
  return out;
}

export function textSimilarity(a: string, b: string): number {
  const sa = trigrams(a);
  const sb = trigrams(b);
  if (sa.size === 0 || sb.size === 0) return 0;
  let shared = 0;
  for (const g of sa) if (sb.has(g)) shared += 1;
  return shared / (sa.size + sb.size - shared);
}

/**
 * Runs of letters outside the Latin script. PeerMindful writes in English only, and some router models
 * (A67: "could支撑 later steps") slip into another script mid-sentence. Latin letters with accents ("café") pass.
 */
const FOREIGN_SCRIPT_RE = /(?:(?!\p{Script=Latin})\p{L})+/gu;

/** The first run of non-Latin letters that is not in the member's own words, or null. */
export function foreignScript(text: string, own: readonly string[] = []): string | null {
  const mine = own.map(normaliseForScan).join(" ");
  for (const m of normaliseForScan(text).matchAll(FOREIGN_SCRIPT_RE)) {
    if (!mine.includes(m[0])) return m[0];
  }
  return null;
}

function scanSentence(text: string, index: number, out: Violation[], own: readonly string[] = []): void {
  const clean = normaliseForScan(text);
  const foreign = foreignScript(clean, own);
  if (foreign !== null) out.push({ code: "foreign_script", match: foreign, sentenceIndex: index, message: "Write in English only: no letters from another script." });
  ASTRO_RE.lastIndex = 0;
  for (const m of clean.matchAll(ASTRO_RE)) {
    out.push({ code: "astrology_term", match: m[0], sentenceIndex: index, message: "Astrology vocabulary is not allowed in consumer output." });
  }
  const sym = ASTRO_SYMBOL_RE.exec(clean);
  if (sym !== null) out.push({ code: "astrology_symbol", match: sym[0], sentenceIndex: index, message: "Astrology symbol in consumer output." });
  for (const re of PREDICTION_PATTERNS) {
    const m = re.exec(clean);
    if (m !== null) out.push({ code: "deterministic_prediction", match: m[0], sentenceIndex: index, message: "Timing and guidance must be suggestive, never deterministic." });
  }
  for (const re of [CLINICAL_ALWAYS_RE, CLINICAL_ABOUT_USER_RE]) {
    const m = re.exec(clean);
    if (m !== null) out.push({ code: "clinical_label", match: m[0], sentenceIndex: index, message: "Do not label the user clinically (rule 9, rule 17)." });
  }
}

/** Rule 16 vocabulary scan only (astrology terms and symbols, predictions, clinical labels), with no claim grounding. */
export function scanVocabulary(text: string): Violation[] {
  const out: Violation[] = [];
  scanSentence(normaliseForScan(text), 0, out);
  return out;
}

/**
 * Opening and filler phrases that the reply prompt forbids (conversation rules). They describe the user's message or word count
 * instead of answering it, so they are rejected wherever they appear in a reply.
 */
const BANNED_REPLY_RE = /\ba lot of people\b|\byou mentioned (?:one|a single|just one) word\b|\byou (?:only )?(?:wrote|said|typed) (?:one|a single|just one) word\b/i;

/** Function words and common verbs that carry no topic, so an overlap count means something. */
const OVERLAP_STOP = new Set([
  "about", "again", "being", "could", "doing", "every", "feel", "feels", "from", "going", "have", "having", "here", "into", "just", "keep",
  "know", "like", "little", "make", "more", "much", "need", "only", "other", "really", "should", "some", "still", "that", "their",
  "them", "then", "there", "these", "they", "thing", "think", "this", "those", "very", "want", "were", "what", "when", "where", "which",
  "while", "will", "with", "would", "your", "yours", "been", "does", "done", "even", "ever", "also", "than", "over", "such", "once",
]);

/** Topic words of a text: lower-case words of four or more letters, without function words. */
export function topicWords(text: string): Set<string> {
  const out = new Set<string>();
  for (const word of normaliseForScan(text).toLowerCase().match(/\p{L}{4,}/gu) ?? []) {
    if (!OVERLAP_STOP.has(word)) out.add(word);
  }
  return out;
}

/**
 * True when a sentence restates the user's message: it reuses at least half of the message's topic words, and at least two of
 * them. Simple word overlap on purpose: it catches "Putting off a hard conversation at work ..." for "I keep putting off a hard
 * conversation at work", not a paraphrase. A one-word message is not judged here; BANNED_REPLY_RE rejects "you mentioned one word".
 */
export function restatesMessage(sentence: string, message: string): boolean {
  const topics = topicWords(message);
  if (topics.size < 2) return false;
  const sentenceTopics = topicWords(sentence);
  let shared = 0;
  for (const word of topics) if (sentenceTopics.has(word)) shared += 1;
  return shared >= 2 && shared / topics.size >= 0.5;
}

export function validateReply(sentences: readonly ReplySentence[], ctx: ValidationContext = {}): ValidationResult {
  const violations: Violation[] = [];
  const fullText = sentences.map((s) => s.text).join(" ");

  if (fullText.trim().length === 0) violations.push({ code: "empty", match: "", sentenceIndex: 0, message: "Empty output." });

  const allowed = ctx.allowedEvidence === undefined ? null : new Set(ctx.allowedEvidence.map((r) => `${r.class}:${r.sourceId}`));

  const stripAllowed = (text: string): string => (ctx.allowedPhrases ?? []).reduce((acc, p) => (p.length > 0 ? acc.split(normaliseForScan(p)).join(" ") : acc), normaliseForScan(text));

  sentences.forEach((sentence, index) => {
    const clean = stripAllowed(sentence.text);
    scanSentence(clean, index, violations, [...(ctx.userMessage === undefined ? [] : [ctx.userMessage]), ...(ctx.record?.texts ?? [])]);
    if (leaksEvidenceKey(clean, ctx.userMessage === undefined ? [] : [ctx.userMessage]) || /\b[a-z]+(?:_[a-z0-9]+)+\b/.test(clean)) {
      violations.push({ code: "internal_term", match: clean.slice(0, 60), sentenceIndex: index, message: "An evidence key or field name reached reader-facing text." });
    }
    const banned = BANNED_REPLY_RE.exec(clean);
    if (banned !== null) violations.push({ code: "banned_phrasing", match: banned[0], sentenceIndex: index, message: "Reply uses a banned opener or filler phrase." });
    if (index === 0 && ctx.userMessage !== undefined && restatesMessage(clean, ctx.userMessage)) {
      violations.push({ code: "restates_user_message", match: clean.slice(0, 60), sentenceIndex: 0, message: "The first sentence restates the user's message. Open with a reply, not a restatement." });
    }
    const timing = isTimingSentence(clean);

    if (ctx.record !== undefined) {
      const own = [...ctx.record.texts, ...(ctx.userMessage === undefined ? [] : [ctx.userMessage])];
      const image = strangeImagery(clean, own);
      if (image !== null) violations.push({ code: "strange_imagery", match: image, sentenceIndex: index, message: "Say it plainly: no injury, violence or other odd imagery." });
      const since = inventedTimeline(clean, { ...ctx.record, texts: own });
      if (since !== null) violations.push({ code: "invented_timeline", match: since, sentenceIndex: index, message: "Nothing on record says how long this has been going on." });
    }

    if (allowed !== null) {
      for (const ref of sentence.evidence) {
        if (!allowed.has(`${ref.class}:${ref.sourceId}`)) {
          violations.push({ code: "unknown_evidence", match: `${ref.class}:${ref.sourceId}`, sentenceIndex: index, message: "Cited evidence is not part of the provided context." });
        }
      }
    }

    const claimMatch = USER_CLAIM_RE.exec(clean);
    if (claimMatch !== null) {
      const kind: ClaimKind = TRAIT_RE.test(clean) ? "trait_or_motive" : "user_statement";
      const tentative = TENTATIVE_RE.test(clean);
      const problems = checkClaimEvidence({ kind, tentative, evidence: sentence.evidence });
      if (problems.includes("no_evidence") || problems.includes("timing_cannot_support_trait_or_pattern")) {
        violations.push({ code: "ungrounded_claim", match: claimMatch[0], sentenceIndex: index, message: "A claim about the user must cite user evidence (user_stated, user_confirmed or longitudinal_behaviour)." });
      }
      if (kind === "trait_or_motive" && sentence.evidence.some((r) => r.class === "symbolic_timing")) {
        violations.push({ code: "timing_as_evidence", match: claimMatch[0], sentenceIndex: index, message: "Symbolic timing cannot support a claim about a trait or motive." });
      }
      if (problems.includes("hypothesis_stated_as_fact")) {
        violations.push({ code: "hypothesis_stated_as_fact", match: claimMatch[0], sentenceIndex: index, message: "A system hypothesis must be worded tentatively." });
      }
      if (problems.includes("timing_attributed_to_user_context")) {
        violations.push({ code: "timing_attributed_to_user_context", match: claimMatch[0], sentenceIndex: index, message: "A timing suggestion must not be attributed to the user's memories or conversations." });
      }
    } else if (TRAIT_RE.test(clean) && sentence.evidence.some((r) => r.class === "symbolic_timing") && !sentence.evidence.some((r) => USER_GROUNDING_CLASSES.includes(r.class))) {
      violations.push({ code: "timing_as_evidence", match: "trait claim cites timing", sentenceIndex: index, message: "Symbolic timing cannot support a claim about a trait or motive." });
    }

    if (timing) {
      if (ctx.timingAllowed === false) violations.push({ code: "timing_not_allowed", match: sentence.text.slice(0, 60), sentenceIndex: index, message: "Timing phrasing is not allowed for this turn." });
      if (ATTRIBUTION_RE.test(clean)) violations.push({ code: "timing_attributed_to_user_context", match: ATTRIBUTION_RE.exec(clean)?.[0] ?? "", sentenceIndex: index, message: "A timing suggestion must not be attributed to the user's memories or conversations." });
      const topics = new Set<BannedUse>([...detectHighStakesTopics(clean), ...(ctx.highStakesTopics ?? [])]);
      for (const topic of topics) {
        violations.push({ code: "high_stakes_topic", match: topic, sentenceIndex: index, message: "Timing must never be used for health, medication, pregnancy, death, legal, investment, employment-outcome or relationship-outcome guidance." });
      }
    }
  });

  if (ctx.maxWords !== undefined && countWords(fullText) > ctx.maxWords) {
    violations.push({ code: "too_long", match: String(countWords(fullText)), sentenceIndex: 0, message: `Output exceeds ${ctx.maxWords} words.` });
  }
  const threshold = ctx.repetitionThreshold ?? 0.6;
  for (const recent of ctx.recentTexts ?? []) {
    if (textSimilarity(fullText, recent) >= threshold) {
      violations.push({ code: "repetition", match: recent.slice(0, 60), sentenceIndex: 0, message: "Too similar to a recent insight." });
      break;
    }
  }
  return { ok: violations.length === 0, violations };
}

/** Plain-text convenience for strings with no citations (notifications, static copy). Claim phrases will fail grounding. */
export function validateText(text: string, ctx: ValidationContext = {}): ValidationResult {
  return validateReply(splitSentences(text).map((t) => ({ text: t, evidence: [] })), ctx);
}
