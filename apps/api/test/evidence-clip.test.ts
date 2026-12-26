import { describe, expect, it } from "vitest";
import { buildEvidenceViews } from "../src/domain/insights.js";
import type { EvidenceLookup } from "../src/domain/user-context.js";

const empty: EvidenceLookup = { goals: new Map(), memories: new Map(), patterns: new Map(), checkIns: new Map(), messages: new Map(), priorities: new Map() };
const natureView = (text: string) => buildEvidenceViews([], empty, undefined, undefined, text).find((v) => v.kind === "nature")!;

describe("the nature source line on Today", () => {
  it("keeps whole sentences instead of cutting a word in half (live preview showed '...quietly for week…')", () => {
    const text = [
      "You tend to combine practical help with a sense of how people are feeling.",
      "You may look after a situation so well that nobody asks how you are.",
      "You can hold steady for a long time, then move fast once you decide.",
      "You tend to look sudden to others when the thinking has been going on quietly for weeks.",
      "This is a second sentence that pushes the text well past the limit.",
    ].join(" ");
    const view = natureView(text);
    expect(view.text.length).toBeLessThanOrEqual(300);
    expect(view.text).toMatch(/\.$/u);
    expect(view.text).not.toContain("\u2026");
    expect(text.startsWith(view.text)).toBe(true);
  });

  it("falls back to a word-boundary cut with an ellipsis when one sentence is longer than the limit", () => {
    const text = `${"word ".repeat(80)}end.`;
    const view = natureView(text);
    expect(view.text.endsWith("\u2026")).toBe(true);
    expect(view.text).toMatch(/word\u2026$/u);
    expect(view.text.length).toBeLessThanOrEqual(300);
  });

  it("leaves short text unchanged", () => {
    expect(natureView("You tend to finish what you start.").text).toBe("You tend to finish what you start.");
  });
});
