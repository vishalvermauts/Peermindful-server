import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// Authored copy reaches members without passing through every house-style path (e.g. try/skip swap pools), so it must
// be written without contractions. Found by the golden run: "List what's missing" (render.ts) and "You've logged" (A65).
const FILES = ["render.ts", "day-notes.ts", "season-titles.ts", "nature-catalogue.ts", "personal-copy.ts"]; // conversation.ts holds the banned-opening patterns, not member copy
const CONTRACTION = /\b(?:\w+n['’]t|(?:I|you|we|they)['’](?:m|re|ve|ll|d)|(?:it|that|there|what|here|who)['’]s)\b/i;

describe("authored copy", () => {
  it.each(FILES)("%s has no contractions inside string literals", (file) => {
    const src = readFileSync(join(__dirname, "../src", file), "utf8");
    const literals = [...src.matchAll(/"((?:[^"\\\n]|\\.)*)"|`((?:[^`\\]|\\.)*)`/g)].map((m) => m[1] ?? m[2] ?? "");
    const hits = literals.filter((s) => CONTRACTION.test(s) && !/[\\/^$|()[\]]/.test(s.slice(0, 2)));
    expect(hits).toEqual([]);
  });
});
