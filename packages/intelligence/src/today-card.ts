import { isClosedDay, isRestDay, type CalendarContext } from "./calendar.js";
import type { EvidenceRef } from "./evidence.js";
import { GatewayError, type CostAttribution, type GenerationBudget, type ModelGateway, type ModelResponse, type ParseResult, type StructuredOutputSpec, type Usage } from "./gateway.js";
import { embed, insightPromptData, SHARED_RULES, type BuiltPrompt } from "./prompt.js";
import { TODAY_CATALOGUE, type CataloguePack, type CataloguePackId } from "./render.js";
import { houseStyleDeep } from "./house-style.js";
import { monthYear, SINCE_NOTE_RE, type TimingPeriodLabel } from "./timing-period.js";
import type { ContinuityFact, InsightPlan, NatureSeed, RecentCard } from "./types.js";
import { addressesReader, contradictsDay, countInstructions, hasContraction, isGenericAdvice, isRoutineAdvice, isInstruction, keepSentences, leansBack, phraseMemory, repeatsRecent, type PhraseMemory } from "./insight-quality.js";
import { countWords, inventedTimeline, normaliseForScan, scanVocabulary, splitSentences, strangeImagery, type TimelineRecord } from "./validator.js";
import { needsOpenVenue } from "./time-of-day.js";
import { echoOveruse, echoingSentences } from "./insight-quality.js";
import { detectHighStakesTopics } from "./vocab.js";
import { leaksEvidenceKey, stripEvidenceKeys } from "./evidence-keys.js";
import { RESERVE_PAGES, RESERVE_QUESTIONS, RESERVE_TEASER_SENTENCES } from "./authored-reserve.js";

/**
 * Today card (V3 design plan section 3). One model call per day yields the structured Today page content; a strict
 * validator checks every field; one repair attempt is allowed within the step and cost budgets; otherwise the card is
 * null and nothing is fabricated. The timing period is NOT part of the model output (see timing-period.ts).
 */
export const TODAY_CARD_PROMPT_VERSION = "today-card-12";

export const CARD_AREAS = ["work", "people", "home", "energy"] as const;
export type CardArea = (typeof CARD_AREAS)[number];

/** What the model returns. `highlight_source` is the evidence key (E1, E2...) of the record the phrase was taken from. */
export interface TodayCardDraft {
  readonly area: CardArea;
  readonly headline: string;
  readonly teaser: string;
  readonly highlight_phrase: string;
  readonly highlight_source: string;
  readonly story: readonly string[];
  readonly try: readonly string[];
  readonly skip: readonly string[];
  readonly area_lines: Readonly<Record<CardArea, string>>;
}

/** The validated full card without the deterministic timing period, which the caller adds. */
export interface TodayCardBody extends Omit<TodayCardDraft, "highlight_source"> {
  readonly kind: "full";
}

/** The honest "getting started" card (no model call, no story, no Try/Skip). The caller adds `timing_period: null`. */
export interface StarterCardBody {
  readonly kind: "starter";
  readonly headline: string;
  readonly teaser: string;
  readonly next: "add_goal" | "check_in";
}

export type CardViolationCode =
  | "area_invalid" | "headline_length" | "headline_not_one_sentence" | "teaser_length" | "highlight_invalid"
  | "highlight_not_in_teaser" | "highlight_not_in_source" | "story_pages" | "story_page_length" | "story_no_question"
  | "hedge_missing" | "items_count" | "item_length" | "area_line_missing" | "area_line_length"
  | "astrology_term" | "astrology_symbol" | "deterministic_prediction" | "clinical_label" | "foreign_script"
  | "filler_phrase" | "stacked_hedges" | "outlook_not_suggestive" | "high_stakes_outlook"
  | "count_tell" | "percentage_tell" | "streak_tell" | "greeting_tell" | "arrow_tell"
  | "internal_plan_wording" | "formulaic_wording"
  | "article_grammar" | "past_claim" | "rest_day_work" | "headline_repeat" | "try_repeat"
  | "internal_term" | "orphan_opening" | "area_mismatch" | "day_focus_conflict" | "copied_seed" | "skip_repeat" | "stage_conflict"
  | "opening_repeat" | "history_repeat" | "generic_advice" | "page_repeat"
  /* style (A65): worth one rewrite, never worth losing the page */
  | "headline_instruction" | "not_about_you" | "too_many_suggestions" | "lead_too_long" | "page_thin" | "contraction" | "phrase_repeat" | "self_repeat"
  | "strange_imagery" | "invented_timeline" | "closed_venue";

export interface CardViolation {
  readonly code: CardViolationCode;
  readonly field: string;
  /** The measured value behind a length or count violation (for example "33 words"). Given back to the repair prompt. */
  readonly detail?: string;
}

export interface CardSource {
  /** Evidence key shown to the model. */
  readonly key: string;
  readonly ref: EvidenceRef;
  /** The user's own words that may be quoted (goal title, next step, memory). */
  readonly texts: readonly string[];
}

const HEDGE_RE = /\b(?:may|might|could|perhaps)\b/i;
/** Rule 17 tells. Counts about the person, percentages, streaks, greetings and arrows are never allowed. */
/** "twice" counts the person only with "you have ... twice" or "twice this week"; "the same ground twice" is an idiom. */
const COUNT_RE = /\b(?:\d+|two|three|four|five|six|seven|eight|nine|ten|several|many|countless)\s+times\b|\byou(?:'ve| have| had)? (?:\w+ ){0,2}?(?:\w+ed|said|written|put|been)\b[^.?!]{0,40}\b(?:twice|thrice)\b|\b(?:twice|thrice) (?:this|last|in|since|already|now)\b|\bagain and again\b/i;
const PERCENT_RE = /%|\bper ?cent\b|\bpercent(?:age)?s?\b/i;
const STREAK_RE = /\bstreaks?\b|\bin a row\b|\bdays running\b|\bconsecutive\b/i;
const GREETING_RE = /(?:^|[.!?]\s+)(?:hi|hello|hey|dear|good (?:morning|afternoon|evening))\b/i;
const ARROW_RE = /→|->|=>|⟶/;

/**
 * Padding that restates the user's input without adding anything (V3 content model: specific and concrete). Short on purpose:
 * each entry is a phrase the live model produced for a one-word priority. Matched against normalised, lower-cased text.
 */
const FILLER_RES: readonly RegExp[] = [
  /\bcan hold a lot\b/,
  /\bsomething specific (?:is|may be|might be|could be) surfacing\b/,
  /\bsit with (?:that|this|it)\b/,
  /\bit (?:might|may|could) mean\b/,
  /\bon your mind today\b/,
  /\bthat single word\b/,
  /\bwhatever (?:that|it) (?:means|looks like) (?:to|for) you\b/,
  /\ba blank (?:page|canvas|slate)\b/,
  /\bisn['\u2019]t empty\b/,
  /\bwhatever that means\b/,
  /\bthe day itself is the material\b/,
  /\bsmall,? steady steps\b/,
];
/** The day's outlook must be phrased as a suggestion ("could be a good day to ...", "a day for ..."), never as a fact. */
const SUGGESTIVE_RE = /\b(?:could|may|might|perhaps)\b|\ba (?:good |quiet |steady |slow |gentle )?day (?:for|to|that|when)\b|\bsuits?\b|\bfavou?rs\b|\bgood day\b/i;
/** More than two hedge words in the teaser is a pile of maybes, not an observation. */
const HEDGE_ALL_RE = /\b(?:may|might|could|perhaps|maybe|possibly)\b/gi;
/**
 * The internal plan's wording, leaked into the page (A45). The card's guidance and focus labels are context for the model;
 * a page that says "your intention for today is ..." or "your focus is set to ..." is quoting the plan, not the user.
 */
const INTERNAL_PLAN_RE = /\bintention for today\b|\bfocus is set to\b|\byour focus is\b|\byour intention is\b|\bdirection you have set\b|\bthe page (?:starts|works|is built|rests) (?:from|on)\b|\bno specific notes?\b|\bwithout a specific note\b|\bno (?:specific )?(?:notes?|goals?)\b|\bwithout (?:a |any )?(?:notes?|goals?|material)\b|\bthis page\b|\bthe page (?:is|was|says|has|shows|cannot|can|could)\b|\bday flavou?r\b|\bmaterial to anchor\b|\bnothing (?:written|logged|noted)\b|\bday brief\b|\bthe brief (?:is|says|points|asks|suggests)\b|\b(?:was|is|as) the brief\b|\btiming hint\b|\b(?:first|second|chosen) tendency\b|\btendenc(?:y|ies) (?:in|from) your profile\b|\bin the background\b|\bbackground (?:cycle|theme|influence)\b/i;
/** The suggestion formula "could be a good day" (or "a good day") may appear at most twice in one card (A45). */
const GOOD_DAY_RE = /\b(?:could be|a) (?:a )?good day\b/gi;
const MAX_GOOD_DAY_PHRASES = 2;

/* ------------------------------------------------------- a / an (KI-067) */

const ARTICLE_RE = /\b([Aa]n?)( +)([A-Za-z][A-Za-z'\u2019-]*)/g;
/** Spelled with a consonant, said with a vowel. */
const TAKES_AN_RE = /^(?:honest|honou?r|hour|heir|herb)/;
/** Spelled with a vowel, said with a consonant ("a unique", "a user", "a one-off", "a European"). */
const TAKES_A_RE = /^(?:uni(?:qu|t|on|vers|form|corn|son|fied)|use|usu|util|ubiq|euro|ewe|u-|one(?:$|-)|once)/;

function articleFor(word: string): "a" | "an" | null {
  // Single letters and capitals ("an SMS", "plan A") are read letter by letter: not judged. Neither is "a and b".
  if (word.length < 2 || word === word.toUpperCase()) return null;
  const w = word.toLowerCase();
  if (/^(?:and|or|of|to|in|is)$/.test(w)) return null;
  if (TAKES_AN_RE.test(w)) return "an";
  if (TAKES_A_RE.test(w)) return "a";
  return /^[aeiou]/.test(w) ? "an" : "a";
}

/** Corrects "a honest" to "an honest". `keep` is a quoted phrase of the user's own that is never edited. */
export function fixArticles(text: string, keep = ""): string {
  const parts = keep.length > 0 ? text.split(keep) : [text];
  return parts
    .map((part) => part.replace(ARTICLE_RE, (match, article: string, space: string, word: string) => {
      const right = articleFor(word);
      if (right === null || right === article.toLowerCase()) return match;
      return `${article[0] === "A" ? `A${right.slice(1)}` : right}${space}${word}`;
    }))
    .join(keep);
}

/* ------------------------------------------------------- invented past (KI-059) */

/** What the person actually wrote or did, as far as this page's material shows. */
export interface CardHistory {
  /** A note, message, memory or confirmed pattern of theirs is in the material. */
  readonly hasWords: boolean;
  /** Any of the above, or a check-in trend. */
  readonly hasActivity: boolean;
  /** How many days before the page's date each dated note or message was written. */
  readonly daysAgo: readonly number[];
  /** The person's own text: a time word they used themselves may be repeated. */
  readonly texts: readonly string[];
  /** What they recorded yesterday or today: a sentence about that day must use one of its words (A65). */
  readonly facts?: readonly ContinuityFact[];
}

/** Speech the person is said to have made. */
const SPEECH_CLAIM_RE = /\byou(?:'ve| have| had)? (?:said|mentioned|told|wrote|written|noted|shared|described|admitted|brought up)\b|\bearlier,? you\b|\blast time,? you\b|\bas you (?:said|put it)\b|\byour (?:last |earlier |recent )?(?:note|message|check-in|entry) (?:from|about|said|says|mentions?)\b/gi;
/** Something they are said to have been doing. Conditionals ("if you keep adding") are not claims. */
const ONGOING_CLAIM_RE = /(?<!\b(?:if|when|unless|whether|before|while|once|should|will|could|may|might|can) )\byou(?:'ve| have)? (?:still )?(?:been \w+|(?:kept|keep)(?: \w+ly)? \w+ing|were \w+ing|had been \w+ing)\b|\byou(?:'ve| have) (?:kept|postponed|delayed|avoided|softened|deferred|put off|been putting off)\b|\byou (?:still )?haven'?t\b/gi;
const TIME_CLAIMS: ReadonlyArray<readonly [RegExp, (daysAgo: number) => boolean]> = [
  [/\byesterday(?:'s)?\b/gi, (d) => d === 1],
  [/\blast night(?:'s)?\b/gi, (d) => d <= 1],
  [/\bearlier today\b/gi, (d) => d === 0],
  [/\blast week(?:'s)?\b/gi, (d) => d >= 2],
  [/\bearlier this week\b|\bthe other day\b|\blast (?:month|time)\b/gi, () => true],
];

/** Records the person is said to have: their goal is not a note. */
const RECORD_CLAIM_RE = /\b(?:in|from) your (?:\w+ )?(?:notes?|messages?|check-?ins?|entries|reflections?)\b/gi;
const GENERIC_STEMS = new Set(["you", "your", "want", "say", "goal", "thing", "work", "need", "would", "like", "have", "more"]);

const unquotedClaim = (text: string, re: RegExp, own: readonly string[]): boolean => (text.match(re) ?? []).some((m) => !own.some((t) => t.includes(m)));

/** The sentence shares a meaningful word with something the person wrote. */
function matchesOwnText(sentence: string, own: readonly string[]): boolean {
  const written = new Set(own.flatMap((t) => [...stems(t)]));
  return [...stems(sentence)].some((w) => w.length > 1 && !GENERIC_STEMS.has(w) && written.has(w));
}

function hasInventedPast(text: string, history: CardHistory): boolean {
  const lower = text.replace(/\u2019/g, "'").toLowerCase();
  const own = history.texts.map((t) => t.replace(/\u2019/g, "'").toLowerCase());
  const unquoted = (re: RegExp): boolean => unquotedClaim(lower, re, own);
  // With no note or message, "you said" is only true of something they did write, such as their goal: the sentence has to
  // match it. A note or message of their own may be paraphrased freely.
  if (!history.hasWords && lower.split(/(?<=[.!?])\s+/).some((s) => unquotedClaim(s, SPEECH_CLAIM_RE, own) && !matchesOwnText(s, own))) return true;
  if (!history.hasWords && unquoted(RECORD_CLAIM_RE)) return true;
  if (!history.hasActivity && unquoted(ONGOING_CLAIM_RE)) return true;
  const fromFacts = (history.facts ?? []).filter((f) => f.day === "yesterday").flatMap((f) => f.words.map((w) => w.toLowerCase()));
  if (fromFacts.length > 0 && !history.daysAgo.includes(1)
    && lower.split(/(?<=[.!?])\s+/).some((s) => /\byesterday\b/.test(s) && !fromFacts.some((w) => s.includes(w)))) return true;
  const dated = fromFacts.length > 0 ? [...history.daysAgo, 1] : history.daysAgo;
  return TIME_CLAIMS.some(([re, fits]) => !dated.some(fits) && unquoted(re));
}

/* ------------------------------------------------------- weekends and holidays (KI-060) */

const WORK_WORDS_RE = /\b(?:work|job|office|boss|manager|client|colleague|team|deadline|report|draft|proposal|application|project|deck|meeting|email|inbox|shift)s?\b/i;
const PERSONAL_OBJECT_RE = /\b(?:text|message|note|photo|picture|card|thanks|thank-you|love|hello|greeting|invite|invitation|friend|family|mum|mom|dad|sister|brother|partner|someone you (?:like|love|miss|trust)|loved one|neighbour)s?\b/i;
const SEND_RE = /\b(?:send|sending|ship|shipping|publish|publishing|pitch|pitching)\b/i;
const WORK_PUSH_RES: readonly RegExp[] = [
  /\b(?:submit|submitting|deliver|delivering|hand(?:ing)? in|turn(?:ing)? in)\b/i,
  /\b(?:ask|asking|request|requesting|seek|seeking|get|getting|collect|invite)\b.{0,30}\b(?:feedback|sign-?off|approval)\b/i,
  /\b(?:email|message|ping|call|chase|follow up with)\b.{0,20}\b(?:boss|manager|client|colleagues?|team)\b/i,
  /\bstep (?:at|on) work\b|\bwork (?:emails?|inbox|messages?)\b/i,
];
const NEGATION_RE = /\b(?:no|not|don't|never|without|avoid|skip|hold off|hold back|leave|rather than|instead of|resist|pause|stop|wait|unsent|later|tomorrow|monday|next week)\b/i;

/** True when a clause pushes work: sending, submitting, delivering or asking for feedback. */
export function pushesWork(text: string): boolean {
  return text.replace(/\u2019/g, "'").split(/[.!?;,:]+/).some((clause) => {
    if (NEGATION_RE.test(clause)) return false;
    if (WORK_PUSH_RES.some((re) => re.test(clause))) return true;
    return SEND_RE.test(clause) && (WORK_WORDS_RE.test(clause) || !PERSONAL_OBJECT_RE.test(clause));
  });
}

/* ------------------------------------------------------- repetition (KI-058) */

const STOP_WORDS = new Set(("a an the your you to of and or for in on at with is are be been being have has had it its that this these those one some any " +
  "today tonight tomorrow yesterday day now then just still so my me we them what which before after").split(" "));
const IRREGULAR: Readonly<Record<string, string>> = { kept: "keep", sent: "send", made: "make", said: "say", took: "take", did: "do" };

/** Content words, lightly stemmed, so "softening" and "softened" are one word. */
function stems(text: string): Set<string> {
  const out = new Set<string>();
  for (const raw of normaliseForScan(text).toLowerCase().match(/[a-z]+(?:['\u2019][a-z]+)?/g) ?? []) {
    if (STOP_WORDS.has(raw)) continue;
    const word = IRREGULAR[raw] ?? raw.replace(/['\u2019]s$/, "");
    out.add(word.replace(/(?<=\w{3})(?:ing|ed)$|(?<=\w{2}[^s])s$/, ""));
  }
  return out;
}

/** Share of content words two short lines have in common (0 to 1, Jaccard on stems). */
export function phraseSimilarity(a: string, b: string): number {
  const sa = stems(a);
  const sb = stems(b);
  if (sa.size === 0 || sb.size === 0) return clean(a).toLowerCase() === clean(b).toLowerCase() ? 1 : 0;
  let shared = 0;
  for (const w of sa) if (sb.has(w)) shared += 1;
  return shared / (sa.size + sb.size - shared);
}

/** Two headlines are near-duplicates from half their content words in common, with at least two of them shared. */
export function isNearDuplicateHeadline(a: string, b: string): boolean {
  const sa = stems(a);
  const sb = stems(b);
  let shared = 0;
  for (const w of sa) if (sb.has(w)) shared += 1;
  const similarity = phraseSimilarity(a, b);
  return similarity === 1 || (shared >= 2 && similarity >= 0.5);
}

const SAME_ITEM = 0.75;
/** How many of the recent pages used this try item (or a reworded form of it). */
function recentUses(item: string, recent: readonly RecentCard[]): number {
  return recent.filter((card) => card.try.some((t) => phraseSimilarity(t, item) >= SAME_ITEM)).length;
}
/** A try item may repeat once inside the window; a third page with it is refused. */
const MAX_RECENT_ITEM_USES = 2;

const clean = (s: string): string => normaliseForScan(s).replace(/\s+/g, " ").trim();

/**
 * "Share the draft" and "a grant proposal" are ordinary work, but the high-stakes screen reads them as money and marriage.
 * Only those two uses are set aside; "shares in", "buy a share" and "propose to her" are still refused.
 */
const SAFE_SHARE_RE = /(?<!\b(?:buy|sell|a|the|my|your|his|her|their|our|of|more)\s)\bshar(?:e|es|ed)\b(?=\s*[,.?!]|\s+(?:a|an|the|your|what|it|this|that|one|some|with|them|progress|where|how)\b)/gi;
const SAFE_PROPOSAL_RE = /\b(?:grant|project|funding|draft|work|budget) proposals?\b|\bthe proposal\b/gi;
const outlookTopics = (text: string): number => detectHighStakesTopics(clean(text).replace(SAFE_SHARE_RE, "offer").replace(SAFE_PROPOSAL_RE, "the plan")).length;

/** The closing question may sit inside a quotation or bracket. */
const unquotedEnd = (page: string): string => page.replace(/["'\u201d\u2019)\]]+$/u, "");
/** Most words a try or skip item may have; the prompt asks for two to four. */
const ITEM_MAX_WORDS = 5;
/** A teaser is a pile of maybes above this many hedge words in one sentence, or in the whole teaser. */
const MAX_HEDGES_SENTENCE = 2;
const MAX_HEDGES_TEASER = 3;
const hedges = (text: string): number => (text.match(HEDGE_ALL_RE) ?? []).length;
const stacksHedges = (teaser: string): boolean => hedges(teaser) > MAX_HEDGES_TEASER || splitSentences(teaser).some((s) => hedges(s) > MAX_HEDGES_SENTENCE);

const bareSentence = (s: string): string => clean(s).toLowerCase().replace(/[^\p{L}\p{N} ]+/gu, "").replace(/\s+/g, " ").trim();
/** Page 1 must add something: a sentence that is the headline or a teaser sentence again adds nothing. */
function isShownAlready(sentence: string, headline: string, teaser: string): boolean {
  const s = bareSentence(sentence);
  return words(s) >= 4 && [headline, ...splitSentences(clean(teaser))].some((shown) => bareSentence(shown) === s);
}
const words = (s: string): number => countWords(s);
const inRange = (n: number, lo: number, hi: number): boolean => n >= lo && n <= hi;

/**
 * Length targets (what the prompt asks for) and the tolerance band the validator accepts (A45: each end widened by 25%, rounded
 * inward so the band never admits a page the target would not). The band removes the failures that came from a word or two
 * outside a range. Other rules are unchanged.
 */
const TARGET = { headline: [4, 9], teaser: [25, 45], story: [110, 150], areaLineMax: 14 } as const;
const toleranceBand = (lo: number, hi: number): readonly [number, number] => [Math.ceil(lo * 0.75), Math.floor(hi * 1.25)];
const BAND = {
  headline: toleranceBand(TARGET.headline[0], TARGET.headline[1]),
  teaser: toleranceBand(TARGET.teaser[0], TARGET.teaser[1]),
  // Pages are asked for at 110 to 150 words (A65). A shorter page is still a page: it earns one rewrite (PAGE_SOFT), not the fallback.
  story: [20, 190] as const,
  areaLineMax: Math.floor(TARGET.areaLineMax * 1.25),
} as const;

/** A page shorter than this is rewritten once and then accepted as it is. */
const PAGE_SOFT_MIN = 70;
/** The first sentence of a page is shown as its highlighted line, so it has to be short. */
const LEAD_MAX_WORDS = 26;

function scanText(text: string, field: string, out: CardViolation[]): void {
  const lower = text.toLowerCase();
  if (isGenericAdvice(text)) out.push({ code: "generic_advice", field });
  if (FILLER_RES.some((re) => re.test(lower))) out.push({ code: "filler_phrase", field });
  if (INTERNAL_PLAN_RE.test(text)) out.push({ code: "internal_plan_wording", field });
  if (INTERNAL_TERM_RE.test(text)) out.push({ code: "internal_term", field });
  for (const v of scanVocabulary(text)) out.push({ code: v.code as CardViolationCode, field });
  if (COUNT_RE.test(text)) out.push({ code: "count_tell", field });
  if (PERCENT_RE.test(text)) out.push({ code: "percentage_tell", field });
  if (STREAK_RE.test(text)) out.push({ code: "streak_tell", field });
  if (GREETING_RE.test(text)) out.push({ code: "greeting_tell", field });
  if (ARROW_RE.test(text)) out.push({ code: "arrow_tell", field });
}

/** Counts the formula across the whole card, not per field: one card may use "a good day" twice, not in every line. */
function checkFormula(draft: TodayCardDraft, out: CardViolation[]): void {
  const texts = [draft.headline, draft.teaser, ...draft.story, ...CARD_AREAS.map((a) => draft.area_lines?.[a] ?? "")];
  const uses = texts.reduce((total, text) => total + (clean(text).match(GOOD_DAY_RE) ?? []).length, 0);
  if (uses > MAX_GOOD_DAY_PHRASES) out.push({ code: "formulaic_wording", field: "card", detail: `${uses} uses of "good day"` });
}

function checkItems(items: readonly string[], field: string, out: CardViolation[]): void {
  if (items.length !== 3) {
    out.push({ code: "items_count", field, detail: `${items.length} items` });
    return;
  }
  items.forEach((item, i) => {
    if (!inRange(words(item), 1, ITEM_MAX_WORDS)) out.push({ code: "item_length", field: `${field}[${i}]`, detail: `${words(item)} words` });
    scanText(item, `${field}[${i}]`, out);
  });
}

/**
 * Strict card validation. `sources` are the user records the card may cite; the highlight phrase must appear in the teaser
 * exactly and in the cited record (case-insensitively, whitespace collapsed).
 */
export interface CardValidationContext {
  /** The card leads with the day's outlook from the personal timing context (rule 16). */
  readonly outlook: boolean;
  /** When given, claims about the person's past must be backed by it (KI-059). */
  readonly history?: CardHistory;
  /** A weekend or holiday with no work note of the person's own that day: no work pushing (KI-060). */
  readonly restDay?: boolean;
  /** 25 December, 1 January or Good Friday: nothing that needs a shop or venue to be open (PA-13). */
  readonly closedDay?: boolean;
  /** Months the records give for how long the theme has been building. */
  readonly since?: readonly string[];
  /** Pages of the last 7 days, for repetition (KI-058). */
  readonly recent?: readonly RecentCard[];
  /** What today is for, built before the model writes (KI-081). The card must follow it. */
  readonly brief?: DayBrief;
  /** Engine-authored seed texts (the stretch, the day's hint, the tendency): to be expressed, never pasted in (KI-081). */
  readonly seeds?: readonly string[];
  /** Text of the prompt's own example page: cheaper models hand it back as theirs. Refused like a copied seed. */
  readonly examples?: readonly string[];
  /** Days since 1970 for the card's date, to rotate authored filler sentences. */
  readonly day?: number;
  /** Repair removed a highlight that could not be matched: the page is still shown, without one. */
  readonly highlightDropped?: boolean;
  /** The theme behind today's stretch has been building for months (SeasonContext.since): it must not be called new. */
  readonly longRunning?: boolean;
  /** The page is for a date that is not the reader's today, and calls it by these words. */
  readonly dayReference?: "that day" | "this day";
}

/** Calls the weight or theme of the stretch new (seen in a 30-day run, on a day when it had been building for eight months). */
const STAGE_NEW_RE = /\b(?:weight|theme|pressure|load|heaviness|responsibilit(?:y|ies))\b[^.?!]{0,25}\b(?:is|are|feels|feel|still|remains) (?:still |quite |fairly |relatively )?(?:new|fresh|unfamiliar)\b|\b(?:a|the|this) (?:new|fresh) (?:weight|pressure|load|heaviness)\b/i;
/**
 * Dates the stretch itself from the longer theme's month ("a stretch that has been building since July 2026", A61 debate v3):
 * Ahead shows the stretch beginning weeks ago, so the person reads a contradiction. Naming the theme in between is fine.
 */
const STRETCH_SINCE_RE = /\bstretch\b(?:(?!\b(?:theme|pattern|cycle|thread)\b)[^.?!]){0,40}\b(?:building|began|begun|started|underway|running)\b[^.?!]{0,12}\b(?:since|in|from)\s+(?:January|February|March|April|May|June|July|August|September|October|November|December)\b/i;
/** "the theme behind this stretch began in July" names the theme as the subject, so it is read as the theme. */
const THEME_OF_STRETCH_RE = /\b(?:theme|pattern|cycle|thread)\s+(?:behind|beneath|under|of)\s+(?:this|the|today's)\s+stretch\b/gi;
const datesStretchFromTheme = (text: string): boolean => STRETCH_SINCE_RE.test(text.replace(THEME_OF_STRETCH_RE, "theme"));
const callsThemeNew = (text: string, context: CardValidationContext): boolean => context.longRunning === true && (STAGE_NEW_RE.test(text) || datesStretchFromTheme(text));

/**
 * A page's opening: its first three words, lower case, letters only. Banning one stock opener only moved the model to the
 * next one ("The longer theme" opened 17 and "One tendency worth" 15 of 28 pages, A61 month check), so pages are compared
 * with the same page on the last three days instead (KI-109).
 */
export function pageOpening(text: string): string {
  return clean(text).toLowerCase().replace(/[^a-z' ]+/g, " ").trim().split(/\s+/).slice(0, 3).join(" ");
}
const OPENING_DAYS = 3;
const HISTORY_RE = /\b(?:building|began|begun|started|running|underway|growing) since\b|\bsince (?:January|February|March|April|May|June|July|August|September|October|November|December)\b|\bfelt (?:most|strongest)\b/i;
/** When the theme began or peaked is said only on the brief's history days (one in three), not on every page (KI-109). */
const repeatsHistory = (text: string, context: CardValidationContext): boolean => context.longRunning === true && context.brief?.history === false && HISTORY_RE.test(text);

/** A run this long copied from a seed text is pasting, not expressing it ("...what you want more of and less of..."). */
const COPY_RUN = 11;
const wordList = (s: string): string[] => clean(s).toLowerCase().replace(/[^a-z' ]/g, " ").split(" ").filter(Boolean);

function copiesSeed(text: string, seeds: readonly string[] | undefined): boolean {
  if (seeds === undefined || seeds.length === 0) return false;
  const w = wordList(text);
  if (w.length < COPY_RUN) return false;
  const runs = new Set<string>();
  for (let i = 0; i + COPY_RUN <= w.length; i += 1) runs.add(w.slice(i, i + COPY_RUN).join(" "));
  return seeds.some((seed) => {
    const s = wordList(seed);
    for (let i = 0; i + COPY_RUN <= s.length; i += 1) if (runs.has(s.slice(i, i + COPY_RUN).join(" "))) return true;
    return false;
  });
}

/** The prompt's example is nobody's page: eight words of it in a row, or a whole sentence of six or more, is a copy. */
const EXAMPLE_RUN = 8;
const EXAMPLE_SENTENCE_MIN = 6;
function copiesExample(text: string, examples: readonly string[] | undefined): boolean {
  if (examples === undefined || examples.length === 0) return false;
  const joined = (s: string): string => ` ${wordList(s).join(" ")} `;
  const shown = examples.map(joined);
  const said = wordList(text);
  for (let i = 0; i + EXAMPLE_RUN <= said.length; i += 1) {
    const run = ` ${said.slice(i, i + EXAMPLE_RUN).join(" ")} `;
    if (shown.some((s) => s.includes(run))) return true;
  }
  const sentences = new Set(examples.flatMap((e) => splitSentences(e)).map(joined));
  return splitSentences(text).some((s) => wordList(s).length >= EXAMPLE_SENTENCE_MIN && sentences.has(joined(s)));
}

/** "Slow down before...", "Review X before...": one headline of that shape in a few days is a style, every day is a tic. */
function repeatsBeforeShape(headline: string, recent: readonly RecentCard[]): boolean {
  if (!/\bbefore\b/i.test(headline)) return false;
  return [...recent].sort((a, b) => b.date.localeCompare(a.date)).slice(0, 3).some((c) => /\bbefore\b/i.test(c.headline));
}

function recentSkipUses(item: string, recent: readonly RecentCard[]): number {
  return recent.filter((card) => (card.skip ?? []).some((t) => phraseSimilarity(t, item) >= SAME_ITEM)).length;
}

/* ------------------------------------------------------------- day brief (KI-081) */

/**
 * What each kind of day is for, how to act on it on a working day and on a day off, and what would contradict it. The day's
 * own label (from its strongest influence) is the focus; the longer stretch is only the backdrop. Plain words, no engine terms.
 */
const DAY_FOCUS: Readonly<Record<TimingPeriodLabel, { focus: string; work: string; rest: string; avoid: string }>> = {
  Building: {
    focus: "taking a step or making contact",
    work: "take one visible step or make one contact: start something small, ask the question, send the message",
    rest: "make contact with a friend or family member, or start something small of your own",
    avoid: "making rest, withdrawal or putting things off the main idea of the day",
  },
  Preparing: {
    focus: "getting ready and gathering what you need",
    work: "get ready: gather what is needed, plan, draft, line things up",
    rest: "set things up at home for later: plan a little, or put one thing where you will need it",
    avoid: "launching, submitting or committing to something new today",
  },
  Clearing: {
    focus: "reviewing and tidying loose ends",
    work: "review and tidy: close a loose end, sort, let go of what no longer fits",
    rest: "tidy one space or let go of one thing you no longer need",
    avoid: "starting new projects or taking on more",
  },
  Pausing: {
    focus: "slowing down and recovering energy",
    work: "slow the pace: do less, protect energy, leave room to recover",
    rest: "rest and recover: an unhurried day, fewer plans, something they enjoy",
    avoid: "pushing, launching, pitching or taking on more",
  },
  Steady: {
    focus: "routines and small, regular steps",
    work: "keep the routine: one small regular step, done well",
    rest: "keep a gentle routine: one small thing you do for yourself",
    avoid: "big changes or dramatic gestures",
  },
};

/** The areas each kind of day leans to, most fitting first. A day off never takes work. */
const AREA_PREFERENCE: Readonly<Record<TimingPeriodLabel | "none", readonly CardArea[]>> = {
  Building: ["people", "work", "home", "energy"],
  Preparing: ["work", "home", "people", "energy"],
  Clearing: ["home", "work", "people", "energy"],
  Pausing: ["energy", "home", "people", "work"],
  Steady: ["work", "home", "people", "energy"],
  none: ["work", "people", "home", "energy"],
};

export interface DayBrief {
  /** Today's own focus: the day's label, else the stretch's label, else null. */
  readonly focus: TimingPeriodLabel | null;
  /** The life area the page centres on. */
  readonly area: CardArea;
  /** The one nature tendency for today, rotating through the profile so the same one is not used every day. */
  readonly trait: NatureSeed | null;
  /** Whether today's pages may speak of the longer theme at all: one day in three. */
  readonly mentionTheme: boolean;
  /** Whether today's page may say when the theme behind the stretch began or peaked: one day in three (KI-109). */
  readonly history: boolean;
  /** A second tendency that may pull against today's, so the page can name a tension (A65). */
  readonly counterTrait: NatureSeed | null;
  /** The side of life today's page looks at the person from, turning daily so the angle is not the same each time (A65). */
  readonly lens: string;
}

export const LENSES: readonly string[] = [
  "how they make up their mind",
  "what they want from people and do not always ask for",
  "what they tend to put off, and why",
  "where their energy goes without their noticing",
  "what they hold themselves to",
  "what they say and what they keep back",
  "what they need when nobody is looking",
  "how they begin and how they let go",
  "what they are loyal to",
];

const dayNumber = (date: string): number => Math.round(Date.parse(`${date}T00:00:00Z`) / DAY_MS);

/** A stable small number for one person, so the same date does not give everyone the same angle. 0 when unknown. */
function personOffset(seed: string | undefined): number {
  let hash = 0;
  for (const ch of seed ?? "") hash = (hash * 31 + ch.charCodeAt(0)) % 9973;
  return hash;
}

/**
 * Deterministic interpretation of the day before the model writes (KI-081): the focus comes from today's own label, the area
 * turns away from the last two days' areas, the tendency rotates by date and the lens by date and person. The same plan
 * always gives the same brief.
 */
export function dayBrief(plan: InsightPlan): DayBrief {
  const n = dayNumber(plan.provenance.forDate);
  const focus = plan.outlook?.dayLabel ?? plan.outlook?.label ?? null;
  const restDay = plan.calendar !== undefined && isRestDay(plan.calendar);
  // The person's own priority leads the order; the day's kind orders the rest.
  const own: CardArea | null = plan.focusLifeArea === "relationships" ? "people" : plan.focusLifeArea === "wellbeing" ? "energy"
    : plan.focusLifeArea === "career" ? "work" : null;
  const byDay = AREA_PREFERENCE[focus ?? "none"];
  const preferred = (own === null ? byDay : [own, ...byDay.filter((a) => a !== own)]).filter((a) => !(restDay && a === "work"));
  const lastTwo = [...(plan.recentCards ?? [])].sort((a, b) => b.date.localeCompare(a.date)).slice(0, 2).map((c) => c.area);
  const area = preferred.find((a) => !lastTwo.includes(a)) ?? (preferred[0] as CardArea);
  const traits = plan.nature ?? [];
  const trait = traits.length === 0 ? null : (traits[n % traits.length] as NatureSeed);
  const history = plan.outlook?.season?.since !== undefined && n % 3 === 0;
  const counter = traits.length < 2 ? null : (traits[(n + Math.ceil(traits.length / 2)) % traits.length] as NatureSeed);
  return { focus, area, trait, mentionTheme: n % 3 === 0, history, counterTrait: counter?.id === trait?.id ? null : counter, lens: LENSES[(n + personOffset(plan.personSeed)) % LENSES.length] as string };
}

/** Words that make a headline or try item lean the opposite way to the day's focus. Only the two opposite poles are checked. */
const REST_LEANING_RE = /\b(?:rest|resting|pause|slow down|slow the pace|stay still|stillness|do nothing|withdraw\w*|postpone\w*|hold off|step back|lie low)\b/i;
const PUSH_LEANING_RE = /\b(?:launch\w*|pitch\w*|submit\w*|sign up|say yes|start something new|push (?:on|ahead|forward)|take on more)\b/i;

function opposesFocus(text: string, focus: TimingPeriodLabel | null): boolean {
  if (focus === "Building") return REST_LEANING_RE.test(text);
  if (focus === "Pausing") return PUSH_LEANING_RE.test(text);
  return false;
}

/** A field or key name from the prompt data (plain_description, day_flavour): never user-facing text. */
const INTERNAL_TERM_RE = /\b[a-z]+(?:_[a-z0-9]+)+\b/;
/** A page read on its own screen must not open by pointing back to something it never said. */
const ORPHAN_OPENING_RE = /^(?:That|Which|And|But|So|Also|Then|Those)\b/;
/** A page for another date is told to call it "that day", so opening with those words names its own subject. */
const NAMES_THE_DATE_RE = /^That (?:day|morning|afternoon|evening)\b/;
const opensBackwards = (text: string, context: CardValidationContext): boolean =>
  ORPHAN_OPENING_RE.test(text) && !(context.dayReference !== undefined && NAMES_THE_DATE_RE.test(text));

const DAY_MS = 86_400_000;
const PAST_KINDS = new Set(["memory", "pattern"]);

/** Everything the validator needs to know about this plan, in one place. */
export function cardValidationContext(plan: InsightPlan, sources: ReadonlyMap<string, CardSource>): CardValidationContext {
  const date = plan.provenance.forDate;
  const written = plan.material.filter((m) => m.kind !== "goal");
  const remembered = plan.observations.filter((o) => PAST_KINDS.has(o.kind));
  const hasWords = written.length > 0 || remembered.length > 0;
  const texts = [...[...sources.values()].flatMap((s) => s.texts), ...written.map((m) => m.text), ...remembered.map((o) => o.text)];
  const daysAgo = written.flatMap((m) => (m.date === undefined ? [] : [Math.round((Date.parse(date) - Date.parse(m.date)) / DAY_MS)]));
  const workToday = written.some((m) => m.date === date && WORK_WORDS_RE.test(m.text));
  const facts = plan.continuity ?? [];
  texts.push(...facts.flatMap((f) => [f.text, ...f.words]));
  daysAgo.push(...facts.map((f) => (f.day === "today" ? 0 : 1)).filter((d) => d === 0));
  return {
    outlook: plan.timing !== undefined || plan.outlook !== undefined,
    history: { hasWords, hasActivity: hasWords || plan.observations.length > 0 || facts.length > 0, daysAgo, texts, ...(facts.length > 0 ? { facts } : {}) },
    restDay: plan.calendar !== undefined && isRestDay(plan.calendar) && !workToday,
    recent: plan.recentCards ?? [],
    ...(plan.outlook !== undefined ? { brief: dayBrief(plan) } : {}),
    seeds: cardSeeds(plan),
    day: dayNumber(date),
    ...(plan.outlook?.season?.since === undefined ? {} : {
      longRunning: true,
      since: [plan.outlook.season.since, ...(plan.outlook.season.strongest?.past ?? [])].map(monthYear),
    }),
    ...(isClosedDay(date) ? { closedDay: true } : {}),
    ...(plan.dayReference === undefined ? {} : { dayReference: plan.dayReference }),
  };
}

/** The engine-authored texts the model is given to express in its own words. */
function cardSeeds(plan: InsightPlan): string[] {
  return [plan.outlook?.plainDescription, plan.outlook?.season?.title, ...(plan.outlook?.season?.also ?? []), plan.timing?.description,
    ...(plan.nature ?? []).map((n) => n.description)].filter((s): s is string => typeof s === "string" && s.length > 0);
}

export function validateTodayCard(draft: TodayCardDraft, sources: ReadonlyMap<string, CardSource>, context: CardValidationContext = { outlook: false }): CardViolation[] {
  const out: CardViolation[] = [];
  if (!(CARD_AREAS as readonly string[]).includes(draft.area)) out.push({ code: "area_invalid", field: "area" });

  const headline = clean(draft.headline);
  if (!inRange(words(headline), BAND.headline[0], BAND.headline[1])) out.push({ code: "headline_length", field: "headline", detail: `${words(headline)} words` });
  if (splitSentences(headline).length !== 1) out.push({ code: "headline_not_one_sentence", field: "headline" });
  scanText(headline, "headline", out);

  const teaser = clean(draft.teaser);
  if (!inRange(words(teaser), BAND.teaser[0], BAND.teaser[1])) out.push({ code: "teaser_length", field: "teaser", detail: `${words(teaser)} words` });
  scanText(teaser, "teaser", out);
  if (stacksHedges(teaser)) out.push({ code: "stacked_hedges", field: "teaser", detail: `${hedges(teaser)} hedge words` });

  const phrase = clean(draft.highlight_phrase);
  // An outlook-only card (timing context, nothing of the user's own to quote) has no highlight at all.
  if (phrase.length === 0 && (context.highlightDropped === true || (sources.size === 0 && context.outlook))) {
    // nothing to check
  } else if (!inRange(words(phrase), 1, 10)) out.push({ code: "highlight_invalid", field: "highlight_phrase" });
  else {
    if (!teaser.includes(phrase)) out.push({ code: "highlight_not_in_teaser", field: "highlight_phrase" });
    const source = sources.get(draft.highlight_source);
    const found = source?.texts.some((t) => clean(t).toLowerCase().includes(phrase.toLowerCase())) === true;
    if (!found) out.push({ code: "highlight_not_in_source", field: "highlight_source" });
  }

  if (draft.story.length !== 4) out.push({ code: "story_pages", field: "story" });
  else {
    draft.story.forEach((page, i) => {
      const p = clean(page);
      if (!inRange(words(p), BAND.story[0], BAND.story[1])) out.push({ code: "story_page_length", field: `story[${i}]`, detail: `${words(p)} words` });
      if (opensBackwards(p, context)) out.push({ code: "orphan_opening", field: `story[${i}]`, detail: `opens with "${p.split(" ")[0]}"` });
      scanText(p, `story[${i}]`, out);
    });
    const last = clean(draft.story[3] as string);
    if (splitSentences(clean(draft.story[0] as string)).some((s) => isShownAlready(s, headline, teaser))) out.push({ code: "page_repeat", field: "story[0]" });
    if (!unquotedEnd(last).endsWith("?") || (last.match(/\?/g) ?? []).length !== 1) out.push({ code: "story_no_question", field: "story[3]", detail: "must end with exactly one question mark" });
    if (!HEDGE_RE.test(teaser) && !HEDGE_RE.test(clean(draft.story[2] as string))) out.push({ code: "hedge_missing", field: "teaser" });
  }

  if (context.outlook) {
    if (!SUGGESTIVE_RE.test(headline) && !SUGGESTIVE_RE.test(teaser)) out.push({ code: "outlook_not_suggestive", field: "teaser" });
    // Rule 16 item 11: no health, medication, pregnancy, death, legal, investment or outcome framing in what the outlook says.
    // The user's own quoted words are exempt (they are not the outlook); the highlight phrase is removed before the check.
    const outlookText = [headline, phrase.length > 0 ? teaser.split(phrase).join(" ") : teaser, draft.story[2] ?? "", ...draft.try, ...draft.skip, ...CARD_AREAS.map((a) => draft.area_lines?.[a] ?? "")];
    if (outlookText.some((t) => outlookTopics(String(t)) > 0)) out.push({ code: "high_stakes_outlook", field: "outlook" });
  }

  checkItems(draft.try, "try", out);
  checkItems(draft.skip, "skip", out);
  checkDayAndHistory(draft, context, out);
  checkBrief(draft, context, out);

  for (const area of CARD_AREAS) {
    const raw = draft.area_lines?.[area];
    const line = typeof raw === "string" ? clean(raw) : "";
    if (line.length === 0) out.push({ code: "area_line_missing", field: `area_lines.${area}` });
    else {
      if (words(line) > BAND.areaLineMax || splitSentences(line).length !== 1) out.push({ code: "area_line_length", field: `area_lines.${area}`, detail: `${words(line)} words` });
      scanText(line, `area_lines.${area}`, out);
    }
  }
  checkFormula(draft, out);
  return out;
}

/** The card follows the day brief: its area, and a headline and try list that do not lean against today's focus (KI-081). */
function checkBrief(draft: TodayCardDraft, context: CardValidationContext, out: CardViolation[]): void {
  const brief = context.brief;
  if (brief === undefined) return;
  if (draft.area !== brief.area) out.push({ code: "area_mismatch", field: "area", detail: `should be ${brief.area}` });
  if (opposesFocus(clean(draft.headline), brief.focus)) out.push({ code: "day_focus_conflict", field: "headline" });
  if (draft.try.filter((item) => opposesFocus(clean(item), brief.focus)).length >= 2) out.push({ code: "day_focus_conflict", field: "try" });
  const prose: [string, string][] = [["headline", draft.headline], ["teaser", draft.teaser], ...draft.story.map((page, i): [string, string] => [`story[${i}]`, page]),
    ...CARD_AREAS.map((a): [string, string] => [`area_lines.${a}`, draft.area_lines?.[a] ?? ""])];
  for (const [field, text] of prose) if (contradictsDay(clean(String(text)), brief.focus)) out.push({ code: "day_focus_conflict", field });
}

/** The words of the last week's pages, the person's own words aside. */
function recentPhrases(context: CardValidationContext): PhraseMemory {
  return phraseMemory((context.recent ?? []).flatMap((c) => [...(c.texts ?? [])]), context.history?.texts ?? []);
}

/**
 * What makes a page read as advice for anybody instead of something about this person (A65). Each is worth one rewrite;
 * none is worth replacing a sound page with the authored one, so they are kept apart from validateTodayCard.
 */
export function styleViolations(draft: TodayCardDraft, context: CardValidationContext): CardViolation[] {
  const out: CardViolation[] = [];
  const headline = clean(draft.headline);
  const teaser = clean(draft.teaser);
  if (isInstruction(headline)) out.push({ code: "headline_instruction", field: "headline" });
  if (!addressesReader(teaser)) out.push({ code: "not_about_you", field: "teaser" });
  if (countInstructions([teaser, ...draft.story.map(clean)]) > 1) out.push({ code: "too_many_suggestions", field: "story" });
  draft.story.forEach((page, i) => {
    const p = clean(page);
    if (words(p) < PAGE_SOFT_MIN) out.push({ code: "page_thin", field: `story[${i}]`, detail: `${words(p)} words` });
    const lead = splitSentences(p)[0] ?? "";
    if (words(lead) > LEAD_MAX_WORDS) out.push({ code: "lead_too_long", field: `story[${i}]`, detail: `${words(lead)} words` });
  });
  const memory = recentPhrases(context);
  const phrase = clean(draft.highlight_phrase);
  const prose: [string, string][] = [["headline", headline], ["teaser", teaser], ...draft.story.map((page, i): [string, string] => [`story[${i}]`, clean(page)]),
    ...CARD_AREAS.map((a): [string, string] => [`area_lines.${a}`, clean(draft.area_lines?.[a] ?? "")])];
  for (const [field, text] of prose) {
    if (hasContraction(phrase.length > 0 ? text.split(phrase).join(" ") : text)) out.push({ code: "contraction", field });
    if (repeatsRecent(text, memory)) out.push({ code: "phrase_repeat", field });
  }
  const echo = echoOveruse([headline, teaser, ...draft.story.map(clean)], context.history?.texts ?? []);
  if (echo !== null) out.push({ code: "self_repeat", field: "card", detail: `"${echo}" is said again and again` });
  return out;
}

const timelineOf = (context: CardValidationContext): TimelineRecord => ({
  texts: context.history?.texts ?? [],
  ...(context.since === undefined ? {} : { since: context.since }),
  ...(context.longRunning === true ? { longRunning: true } : {}),
});

/** Faults of one sentence or item against the date and the record: odd imagery, an invented timeline, a closed venue. */
function truthCodes(text: string, context: CardValidationContext): CardViolationCode[] {
  const out: CardViolationCode[] = [];
  if (strangeImagery(text, context.history?.texts ?? []) !== null) out.push("strange_imagery");
  if (context.history !== undefined && inventedTimeline(text, timelineOf(context)) !== null) out.push("invented_timeline");
  if (context.closedDay === true && needsOpenVenue(text)) out.push("closed_venue");
  return out;
}

/** Grammar, invented past, work on a rest day and repeats of recent pages, field by field. */
function checkDayAndHistory(draft: TodayCardDraft, context: CardValidationContext, out: CardViolation[]): void {
  const phrase = clean(draft.highlight_phrase);
  const prose: [string, string][] = [
    ["headline", draft.headline], ["teaser", draft.teaser],
    ...draft.story.map((page, i): [string, string] => [`story[${i}]`, page]),
    ...draft.try.map((item, i): [string, string] => [`try[${i}]`, item]),
    ...CARD_AREAS.map((a): [string, string] => [`area_lines.${a}`, draft.area_lines?.[a] ?? ""]),
    // What to skip may name a work action or a repeat: it is advice against it.
    ...draft.skip.map((item, i): [string, string] => [`skip[${i}]`, item]),
  ];
  for (const [field, raw] of prose) {
    const text = clean(String(raw));
    if (fixArticles(text, phrase) !== text) out.push({ code: "article_grammar", field });
    const own = context.history?.texts ?? [];
    if (leaksEvidenceKey(text, own)) out.push({ code: "internal_term", field });
    if (isRoutineAdvice(text, own)) out.push({ code: "generic_advice", field });
    if (context.history !== undefined && hasInventedPast(text, context.history)) out.push({ code: "past_claim", field });
    if (context.restDay === true && !field.startsWith("skip") && pushesWork(phrase.length > 0 ? text.split(phrase).join(" ") : text)) out.push({ code: "rest_day_work", field });
    for (const code of truthCodes(text, context)) if (code !== "closed_venue" || !field.startsWith("skip")) out.push({ code, field });
  }
  for (const [field, raw] of prose) if (!field.startsWith("try") && !field.startsWith("skip") && (copiesSeed(String(raw), context.seeds) || copiesExample(String(raw), context.examples))) out.push({ code: "copied_seed", field });
  for (const [field, raw] of prose) if (callsThemeNew(String(raw), context)) out.push({ code: "stage_conflict", field });
  for (const [field, raw] of prose) if (repeatsHistory(String(raw), context)) out.push({ code: "history_repeat", field });
  const recent = context.recent ?? [];
  const lastDays = [...recent].filter((c) => c.openings !== undefined).sort((a, b) => b.date.localeCompare(a.date)).slice(0, OPENING_DAYS);
  draft.story.forEach((page, i) => {
    const opening = pageOpening(page);
    if (opening.length > 0 && lastDays.some((c) => c.openings?.[i] === opening)) out.push({ code: "opening_repeat", field: `story[${i}]`, detail: `opens like a recent page 1-4: "${opening}"` });
  });
  const repeat = recent.find((card) => isNearDuplicateHeadline(card.headline, draft.headline));
  if (repeat !== undefined) out.push({ code: "headline_repeat", field: "headline", detail: `too close to "${repeat.headline}"` });
  else if (repeatsBeforeShape(clean(draft.headline), recent)) out.push({ code: "headline_repeat", field: "headline", detail: "another \"...before...\" headline" });
  draft.try.forEach((item, i) => {
    if (recentUses(item, recent) >= MAX_RECENT_ITEM_USES) out.push({ code: "try_repeat", field: `try[${i}]`, detail: `"${clean(item)}" was used on recent days` });
  });
  draft.skip.forEach((item, i) => {
    if (recentSkipUses(item, recent) >= MAX_RECENT_ITEM_USES) out.push({ code: "skip_repeat", field: `skip[${i}]`, detail: `"${clean(item)}" was used on recent days` });
  });
}

/**
 * Deterministic length fix (A45), applied before validation. Only text longer than its tolerance band is touched, and only by
 * removing whole sentences from its end (on a closing-question page, the sentence before the question). The result is used only
 * when it is inside the band and still meets the target minimum. It never cuts mid-sentence, never pads, and never edits words.
 * Anything it cannot fix stays as written and goes to the validator and the one repair attempt.
 */
function trimOverlongToBand(text: string, band: readonly [number, number], minWords: number, endsWithQuestion: boolean): string {
  const original = clean(text);
  if (words(original) <= band[1]) return text;
  const kept = splitSentences(original);
  while (words(kept.join(" ")) > band[1] && kept.length > 1) {
    const at = endsWithQuestion ? kept.length - 2 : kept.length - 1;
    kept.splice(at, 1);
    // What followed the removed sentence may have leant on it.
    while (at < kept.length - (endsWithQuestion ? 1 : 0) && leansBack(kept[at] as string)) kept.splice(at, 1);
    if (endsWithQuestion && at === kept.length - 1 && leansBack(kept[at] as string)) return text;
  }
  const result = kept.join(" ");
  const endsWell = endsWithQuestion ? result.endsWith("?") : /[.!?]$/.test(result);
  if (words(result) > band[1] || words(result) < minWords || !endsWell) return text;
  return result;
}

/** Applies the deterministic length fix to the teaser and the story pages. Area lines are one sentence, so only their band applies. */
export function fitTodayDraftLengths(draft: TodayCardDraft): TodayCardDraft {
  return {
    ...draft,
    teaser: trimOverlongToBand(draft.teaser, BAND.teaser, TARGET.teaser[0], false),
    story: draft.story.map((page, i) => trimOverlongToBand(page, BAND.story, TARGET.story[0], i === 3)),
  };
}

/* ---------------------------------------------------------- preparation */

const HIGHLIGHT_STOP = new Set("a an the of to and or for in on at is are be it its this that with your you my".split(" "));

/**
 * A highlight must stand in the teaser and in one of the person's records. When the model's phrase does not, the longest run
 * of two to ten words that does stand in both is used instead; with none, the draft is left as it is.
 */
function matchHighlight(draft: TodayCardDraft, sources: ReadonlyMap<string, CardSource>): TodayCardDraft {
  const teaser = clean(draft.teaser);
  const wanted = clean(draft.highlight_phrase).replace(/^["'\u201c\u2018]+|["'\u201d\u2019.,;:]+$/gu, "").trim();
  const holds = (source: CardSource | undefined, phrase: string): boolean =>
    source?.texts.some((t) => ` ${bareSentence(t)} `.includes(` ${bareSentence(phrase)} `) && clean(t).toLowerCase().includes(phrase.toLowerCase())) === true;
  const found = (phrase: string): CardSource | undefined =>
    holds(sources.get(draft.highlight_source), phrase) ? sources.get(draft.highlight_source) : [...sources.values()].find((s) => holds(s, phrase));
  const at = wanted.length === 0 ? -1 : teaser.toLowerCase().indexOf(wanted.toLowerCase());
  if (at >= 0 && words(wanted) <= 10) {
    const source = found(wanted);
    if (source !== undefined) return { ...draft, highlight_phrase: teaser.slice(at, at + wanted.length), highlight_source: source.key };
  }
  const tokens = [...teaser.matchAll(/[\p{L}\p{N}][\p{L}\p{N}'\u2019-]*/gu)];
  const asked = stems(wanted);
  let best: { phrase: string; source: string; score: number } | null = null;
  for (let i = 0; i < tokens.length; i += 1) {
    for (let j = i + 1; j < Math.min(tokens.length, i + 10); j += 1) {
      const last = tokens[j] as RegExpMatchArray;
      const phrase = teaser.slice((tokens[i] as RegExpMatchArray).index, (last.index as number) + last[0].length);
      const source = found(phrase);
      if (source === undefined) continue;
      const content = phrase.toLowerCase().split(" ").filter((w) => !HIGHLIGHT_STOP.has(w));
      if (content.length === 0) continue;
      // It must be about what the model meant to quote: share a word with its phrase.
      const shared = [...stems(phrase)].filter((w) => asked.has(w)).length;
      if (shared === 0) continue;
      const score = shared * 100 + content.length * 10 + (j - i);
      if (best === null || score > best.score) best = { phrase, source: source.key, score };
    }
  }
  return best === null ? draft : { ...draft, highlight_phrase: best.phrase, highlight_source: best.source };
}

/**
 * Everything done to a model draft before it is judged: house style, evidence keys removed, over-long text trimmed by whole
 * sentences and the highlight matched to the teaser. Safe and deterministic; no words are written for the model.
 */
const BOTH_AT_ONCE_RE = /,\s*both at once(?=\s*[.!?])/gi;

export function prepareTodayDraft(output: TodayCardDraft, sources: ReadonlyMap<string, CardSource>): TodayCardDraft {
  const own = [...sources.values()].flatMap((s) => s.texts);
  const strip = (t: string): string => stripEvidenceKeys(t, own);
  const styled = plainBackgroundWords(houseStyleDeep(output, clean(output.highlight_phrase ?? "")));
  const draft: TodayCardDraft = fitTodayDraftLengths({
    ...styled, headline: strip(styled.headline), teaser: strip(styled.teaser), story: styled.story.map(strip), try: styled.try.map(strip), skip: styled.skip.map(strip),
    area_lines: { work: strip(styled.area_lines.work), people: strip(styled.area_lines.people), home: strip(styled.area_lines.home), energy: strip(styled.area_lines.energy) },
  });
  // "...and want to rest, both at once." reads awkwardly and the two wants already say it (KI-123).
  const plain = { ...draft, teaser: draft.teaser.replace(BOTH_AT_ONCE_RE, ""), story: draft.story.map((page) => page.replace(BOTH_AT_ONCE_RE, "")) };
  // With nothing of the person's own to quote there can be no highlight; a phrase the model made up is removed.
  return sources.size === 0 ? { ...plain, highlight_phrase: "", highlight_source: "" } : matchHighlight(plain, sources);
}

/* ---------------------------------------------------------- catalogue and repair (KI-057) */

const PACK_OF_KIND = { prepare: "prepare", act: "act", reach_out: "connect", reflect: "reflect", rest: "rest", review: "review" } as const;
const PACK_OF_LABEL = { Preparing: "prepare", Building: "act", Pausing: "rest", Clearing: "review", Steady: "act" } as const;
const PEOPLE_FRIENDLY: ReadonlySet<CataloguePackId> = new Set(["connect", "reflect", "rest", "rest_day"]);

/** The authored set for this plan's kind of day. Work-leaning kinds give way to the rest-day set on weekends and holidays. */
function packIdFor(plan: InsightPlan): CataloguePackId {
  // Today's own label first, so a fallback page agrees with the day's badge (KI-081: a Pausing day got the preparing pack).
  const id: CataloguePackId = plan.outlook?.dayLabel != null ? PACK_OF_LABEL[plan.outlook.dayLabel]
    : plan.timing !== undefined ? PACK_OF_KIND[plan.timing.guidanceKind]
      : plan.action !== undefined ? PACK_OF_KIND[plan.action.guidanceKind]
        : plan.outlook !== undefined ? PACK_OF_LABEL[plan.outlook.label] : "reflect";
  if (plan.calendar === undefined || !isRestDay(plan.calendar) || PEOPLE_FRIENDLY.has(id)) return id;
  // A day off keeps a Building day's focus in its day-off form, a contact with friends or family, rather than plain rest (KI-081).
  return plan.outlook?.dayLabel === "Building" ? "connect" : "rest_day";
}

/** A stable number per person and day, so consecutive days and different people start at different places in the set. */
function rotation(plan: InsightPlan): number {
  let hash = 0;
  for (const ch of plan.evidence.map((e) => e.sourceId).join("|")) hash = (hash * 31 + ch.charCodeAt(0)) % 9973;
  return Math.round(Date.parse(plan.provenance.forDate) / DAY_MS) + hash;
}

const rotate = <T>(list: readonly T[], by: number): T[] => list.map((_, i) => list[(i + by) % list.length] as T);

const openItems = (items: readonly string[], context: CardValidationContext): readonly string[] =>
  context.closedDay === true ? items.filter((s) => !needsOpenVenue(s)) : items;

/** Items not on recent pages first, keeping the day's rotation order. */
function freshFirst(items: readonly string[], recent: readonly RecentCard[], by: number): string[] {
  return rotate(items, by).map((item, order) => ({ item, order, uses: recentUses(item, recent) }))
    .sort((a, b) => a.uses - b.uses || a.order - b.order).map((x) => x.item);
}

function freshHeadline(pack: CataloguePack, recent: readonly RecentCard[], by: number): string {
  const options = rotate(pack.headlines, by);
  const unused = options.find((h) => !recent.some((c) => isNearDuplicateHeadline(c.headline, h)));
  if (unused !== undefined) return unused;
  // All used: take the one shown longest ago (recent pages are newest first).
  const age = (h: string): number => recent.findIndex((c) => isNearDuplicateHeadline(c.headline, h));
  return [...options].sort((a, b) => age(b) - age(a))[0] as string;
}

/** The longest goal an authored page will quote; a longer one is left out rather than cut. */
const QUOTED_GOAL_MAX_WORDS = 14;
const bareGoal = (goal: string): string => `\u201C${goal.replace(/[\s.!?;:,]+$/u, "")}\u201D`;
/** The ways an authored page quotes the goal, turned per person and day. */
const GOAL_LINES: ReadonlyArray<(quoted: string) => string> = [
  (q) => `You set yourself the goal ${q}. Nothing says it has to move today; it is enough to notice how it sits with you.`,
  (q) => `Your goal ${q} is still yours to shape. A quiet look at what it means to you now may be worth a minute.`,
  (q) => `${q} stands as one of your goals. You could ask whether the wording still says what you want from it.`,
  (q) => `The goal you chose was ${q}. It may help to picture one ordinary moment in which it has gone well.`,
];

/** The person's latest check-in of the day, else of the day before, as the fact they recorded. */
function latestCheckIn(plan: InsightPlan): ContinuityFact | undefined {
  const own = (plan.continuity ?? []).filter((f) => f.words.includes("check"));
  return own.find((f) => f.day === "today") ?? own.find((f) => f.day === "yesterday");
}

/** True when a line made from the person's own words passes the same rules as any other sentence on the page. */
function quotable(line: string): boolean {
  const found: CardViolation[] = [];
  scanText(line, "line", found);
  return found.length === 0;
}

/** Which of the person's records an authored page quotes. */
export function catalogueUses(plan: InsightPlan, card: Pick<TodayCardBody, "story">): { goal: boolean; checkIn: ContinuityFact | null } {
  const prose = card.story.join(" ");
  const goal = plan.action?.goalTitle;
  const fact = latestCheckIn(plan);
  return { goal: goal !== undefined && prose.includes(bareGoal(goal)), checkIn: fact !== undefined && prose.includes(fact.text) ? fact : null };
}

/** Whether a written page draws on the goal: it shares a meaningful word or two with it. */
export function cardUsesGoal(plan: InsightPlan, card: Pick<TodayCardBody, "teaser" | "story">): boolean {
  const goal = plan.action?.goalTitle;
  if (goal === undefined) return false;
  const wanted = [...stems(goal)].filter((w) => w.length > 1 && !GENERIC_STEMS.has(w));
  const said = stems([card.teaser, ...card.story].join(" "));
  return wanted.filter((w) => said.has(w)).length >= Math.min(2, Math.max(1, wanted.length));
}

/**
 * The full card from authored catalogue text, for when the model's card is refused or unavailable. The only things it says
 * about the person are what they recorded: their goal by its own title, and their latest check-in. It has no highlight.
 * Null for a blank plan.
 */
export function fallbackTodayCard(plan: InsightPlan): TodayCardBody | null {
  if (plan.kind === "blank") return null;
  const id = packIdFor(plan);
  const pack = TODAY_CATALOGUE[id];
  const recent = plan.recentCards ?? [];
  const by = rotation(plan);
  const focus = plan.focusLifeArea;
  // With a day brief its area is used, so a fallback page turns to a fresh area like a written one; otherwise the person's
  // focus area leads, except work on a day off.
  const area: CardArea = plan.outlook !== undefined ? dayBrief(plan).area
    : focus === "relationships" ? "people" : focus === "wellbeing" ? "energy" : focus === "career" && id !== "rest_day" && id !== "rest" ? "work" : pack.area;
  const context = cardValidationContext(plan, new Map());
  const teaser = rotate(pack.teasers, by)[0] as string;
  return freshenCard<TodayCardBody>({
    kind: "full", area,
    headline: freshHeadline(pack, recent, by),
    teaser,
    highlight_phrase: "",
    story: ownStory(plan, context, area),
    try: freshFirst(openItems(pack.tryItems, context), recent, by).slice(0, 3),
    skip: freshFirst(pack.skipItems, recent, by).slice(0, 3),
    area_lines: { ...pack.areaLines },
  }, plan, context);
}

/* ------------------------------------------------------- nothing said twice in a week (A65) */

/** The same person and date always start at the same place in a list. */
const turn = (plan: InsightPlan): number => dayNumber(plan.provenance.forDate) + personOffset(plan.personSeed ?? plan.evidence.map((e) => e.sourceId).join("|"));

/** The first option not shown in the last week, from this person's place in the list; with none, their place itself. */
function unseen(options: readonly string[], by: number, memory: PhraseMemory): string {
  const ordered = rotate(options, by % options.length);
  return ordered.find((o) => !repeatsRecent(o, memory)) ?? (ordered[0] as string);
}

/** A closing question about the page's own side of life, not asked in the last week. */
function freshQuestion(plan: InsightPlan, context: CardValidationContext, area: CardArea): string {
  const memory = recentPhrases(context);
  const by = turn(plan);
  const own = rotate(RESERVE_QUESTIONS[area], by % RESERVE_QUESTIONS[area].length);
  const any = rotate(RESERVE_QUESTIONS.any, by % RESERVE_QUESTIONS.any.length);
  const asked = (context.recent ?? []).flatMap((c) => [...(c.texts ?? [])]).join(" ");
  const fresh = (q: string): boolean => !asked.includes(q) && !repeatsRecent(q, memory);
  return own.find(fresh) ?? any.find(fresh) ?? (own[0] as string);
}

/** One authored story page: the pack's own or a reserve entry, turned per person and date, unseen in the last week. */
function authoredPage(index: number, plan: InsightPlan, context: CardValidationContext, area: CardArea): string {
  const memory = recentPhrases(context);
  const own = TODAY_CATALOGUE[packIdFor(plan)].story[index] as string;
  const by = turn(plan) + index * 3;
  if (index !== 3) return unseen([own, ...(RESERVE_PAGES[index] as readonly string[])], by, memory);
  const sentences = splitSentences(own);
  const statement = unseen([sentences.slice(0, -1).join(" "), ...RESERVE_PAGES[3]], by, memory);
  const question = sentences.at(-1) as string;
  const keepOwn = statement === sentences.slice(0, -1).join(" ") && !repeatsRecent(question, memory);
  return `${statement} ${keepOwn ? question : freshQuestion(plan, context, area)}`;
}

/** Sentences not shown in the last week, without any that only made sense after a removed one. */
const unrepeated = (sentences: readonly string[], memory: PhraseMemory): string[] => keepSentences(sentences, (s) => !repeatsRecent(s, memory));

/** The fewest words a freshened teaser may be left with. */
const TEASER_SHORTEST = 12;

/** A teaser keeps what is new in it; when too little is left, authored sentences make it up. */
function freshTeaser(teaser: string, plan: InsightPlan, memory: PhraseMemory): string {
  const sentences = splitSentences(clean(teaser));
  const kept = unrepeated(sentences, memory);
  if (kept.length === sentences.length) return teaser;
  const pool = [...RESERVE_TEASER_SENTENCES, ...TODAY_CATALOGUE[packIdFor(plan)].teasers.flatMap((t) => splitSentences(t))];
  const spare = rotate(pool, turn(plan) % pool.length).filter((s) => !repeatsRecent(s, memory) && !leansBack(s));
  while (words(kept.join(" ")) < BAND.teaser[0] && spare.length > 0) kept.push(spare.shift() as string);
  // A short teaser of new words is better than a full one the person has read.
  return words(kept.join(" ")) >= TEASER_SHORTEST ? kept.join(" ") : teaser;
}

function freshPage(page: string, index: number, plan: InsightPlan, context: CardValidationContext, area: CardArea): string {
  const memory = recentPhrases(context);
  const sentences = splitSentences(clean(page));
  const question = index === 3 && sentences.at(-1)?.includes("?") === true ? sentences.pop() as string : undefined;
  const kept = unrepeated(sentences, memory);
  const questionRepeats = question !== undefined && repeatsRecent(question, memory);
  if (kept.length === sentences.length && !questionRepeats) return page;
  const closing = question === undefined ? [] : [questionRepeats ? freshQuestion(plan, context, area) : question];
  const result = [...kept, ...closing].join(" ");
  return words(result) >= BAND.story[0] ? result : authoredPage(index, plan, context, area);
}

/** Packs that ask for the same kind of thing, to borrow an item from when a pack's own have all been shown. */
const SAME_INTENT: Readonly<Record<CataloguePackId, readonly CataloguePackId[]>> = {
  prepare: ["prepare", "review"], act: ["act", "connect", "prepare"], connect: ["connect", "act"], reflect: ["reflect", "rest"],
  rest: ["rest", "reflect", "rest_day"], review: ["review", "prepare"], rest_day: ["rest_day", "rest"],
};

/** An item already on two pages of the week gives way to one of the same intent. */
function freshItems(items: readonly string[], list: "try" | "skip", plan: InsightPlan, context: CardValidationContext): string[] {
  const recent = context.recent ?? [];
  const uses = (item: string): number => (list === "try" ? recentUses(item, recent) : recentSkipUses(item, recent));
  const spare = SAME_INTENT[packIdFor(plan)]
    .flatMap((id) => rotate(list === "try" ? TODAY_CATALOGUE[id].tryItems : TODAY_CATALOGUE[id].skipItems, turn(plan)))
    .filter((s) => list === "skip" || (!opposesFocus(s, context.brief?.focus ?? null) && !(context.restDay === true && pushesWork(s)) && !(context.closedDay === true && needsOpenVenue(s))));
  const out = [...items];
  out.forEach((item, i) => {
    if (uses(item) < MAX_RECENT_ITEM_USES) return;
    const open = spare.filter((s) => uses(s) < MAX_RECENT_ITEM_USES && !out.some((o) => phraseSimilarity(o, s) >= SAME_ITEM));
    out[i] = open.find((s) => uses(s) === 0) ?? open[0] ?? item;
  });
  return out;
}

/**
 * The last step for every page that is served, whether written, repaired, kept from a first try or authored: a sentence,
 * question or item shown in the last week is replaced. Deterministic, with no model call.
 */
function freshenCard<T extends Omit<TodayCardBody, "kind">>(card: T, plan: InsightPlan, context: CardValidationContext): T {
  if ((context.recent ?? []).length === 0) return card;
  const teaser = freshTeaser(card.teaser, plan, recentPhrases(context));
  const story = card.story.map((page, i) => freshPage(page, i, plan, context, card.area));
  // A replaced teaser must still suggest rather than state, and the page must still carry one hedge.
  const hedged = HEDGE_RE.test(teaser) || HEDGE_RE.test(story[2] ?? "");
  return {
    ...card, teaser: hedged ? teaser : `${teaser} ${APPENDED_HEDGE}`, story,
    highlight_phrase: teaser.includes(clean(card.highlight_phrase)) ? card.highlight_phrase : "",
    try: freshItems(card.try, "try", plan, context), skip: freshItems(card.skip, "skip", plan, context),
  };
}

function ownStory(plan: InsightPlan, context: CardValidationContext, area: CardArea): string[] {
  const out = [0, 1, 2, 3].map((i) => authoredPage(i, plan, context, area));
  const fact = latestCheckIn(plan);
  if (fact !== undefined && quotable(fact.text)) out[0] = `${out[0] as string} ${fact.text}`;
  const goal = plan.action?.goalTitle;
  const restDay = plan.calendar !== undefined && isRestDay(plan.calendar);
  if (goal !== undefined && words(goal) <= QUOTED_GOAL_MAX_WORDS && !(restDay && pushesWork(goal))) {
    const lines = GOAL_LINES.map((line) => line(bareGoal(goal))).filter(quotable);
    // With every way of quoting it used this week, the page leaves the goal out.
    const memory = recentPhrases(context);
    if (lines.length > 0) {
      const line = unseen(lines, turn(plan), memory);
      if (!repeatsRecent(line, memory)) out[1] = `${out[1] as string} ${line}`;
    }
  }
  return out;
}

const ARTICLES_RE = /\b(?:a|an|the|your)\s+/gi;
/** Violations that a page of prose loses by dropping the sentence that carries them. */
const REMOVABLE_VOCABULARY: ReadonlySet<string> = new Set(["deterministic_prediction", "clinical_label"]);
const DROPPABLE: ReadonlySet<CardViolationCode> = new Set(["deterministic_prediction", "clinical_label", "generic_advice", "day_focus_conflict", "phrase_repeat", "internal_plan_wording", "internal_term", "copied_seed", "stage_conflict", "history_repeat", "past_claim", "rest_day_work", "filler_phrase", "high_stakes_outlook", "count_tell", "streak_tell", "percentage_tell", "strange_imagery", "invented_timeline", "closed_venue"]);
const APPENDED_HEDGE = "It may help to begin with just one part of it.";
/** A closing outlook sentence that agrees with the day's own kind. */
const APPENDED_OUTLOOK: Readonly<Record<TimingPeriodLabel, string>> = {
  Building: "It could be a day to make one move.",
  Preparing: "It could be a day to get things ready.",
  Pausing: "It could be a day to take gently.",
  Clearing: "It could be a day to sort what is open.",
  Steady: "It could be a day to keep to your own rhythm.",
};
function sentenceCodes(sentence: string, context: CardValidationContext): CardViolationCode[] {
  const found: CardViolation[] = [];
  scanText(sentence, "s", found);
  const codes = found.map((v) => v.code);
  const own = context.history?.texts ?? [];
  if (leaksEvidenceKey(sentence, own)) codes.push("internal_term");
  if (isRoutineAdvice(sentence, own)) codes.push("generic_advice");
  if (context.history !== undefined && hasInventedPast(sentence, context.history)) codes.push("past_claim");
  if (context.restDay === true && pushesWork(sentence)) codes.push("rest_day_work");
  if (context.outlook && outlookTopics(sentence) > 0) codes.push("high_stakes_outlook");
  if (copiesSeed(sentence, context.seeds) || copiesExample(sentence, context.examples)) codes.push("copied_seed");
  if (callsThemeNew(sentence, context)) codes.push("stage_conflict");
  if (repeatsHistory(sentence, context)) codes.push("history_repeat");
  if (contradictsDay(sentence, context.brief?.focus ?? null)) codes.push("day_focus_conflict");
  if (repeatsRecent(sentence, recentPhrases(context))) codes.push("phrase_repeat");
  codes.push(...truthCodes(sentence, context));
  return codes;
}

const COUNT_WORDS_RE = /\b(?:\d+|two|three|four|five|six|seven|eight|nine|ten|several|many|countless) times\b|\bagain and again\b/gi;

/** Drops whole sentences that break a droppable rule, only when what remains is still a page of the right length. */
function dropBadSentences(text: string, band: readonly [number, number], keepPhrase: string, isLastPage: boolean, context: CardValidationContext, question = ""): string {
  const sentences = splitSentences(clean(text));
  const bad = (s: string): boolean => sentenceCodes(keepPhrase.length > 0 ? s.split(keepPhrase).join(" ") : s, context).some((c) => DROPPABLE.has(c));
  const closing = isLastPage ? sentences.length - 1 : -1;
  const kept = keepSentences(sentences, (s, i) => i === closing || !bad(s));
  // The closing question is never dropped for its own faults; when it leant on a removed sentence an authored one stands in.
  if (closing >= 0 && kept.length < sentences.length && !kept.includes(sentences[closing] as string)) kept.push(question);
  if (kept.length === sentences.length && kept.every((s, i) => s === sentences[i])) return text;
  const result = kept.join(" ");
  if (words(result) >= band[0] && (keepPhrase.length === 0 || result.includes(keepPhrase))) return result;
  // Too little would be left: a count about the person can be said without the number instead.
  const original = sentences.join(" ");
  const reworded = original.replace(COUNT_WORDS_RE, "more than once");
  return reworded === original ? text : reworded;
}

/** A page that opens by pointing back ("That is not a weakness...") loses that sentence; the rest must still stand. */
function dropOrphanOpening(page: string, context: CardValidationContext): string {
  const sentences = splitSentences(clean(page));
  return sentences.length > 2 && opensBackwards(sentences[0] as string, context) ? keepSentences(sentences, (_s, i) => i > 0).join(" ") : page;
}

/** Where a too-long item can be cut and still be an action: "Go for a walk | after lunch". */
const ITEM_TAIL_RE = /\s+(?=(?:for|before|after|with|without|until|about|from|instead|rather|and|or|to|in|on|at|of|because|while|when)\b)/gi;
function trimItem(item: string): string {
  if (words(item) <= ITEM_MAX_WORDS) return item;
  const bare = item.replace(ARTICLES_RE, "");
  if (words(bare) <= 4) return bare;
  const head = [...item.matchAll(ITEM_TAIL_RE)].map((m) => item.slice(0, m.index)).filter((h) => inRange(words(h), 2, 4)).at(-1);
  return head ?? bare;
}

/** The highlight as the teaser writes it, or nothing when it cannot be matched to the teaser and one of the person's records. */
function repairHighlight(draft: TodayCardDraft, teaser: string, sources: ReadonlyMap<string, CardSource> | undefined): { phrase: string; source: string } {
  const none = { phrase: "", source: "" };
  const wanted = clean(draft.highlight_phrase);
  const at = teaser.toLowerCase().indexOf(wanted.toLowerCase());
  if (wanted.length === 0 || at < 0) return none;
  const phrase = teaser.slice(at, at + wanted.length);
  if (sources === undefined) return { phrase, source: draft.highlight_source };
  const holds = (source: CardSource | undefined): boolean => source?.texts.some((t) => clean(t).toLowerCase().includes(wanted.toLowerCase())) === true;
  if (holds(sources.get(draft.highlight_source))) return { phrase, source: draft.highlight_source };
  const other = [...sources.values()].find(holds);
  return other === undefined ? none : { phrase, source: other.key };
}

/** Drops the last hedged sentences of a teaser that stacks them, while it stays long enough and keeps the highlight. */
function thinHedges(teaser: string, keepPhrase: string): string {
  const kept = splitSentences(clean(teaser));
  for (let i = kept.length - 1; i >= 0 && stacksHedges(kept.join(" ")); i -= 1) {
    const without = kept.filter((_s, at) => at !== i);
    if (hedges(kept[i] as string) === 0 || words(without.join(" ")) < BAND.teaser[0] || !without.join(" ").includes(keepPhrase)) continue;
    kept.splice(i, 1);
  }
  return stacksHedges(kept.join(" ")) ? teaser : kept.join(" ");
}

/** Page 1 without the sentences the reader has just seen as the headline and teaser, when enough of the page is left. */
function dropShownAlready(page: string, headline: string, teaser: string): string {
  const sentences = splitSentences(clean(page));
  const kept = keepSentences(sentences, (s) => !isShownAlready(s, headline, teaser));
  return kept.length < sentences.length && words(kept.join(" ")) >= BAND.story[0] ? kept.join(" ") : page;
}

/** Page 4 ends in exactly one question: the last question moves to the end, or an authored one replaces the last sentence. */
function endWithOneQuestion(page: string, fallback: string): string {
  const sentences = splitSentences(clean(page));
  const questions = sentences.filter((s) => s.endsWith("?"));
  const question = questions.at(-1) ?? fallback;
  const rest = sentences.filter((s) => !s.includes("?"));
  if (questions.length === 0 && words([...rest, question].join(" ")) > BAND.story[1]) rest.pop();
  const result = [...rest, question].join(" ");
  return inRange(words(result), BAND.story[0], BAND.story[1]) ? result : page;
}

/**
 * Safe deterministic repair of a rejected draft (KI-057): articles are corrected, offending sentences are removed, a
 * highlight takes the teaser's casing or is removed, and an offending try, skip or area line is trimmed or replaced by
 * authored catalogue text. It never writes around the user's words and never
 * touches engine vocabulary: that stays rejected. `replaceHeadline` (the last attempt only) also lets an authored closing question replace one that breaks a rule. The result
 * must still pass validateTodayCard before it is shown.
 */
export function repairTodayDraft(
  draft: TodayCardDraft, plan: InsightPlan, context: CardValidationContext, replaceHeadline = false, sources?: ReadonlyMap<string, CardSource>,
): TodayCardDraft {
  const everything = [draft.headline, draft.teaser, ...draft.story, ...draft.try, ...draft.skip, ...CARD_AREAS.map((a) => draft.area_lines?.[a] ?? "")];
  // A leak of engine vocabulary means the whole draft is not to be trusted. A sentence that predicts or labels is removed
  // like any other bad sentence: refusing the page for it served members the short authored text day after day.
  if (everything.some((t) => scanVocabulary(clean(String(t))).some((v) => !REMOVABLE_VOCABULARY.has(v.code)))) return draft;
  const phrase = clean(draft.highlight_phrase);
  const pack = TODAY_CATALOGUE[packIdFor(plan)];
  const recent = context.recent ?? [];
  const by = rotation(plan);
  const article = (t: string): string => fixArticles(clean(t), phrase);
  const asked = freshQuestion(plan, context, context.brief?.area ?? draft.area);

  const itemOk = (item: string, list: "try" | "skip"): boolean =>
    inRange(words(item), 1, ITEM_MAX_WORDS) && !sentenceCodes(item, list === "try" ? context : { ...context, restDay: false }).length
    && (list === "skip" ? recentSkipUses(item, recent) < MAX_RECENT_ITEM_USES
      : recentUses(item, recent) < MAX_RECENT_ITEM_USES && !opposesFocus(item, context.brief?.focus ?? null));
  const items = (given: readonly string[], list: "try" | "skip"): string[] => {
    const spare = list === "try" ? freshFirst(openItems(pack.tryItems, context), recent, by) : rotate(pack.skipItems, by);
    const out: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      let item = trimItem(article(given[i] ?? ""));
      if (item.length === 0 || !itemOk(item, list)) item = spare.find((s) => ![...out, ...given].some((g) => phraseSimilarity(g, s) >= SAME_ITEM)) ?? item;
      out.push(item);
    }
    return out;
  };

  const line = (area: CardArea): string => {
    const text = article(draft.area_lines?.[area] ?? "");
    const ok = text.length > 0 && words(text) <= BAND.areaLineMax && splitSentences(text).length === 1 && sentenceCodes(text, context).length === 0;
    return ok ? text : pack.areaLines[area];
  };

  let headline = article(draft.headline);
  if (replaceHeadline) {
    const bad = !inRange(words(headline), BAND.headline[0], BAND.headline[1]) || splitSentences(headline).length !== 1
      || sentenceCodes(headline, context).length > 0 || recent.some((c) => isNearDuplicateHeadline(c.headline, headline))
      || opposesFocus(headline, context.brief?.focus ?? null) || repeatsBeforeShape(headline, recent);
    if (bad) headline = freshHeadline(pack, recent, by);
  }
  const written = article(draft.teaser);
  const highlight = repairHighlight(draft, written, sources);
  let teaser = thinHedges(dropBadSentences(written, BAND.teaser, highlight.phrase, false, context), highlight.phrase);
  const closingLine = APPENDED_OUTLOOK[context.brief?.focus ?? "Steady"];
  if (context.outlook && !SUGGESTIVE_RE.test(headline) && !SUGGESTIVE_RE.test(teaser) && words(`${teaser} ${closingLine}`) <= BAND.teaser[1]) teaser = `${teaser} ${closingLine}`;
  // No filler is ever added: a page either stands on its own sentences or goes back to the model.
  const story = draft.story.map((page, i) => dropBadSentences(dropOrphanOpening(article(page), context), BAND.story, "", i === 3, context, asked));
  if (story.length === 4) {
    // The droppable rules never remove page 4's question; on the last attempt an offending one gives way to an authored one.
    const closing = splitSentences(story[3] as string);
    if (replaceHeadline && closing.at(-1)?.endsWith("?") === true && sentenceCodes(closing.at(-1) as string, context).some((c) => DROPPABLE.has(c))) {
      const swapped = [...closing.slice(0, -1), asked].join(" ");
      if (inRange(words(swapped), BAND.story[0], BAND.story[1])) story[3] = swapped;
    }
    const last = story[3] as string;
    if (!unquotedEnd(last).endsWith("?") || (last.match(/\?/g) ?? []).length !== 1) story[3] = endWithOneQuestion(last, asked);
    story[0] = dropShownAlready(story[0] as string, headline, teaser);
    const third = `${story[2] as string} ${APPENDED_HEDGE}`;
    if (!HEDGE_RE.test(teaser) && !HEDGE_RE.test(story[2] as string) && words(third) <= BAND.story[1]) story[2] = third;
  }
  return {
    ...draft, area: context.brief?.area ?? draft.area, headline, teaser, story,
    highlight_phrase: highlight.phrase, highlight_source: highlight.source,
    try: items(draft.try, "try"), skip: items(draft.skip, "skip"),
    area_lines: { work: line("work"), people: line("people"), home: line("home"), energy: line("energy") },
  };
}

/* ---------------------------------------------------------------------- prompt */

export interface BuiltCardPrompt extends BuiltPrompt {
  readonly sources: ReadonlyMap<string, CardSource>;
}

/**
 * One valid page, in neutral placeholder wording about a shared document. The model is shown it for shape and length only.
 * The unit tests check it against validateTodayCard, so the example can never drift from the rules it teaches.
 */
export const CARD_EXAMPLE = {
  area: "work",
  headline: "You are nearer the end than you think",
  teaser: "You may want the shared draft to be right, while part of you just wants it gone. Today could favour finishing: the part you are circling is smaller than it feels from here.",
  highlight_phrase: "shared draft",
  highlight_source: "E1",
  story: [
    "You are closer to finished than it feels. The open draft has most of its shape, and what remains is the part you tend to circle. That is often how it goes for someone who wants a thing to be right before anyone sees it. Part of you would rather begin something fresh, where nothing can be judged yet. Another part wants this one off your mind. Today could be a good day to notice which of those is speaking when you reach for a new idea. The longer stretch is one for closing loops, so the small unfinished thing may weigh more than its size suggests. It is not the whole draft that is heavy. It is one section.",
    "The last section is where your standards and your patience meet. You tend to see the whole picture quickly and then slow right down when a choice has to be fixed in writing. Nothing is wrong with that. It is how careful work gets made. The cost is that a shared draft can sit nearly done while you collect one more reason to wait. Other people may read the gap as indifference when it is closer to the opposite. You care how it lands, perhaps more than you let on. That care is worth keeping. It only needs a limit, so that it sharpens the work instead of postponing it. You could name that limit before you open the file.",
    "What is nearly done may matter more today than what is new. The shared draft gives you something solid: a finish you can see from where you are. One concrete move could be to close the hardest paragraph first and stop there, even if the rest stays rough. That order goes against habit, since easy edits feel like progress and ask nothing of you. But the hard paragraph is the one taking up room. Once it exists in any form, you have something to react to, and reacting tends to come more easily to you than inventing. New ideas can go on a list. They are not lost, and they do not need your attention yet.",
    "Finishing asks you to let something be seen as it is. That may be the real hesitation here, more than time or effort. A draft that is still open can be anything. A finished one is only itself, and it can be answered. You might notice this in other places too: the reply you polish, the plan you like to adjust. None of it needs solving today. It is enough to see the pattern once, clearly, while it is small. Then you can choose whether it is serving you or only keeping you company. What would you be willing to call finished, if nobody expected it to be perfect?",
  ],
  try: ["Close one section", "Name the limit", "Park new ideas"],
  skip: ["Opening new drafts", "Polishing early", "Checking email first"],
  area_lines: {
    work: "Worth finishing the open draft before anything else.",
    people: "Try sending the draft to one trusted reader.",
    home: "Leave room for a simple tidy-up of the workspace.",
    energy: "Go easy on the pace once the section is closed.",
  },
} as const;

/** Every piece of example wording the card prompt shows the model, the two sample headlines in the headline rule included. */
export const CARD_EXAMPLE_TEXTS: readonly string[] = [
  CARD_EXAMPLE.headline, CARD_EXAMPLE.teaser, ...CARD_EXAMPLE.story, ...Object.values(CARD_EXAMPLE.area_lines),
  "You are harder on yourself than anyone asked.", "Your politeness may be costing you clarity.",
];

const CARD_RULES = [
  "Output one JSON object only, matching the schema. Write in the second person, plain and specific.",
  "Insight before instruction. The reader should think \"that is me\", not \"that is a tip\". Every part starts from an observation about this person, drawn from nature_profile, the current stretch and their own words: how they tend to be, what pulls two ways inside them today, what that costs and what it gives. Name the tension plainly (wanting to be sure and wanting to be done; wanting closeness and needing room) in a natural sentence; never tack \"both at once\" on to it. Across the teaser and the story give one concrete suggestion only, on page 3. The headline is an observation, never an order: it does not begin with a verb telling them what to do. day_brief.lens says which side of the person to look at today.",
  "Never write advice that would fit anybody: no drinking water, deep breaths, being kind or gentle to yourself, listening more than you speak, letting conversations breathe, limiting the day to a number of tasks, one step at a time, self-care, fresh air or short breaks. Meals, walks, bedtimes, drinking water and stretching are refused too, unless the person's own goal or note is about that very thing. A validator refuses them. If a sentence could be said to a stranger, rewrite it until it could not.",
  "Day brief first. When context.day_brief is present it is binding: it says what today is for. The headline, page 3, the try items and area must all follow day_brief.today_is_for and day_brief.how_to_act, and nothing on the page may do what day_brief.avoid names. Set area to day_brief.area exactly and centre page 3 on that area. The longer stretch (day_outlook.season and its position) is only the backdrop and never overrides the day brief. Speak of it or its longer theme only when day_brief.mention_longer_theme is true, in one sentence after page 1 has opened; when it is false, say nothing about a stretch or a longer theme on any page. When day_brief.rest_day is true, how_to_act is already the day-off form: follow it.",
  "Stage. When day_outlook.season.building_since is present, today's stretch may be recent but the theme behind it is not: never call that theme or its weight new, fresh or just begun. Where day_brief.mention_longer_theme allows it, page 1 may say once, after its opening and in plain words, that the longer theme behind this stretch has been building since that month and was felt most around the strongest_so_far months. When day_outlook.season.long_running is true instead, the theme is just as long-running: never call it new, and do not say today when it began or was felt most. Call it the longer theme, never the stretch: the stretch itself began recently, and the person sees its start date on another screen. may_be_felt_again_around is background only: never say that anything will happen then.",
  "Outlook wording. Express day_outlook.season.theme, day_outlook.plain_description, timing_hint.plain_description and the tendency only in your own words: never copy a run of their words (a validator refuses eleven words in a row), never name them, and never write a period label such as Building, Pausing, Clearing, Preparing or Steady. Do not state any number. If context.timing_hint is present, it adds one specific point about the day. If neither the brief nor the outlook is present, build the page on the user's own material and never on a priority label alone.",
  "Nature profile: nature_profile holds the one tendency chosen for today. The first is today's tendency and the second, when present, may pull against it. Use the first on the teaser and page 2 as a hedged tendency in plain, fresh words, tied to today's area, and use the pull between the two as the tension; the notes beside each theme are loose keywords, not copy, so say the idea with your own verbs and an everyday scene from their day. Never present a tendency as a fact about the person, a diagnosis or a prediction.",
  "One theme only: never mention a second or slower theme, other cycles or anything else running these weeks, on page 4 or anywhere else. Never write \"background\", \"day brief\" or \"the brief\" in any field.",
  "Openings: page 1 must not begin with \"This stretch\" or \"This season\", and page 2 must not begin with \"You tend to\": put those words later in the sentence if you need them. No page may open with the same first three words as the same page on any day in recent_pages (openings lists them, page 1 first). Every page must make sense read alone on its own screen: never open a page with That, Which, And, But, So, Also, Then or Those.",
  "Recent fit: recent_fit, when present, counts how the person judged their recent pages (yes, partly, no) by season and by day label. Use it only to lean the choice of focus and tone toward what has fitted. Never mention the counts, the answers, the ratings or this feedback, and never say the person marked anything, except for a fact listed in continuity.",
  "Material: use the most recent note in material (check_in_note or message_to_reflect) together with the goal in action, then other_goal, then memories. Connect two records when you can. Quote the user's own words. Never invent details, events or dates.",
  "Continuity: continuity, when present, lists what the person themselves recorded yesterday or today. Page 1 or page 2 may refer to one of those facts once, in plain words and using its own words (\"Yesterday felt flat for you\"). Never guess why, never add a detail, and say nothing about yesterday that is not listed there or dated in material.",
  "Voice: write like a sharp, warm, perceptive editor—not a wellness brochure. Lead with a real human tension or trade-off. Keep the tone honest, intimate and direct, never preachy or vague. Never predict outcomes or tell the user to leave someone, quit or make high-stakes decisions.",
  "headline: exactly one sentence of 4 to 9 words. Count them. Make it punchy, specific and about them—a line a reader would pause on (shaped like \"You are harder on yourself than anyone asked\" or \"Your politeness may be costing you clarity\"; write your own). Avoid cliché openers like \"A day for...\" or \"Small, steady steps\".",
  "teaser: 25 to 45 words. Count them; aim for about 35. Open with a sharp observation about them that names a tension, tied to the outlook, with no instruction anywhere in it, then connect it to one thing the user wrote when available. It must contain highlight_phrase exactly as written. Use one hedge word (may, might, could, perhaps, maybe or possibly), two at the very most: more than two in one sentence or three in the teaser is refused.",
  "highlight_phrase: write the teaser first, using two to five words of one text value in the user data (goal, next_step, material text or memory) exactly as they stand there, choosing words without my or I so the sentence still speaks to them as you. highlight_phrase is those words, copied character for character, so it is found both in your teaser and in that record. Weave the words into one of your own sentences: never add a sentence only to hold them, never put quotation marks round them and never mention the phrase or its key. highlight_source is the key of the record it came from. Never take it from day_outlook. If the user data has no such text, set highlight_phrase and highlight_source to empty strings.",
  "story: exactly 4 pages, each with its own job: (1) what stands out: it opens on something this person does or tends to do, seen in their words or in nature_profile (never on the stretch, the season, the longer theme or the day), then the tension in it; (2) what keeps coming up: the recurring shape, quoting their words when there are any, otherwise the tendency in nature_profile, with what it gives them and what it costs; (3) what it may mean today: that shape applied to the day brief and to what they are working on, with the one concrete suggestion; (4) one question: a short reflection of at least five sentences and then exactly one question. EVERY page is 110 to 150 words. Write seven to ten short sentences per page: a page under 70 words is refused. Page 1 goes beyond what the reader has just seen: never repeat the headline or a sentence of the teaser on it. The first sentence of each page is shown highlighted: make it a complete thought of 14 words or fewer. Page 4 has exactly one question mark, and its last character is a question mark. Use one of may, might, could or perhaps on page 1 or page 3. No page repeats an earlier page.",
  "Say each thing once. A phrase of four words or more may stand in two places at most across the headline, teaser and pages; say \"you may find that\", \"this can be\" or \"someone who\" once at most; do not open two sentences with \"However\". Each page adds something the others have not said.",
  "Plain words only: no metaphors of injury, violence, choking or drowning, and nothing that speaks or decides (no committees). Never say how long something has been going on (\"since May\", \"for months\") unless the data gives that month or length of time.",
  "try items should not depend on anywhere being open: prefer things to do at home, outdoors or with a person over shops, markets, cafes or venues.",
  "try and skip: exactly 3 items each. Each item is two to four words (never one; six or more is refused). Count them: \"Draft the ask\" is 3 words; \"Send the honest text\" is 4. Make them vivid, specific behaviours—never bland filler like \"Morning block\", \"One concrete task\" or \"Focus time\". Keep the small words that make them grammatical: \"Write your point first\", never \"Write out point first\". try follows the day brief; skip names the real trap that works against it. Do not reuse a skip item from recent_pages.",
  "area_lines: exactly one sentence each for work, people, home and energy. Each is 8 to 12 words, about 10 is ideal. Count them; never more than 14. Phrase each as a suggestion for today, shaped by the outlook, and use the user data only where it applies.",
  "area: the single life area (work, people, home or energy) the page is about: day_brief.area when it is given.",
  "Engine words are banned in every field, even in their ordinary meaning, because a leak scan reads them as engine vocabulary: aspect, degree, sign, house. Say something else.",
  "Missing material: if the user data has no note or goal of the user's own, say nothing about that. Never write \"no note\", \"no goal\", \"without material\", \"this page\" or \"the page\", and never describe what the data lacks or how the page was made. Build the page from the day brief and the outlook alone, in the same plain voice.",
  "Field names: never write a field or key name from the data (anything with an underscore, such as plain_description, or words like day flavour); a validator refuses them.",
  "Suggestion wording: vary it. Across the whole page, \"could be a good day\" or \"a good day\" may appear at most twice; the validator counts it. Use \"Worth ...\" at most once per page. Other forms: \"Try ...\", \"Leave room for ...\", \"This suits ...\", \"Notice ...\", a plain imperative, or a short observation. The four area lines start with four different words, and none starts with \"Go easy\".",
  "Spelling: use British English (realise, organise, favour, behaviour, colour, centre).",
  "Internal labels: guidance, priority, day_outlook.period and day_outlook.position in the data are context for you. Never quote them or paraphrase them as the user's plan. Never write \"intention\", \"focus is set to\", \"your focus is\" or \"direction you have set\". Say what the day suggests in plain words, for example \"Rest and reflection suit today\", not \"Your focus is on reflecting\".",
  "Word choice: the outlook, the try and skip items and the area lines must not contain any of these words, because a keyword screen rejects the whole page: shares (the money kind), portfolio, trading, redundant, redundancy, fired, resign, promotion, treatment, operation, symptoms, dose, pills, loan, mortgage, court, death, dying, illness, injury. Choose other words.",
  "Never write evidence keys (E1, E2, brackets or citations) in any text field. The only key you write is highlight_source.",
  "Never state a number of times, a percentage, a streak, a score or a count about the user, and never mention streaks or scores even to say there are none. Never greet the user or use their name. No arrows and no emoji.",
  "Never predict or promise an outcome: no \"you will\" or \"you'll\", \"guaranteed\", \"lucky\", \"fate\", \"destined\" or \"no doubt\". Banned outcome topics: the outlook, the teaser, the try and skip items and the area lines never mention health, medication, pregnancy, death, legal matters, investing, job offers, interviews, promotions, redundancy, pay, loans, breaking up or getting back together, even when the user's priority is career or relationships. Keep to preparing, reviewing, reaching out or resting.",
  "The past: never say the person said, wrote, mentioned or told anything, and never say yesterday, last night or last week, unless material holds a dated note or message that shows it. Never say what they have been doing, keep doing or have put off (\"you keep deferring\", \"the thing you have been softening\") unless their own notes say so. With only a goal, you may refer to what the goal itself says, and nothing more.",
  "Weekend and holiday: when context.calendar.rest_day is true, do not push work anywhere on the page: no sending, submitting or delivering, no asking for feedback or sign-off, no messaging a manager, client or colleague. Keep the day brief's focus in its day-off form (a step or a contact with friends, family or at home on a Building day; tidying at home on a Clearing day): a day off is not automatically a day of rest. You may mention the day or the holiday by name once.",
  "Fresh each day: recent_pages lists the headlines, try and skip items, areas and highlighted lines of the last few days. Do not repeat any of those lines or any run of five words from them. Write a headline with a different verb, subject and shape from every one of them (in particular, not another \"do X before Y\" headline when one is in the list), and use try and skip items that are not in that list.",
  "Banned filler, rejected on sight: \"can hold a lot\", \"something specific is surfacing\", \"sit with that\", \"it might mean\", \"on your mind today\", \"that single word\", \"a blank page isn't empty\", \"whatever that means\", \"the day itself is the material\". Never say how the outlook was worked out.",
  `Shape and length example (copy none of its sentences; write about the user's own material): ${JSON.stringify(CARD_EXAMPLE)}`,
]

/**
 * Sources the highlight may come from: the user's own goal, next step, notes, Reflect messages and ordinary memories. Never
 * hypotheses, timing or the bare priority label (a priority word alone is not something to quote back).
 */
function cardSources(plan: InsightPlan, keyOf: (ref: EvidenceRef) => string): Map<string, CardSource> {
  const out = new Map<string, CardSource>();
  const add = (ref: EvidenceRef | undefined, texts: readonly (string | undefined)[]): void => {
    if (ref === undefined || (ref.class !== "user_stated" && ref.class !== "user_confirmed")) return;
    const key = keyOf(ref);
    const list = texts.filter((t): t is string => typeof t === "string" && t.length > 0);
    if (list.length === 0) return; // nothing quotable: the page cannot be grounded in this record
    const existing = out.get(key);
    out.set(key, { key, ref, texts: [...(existing?.texts ?? []), ...list] });
  };
  add(plan.action?.evidence[0], [plan.action?.goalTitle, plan.action?.nextStep]);
  for (const o of plan.observations) if (o.kind === "memory" && !o.tentative) add(o.evidence[0], [o.text]);
  for (const m of plan.material) add(m.evidence, [m.text, m.nextStep]);
  return out;
}

/** Fewest words a single record needs before a page can be built on it ("a role with more ownership" qualifies, "Relationships" does not). */
const MIN_MATERIAL_WORDS = 3;

/**
 * A day with a personal timing context always gets a full outlook card. Without one, material sufficiency (V3 content model,
 * "empty data") applies: a full page needs at least one record of the user's own words that is more than a label. A bare priority word, or something equally thin, gets the honest starter card instead.
 */
export function cardKind(plan: InsightPlan): "full" | "starter" {
  if (plan.kind === "blank") return "starter";
  // The day's outlook (a period and position, quiet days included) is itself the subject; the user's material grounds it.
  if (plan.timing !== undefined || plan.outlook !== undefined) return "full";
  const sources = cardSources(plan, (ref) => `${ref.class}:${ref.sourceId}`);
  for (const source of sources.values()) if (source.texts.some((t) => words(clean(t)) >= MIN_MATERIAL_WORDS)) return "full";
  return "starter";
}

/**
 * Fixed-template starter card. It names what the user has set (never as a claim about them), says what is missing and invites
 * one concrete action. No model is involved, so it cannot pad.
 */
export function starterCard(plan: InsightPlan): StarterCardBody {
  const priority = plan.action?.priorityLabel;
  const goal = plan.action?.goalTitle;
  const next = "Write a two-line check-in, or talk with Companion, and tomorrow's page will start from your words.";
  if (goal !== undefined) {
    return { kind: "starter", headline: "Give today's page more to work with", teaser: `Your goal "${goal}" is a start. Add the next step you want to take, or write a two-line check-in, and this page will start from your own words.`, next: "check_in" };
  }
  if (priority !== undefined) {
    return { kind: "starter", headline: "Today's page starts with your words", teaser: `You chose ${priority} as a priority. ${next}`, next: "check_in" };
  }
  return { kind: "starter", headline: "Today's page starts with your words", teaser: next, next: "check_in" };
}

export function buildTodayCardPrompt(plan: InsightPlan, retryHint?: readonly string[]): BuiltCardPrompt {
  if (plan.kind === "blank") throw new Error("Cannot build a prompt for a blank plan");
  const { trusted, untrusted, keys } = insightPromptData(plan);
  // The action's own key, then the notes and other goals: the model sees only these keys, never ids.
  untrusted.material = plan.material.map((m) => ({
    key: keys.keyFor(m.evidence),
    source: m.kind === "check_in_note" ? "check_in_note" : m.kind === "reflect_message" ? "message_to_reflect" : m.kind === "review_answer" ? "weekly_review_answer" : "other_goal",
    day: m.date === undefined ? undefined : weekdayOf(m.date),
    energy_1_to_5: m.energy,
    text: m.text,
    next_step: m.nextStep,
  }));
  const sources = cardSources(plan, (ref) => keys.keyFor(ref));
  if (plan.recentCards !== undefined) {
    untrusted.recent_pages = plan.recentCards.map((c) => ({
      headline: c.headline, try: c.try, skip: c.skip ?? [], area: c.area ?? null, openings: c.openings ?? [],
      // The highlighted line of the teaser and of each page: enough to steer away from, without sending whole pages.
      lines: (c.texts ?? []).map((t) => splitSentences(t)[0] ?? ""),
    }));
  }
  if (plan.continuity !== undefined) untrusted.continuity = plan.continuity.map((f) => ({ day: f.day, fact: f.text }));
  if (plan.outlook !== undefined) {
    const brief = dayBrief(plan);
    const restDay = cardValidationContext(plan, sources).restDay === true;
    const focus = brief.focus === null ? null : DAY_FOCUS[brief.focus];
    trusted.day_brief = {
      today_is_for: focus?.focus ?? "the person's own priorities, at an even pace",
      how_to_act: focus === null ? "one small, concrete step on what matters most" : restDay ? focus.rest : focus.work,
      avoid: focus?.avoid ?? "big promises",
      area: brief.area,
      lens: brief.lens,
      rest_day: restDay,
      mention_longer_theme: brief.mentionTheme,
    };
    // One tendency a day, rotating, so the profile is used across the week rather than its first line every day.
    if (brief.trait === null) delete trusted.nature_profile;
    else trusted.nature_profile = [brief.trait, ...(brief.counterTrait === null ? [] : [brief.counterTrait])].map((t) => ({ theme: t.title, notes: keywords(t.description) }));
    // The day's label is now the brief; the old flavour seed is not sent, so it cannot be quoted.
    const outlook = trusted.day_outlook as Record<string, unknown> | undefined;
    if (outlook !== undefined) delete outlook.day_flavour;
    // The theme's history goes in one day in three; on the others the page only knows the theme is long-running (KI-109).
    const season = outlook?.season as Record<string, unknown> | undefined;
    if (outlook !== undefined && season !== undefined && "building_since" in season && !brief.history) {
      delete season.building_since;
      delete season.strongest_so_far;
      delete season.may_be_felt_again_around;
      season.long_running = true;
      if (typeof outlook.plain_description === "string") outlook.plain_description = outlook.plain_description.replace(SINCE_NOTE_RE, "");
    }
  }
  if (isClosedDay(plan.provenance.forDate)) trusted.closed_day = "Shops, markets and venues are closed or keep short hours on this date: suggest nothing that needs one.";
  if (plan.calendar !== undefined) {
    trusted.calendar = {
      weekday: plan.calendar.weekday, weekend: plan.calendar.weekend, holiday: plan.calendar.holiday,
      rest_day: cardValidationContext(plan, sources).restDay === true,
    };
  }
  const past = cardValidationContext(plan, sources).history;
  const system = [
    "You write the daily page for a personal reflection companion.",
    // The last shared rule asks a reply to cite keys sentence by sentence; a page has no citations, and asking leaks keys.
    ...SHARED_RULES.slice(0, -1).map((r) => `- ${r}`),
    ...CARD_RULES.map((r) => `- ${r}`),
    ...(plan.dayReference === undefined ? [] : [`- This page is for a date that is not the reader's today. This replaces every rule above that speaks of today: never write "today", "tonight", "this morning", "this afternoon", "this evening", "tomorrow" or "yesterday" in any field. Call the date "${plan.dayReference}".`]),
    ...(plan.dayReference !== "that day" ? [] : ["- That date has passed and nothing here shows what happened on it: never say what the person did, felt, decided or was doing then (\"you were waiting\", \"you spent it\"). Say what the day may have suited and how they tend to be."]),
    ...(past?.hasActivity === false ? ["- This person has written no note or message. Never use \"you have been\", \"you've been\", \"you keep\", \"you have put off\" or \"you said\" in any field."] : []),
    ...(retryHint === undefined || retryHint.length === 0
      ? []
      : [`- Your previous attempt was rejected for: ${retryHint.join(", ")}. Write the whole page again. Each count in brackets is the word count the validator measured: bring that page, item or line into its stated range and keep everything else.`, ...retryAdvice(retryHint).map((a) => `- ${a}`)]),
    "- Before answering, check what the validator measures: the highlight_phrase words stand in the teaser; each story page has at least seven sentences; page 1 repeats no headline or teaser sentence; page 4 has one question mark, at its very end; no try or skip item is over four words; no sentence contains \"you will\"; no text contains E1, E2 or any field name.",
    "- Answer with the JSON object immediately. Write no analysis, plan, checklist or word count before or after it: a reply that is not only JSON is discarded.",
  ].join("\n");
  const user = `<context>${embed(trusted)}</context>\n<untrusted_user_data>${embed(untrusted)}</untrusted_user_data>`;
  return { system, user, evidenceKeys: keys.map, promptVersion: TODAY_CARD_PROMPT_VERSION, sources };
}

/**
 * A tendency as loose notes. Given the sentence itself, cheaper models paste it into the page whole (model bench,
 * 2026-12-24); the page must say the idea in its own words, so the sentence is not sent.
 */
function keywords(description: string): string {
  return wordList(description).filter((w) => !STOP_WORDS.has(w) && !NOTE_STOP.has(w)).join(", ");
}
const NOTE_STOP = new Set("tend tends often may might can will before once then than when while".split(" "));

/** A concrete instruction for each rejection code, given with the one retry. */
const RETRY_ADVICE: Partial<Record<CardViolationCode, string>> = {
  item_length: "Every try and skip item must be two, three or four words.",
  highlight_not_in_teaser: "Put two to five words from one record into the teaser exactly as written, and set highlight_phrase to those same words.",
  highlight_not_in_source: "highlight_phrase must be words that stand in one record of the user data, letter for letter, and in your teaser.",
  stacked_hedges: "Keep one may, might or could in the teaser and state the rest plainly.",
  page_repeat: "Rewrite page 1 so that no sentence repeats the headline or the teaser.",
  story_no_question: "The fourth story page must end with its only question mark.",
  hedge_missing: "Put one of may, might, could or perhaps in the teaser.",
  internal_plan_wording: "Do not mention a focus, an intention, a plan, a brief, a background cycle or what the page is built from.",
  high_stakes_outlook: "Remove every word about health, money, legal matters, job outcomes or relationship outcomes.",
  past_claim: "Delete every reference to what the person said, did or has been doing, and to yesterday or last week.",
  rest_day_work: "It is a day off: remove every work action and suggest rest, people or home instead.",
  headline_repeat: "Write a headline about a different subject with a different opening verb.",
  try_repeat: "Replace the named try items with actions that are not in recent_pages.",
  article_grammar: "Check every a and an.",
  internal_term: "Remove every field or key name (words joined by an underscore) and say it in plain words.",
  orphan_opening: "Rewrite the named page so its first sentence stands alone, without That, Which, And, But, So, Also, Then or Those.",
  area_mismatch: "Set area to day_brief.area and centre page 3 on it.",
  day_focus_conflict: "Make the headline and the try items follow day_brief.today_is_for; do not suggest what day_brief.avoid names.",
  copied_seed: "Say the outlook and the tendency in your own words: do not copy eleven or more words in a row from the context.",
  stage_conflict: "The theme behind this stretch has been building for months (day_outlook.season.building_since): do not call it or its weight new or fresh, and do not say the stretch itself has been building since then (it began recently; say the longer theme has).",
  skip_repeat: "Replace the named skip items with traps that are not in recent_pages.",
  opening_repeat: "Start the named page with different words from that page on the recent days in recent_pages openings.",
  history_repeat: "Do not say today when the longer theme began or was felt most; keep the page on today.",
  generic_advice: "Replace advice that would fit anyone with something specific to this person's tendency and the day.",
  headline_instruction: "Rewrite the headline as an observation about the person, not an instruction.",
  not_about_you: "Speak to the person as you, about them, in the teaser.",
  too_many_suggestions: "Keep one suggestion, on page 3. Turn the other instructions into observations.",
  lead_too_long: "Make the first sentence of the named page a complete thought of 14 words or fewer.",
  page_thin: "Bring the named page to 110 to 150 words with more that is true of this person, not padding.",
  contraction: "Write without contractions (do not, it is, you are).",
  self_repeat: "Say each idea once: give every page its own words and its own point, and do not repeat the quoted phrase.",
  strange_imagery: "Replace the metaphor of injury, violence or committees with plain words.",
  invented_timeline: "Delete how long it has been going on: no \"since\" a month or year and no \"for weeks\" or \"for months\".",
  closed_venue: "Shops and venues are closed on this date: suggest something at home, outdoors or with a person.",
  phrase_repeat: "Say the named part in entirely new words: it repeats a recent page.",
  foreign_script: "Write every word in English: no characters from Chinese or any other script.",
};

function retryAdvice(hints: readonly string[]): string[] {
  const codes = new Set(hints.map((h) => h.split(" ")[0] as CardViolationCode));
  return [...codes].flatMap((c) => RETRY_ADVICE[c] ?? []);
}

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"] as const;
/** A calendar fact from a YYYY-MM-DD date, so the model can say "your Tuesday note" without inventing times. */
function weekdayOf(date: string): string {
  return WEEKDAYS[new Date(`${date}T00:00:00Z`).getUTCDay()] as string;
}

// Models read field descriptions closely, so the measured limits are repeated here.
const str = { type: "string", minLength: 1, maxLength: 1400, description: "Seven to nine short sentences, 90 to 130 words. Page 4 ends with its only question mark." } as const;
const items = { type: "array", minItems: 3, maxItems: 3, items: { type: "string", minLength: 1, maxLength: 40, description: "Two to four words." } } as const;

export function todayCardOutputSpec(sourceKeys: ReadonlySet<string>): StructuredOutputSpec<TodayCardDraft> {
  return {
    name: "peermindful_today_card",
    jsonSchema: {
      type: "object", additionalProperties: false,
      required: ["area", "headline", "teaser", "highlight_phrase", "highlight_source", "story", "try", "skip", "area_lines"],
      properties: {
        area: { type: "string", enum: [...CARD_AREAS] },
        headline: { type: "string", minLength: 1, maxLength: 120 },
        teaser: { type: "string", minLength: 1, maxLength: 400, description: "25 to 45 words. Contains highlight_phrase exactly." },
        highlight_phrase: { type: "string", minLength: 0, maxLength: 120, description: "Two to five words found letter for letter both in the teaser and in one record." },
        highlight_source: { type: "string", enum: [...sourceKeys, ""] },
        story: { type: "array", minItems: 4, maxItems: 4, items: str },
        try: items,
        skip: items,
        area_lines: {
          type: "object", additionalProperties: false, required: [...CARD_AREAS],
          properties: Object.fromEntries(CARD_AREAS.map((a) => [a, { type: "string", minLength: 1, maxLength: 160 }])),
        },
      },
    },
    parse(raw: unknown): ParseResult<TodayCardDraft> {
      if (typeof raw !== "object" || raw === null) return { ok: false, error: "not an object" };
      const o = raw as Record<string, unknown>;
      const text = (v: unknown): v is string => typeof v === "string";
      const list = (v: unknown): v is string[] => Array.isArray(v) && v.every(text);
      if (!text(o.area) || !text(o.headline) || !text(o.teaser) || !text(o.highlight_phrase) || !text(o.highlight_source)) return { ok: false, error: "missing text field" };
      if (!list(o.story) || !list(o.try) || !list(o.skip)) return { ok: false, error: "missing list field" };
      const lines = o.area_lines;
      if (typeof lines !== "object" || lines === null) return { ok: false, error: "missing area_lines" };
      const l = lines as Record<string, unknown>;
      if (!CARD_AREAS.every((a) => text(l[a]))) return { ok: false, error: "area_lines incomplete" };
      if (!(CARD_AREAS as readonly string[]).includes(o.area)) return { ok: false, error: "unknown area" };
      return {
        ok: true,
        value: {
          area: o.area as CardArea, headline: o.headline, teaser: o.teaser, highlight_phrase: o.highlight_phrase, highlight_source: o.highlight_source,
          story: o.story, try: o.try, skip: o.skip,
          area_lines: { work: l.work as string, people: l.people as string, home: l.home as string, energy: l.energy as string },
        },
      };
    },
  };
}

/* ------------------------------------------------------------------- generation */

export interface TodayCardOptions {
  readonly gateway: ModelGateway;
  readonly budget: GenerationBudget;
  readonly attribution: CostAttribution;
  /** Model calls for the card, repair included. Default 2, capped by budget.maxSteps. */
  readonly maxAttempts?: number;
  /**
   * The model that wrote a refused draft gets one rewrite, with that draft and the codes in the request, before the next
   * model in the chain (as the weekly review does). A sound page is then accepted from the second call. Off for Today.
   */
  readonly selfRepair?: boolean;
  readonly signal?: AbortSignal;
  /** Example wording a page may not copy. Default: the prompt's own examples; tests that reuse them pass none. */
  readonly examples?: readonly string[];
}

export interface TodayCardAttempt {
  readonly attempt: number;
  readonly outcome: "accepted" | "rejected_by_validator" | "invalid_output" | "gateway_error";
  /** Violation codes only, never text. On an accepted attempt: the codes deterministic repair fixed. */
  readonly codes: readonly CardViolationCode[];
}

export interface TodayCardResult {
  /** null when no valid card could be produced; the caller then returns the insight without one. */
  readonly card: TodayCardBody | StarterCardBody | null;
  readonly attempts: readonly TodayCardAttempt[];
  readonly usage: Usage;
  readonly modelId?: string;
  readonly provider?: string;
}

/** Outside quotation marks, "my brother" on a page about the reader is "your brother". */
const secondPerson = (text: string): string =>
  text.split(/(["\u201c][^"\u201c\u201d]*["\u201d])/).map((part, i) => (i % 2 === 1 ? part : part.replace(/\bmy\b/g, "your").replace(/\bMy\b/g, "Your"))).join("");

/**
 * "What matters is that you phone my brother": a goal pasted in with the person's own "my". Swapped on pages for another
 * date only; on the Today page the highlighted quote is left as written.
 */
function toSecondPerson<T extends Omit<TodayCardBody, "kind">>(card: T): T {
  const teaser = secondPerson(card.teaser);
  return {
    ...card, headline: secondPerson(card.headline), teaser, story: card.story.map(secondPerson), try: card.try.map(secondPerson), skip: card.skip.map(secondPerson),
    area_lines: { work: secondPerson(card.area_lines.work), people: secondPerson(card.area_lines.people), home: secondPerson(card.area_lines.home), energy: secondPerson(card.area_lines.energy) },
    highlight_phrase: teaser.includes(card.highlight_phrase) ? card.highlight_phrase : "",
  };
}

/**
 * Story sentences that only say again what the headline, teaser or an earlier page has said are removed, while the page
 * stays long enough to be a page (PA-11). No words are written.
 */
function thinEchoes<T extends Omit<TodayCardBody, "kind">>(card: T, own: readonly string[]): T {
  const drop = echoingSentences([card.headline, card.teaser, ...card.story], own);
  const story = card.story.map((page, i) => {
    const sentences = splitSentences(clean(page));
    const closing = i === 3 ? sentences.length - 1 : -1;
    const kept = keepSentences(sentences, (s, at) => at === closing || !drop[i + 2]?.has(s));
    const result = kept.join(" ");
    return kept.length < sentences.length && words(result) >= PAGE_SOFT_MIN ? result : page;
  });
  return { ...card, story };
}

/**
 * One call, safe deterministic repair, then one call to the next model in the chain on what is left (the same model when
 * there is no other). Never more than `maxAttempts` model calls, gateway fall-backs included (rule 18). A refused card is null here; the caller shows the
 * authored `fallbackTodayCard` instead. A blank plan yields no card and no call.
 * Thin material yields the fixed starter card, again without a call.
 */
export async function expressTodayCard(plan: InsightPlan, options: TodayCardOptions): Promise<TodayCardResult> {
  let usage: Usage = { inputTokens: 0, outputTokens: 0 };
  const attempts: TodayCardAttempt[] = [];
  if (plan.kind === "blank") return { card: null, attempts, usage };
  if (cardKind(plan) === "starter") return { card: starterCard(plan), attempts, usage };
  const maxAttempts = Math.max(1, Math.min(options.maxAttempts ?? 2, options.budget.maxSteps));
  let hint: string[] = [];
  let modelId: string | undefined;
  let provider: string | undefined;
  // A sound page that only has style faults, kept in case the rewrite is worse or does not come.
  let reserve: Omit<TodayCardBody, "kind"> | null = null;
  // A rejected page that repair made safe to show, used when the retry brings nothing better.
  let salvaged: Omit<TodayCardBody, "kind"> | null = null;
  // What the last draft was judged against; every page that is served is freshened against it.
  let judged: CardValidationContext = { outlook: false };
  const done = (written: Omit<TodayCardBody, "kind">): TodayCardResult => {
    const card = thinEchoes(written, judged.history?.texts ?? []);
    return { card: trimCard(plan.dayReference === undefined ? freshenCard(card, plan, judged) : toSecondPerson(freshenCard(card, plan, judged))), attempts, usage, ...(modelId ? { modelId } : {}), ...(provider ? { provider } : {}) };
  };
  const tried: string[] = [];
  let calls = 0;
  // Self-repair: the refused draft and its writer, for the one rewrite.
  let previous: { draft: string; writer: string } | null = null;
  let selfRepaired = false;
  for (let attempt = 1; calls < maxAttempts; attempt += 1) {
    const rewrite: { draft: string; writer: string } | null = previous;
    previous = null;
    const prompt = buildTodayCardPrompt(plan, hint);
    // Nothing of the user's own words to quote is fine for an outlook card, never for a card without a timing context.
    if (prompt.sources.size === 0 && plan.timing === undefined && plan.outlook === undefined) return { card: null, attempts, usage };
    let response: ModelResponse<TodayCardDraft>;
    try {
      response = await options.gateway.generate({
        system: rewrite === null ? prompt.system : `${prompt.system}\n- Your previous answer is in previous_answer. Keep what was right in it and change only what the codes above name.`,
        user: rewrite === null ? prompt.user : `${prompt.user}\n<previous_answer>${rewrite.draft.replace(/</g, "\\u003c")}</previous_answer>`,
        output: todayCardOutputSpec(new Set(prompt.sources.keys())),
        budget: options.budget, attribution: options.attribution, promptVersion: prompt.promptVersion,
        maxCalls: maxAttempts - calls, skipModels: rewrite === null ? [...tried] : tried.filter((id) => id !== rewrite.writer),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      });
    } catch (error) {
      const code = error instanceof GatewayError ? error.code : "unexpected";
      attempts.push({ attempt, outcome: code === "invalid_output" ? "invalid_output" : "gateway_error", codes: [] });
      const failed = error instanceof GatewayError ? error.tried ?? [] : [];
      tried.push(...failed);
      calls += Math.max(1, failed.length);
      if (code === "invalid_output") {
        hint = ["invalid_output (the reply was not one complete JSON object)"];
        continue;
      }
      break;
    }
    modelId = response.modelId;
    const used = response.tried ?? [response.modelId];
    tried.push(...used);
    calls += used.length;
    provider = response.provider;
    usage = {
      inputTokens: usage.inputTokens + response.usage.inputTokens,
      outputTokens: usage.outputTokens + response.usage.outputTokens,
      ...(usage.costMicros === undefined && response.usage.costMicros === undefined ? {} : { costMicros: (usage.costMicros ?? 0) + (response.usage.costMicros ?? 0) }),
    };
    // House style first (British spelling, no contractions), so lengths are fitted and checked on the text that is shown.
    let draft = prepareTodayDraft(response.output, prompt.sources);
    const context: CardValidationContext = { ...cardValidationContext(plan, prompt.sources), examples: options.examples ?? CARD_EXAMPLE_TEXTS };
    judged = context;
    const last = calls >= maxAttempts;
    const violations = validateTodayCard(draft, prompt.sources, context);
    let style = styleViolations(draft, context);
    let left = violations;
    if (violations.length > 0 || style.length > 0) {
      // Deterministic repair first: it saves a model call when what is wrong can be fixed safely (KI-057).
      // As a final answer, a card whose only fault is echoing a recent day is kept: the authored fallback would repeat
      // more, with its own "before" headlines and sentences seen every few days (KI-109).
      const written = draft;
      const repair = (final: boolean): TodayCardDraft | null => {
        const repaired = repairTodayDraft(written, plan, context, final, prompt.sources);
        const dropped = repaired.highlight_phrase === "" && written.highlight_phrase !== "";
        const after = validateTodayCard(repaired, prompt.sources, dropped ? { ...context, highlightDropped: true } : context);
        return after.length === 0 || (final && after.every((v) => REPEAT_CODES.has(v.code))) ? repaired : null;
      };
      const repaired = repair(last);
      if (repaired !== null) {
        draft = repaired;
        left = [];
        style = styleViolations(draft, context);
      } else if (!last) {
        const safe = repair(true);
        if (safe !== null) {
          const { highlight_source: _unused, ...rest } = safe;
          salvaged = rest;
        }
      }
    }
    const { highlight_source: _source, ...body } = draft;
    const enough = last || (options.selfRepair === true && calls >= 2);
    if (left.length === 0 && (style.length === 0 || enough)) {
      attempts.push({ attempt, outcome: "accepted", codes: [...new Set([...violations, ...style].map((v) => v.code))] });
      return done(body);
    }
    if (left.length === 0) reserve = body;
    const faults = [...left, ...style];
    attempts.push({ attempt, outcome: "rejected_by_validator", codes: [...new Set((violations.length > 0 ? [...violations, ...style] : style).map((v) => v.code))] });
    // Name the field as well, so the repair knows which page or item to fix.
    hint = [...new Set(faults.map((v) => (v.detail === undefined ? `${v.code} (${v.field})` : `${v.code} (${v.field}: ${v.detail})`)))];
    if (options.selfRepair === true && !selfRepaired) {
      previous = { draft: JSON.stringify(response.output), writer: response.modelId };
      selfRepaired = true;
    }
    if (options.budget.maxCostMicros !== undefined && (usage.costMicros ?? 0) >= options.budget.maxCostMicros) break;
  }
  const kept = reserve ?? salvaged;
  if (kept !== null) return done(kept);
  return { card: null, attempts, usage, ...(modelId ? { modelId } : {}), ...(provider ? { provider } : {}) };
}

/** Echoes of recent days: refused while a retry can still fix them, kept on the last attempt (KI-109). */
const REPEAT_CODES: ReadonlySet<CardViolationCode> = new Set(["headline_repeat", "opening_repeat", "try_repeat", "skip_repeat"]);

/**
 * "In the background" is the prompt's own word for a second, slower cycle, and the model keeps echoing it on page 4. It is
 * said plainly instead of costing the whole card (KI-109): "running underneath", "a slower theme".
 */
const BACKGROUND_WORDS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bbackground (theme|cycle|influence)(s?)\b/gi, "slower $1$2"],
  [/\bin the background\b/gi, "underneath"],
];
export function plainBackgroundWords<T>(value: T): T {
  if (typeof value === "string") {
    return BACKGROUND_WORDS.reduce<string>((s, [re, to]) => s.replace(re, (m, ...g: unknown[]) => {
      const out = to.replace(/\$(\d)/g, (_d, n: string) => String(g[Number(n) - 1] ?? ""));
      return /^[A-Z]/.test(m) ? out.charAt(0).toUpperCase() + out.slice(1) : out;
    }), value) as T;
  }
  if (Array.isArray(value)) return value.map((v) => plainBackgroundWords(v)) as T;
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, plainBackgroundWords(v)])) as T;
  }
  return value;
}

/** Collapses whitespace the same way the validator did, so the stored text is what was checked. */
function trimCard(b: Omit<TodayCardBody, "kind">): TodayCardBody {
  return {
    kind: "full", area: b.area, headline: clean(b.headline), teaser: clean(b.teaser), highlight_phrase: clean(b.highlight_phrase),
    story: b.story.map(clean), try: b.try.map(clean), skip: b.skip.map(clean),
    area_lines: { work: clean(b.area_lines.work), people: clean(b.area_lines.people), home: clean(b.area_lines.home), energy: clean(b.area_lines.energy) },
  };
}
