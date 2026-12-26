/**
 * Content quality checks for the Today card (A65): generic advice, instructions where an observation belongs, a day that
 * contradicts its own type, and wording repeated from recent pages. Deterministic and model-free.
 */
import type { TimingPeriodLabel } from "./timing-period.js";
import { normaliseForScan, splitSentences } from "./validator.js";

const lower = (text: string): string => normaliseForScan(text).replace(/\u2019/g, "'").toLowerCase().replace(/\s+/g, " ").trim();
const wordsOf = (text: string): string[] => lower(text).replace(/[^a-z' ]+/g, " ").split(" ").filter(Boolean);

/* ------------------------------------------------------- generic advice */

/** Advice that would fit anybody, so says nothing about this person. Refused in every field, authored text included. */
const GENERIC_ADVICE_RES: readonly RegExp[] = [
  /\bdrink(?:ing)? (?:some |more |enough )?water\b/,
  /\bstay(?:ing)? hydrated\b/,
  /\b(?:take|taking) (?:a |one |a few )?(?:deep |slow )?breaths?\b/,
  /\bbreathe (?:deeply|slowly|before)\b|\bdeep breathing\b/,
  /\bbe(?:ing)? (?:kind|gentle|patient) (?:to|with) yourself\b/,
  /\bgo(?:ing)? easy on yourself\b/,
  /\blisten(?:ing)? more than you (?:speak|talk)\b/,
  /\blisten(?:ing)? a (?:little )?longer\b/,
  /\bconversations? breathe\b/,
  /\blimit (?:today|yourself|the day) to (?:one|two|three|a few) \w+/,
  /\b(?:one )?(?:small )?step at a time\b|\bone thing at a time\b/,
  /\btrust (?:the|your) (?:process|journey)\b/,
  /\bself[- ]care\b/,
  /\blisten to your body\b/,
  /\b(?:stay|think) positive\b/,
  // "Be present and accountable" is about showing up, not the stock advice.
  /\bbe (?:more )?present\b(?! and (?!in\b)\w)/,
  /\bget (?:some )?fresh air\b/,
  /\btake (?:short|regular) breaks\b/,
  /\bmake time for (?:yourself|what matters)\b/,
  /\broom to take it slowly\b/,
  /\beverything happens for a reason\b/,
];

export function isGenericAdvice(text: string): boolean {
  const t = lower(text);
  return GENERIC_ADVICE_RES.some((re) => re.test(t));
}

/**
 * Routine wellness (meals, walks, bedtime, water, stretching). It fits anybody, so it is generic unless the person's own
 * goal, note or check-in is about that topic. Each pair is [the suggestion, what makes it theirs].
 */
const ROUTINE_ADVICE: ReadonlyArray<readonly [RegExp, RegExp]> = [
  [/\b(?:regular|set|proper|simple|slow|cook|cooking|eat|eating|skip|skipping|have|plan|prepare|favourite)\b[^.!?,;]{0,20}\b(?:meals?|breakfast|lunch|dinner|supper)\b|\bmeal ?times?\b|\bmeal at\b|\beat(?:ing)? (?:before|something|well|regularly)\b|\bcook(?:ing)? something\b|\bworking through lunch\b/,
    /\b(?:meals?|eat\w*|food|cook\w*|breakfast|lunch|dinner|supper|diet|nutrition|recipes?)\b/],
  [/\b(?:go for|going for|take|taking|time for|room for|try|a short|a brief|a quick|a slow|a gentle|suggest(?:ing)?)\b[^.!?,;]{0,16}\bwalks?\b|\bwalk(?:ing)? (?:outside|without|somewhere|after|before|around)\b|\bpostponing movement\b|\bmove your body\b/,
    /\b(?:walk\w*|steps|run\w*|exercis\w*|movement|fitness|gym|hik\w*|active)\b/],
  [/\b(?:bed ?time|go(?:ing)? to bed|to bed (?:early|on time)|early (?:night|bed)|earlier night|stay(?:ing)? up late|sleep (?:early|earlier|on time)|lights out)\b/,
    /\b(?:sleep\w*|bed\w*|insomnia|tired\w*|nights?)\b/],
  [/\bglass of water\b|\b(?:drink|sip)\w*\b[^.!?,;]{0,16}\bwater\b/, /\b(?:water|hydrat\w*|drink\w*)\b/],
  [/\bstretching (?:break|exercises|before|after|your (?:legs|back|body|arms|neck|shoulders))\b|\b(?:some|gentle|morning|quick) stretching\b|\bstretch (?:your (?:legs|back|body|arms|neck|shoulders)|for (?:a few|five|ten|\d+) minutes)\b|\b(?:gentle|quick|short|morning|some) stretches\b|\bstretch of time to move\b/,
    /\b(?:stretch\w*|yoga|mobility|posture|exercis\w*|flexib\w*)\b/],
];

/** `own` are the person's goal, notes and check-ins. */
export function isRoutineAdvice(text: string, own: readonly string[] = []): boolean {
  const t = lower(text);
  const theirs = own.map(lower);
  return ROUTINE_ADVICE.some(([suggests, about]) => suggests.test(t) && !theirs.some((o) => about.test(o)));
}

/* ------------------------------------------------------- insight over instruction */

const IMPERATIVE_VERBS = new Set(("accept add allow ask avoid be begin book build call celebrate check choose clear close create decide do drop ease " +
  "find finish focus gather get give go have hold honour invite keep leave let limit listen look make match meet move name note notice offer " +
  "open pause pick plan prepare protect put reach rest review save say see send set share skip slow sort speak spend start step stop take " +
  "tell text thank tidy treat trust try turn use wait watch worth write").split(" "));

/** The sentence opens by telling the person what to do. */
export function isInstruction(sentence: string): boolean {
  const w = wordsOf(sentence.replace(/^\s*(?:today|tonight|now)\s*,/i, ""));
  return w.length > 0 && IMPERATIVE_VERBS.has(w[0] === "do" && w[1] === "not" ? "do" : (w[0] as string));
}

export function addressesReader(text: string): boolean {
  return /\byou(?:r|rs|rself)?\b/.test(lower(text));
}

export function countInstructions(texts: readonly string[]): number {
  return texts.flatMap((t) => splitSentences(t)).filter((s) => isInstruction(s)).length;
}

/** A contraction left after the house style has expanded the unambiguous ones. */
export function hasContraction(text: string): boolean {
  return /\b[a-z]+(?:n't|'(?:re|ve|ll|d|m))\b/.test(lower(text));
}

/* ------------------------------------------------------- the day's type */

/**
 * Advice that leans against what the day is for. Read clause by clause; a clause that negates it ("rather than launching")
 * agrees with the day. "The rest of the list" is not rest.
 */
const AGAINST: Readonly<Record<TimingPeriodLabel, RegExp | null>> = {
  Building: /\b(?:(?:take|get|need|some|proper|quiet|real) rest|resting|rest (?:up|today|instead)|slow(?:ing)? down|slow(?:er)? (?:the )?pace|slow day|do(?:ing)? nothing|stay(?:ing)? still|lie low)\b/,
  Pausing: /\b(?:launch\w*|pitch(?:ing)?|submit\w*|sign(?:ing)? up|say(?:ing)? yes|start(?:ing)? something new|push(?:ing)? (?:on|ahead|forward|harder)|tak(?:e|ing) on more)\b/,
  Preparing: /\b(?:launch(?:ing)? (?:it|the|your|today)|submit\w*|sign(?:ing)? up|say(?:ing)? yes|commit(?:ting)? to something new)\b/,
  Clearing: /\b(?:start(?:ing)? something new|start(?:ing)? a new|launch\w*|tak(?:e|ing) on more|sign(?:ing)? up|say(?:ing)? yes)\b/,
  Steady: null,
};
const DENIED_RE = /\b(?:no|not|never|without|rather than|instead of|avoid|skip|before you|resist|than)\b/;
/** A clause that describes how the person is, rather than telling them what to do ("you tend to say yes too fast"). */
const DESCRIBES_RE = /\b(?:tend(?:s)? to|urge to|pull to|habit of|instinct to|temptation to|part of you)\b/;

export function contradictsDay(text: string, focus: TimingPeriodLabel | null): boolean {
  const re = focus === null ? null : AGAINST[focus];
  if (re === null) return false;
  return lower(text).split(/[.!?;,:]+/).some((clause) => re.test(clause) && !DENIED_RE.test(clause) && !DESCRIBES_RE.test(clause));
}

/* ------------------------------------------------------- repetition across days */

/** A run of this many words in common with a recent page reads as the same line. */
const REPEAT_RUN = 5;
/** A sentence sharing this part of its three-word runs with recent pages is the same sentence lightly reworded. */
const REPEAT_SHARE = 0.6;
const SHARE_MIN_WORDS = 7;

const runs = (w: readonly string[], n: number): string[] => (w.length < n ? [] : Array.from({ length: w.length - n + 1 }, (_, i) => w.slice(i, i + n).join(" ")));

export interface PhraseMemory {
  readonly long: ReadonlySet<string>;
  readonly short: ReadonlySet<string>;
}

/** The word runs of recent pages. `own` are the person's words, which a page may quote every day. */
export function phraseMemory(texts: readonly string[], own: readonly string[] = []): PhraseMemory {
  const sentences = texts.flatMap((t) => splitSentences(t)).map(wordsOf);
  const mine = own.map((t) => ` ${wordsOf(t).join(" ")} `);
  const notMine = (run: string): boolean => !mine.some((t) => t.includes(` ${run} `));
  return {
    long: new Set(sentences.flatMap((w) => runs(w, REPEAT_RUN)).filter(notMine)),
    short: new Set(sentences.flatMap((w) => runs(w, 3)).filter(notMine)),
  };
}

export function repeatsRecent(text: string, memory: PhraseMemory): boolean {
  return splitSentences(text).some((sentence) => {
    const w = wordsOf(sentence);
    if (runs(w, REPEAT_RUN).some((r) => memory.long.has(r))) return true;
    const short = runs(w, 3);
    return w.length >= SHARE_MIN_WORDS && short.filter((r) => memory.short.has(r)).length / short.length >= REPEAT_SHARE;
  });
}

/* ------------------------------------------------------- repetition within one page (PA-11) */

/** A run of this many words is a phrase; it may stand in this many of the card's parts and no more. */
const ECHO_RUN = 4;
const ECHO_PARTS = 2;
const ECHO_STOP = new Set(("a an the of to and or for in on at is are be been with that this it its you your may might could can will " +
  "as so but if when what which who how not do does from by one some more than then there here has have had was were").split(" "));
/** Stock frames, each of which reads as a template the second time. */
const STOCK_FRAMES: ReadonlyArray<readonly [string, RegExp]> = [
  ["you may find that", /\byou (?:may|might) (?:also )?find (?:that|yourself)\b/],
  ["this can be", /\bthis (?:can|may) (?:be (?:a )?(?:helpful|useful|good|great)|help)\b/],
  ["someone who", /\b(?:be|being) someone who\b/],
  ["however", /^however\b/],
];

interface Echo { readonly phrase: string; readonly part: number; readonly sentence: string }

/** Every use of a phrase or frame beyond its allowance, in reading order. `own` are the person's words, free to repeat. */
function echoes(parts: readonly string[], own: readonly string[]): Echo[] {
  const mine = own.map((t) => ` ${wordsOf(t).join(" ")} `);
  const partsOf = new Map<string, Set<number>>();
  const frameUses = new Map<string, number>();
  const out: Echo[] = [];
  parts.forEach((text, part) => {
    for (const sentence of splitSentences(text)) {
      for (const [frame, re] of STOCK_FRAMES) {
        if (!re.test(lower(sentence))) continue;
        const uses = (frameUses.get(frame) ?? 0) + 1;
        frameUses.set(frame, uses);
        if (uses > 1) out.push({ phrase: frame, part, sentence });
      }
      for (const run of runs(wordsOf(sentence), ECHO_RUN)) {
        // Two words that carry meaning, so "of the day and" is not a phrase.
        if (run.split(" ").filter((w) => !ECHO_STOP.has(w)).length < 2 || mine.some((t) => t.includes(` ${run} `))) continue;
        const seen = partsOf.get(run) ?? new Set<number>();
        seen.add(part);
        partsOf.set(run, seen);
        if (seen.size > ECHO_PARTS) out.push({ phrase: run, part, sentence });
      }
    }
  });
  return out;
}

/** The first overused phrase across the parts of a card (headline, teaser, pages), or null. */
export function echoOveruse(parts: readonly string[], own: readonly string[] = []): string | null {
  return echoes(parts, own)[0]?.phrase ?? null;
}

/** For each part, the sentences that only add another use of an overused phrase or frame. */
export function echoingSentences(parts: readonly string[], own: readonly string[] = []): ReadonlyArray<ReadonlySet<string>> {
  const found = echoes(parts, own);
  return parts.map((_p, i) => new Set(found.filter((e) => e.part === i).map((e) => e.sentence)));
}

/* ------------------------------------------------------- sentences that lean on a removed one */

const LEADS_BACK_RE = /^(?:that|this|those|these|it|which|so|and|but|also|then)\b/i;
/** Openers that name their own subject: "This week", "It could be a day to ...". */
const STANDS_ALONE_RE = /^(?:this|that) (?:week|weekend|month|morning|afternoon|evening|stretch|season|day)\b|^it (?:is|may be|could be|might be|can be) (?:a |an )?(?:good |quiet )?(?:day|time|common|fine|enough|worth|easy|hard|tempting|possible|normal)\b|^it helps\b/i;
const TRAILS_BACK_RE = /\b(?:of|to|with|from|after|before|like|than|about) (?:that|this|those|these|it)[.!?]["\u201d]?$/i;

/** The sentence only makes sense after the one before it. */
export function leansBack(sentence: string): boolean {
  const s = sentence.trim();
  return (LEADS_BACK_RE.test(s) && !STANDS_ALONE_RE.test(s)) || TRAILS_BACK_RE.test(s);
}

/**
 * Keeps the sentences `keep` allows, and also drops any that now open or end on an unresolved "that", "this" or "it"
 * because the sentence before it went.
 */
export function keepSentences(sentences: readonly string[], keep: (sentence: string, index: number) => boolean): string[] {
  let removed = false;
  return sentences.filter((s, i) => {
    const kept = keep(s, i) && !(removed && leansBack(s));
    removed = !kept;
    return kept;
  });
}
