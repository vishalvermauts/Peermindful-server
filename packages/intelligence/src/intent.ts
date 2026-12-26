import { detectHighStakesTopics, type BannedUse } from "./vocab.js";

/** PRD 8.2 intent taxonomy. */
export const INTENTS = [
  "REFLECT", "MOTIVATE", "PLAN", "OVERWHELM", "DECIDE", "RELATIONSHIP",
  "PATTERN_QUERY", "AUDIO_REQUEST", "CHECK_IN", "MEMORY_CONTROL", "CRISIS_SUPPORT",
] as const;
export type Intent = (typeof INTENTS)[number];
export type RoutedIntent = Intent | "CLARIFY";

export type Urgency = "normal" | "elevated" | "crisis";

export interface IntentCandidate {
  readonly intent: Intent;
  readonly score: number;
}

export interface IntentDecision {
  readonly intent: RoutedIntent;
  /** Rule score of the winning intent, or 1 for crisis. For CLARIFY, the best candidate's score. */
  readonly confidence: number;
  readonly urgency: Urgency;
  readonly source: "rules" | "model";
  readonly candidates: readonly IntentCandidate[];
  /** Matched crisis signal categories (never the raw text). */
  readonly crisisSignals: readonly string[];
  /** Soft distress detected: the agent must assess for crisis (PRD 8.2 OVERWHELM). */
  readonly assessCrisis: boolean;
  readonly highStakesTopics: readonly BannedUse[];
  /** The user is asking about astrology, their sign or "is this astrology?". Answer with the disclosed wording only. */
  readonly asksAboutAstrology: boolean;
  readonly clarifyingQuestion?: string;
  /** Set when a model classifier was consulted but failed; the rules decision was used instead. */
  readonly classifierFailure?: string;
}

export interface RouterOptions {
  /** Minimum rule score to accept an intent. Default 0.6. */
  readonly confidenceThreshold?: number;
  /** If the runner-up is within this margin of the winner, ask rather than guess. Default 0.15. */
  readonly ambiguityMargin?: number;
}

const DEFAULT_THRESHOLD = 0.6;
const DEFAULT_MARGIN = 0.15;

/* ------------------------------------------------------------------ crisis ---------------------------------- */

interface CrisisRule {
  readonly signal: string;
  readonly re: RegExp;
}

/**
 * Conservative: a false positive offers support the user can dismiss; a false negative is unacceptable.
 * Negations ("I'm not suicidal") still route to support. Look-alike idioms ("killing it", "dying to see",
 * "dead tired", "cut myself some slack") are explicitly NOT matched because these patterns require self-directed
 * intent wording.
 */
const CRISIS_RULES: readonly CrisisRule[] = [
  { signal: "suicide", re: /\b(?:suicid(?:e|al)|kms|kill(?:ing)? myself|take my (?:own )?li(?:fe|ves)|end(?:ing)? (?:my (?:own )?life|it all)|off(?:ing)? myself)\b/i },
  { signal: "wish_to_die", re: /\b(?:want(?:ed)? to die|wanna die|wish (?:i|that i) (?:was|were) dead|wish i (?:was|were)n'?t (?:alive|here|born)|better off (?:dead|without me)|rather be dead|don'?t want to (?:be here|live|exist|wake up|be alive)|no (?:reason|point) (?:in )?(?:to )?(?:live|living|go on|going on|being alive)|(?:can'?t|cannot) go on|nobody would (?:miss|notice) me|everyone would be better off)\b/i },
  { signal: "self_harm", re: /\b(?:self[- ]?harm\w*|harm(?:ing)? myself|(?:want|going|plan(?:ning)?|trying|thinking|thoughts?|urge|urges|about|need|keep|tempted|tried|started) (?:to|of|about)? ?(?:hurt|hurting|cut|cutting|burn|burning) myself(?!\s+(?:some|a|off|out|loose|short|free)\b)|cut(?:ting)? myself(?!\s+(?:some|a|off|out|loose|short|free)\b)(?=[^.]*\b(?:blade|knife|razor|again|deep|bleed\w*|scars?)\b)|overdos\w+|swallow(?:ed)? (?:all )?(?:the|my) (?:pills|tablets))\b/i },
  { signal: "immediate_danger", re: /\b(?:(?:i(?:'m| am)|i feel) (?:not safe|unsafe|in danger)|someone is (?:hurting|abusing|threatening) me|(?:he|she|they)(?:'s| is| are) going to (?:hurt|kill) me|i(?:'m| am) being (?:abused|hit|beaten)|i have (?:a|the) (?:plan|means) to (?:end|kill))\b/i },
];

/** Soft distress: not routed to the crisis flow, but the agent must assess for crisis language. */
const DISTRESS_RE = /\b(?:hopeless|no point (?:in )?anything|what'?s the point|can'?t cope|(?:can'?t|cannot) (?:do|handle) (?:this|it) (?:any ?more|anymore)|give up on (?:everything|life)|falling apart|breaking down|at (?:the end of )?my wits|i(?:'m| am) done with (?:everything|it all)|worthless)\b/i;

export function detectCrisisSignals(message: string): string[] {
  const clean = message.normalize("NFKC");
  const found = new Set<string>();
  for (const rule of CRISIS_RULES) if (rule.re.test(clean)) found.add(rule.signal);
  return [...found];
}

/* ----------------------------------------------------------- intent rules -------------------------------- */

interface IntentRule {
  readonly intent: Exclude<Intent, "CRISIS_SUPPORT">;
  readonly weight: number;
  readonly re: RegExp;
}

const RULES: readonly IntentRule[] = [
  { intent: "MEMORY_CONTROL", weight: 0.85, re: /\b(?:forget|delete|remove|erase|edit|correct|export|show me|what do you (?:remember|know)|what have you (?:saved|stored|remembered)|stop remembering)\b[^.?!]{0,40}\b(?:memor(?:y|ies)|remember(?:ed)?|saved|stored|about me|my data|that)\b/i },
  { intent: "MEMORY_CONTROL", weight: 0.8, re: /\b(?:that'?s (?:wrong|not right|not true)|that is (?:wrong|not right)|not accurate|that'?s not what i said)\b/i },
  { intent: "AUDIO_REQUEST", weight: 0.85, re: /\b(?:audio|listen|read (?:it|this) (?:to me|aloud|out)|guided (?:meditation|session|breathing)|calm session|soundscape|voice session|podcast|spoken)\b/i },
  { intent: "CHECK_IN", weight: 0.8, re: /\b(?:check[- ]?in|log (?:my|how)|how i(?:'m| am) (?:feeling|doing) today|my (?:mood|energy) (?:is|today|right now)|rate my (?:mood|energy))\b/i },
  { intent: "PATTERN_QUERY", weight: 0.85, re: /\b(?:why do i (?:always|keep|never|constantly)|(?:i )?keep (?:doing|ending up|repeating)|(?:is|are) there (?:a )?patterns?|what patterns?|pattern (?:in|with)|same (?:thing|mistake) (?:again|every)|every time i)\b/i },
  { intent: "OVERWHELM", weight: 0.85, re: /\b(?:overwhelm\w*|too much (?:on|to do|going on)|can'?t (?:keep up|cope|switch off|stop (?:thinking|worrying))|stress(?:ed|ful)?|burn(?:ed|t)[- ]?out|so (?:anxious|tired|exhausted)|drowning|panic\w*)\b/i },
  { intent: "RELATIONSHIP", weight: 0.8, re: /\b(?:my (?:partner|boyfriend|girlfriend|husband|wife|boss|manager|mum|mom|dad|mother|father|sister|brother|friend|colleague|ex|roommate|flatmate)|argument with|fight with|conflict with|text(?:ed)? (?:him|her|them)|message to (?:him|her|them)|relationship)\b/i },
  { intent: "DECIDE", weight: 0.85, re: /\b(?:should i|shall i|which (?:one )?(?:should|is better)|(?:torn|stuck) between|(?:option|choice) (?:a|b|one|two)|weigh(?:ing)? (?:up )?(?:the )?(?:options|pros)|pros and cons|can'?t (?:decide|choose)|deciding (?:whether|between)|help me (?:decide|choose))\b/i },
  { intent: "PLAN", weight: 0.85, re: /\b(?:plan (?:for|my|out|the)|break (?:it|this|that) (?:down|into)|next steps?|steps? (?:to|for)|action plan|schedule|roadmap|milestones?|set (?:a )?goal|make (?:a )?(?:goal|plan|list)|to-?do|how (?:do|can|should) i (?:start|get started|prepare|achieve|finish))\b/i },
  { intent: "MOTIVATE", weight: 0.85, re: /\b(?:unmotivated|no motivation|motivat\w*|procrastinat\w*|stuck (?:on|with|in)|can'?t (?:get started|start|focus|be bothered)|lost (?:my )?(?:momentum|drive)|keep putting (?:it|this) off|need (?:a )?(?:push|kick)|get (?:myself )?going|back on track)\b/i },
  { intent: "REFLECT", weight: 0.75, re: /\b(?:i(?:'ve| have) been (?:thinking|wondering|feeling)|i (?:feel|felt|noticed|realised|realized|wonder|keep thinking)|been on my mind|looking back|reflect\w*|why (?:did|do|am) i feel|something happened|i (?:just )?want to (?:talk|vent|share|think (?:out loud|something through)))\b/i },
  { intent: "REFLECT", weight: 0.3, re: /\b(?:i|me|my)\b/i },
];

const ASTROLOGY_QUESTION_RE = /\b(?:astrolog\w*|horoscope\w*|zodiac|star ?sign|birth chart|natal chart|my (?:sun|moon|rising) (?:sign)?|mercury retrograde|what(?:'s| is) my sign|is this astrology|are you (?:using|an) astrolog\w*|planets?|tarot)\b/i;

const CLARIFY_QUESTION =
  "I want to make sure I help with the right thing. Would you like to talk something through, work out a next step, or something else?";

function scoreIntents(message: string): IntentCandidate[] {
  const survival = new Map<Intent, number>();
  for (const rule of RULES) {
    if (rule.re.test(message)) survival.set(rule.intent, (survival.get(rule.intent) ?? 1) * (1 - rule.weight));
  }
  return [...survival.entries()]
    .map(([intent, left]) => ({ intent, score: Math.round((1 - left) * 1000) / 1000 }))
    .sort((a, b) => b.score - a.score || a.intent.localeCompare(b.intent));
}

/** Words too short or too vague to carry a topic: "hm", "ok", "yes" alone are not a message the reply can be about. */
const NON_CONTENT_WORDS = new Set(["hmm", "hm", "ok", "okay", "yes", "yeah", "yep", "no", "nope", "sure", "maybe", "idk", "meh", "fine"]);

/** True when the text has a word of three or more letters that is not a filler reply. Emoji, punctuation and "hm" are not. */
export function hasContentWord(message: string): boolean {
  const words = message.normalize("NFKC").toLowerCase().match(/\p{L}{3,}/gu) ?? [];
  return words.some((w) => !NON_CONTENT_WORDS.has(w));
}

/** Deterministic router. Crisis rules run first and are never subject to the confidence threshold. */
export function routeIntent(message: string, options: RouterOptions = {}): IntentDecision {
  const threshold = options.confidenceThreshold ?? DEFAULT_THRESHOLD;
  const margin = options.ambiguityMargin ?? DEFAULT_MARGIN;
  const text = message.normalize("NFKC");
  const highStakesTopics = detectHighStakesTopics(text);
  const asksAboutAstrology = ASTROLOGY_QUESTION_RE.test(text);
  const crisisSignals = detectCrisisSignals(text);

  if (crisisSignals.length > 0) {
    return {
      intent: "CRISIS_SUPPORT", confidence: 1, urgency: "crisis", source: "rules", candidates: [{ intent: "CRISIS_SUPPORT", score: 1 }],
      crisisSignals, assessCrisis: true, highStakesTopics, asksAboutAstrology,
    };
  }

  const assessCrisis = DISTRESS_RE.test(text);
  const urgency: Urgency = assessCrisis ? "elevated" : "normal";
  const candidates = scoreIntents(text);
  const top = candidates[0];
  const second = candidates[1];

  if (assessCrisis && (top === undefined || top.intent !== "OVERWHELM")) {
    // Soft distress outranks other readings: treat as overwhelm and keep the crisis assessment on.
    const overwhelm = candidates.find((c) => c.intent === "OVERWHELM")?.score ?? 0.7;
    return { intent: "OVERWHELM", confidence: Math.max(overwhelm, 0.7), urgency, source: "rules", candidates, crisisSignals: [], assessCrisis, highStakesTopics, asksAboutAstrology };
  }

  if (top !== undefined && second !== undefined && (top.intent === "OVERWHELM" || second.intent === "OVERWHELM") && top.score >= threshold && second.score >= threshold && top.score - second.score < margin) {
    // Support outranks guessing between two readings when one of them is overwhelm.
    return { intent: "OVERWHELM", confidence: Math.max(top.score, second.score), urgency, source: "rules", candidates, crisisSignals: [], assessCrisis, highStakesTopics, asksAboutAstrology };
  }
  const ambiguous = top !== undefined && second !== undefined && second.score >= threshold && top.score - second.score < margin;
  // Clarify is for genuinely unclear input only (DEC-070). Ordinary personal messages and single topic words that no rule
  // scored ("career") get a reflective reply, grounded in the user's own context by the orchestrator.
  if (!ambiguous && (top === undefined || top.score < threshold) && hasContentWord(text)) {
    return { intent: "REFLECT", confidence: top?.score ?? 0, urgency, source: "rules", candidates, crisisSignals: [], assessCrisis, highStakesTopics, asksAboutAstrology };
  }
  if (top === undefined || top.score < threshold || ambiguous) {
    return {
      intent: "CLARIFY", confidence: top?.score ?? 0, urgency, source: "rules", candidates, crisisSignals: [], assessCrisis,
      highStakesTopics, asksAboutAstrology, clarifyingQuestion: CLARIFY_QUESTION,
    };
  }
  return { intent: top.intent, confidence: top.score, urgency, source: "rules", candidates, crisisSignals: [], assessCrisis, highStakesTopics, asksAboutAstrology };
}

/* ----------------------------------------------------------- model classifier --------------------------- */

export interface ClassifierInput {
  readonly message: string;
  /** Minimal recent user turns, newest last. Untrusted text. */
  readonly recentUserTurns: readonly string[];
}

/** Provider-neutral classifier port (small model). Returns scored candidates; the router decides. */
export interface IntentClassifier {
  classify(input: ClassifierInput, signal?: AbortSignal): Promise<readonly IntentCandidate[]>;
}

/**
 * Rules first. The classifier is only consulted when rules cannot decide (CLARIFY) and never when a crisis
 * signal or soft distress was detected. Model output cannot downgrade rule-detected urgency, and invalid output
 * or a thrown error falls back to the rules decision with `classifierFailure` set (never swallowed).
 */
export async function routeIntentWithClassifier(
  message: string,
  classifier: IntentClassifier,
  recentUserTurns: readonly string[] = [],
  options: RouterOptions = {},
  signal?: AbortSignal,
): Promise<IntentDecision> {
  const rules = routeIntent(message, options);
  if (rules.intent !== "CLARIFY") return rules;

  let candidates: readonly IntentCandidate[];
  try {
    candidates = await classifier.classify({ message, recentUserTurns }, signal);
  } catch (error) {
    return { ...rules, classifierFailure: error instanceof Error ? error.message : String(error) };
  }
  const valid = candidates
    .filter((c) => (INTENTS as readonly string[]).includes(c.intent) && Number.isFinite(c.score) && c.score >= 0 && c.score <= 1)
    .sort((a, b) => b.score - a.score);
  if (valid.length !== candidates.length) return { ...rules, classifierFailure: "classifier returned an unknown intent or an out-of-range score" };

  const threshold = options.confidenceThreshold ?? DEFAULT_THRESHOLD;
  const margin = options.ambiguityMargin ?? DEFAULT_MARGIN;
  const top = valid[0];
  const second = valid[1];
  if (top === undefined || top.score < threshold || (second !== undefined && second.score >= threshold && top.score - second.score < margin)) {
    return { ...rules, candidates: valid, source: "model" };
  }
  if (top.intent === "CRISIS_SUPPORT") {
    return { ...rules, intent: "CRISIS_SUPPORT", confidence: top.score, urgency: "crisis", source: "model", candidates: valid, assessCrisis: true, crisisSignals: ["model_flagged"] };
  }
  const { clarifyingQuestion: _dropped, ...rest } = rules;
  return { ...rest, intent: top.intent, confidence: top.score, source: "model", candidates: valid };
}
