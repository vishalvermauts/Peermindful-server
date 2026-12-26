/**
 * A page read on another day must not call its own day "today" (time travel). This is the deterministic check behind the
 * prompt rule: every such word is replaced, so authored and model pages read the same way.
 */
export function speakOfDay(text: string, day: "that day" | "this day"): string {
  const that = day === "that day";
  const words: ReadonlyArray<readonly [RegExp, string]> = [
    [/\btoday(['’]s)?\b/gi, `${day}$1`],
    [/\btonight(['’]s)?\b/gi, `${that ? "that" : "this"} evening$1`],
    [/\bthis (morning|afternoon|evening)\b/gi, `${that ? "that" : "this"} $1`],
    [/\btomorrow(['’]s)?\b/gi, "the next day$1"],
    [/\byesterday(['’]s)?\b/gi, "the day before$1"],
    // A page written for a day that was still to come, read after it has passed.
    ...(that ? ([[/\bthis day\b/gi, "that day"]] as const) : []),
  ];
  return words.reduce(
    (out, [pattern, to]) => out.replace(pattern, (found: string, ...groups: unknown[]) => {
      const swapped = to.replace("$1", typeof groups[0] === "string" ? groups[0] : "");
      return /^[A-Z]/.test(found) ? swapped[0]!.toUpperCase() + swapped.slice(1) : swapped;
    }),
    text,
  );
}
