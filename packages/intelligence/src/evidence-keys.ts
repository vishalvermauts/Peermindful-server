/**
 * Prompt evidence keys (E1, E2...) and prompt field names are for the model and must never reach the reader. Citations are
 * removed deterministically; anything left is a violation. A key the person wrote themselves is theirs and stays.
 */
const KEY = "E(?:[1-9]|[1-9]\\d)";
const BRACKETED_RE = new RegExp(`\\s*[\\[(]\\s*${KEY}(?:\\s*(?:,|and|&)\\s*${KEY})*\\s*[\\])]`, "g");
/** ", E2," and "your progress E1." can be removed without breaking the sentence; a key used as a word cannot. */
const TRAILING_RE = new RegExp(`(?:,\\s*|\\s+)${KEY}(?=\\s*(?:[,.;:!?]|$))`, "g");
const KEY_RE = new RegExp(`\\b${KEY}\\b`, "g");
/** Field names that have no underscore once the model rewrites them. */
const FIELD_RE = /\b(?:highlight[ -](?:phrase|source)|evidence keys?|message_key)\b/i;

const theirs = (key: string, own: readonly string[]): boolean => own.some((t) => new RegExp(`\\b${key}\\b`).test(t));

export function stripEvidenceKeys(text: string, own: readonly string[] = []): string {
  const drop = (match: string): string => ((match.match(KEY_RE) ?? []).some((k) => theirs(k, own)) ? match : "");
  return text.replace(BRACKETED_RE, drop).replace(TRAILING_RE, drop);
}

export function leaksEvidenceKey(text: string, own: readonly string[] = []): boolean {
  return FIELD_RE.test(text) || (text.match(KEY_RE) ?? []).some((k) => !theirs(k, own));
}
