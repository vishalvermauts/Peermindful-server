/**
 * The authored welcome page that stands in for the second Today story page on a member's first days (DEC-075). The
 * Android reader shows it and the API's Listen script speaks it, so both take the words and the rule from here.
 */

/** Days with a check-in before "What keeps coming up" is a truthful label. */
export const EARLY_DAYS_NEEDED = 3;
/** The rule reads the newest check-ins only, one page of this size, on the device and on the server alike. */
export const EARLY_CHECK_IN_PAGE = 20;
export const EARLY_STATION = "What we will notice";
export const EARLY_TITLE = "Your notes, as they gather";
export const EARLY_PAGE = "After a few check-ins on different days, what repeats in your notes starts to appear here. Echoes can also show it, with the notes it rests on, if you choose to turn them on.";

/**
 * Fewer than three logged days among the newest check-ins. `dayOf` names a check-in's calendar day in the member's time
 * zone. A full page means there may be older days, so it does not count as early.
 */
export function isEarlyMember<T>(newest: readonly T[], dayOf: (checkIn: T) => string): boolean {
  return newest.length < EARLY_CHECK_IN_PAGE && new Set(newest.map(dayOf)).size < EARLY_DAYS_NEEDED;
}
