/**
 * Suggestions that do not fit the hour (KI-123): "Visit a market" just after midnight. Applied when today's page is served,
 * never to another day, and without changing what is stored: a page written in advance is read at many hours.
 */

/** Going out, daylight, or getting hold of someone: not late in the evening or before morning. */
const NOT_AT_NIGHT_RE = /\b(?:visit|market|shops?|shopping|errands?|call|phone|ring|text|message|send|reply|invite|meet|catch up|outside|outdoors|outing|walk|run|garden|water the plants|somewhere green|sunlight|sunset|sunshine)\b/i;
/** Daylight that has gone by the evening. */
const NOT_AFTER_DARK_RE = /\b(?:sunlight|sunshine|market)\b/i;
const MORNING_ONLY_RE = /\b(?:before noon|this morning|morning|breakfast)\b/i;

/** Quiet things that suit any hour. */
const ANY_HOUR: readonly string[] = ["Write it down", "Read a few pages", "Play calm music", "Jot three lines", "List good moments", "Put the phone away", "Name one worry", "Note one question"];

const NIGHT_FROM = 21;
const NIGHT_UNTIL = 6;
const EVENING_FROM = 18;

export function fitsHour(item: string, hour: number): boolean {
  if ((hour >= NIGHT_FROM || hour < NIGHT_UNTIL) && NOT_AT_NIGHT_RE.test(item)) return false;
  if (hour >= EVENING_FROM && NOT_AFTER_DARK_RE.test(item)) return false;
  return !(hour >= 12 && MORNING_ONLY_RE.test(item));
}

/** Needs somewhere to be open (PA-13): never suggested on a day when shops and venues are widely closed. */
const NEEDS_VENUE_RE = /\b(?:(?<!job )market|shops?|shopping|errands?|cafe|caf\u00e9|library|museum|gallery|gym|post office|garden centre|cinema|restaurant|bakery|the bank|the pub|swimming pool)(?![\p{L}])/iu;
export const needsOpenVenue = (text: string): boolean => NEEDS_VENUE_RE.test(text);

/**
 * The items as they are, with any that do not fit `hour` (0 to 23, the reader's own) swapped for a quiet one. With `closed`
 * (see isClosedDay) an item that needs an open venue is swapped too. `hour` is null for a day that is not the reader's today.
 */
export function suitHour(items: readonly string[], hour: number | null, closed = false): string[] {
  const used = new Set(items.map((i) => i.toLowerCase()));
  const spare = ANY_HOUR.filter((s) => !used.has(s.toLowerCase()));
  const fits = (item: string): boolean => (hour === null || fitsHour(item, hour)) && !(closed && needsOpenVenue(item));
  return items.map((item) => (fits(item) ? item : (spare.shift() ?? item)));
}
