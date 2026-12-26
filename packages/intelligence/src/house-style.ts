/**
 * House style for generated copy (KI-083): British spelling, no contractions and closed em dashes ("this—that"), applied deterministically before validation
 * so every page and essay reads in one voice ("realise", "do not"), whichever model wrote it. Words the person wrote are
 * never changed: anything inside double quotes, and the `keep` phrase (the highlight quoted from their own record), stay as
 * they are.
 */

const keepCase = (from: string, to: string): string => (/^[A-Z]/.test(from) ? to.charAt(0).toUpperCase() + to.slice(1) : to);

/** -ize and -yze verbs with a British -ise / -yse form, by stem, so "size" and "seize" are never touched. */
const IZE_RE = /\b(real|organ|recogn|priorit|minim|maxim|apolog|emphas|energ|summar|util|optim|critic|visual|special|mobil|stabil|normal|familiar|sympath|categor|memor)iz(e|es|ed|ing|ation|ations)\b/gi;
const YZE_RE = /\b(anal|paral)yz(e|es|ed|ing)\b/gi;
/** -or nouns with a British -our form; the suffixes are limited so "humorous" and "laborious" keep their spelling. */
const OUR_RE = /\b(behavi|col|fav|hon|neighb|lab|hum|flav|harb|endeav|sav|rum|vig)or(s|ed|ing|able|ite|ites|ful|al|hood)?\b/gi;
const CENTER_RE = /\b(cent|theat)er(s|ed)?\b/gi;
/** Other American spellings the model uses, word by word. */
const WORDS: Readonly<Record<string, string>> = {
  mom: "mum", gray: "grey", toward: "towards", traveling: "travelling", traveled: "travelled", canceled: "cancelled", canceling: "cancelling",
  modeling: "modelling", labeled: "labelled", fulfill: "fulfil", enroll: "enrol", aging: "ageing", judgment: "judgement", cozy: "cosy",
};
const WORDS_RE = new RegExp(`\\b(?:${Object.keys(WORDS).join("|")})\\b`, "gi");

/** Contractions with one reading. Ambiguous ones (you'd, let's) and ones that would add "will" (won't, you'll) are left. */
const CONTRACTIONS: Readonly<Record<string, string>> = {
  "don't": "do not", "doesn't": "does not", "didn't": "did not", "isn't": "is not", "aren't": "are not", "wasn't": "was not",
  "weren't": "were not", "haven't": "have not", "hasn't": "has not", "hadn't": "had not", "can't": "cannot", "couldn't": "could not",
  "wouldn't": "would not", "shouldn't": "should not", "you're": "you are", "you've": "you have", "they're": "they are",
  "they've": "they have", "we're": "we are", "we've": "we have", "i'm": "I am", "i've": "I have", "won't": "will not", "let's": "let us",
};
const CONTRACTION_RE = /\b([A-Za-z]+n['’]t|you['’](?:re|ve)|they['’](?:re|ve)|we['’](?:re|ve)|I['’](?:m|ve)|let['’]s)\b/gi;
/** it's, that's, there's, what's, here's, who's: "has" before been or got, otherwise "is". */
const IS_HAS_RE = /\b(it|that|there|what|here|who)['’]s(\s+(?:been|got)\b)?/gi;

function styleProse(text: string): string {
  return text
    .replace(/\s+—\s+/g, "—")
    .replace(CONTRACTION_RE, (m) => {
      const full = CONTRACTIONS[m.replace("’", "'").toLowerCase()];
      return full === undefined ? m : keepCase(m, full);
    })
    .replace(IS_HAS_RE, (_m, word: string, after: string | undefined) => `${word} ${after === undefined ? "is" : "has"}${after ?? ""}`)
    .replace(IZE_RE, (_m, stem: string, end: string) => `${stem}is${end}`)
    .replace(YZE_RE, (_m, stem: string, end: string) => `${stem}ys${end}`)
    .replace(OUR_RE, (_m, stem: string, end: string | undefined) => `${stem}our${end ?? ""}`)
    .replace(WORDS_RE, (m) => keepCase(m, WORDS[m.toLowerCase()] as string))
    .replace(CENTER_RE, (_m, stem: string, end: string | undefined) => `${stem}re${end === "ed" ? "d" : (end ?? "")}`);
}

/** Applies the house style outside quotations and outside `keep`. */
export function houseStyle(text: string, keep = ""): string {
  const parts = text.split(/(“[^”]*”|"[^"]*")/);
  return parts.map((part, i) => {
    if (i % 2 === 1) return part;
    if (keep.length === 0 || !part.includes(keep)) return styleProse(part);
    return part.split(keep).map(styleProse).join(keep);
  }).join("");
}

/** Every string inside a JSON-like value, styled; keys and non-strings are kept. */
export function houseStyleDeep<T>(value: T, keep = ""): T {
  if (typeof value === "string") return houseStyle(value, keep) as T;
  if (Array.isArray(value)) return value.map((v) => houseStyleDeep(v, keep)) as T;
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, houseStyleDeep(v, keep)])) as T;
  }
  return value;
}
