import type { EvidenceRef } from "./evidence.js";
import { houseStyle } from "./house-style.js";
import { stripEvidenceKeys } from "./evidence-keys.js";
import { hasContraction, leansBack } from "./insight-quality.js";
import type { RetrievedMemory } from "./orchestrator.js";
import { sanitiseUserText } from "./timing.js";
import type { ContinuityFact, Goal, MemoryItem, UserPriority } from "./types.js";
import { countWords, inventedTimeline, isTimingSentence, scanVocabulary, splitSentences, strangeImagery, validateReply, type ReplySentence } from "./validator.js";

/**
 * What makes a Companion reply the member's own (golden persona eval 2026-12, gap 2): a small factual member context, a voice
 * check, and a deterministic fallback built from the same context. Pure: the API decides consent and loads the rows.
 */

export type FitVerdict = "yes" | "partly" | "no";

export interface MemberContextInput {
  /** Consent `memory_personalisation`. Without it kept memories, check-ins and the fit answer are dropped. */
  readonly memoryAllowed: boolean;
  /** The nature themes as shown to the member (title and body), with their answer. "not_me" is dropped. */
  readonly traits: readonly { readonly id: string; readonly title: string; readonly body: string; readonly verdict?: "fits" | "not_me" | null }[];
  readonly goals: readonly Goal[];
  readonly priorities: readonly UserPriority[];
  /** Memories already retrieved for this message; they come first. */
  readonly relevantMemories: readonly RetrievedMemory[];
  readonly memories: readonly MemoryItem[];
  /** Today's and yesterday's check-ins (the continuity facts that carry a record). */
  readonly continuity: readonly ContinuityFact[];
  readonly fit?: { readonly insightId: string; readonly day: string; readonly verdict: FitVerdict };
}

export interface MemberContext {
  readonly traits: readonly { readonly title: string; readonly line: string; readonly confirmed: boolean; readonly evidence: EvidenceRef }[];
  readonly goals: readonly { readonly title: string; readonly nextStep?: string; readonly evidence: EvidenceRef }[];
  readonly priorities: readonly { readonly label: string; readonly evidence: EvidenceRef }[];
  readonly memories: readonly RetrievedMemory[];
  readonly checkIns: readonly { readonly day: "today" | "yesterday"; readonly label: string; readonly evidence: EvidenceRef }[];
  readonly fit?: { readonly day: string; readonly answer: string; readonly evidence: EvidenceRef };
}

const MAX_TRAITS = 6;
const MAX_GOALS = 3;
const MAX_MEMORIES = 3;
const FIT_ANSWER: Readonly<Record<FitVerdict, string>> = { yes: "it fitted", partly: "it partly fitted", no: "it did not fit" };

export function buildMemberContext(input: MemberContextInput): MemberContext {
  const traits = input.traits
    .filter((t) => t.verdict !== "not_me")
    // Confirmed first, so the cap never drops a trait the member said fits.
    .sort((a, b) => Number(b.verdict === "fits") - Number(a.verdict === "fits"))
    .flatMap((t) => {
      const title = sanitiseUserText(t.title, 80);
      const line = sanitiseUserText(splitSentences(t.body)[0] ?? "", 160);
      if (title === null || line === null) return [];
      const confirmed = t.verdict === "fits";
      return [{ title, line, confirmed, evidence: { class: confirmed ? "user_confirmed" : "system_hypothesis", sourceId: `trait:${t.id}` } as EvidenceRef }];
    })
    .slice(0, MAX_TRAITS);

  const goals = input.goals.filter((g) => g.status === "active").flatMap((g) => {
    const title = sanitiseUserText(g.title);
    if (title === null) return [];
    const nextStep = g.nextStep === undefined ? null : sanitiseUserText(g.nextStep);
    return [{ title, ...(nextStep === null ? {} : { nextStep }), evidence: { class: "user_stated", sourceId: g.id } as EvidenceRef }];
  }).slice(0, MAX_GOALS);

  const priorities = [...input.priorities].sort((a, b) => a.rank - b.rank).flatMap((p) => {
    const label = sanitiseUserText(p.label, 60);
    return label === null ? [] : [{ label, evidence: { class: "user_stated", sourceId: p.id } as EvidenceRef }];
  });

  if (!input.memoryAllowed) return { traits, goals, priorities, memories: [], checkIns: [] };

  const taken = new Set(input.relevantMemories.map((m) => m.id));
  const recent = [...input.memories]
    .filter((m) => !taken.has(m.id) && m.sensitivity === "normal" && m.epistemicStatus !== "inferred_unconfirmed")
    .sort((a, b) => b.observedAt.localeCompare(a.observedAt))
    .flatMap((m) => {
      const text = sanitiseUserText(m.content);
      return text === null ? [] : [{ id: m.id, text, tentative: false, evidence: { class: m.epistemicStatus, sourceId: m.id } as EvidenceRef }];
    });
  const checkIns = input.continuity.flatMap((f) =>
    f.evidence === undefined ? [] : [{ day: f.day, label: f.text.replace(/^[^:]*:\s*/, "").replace(/\.$/, ""), evidence: f.evidence }]);
  return {
    traits, goals, priorities, checkIns,
    memories: [...input.relevantMemories, ...recent].slice(0, MAX_MEMORIES),
    ...(input.fit === undefined ? {} : {
      fit: { day: input.fit.day, answer: FIT_ANSWER[input.fit.verdict], evidence: { class: "user_stated", sourceId: `fit:${input.fit.insightId}` } as EvidenceRef },
    }),
  };
}

/* ------------------------------------------------------------------ shape */

export const REPLY_SHAPES = {
  reflection: "Reflect one thing of theirs back in fresh words, then add one thought of your own. A question is optional.",
  observation: "Make one plain observation that connects something of theirs to what they wrote. No question is needed.",
  experiment: "Offer one small experiment they could try, tied to something of theirs, and say what to notice.",
  question: "Name one thing of theirs, then ask one specific question about it.",
} as const;
export type ReplyShape = keyof typeof REPLY_SHAPES;

const hashOf = (s: string): number => [...s].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 0);

/** Rotates by message id, so consecutive replies do not share one shape and a retry keeps the same one. */
export function replyShape(messageId: string): ReplyShape {
  const names = Object.keys(REPLY_SHAPES) as ReplyShape[];
  return names[hashOf(messageId) % names.length] as ReplyShape;
}

export const isBriefMessage = (message: string): boolean => countWords(message) <= 6;

/* ------------------------------------------------------------------ voice */

export type VoiceCode = "unearned_correction" | "stock_opening" | "no_member_reference" | "not_mirrored" | "too_many_questions" | "contraction";

/** "What is making it hard", "What's getting in the way" and their close relatives. */
const STOCK_OPENING_RE = new RegExp(
  "^\\W*(?:(?:so|and|okay|ok|hmm)\\W+)?what(?:['’]?s|\\s+is|\\s+has)?(?:\\s+been)?\\s+(?:(?:it\\s+that\\s+is|it|that)\\s+(?:is\\s+)?)?" +
  "(?:(?:mak(?:ing|es)|made)\\s+(?:it|this|that|things|\\w+ing\\b[^?.!]{0,30}?)\\s*(?:feel\\s+)?(?:so\\s+)?(?:hard|difficult|tough|tricky)" +
  "|(?:getting|standing|gets|stands)\\s+in\\s+(?:the|your)\\s+way|in\\s+the\\s+way|(?:stopping|holding)\\s+you)",
  "i",
);

export const hasStockOpening = (text: string): boolean => STOCK_OPENING_RE.test(text);

/**
 * An opener that answers a correction or a clarification ("Wait, that helps me see it:", "Got it,", "Thanks for
 * clarifying.") (PA-07). Honest only when the member actually corrected or clarified something.
 */
const CORRECTION_OPENER_RE = new RegExp(
  "^\\W*(?:(?:oh|ah|okay|ok|hmm)\\b[,.!]?\\s*)?(?:" +
  "wait(?=\\s*[,.!:—-])[,.!:—-]?(?:\\s*(?:that|now)\\b[^,:.!?]{0,40})?" +
  "|got it|i see(?: now| it now| what you mean)?|now i (?:see|understand|get it)" +
  "|that (?:helps|clarifies|changes)\\b[^,:.!?]{0,30}|that makes (?:more )?sense(?: now)?" +
  "|thank(?:s| you) for (?:clarifying|explaining|correcting me|the correction|that correction)" +
  "|(?:my )?apologies|sorry,? i (?:misread|misunderstood|had|got)[^,:.!?]{0,30}" +
  "|i (?:misread|misunderstood)[^,:.!?]{0,20}|i (?:had|got) (?:that|it) wrong|i stand corrected|fair (?:point|enough)|you(?: are|['’]re) right" +
  ")(?=\\s*(?:[,:;.!—]|-\\s|$))\\s*[,:;.!—-]*\\s*", "i");

/** The member is putting something right or explaining what they meant. */
const MEMBER_CORRECTS_RE =
  /^\W*(?:no\b|nope\b|actually\b|not (?:quite|really|exactly)\b|sorry\b)|\b(?:i meant|what i mean(?:t)?|i mean\b|to clarify|to be clear|that(?:['’]s| is| was) not|that(?:['’]s| is) wrong|you(?: have|['’]ve)? (?:got|misread|misunderstood)|i did(?: not|n['’]t) (?:say|mean)|let me (?:explain|rephrase)|correction\b|it is more (?:that|like)|it['’]s more (?:that|like))/i;

export const memberCorrected = (message: string): boolean => MEMBER_CORRECTS_RE.test(message);
export const hasCorrectionOpener = (text: string): boolean => CORRECTION_OPENER_RE.test(text);

/** The reply without such an opener; a sentence that was only the opener goes altogether. */
function withoutCorrectionOpener(sentences: readonly ReplySentence[]): ReplySentence[] {
  const [first, ...rest] = sentences;
  if (first === undefined) return [];
  const left = first.text.replace(CORRECTION_OPENER_RE, "");
  if (left.length === 0) return rest;
  return [{ ...first, text: left.charAt(0).toUpperCase() + left.slice(1) }, ...rest];
}

const QUOTED_RE = /“[^”]*”|"[^"]*"/g;
const REFUSAL_RE = /\bI (?:cannot|can not|am not able to|am unable to|will not)\b/i;

const FILLER = new Set(("the and you your for with that this what how are was not but have has had can could might may its out one two get got " +
  "some more just about from into them they would will been being there here then than when where which who why does did done all any too " +
  "very really thing things feel feels feeling today yesterday day time make like know think want need going keep still bit lot way now " +
  "something anything bit part first next other also only much many even ever again after before over").split(" "));

/** Content words as five-letter stems, so "applications" meets "application". */
function stems(texts: readonly string[]): Set<string> {
  const out = new Set<string>();
  for (const text of texts) {
    for (const word of text.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? []) {
      if ((word.length >= 3 || word === "cv") && !FILLER.has(word)) out.add(word.slice(0, 5));
    }
  }
  return out;
}

export interface VoiceInput {
  readonly message: string;
  readonly member: MemberContext;
  readonly recentUserTurns?: readonly string[];
  /** A fixed answer is asked for (how suggestions are timed), so no personal reference is required. */
  readonly fixedAnswer?: boolean;
}

/** The member's own material. A trait counts only once they said it fits. */
function materialOf(input: VoiceInput): string[] {
  const m = input.member;
  return [
    input.message, ...(input.recentUserTurns ?? []),
    ...m.goals.flatMap((g) => [g.title, g.nextStep ?? ""]), ...m.priorities.map((p) => p.label), ...m.memories.map((x) => x.text),
    ...m.checkIns.map((c) => `${c.label} checked check-in`), ...m.traits.filter((t) => t.confirmed).map((t) => `${t.title} ${t.line}`),
  ];
}

export function voiceViolations(sentences: readonly ReplySentence[], input: VoiceInput): VoiceCode[] {
  const texts = sentences.flatMap((s) => splitSentences(s.text));
  const out: VoiceCode[] = [];
  if (hasCorrectionOpener(texts[0] ?? "") && !memberCorrected(input.message)) out.push("unearned_correction");
  if (hasStockOpening(texts[0] ?? "")) out.push("stock_opening");
  const prose = texts.join(" ").replace(QUOTED_RE, " ");
  if ((prose.match(/\?/g) ?? []).length > 1) out.push("too_many_questions");
  if (hasContraction(prose)) out.push("contraction");
  // A refusal is left as it is: it must not be pushed into a different reply for lacking a personal reference.
  if (input.fixedAnswer === true || REFUSAL_RE.test(prose)) return out;

  // What comes before the question: earlier sentences, plus the lead clause of the question itself.
  const at = texts.findIndex((t) => t.includes("?"));
  const lead = at < 0 ? texts : [...texts.slice(0, at), (texts[at] as string).split(",").slice(0, -1).join(",")];
  const said = stems(lead);
  const shares = (material: readonly string[]): boolean => [...stems(material)].some((s) => said.has(s));
  // A question that itself names their thing ("What makes the money conversation with your partner hard to start?") also
  // refers to them, but only with two or more of their content words: one shared word ("step") is too easily generic.
  // Without this, a new member with no goal or check-in yet got the authored reply every time (live preview, A65).
  const questionNamesTheirs = at >= 0 && [...stems(materialOf(input))].filter((s) => stems([texts[at] as string]).has(s)).length >= 2;
  if (!shares(materialOf(input)) && !questionNamesTheirs) out.push("no_member_reference");
  else if (at >= 0 && isBriefMessage(input.message) && stems([input.message]).size > 0 && !shares([input.message])) out.push("not_mirrored");
  return out;
}

export const VOICE_HINTS: Readonly<Record<VoiceCode, string>> = {
  unearned_correction: "they corrected nothing: do not open with \"Wait\", \"Got it\", \"I see now\", \"That helps\" or thanks for clarifying",
  stock_opening: "do not open by asking what makes it hard or what is in the way",
  no_member_reference: "before any question, name one concrete thing of theirs (their words, check-in, goal or a confirmed trait)",
  not_mirrored: "their message is short: repeat their own words back before asking",
  too_many_questions: "ask at most one question",
  contraction: "write without contractions",
};

/** House style on every sentence; quoted words are the member's and stay as written. */
export const styleReply = (sentences: readonly ReplySentence[]): ReplySentence[] => sentences.map((s) => ({ ...s, text: houseStyle(stripEvidenceKeys(s.text)) }));

/** Instructions for the second attempt, for the checks that are not voice checks. */
export const REPLY_HINTS: Readonly<Record<string, string>> = {
  restates_user_message: "do not repeat their message in your first sentence: open with your own observation and use very few of their words",
  timing_not_allowed: "do not say when to do anything: no day, time of day or good moment",
  internal_term: "never write evidence keys (E1, E2) or field names in the text",
};

/** Faults that go away with the sentence that carries them. */
const DROPPABLE_REPLY: ReadonlySet<string> = new Set(["unearned_correction", "restates_user_message", "timing_not_allowed", "strange_imagery", "invented_timeline"]);

/**
 * Safe repair of a refused reply: an opening that only says the message back, or a sentence that says when to act although
 * timing is not allowed, is removed. The rest is used only when it passes every check and still reads as a reply.
 */
export function repairReply(sentences: readonly ReplySentence[], codes: readonly string[], check: (reply: readonly ReplySentence[]) => readonly string[]): ReplySentence[] | null {
  if (!codes.every((c) => DROPPABLE_REPLY.has(c))) return null;
  const opened = codes.includes("unearned_correction") ? withoutCorrectionOpener(sentences) : [...sentences];
  const kept = opened.filter((s, i) => !(codes.includes("restates_user_message") && i === 0) && !(codes.includes("timing_not_allowed") && isTimingSentence(s.text))
    && !(codes.includes("strange_imagery") && strangeImagery(s.text) !== null) && !(codes.includes("invented_timeline") && inventedTimeline(s.text, { texts: [] }) !== null));
  const first = kept[0];
  const changed = kept.length !== sentences.length || first?.text !== sentences[0]?.text;
  if (first === undefined || !changed || leansBack(first.text) || countWords(kept.map((s) => s.text).join(" ")) < MIN_REPAIRED_WORDS) return null;
  return check(kept).length === 0 ? kept : null;
}
const MIN_REPAIRED_WORDS = 12;

/* ------------------------------------------------------------------ fallback */

const CLOSERS = [
  "Which part of this do you want to look at first?",
  "One small experiment: give one part of it ten minutes, then notice what changed.",
  "There is no need to settle all of it at once. Which part matters most to you right now?",
] as const;

export interface FallbackInput extends VoiceInput {
  readonly messageId: string;
  readonly messageRef: EvidenceRef;
}

/** Words that can be quoted back unchanged: short, safe and free of quote marks. */
function quotable(text: string, max: number): string | null {
  const clean = sanitiseUserText(text, 400);
  if (clean === null || clean.length > max || /["“”]/.test(clean) || scanVocabulary(clean).length > 0) return null;
  return clean.replace(/[.!?]+$/, "");
}

/**
 * The reply used when the model's attempts were withheld. No model, no claim beyond what the member recorded: their words,
 * then today's check-in, a goal or a confirmed trait, then one question or small experiment. It never mentions timing.
 */
export function fallbackReply(input: FallbackInput): ReplySentence[] {
  if (input.fixedAnswer === true) {
    return [{ text: "I cannot go into how suggestions are timed here. Settings explains how your details are used.", evidence: [] }];
  }
  const m = input.member;
  const lines: ReplySentence[] = [];
  const said = quotable(input.message, 90) ?? quotable(splitSentences(input.message)[0] ?? "", 90);
  if (said !== null && said.length > 0) lines.push({ text: `You wrote “${said}”.`, evidence: [input.messageRef] });

  const checkIn = m.checkIns.find((c) => c.day === "today");
  const goal = m.goals[0];
  const trait = m.traits.find((t) => t.confirmed);
  if (checkIn !== undefined) lines.push({ text: `Your check-in today reads ${checkIn.label}.`, evidence: [checkIn.evidence] });
  else if (goal !== undefined) lines.push({ text: `Your goal “${goal.title.replace(/["“”]/g, "")}” is still on your list.`, evidence: [goal.evidence] });
  else if (trait !== undefined) lines.push({ text: `You marked “${trait.title.replace(/["“”]/g, "")}” as fitting you.`, evidence: [trait.evidence] });

  const closer: ReplySentence = { text: CLOSERS[hashOf(input.messageId) % CLOSERS.length] as string, evidence: [] };
  const kept = lines.filter((l) => validateReply([l]).ok);
  return [...(kept.length > 0 ? kept : [{ text: "I could not write a good reply just now.", evidence: [] }]), closer];
}
