/**
 * Regression for the A67 store-screenshot finding: a year-ahead card read "where what you set up now could支撑 later
 * steps". Model text in another script must be refused everywhere the shared scan runs.
 */
import { describe, expect, it } from "vitest";
import { foreignScript, scanVocabulary, validateReply, validateSeasonCopy, type ReplySentence } from "../src/index.js";

const LEAKED = "This stretch suits laying a base, where what you set up now could支撑 later steps.";
const reply = (...texts: string[]): ReplySentence[] => texts.map((text) => ({ text, evidence: [] }));

describe("foreign_script", () => {
  it("finds the leaked Chinese run", () => {
    expect(foreignScript(LEAKED)).toBe("支撑");
    expect(scanVocabulary(LEAKED).map((v) => v.code)).toContain("foreign_script");
  });

  it.each(["Это неделя для отдыха.", "今日は休む日です。", "오늘은 쉬는 날입니다.", "Take a breath, then يوم write one line."])(
    "refuses %s", (text) => {
      expect(foreignScript(text)).not.toBeNull();
    });

  it.each(["A café visit with a friend may suit you.", "Naïve plans can still be good plans.", "Ask Zoë or José for ten minutes.", "Two steps, 3 days, 50%."])(
    "allows plain English with accented Latin letters: %s", (text) => {
      expect(foreignScript(text)).toBeNull();
    });

  it("refuses the leaked year-ahead card", () => {
    const codes = validateSeasonCopy([{ key: "k1", title: "Beginning something that may last", body: LEAKED }], ["k1"]);
    expect(codes).toContain("foreign_script");
  });

  it("refuses a Companion reply with a leaked word", () => {
    const result = validateReply(reply("You could start with one sentence你好 about what you want."));
    expect(result.violations.map((v) => v.code)).toContain("foreign_script");
  });

  it("lets a reply repeat the member's own words in their script", () => {
    const userMessage = "My grandmother called me प्रिया when I was small.";
    const result = validateReply(reply("Being called प्रिया by your grandmother may still feel close to you."), { userMessage });
    expect(result.violations.map((v) => v.code)).not.toContain("foreign_script");
  });
});
