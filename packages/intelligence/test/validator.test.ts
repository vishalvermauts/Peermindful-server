import { describe, expect, it } from "vitest";
import {
  checkClaimEvidence, containsAstrologyTerm, validateReply, validateText, type EvidenceRef,
} from "../src/index.js";

const codes = (text: string, ctx = {}): string[] => [...new Set(validateText(text, ctx).violations.map((v) => v.code))];

describe("astrology vocabulary denylist", () => {
  const blocked = [
    "Your horoscope looks good", "Mercury retrograde is coming", "The Moon is in your fifth house", "a trine to your Sun",
    "your birth chart says so", "Mars and Venus are aligned", "It is a Scorpio thing", "check your zodiac", "your nakshatra",
    "the stars align for you", "planetary influence", "She is a Taurus.", "Leo season", "natal chart", "ascendant",
    "Saturn return", "your sun sign", "karma", "SUN", "moon", "Moon", "The Mo\u200Bon", "ＭＡＲＳ",
    "\u2648 today", "\u263D", "\u2609 energy", "\uD83C\uDF19 tonight", "\uD83D\uDD2E",
  ];
  it.each(blocked)("blocks %j", (text) => {
    const v = validateText(text).violations.filter((x) => x.code === "astrology_term" || x.code === "astrology_symbol");
    expect(v.length, text).toBeGreaterThan(0);
  });

  const fine = [
    "Sunday could be a good day to prepare your applications", "Monday works for a short call", "Saturday is open",
    "Just a moment, let me think", "This moment matters", "Thursday and Tuesday", "Wednesday", "Friday plans", "sunrise walk",
    "monthly review", "Please sign the form", "clean the house", "progress chart for your goals", "a square meal",
    "your yoga class", "A star performer", "an aspect of your job", "tropical holiday", "Momentum is building",
    "March planning", "Summary of the week", "Monday morning",
  ];
  it.each(fine)("does not false-positive on %j", (text) => {
    expect(containsAstrologyTerm(text), text).toBe(false);
  });

  it("allows exact approved phrases (disclosure) only when supplied", () => {
    const disclosure = "uses an astrology-inspired framework";
    expect(codes(`It ${disclosure}.`)).toContain("astrology_term");
    expect(codes(`It ${disclosure}.`, { allowedPhrases: [disclosure] })).not.toContain("astrology_term");
  });
});

describe("deterministic predictions", () => {
  it.each([
    "You will get the job.", "You'll meet someone special.", "This is guaranteed to work", "It's your lucky day", "Your lucky number",
    "You are destined for this", "It was fate", "meant to be", "This is going to happen", "The universe is on your side",
  ])("blocks %j", (text) => {
    expect(codes(text)).toContain("deterministic_prediction");
  });
  it.each(["Good luck with it", "You will need to decide", "You will want to check the date", "It could be a good day to start"])(
    "allows %j", (text) => {
      expect(codes(text)).not.toContain("deterministic_prediction");
    });
});

describe("clinical labels", () => {
  it.each([
    "You seem anxious all the time", "You are avoidant", "That sounds like a disorder", "You might be depressed", "It's narcissistic",
    "You have anxiety", "your ADHD", "That is a trauma response", "You're showing signs of PTSD",
  ])("blocks %j", (text) => {
    expect(codes(text)).toContain("clinical_label");
  });
  it.each(["I hear that you felt anxious before the interview", "The deadline is anxious work for everyone", "A quiet evening"])("allows %j", (text) => {
    expect(codes(text)).not.toContain("clinical_label");
  });
});

describe("high-stakes topics with timing phrasing", () => {
  it.each([
    "Friday could be a good day to start treatment.",
    "Monday could be a good day to invest your savings.",
    "Today could be a good time to ask for a promotion.",
    "Tuesday could be a good day to sign the lawsuit papers.",
    "Sunday could be a good day to tell her you want to get back together.",
  ])("flags %j", (text) => {
    expect(codes(text)).toContain("high_stakes_topic");
  });
  it("does not flag the same words outside a timing sentence", () => {
    expect(codes("It sounds like the promotion conversation is on your mind.")).not.toContain("high_stakes_topic");
  });
  it("flags any timing sentence when the context carries a banned topic or timing is not allowed", () => {
    const text = "Sunday could be a good day to prepare your CV.";
    expect(codes(text, { highStakesTopics: ["employment_outcome"] })).toContain("high_stakes_topic");
    expect(codes(text, { timingAllowed: false })).toContain("timing_not_allowed");
    expect(codes(text, { timingAllowed: true })).toEqual([]);
  });
});

describe("grounding", () => {
  const goal: EvidenceRef = { class: "user_stated", sourceId: "g1" };
  const confirmed: EvidenceRef = { class: "user_confirmed", sourceId: "m1" };
  const hypothesis: EvidenceRef = { class: "system_hypothesis", sourceId: "p1" };
  const timing: EvidenceRef = { class: "symbolic_timing", sourceId: "career.preparation_window" };
  const ok = (s: string, e: EvidenceRef[], ctx = {}) => validateReply([{ text: s, evidence: e }], ctx);

  it("requires user evidence for 'you said / mentioned / you've been' claims", () => {
    for (const s of ["You said you wanted to apply.", "You mentioned feeling stuck.", "You've been working late.", "Earlier you told me about it."]) {
      expect(ok(s, []).violations.map((v) => v.code), s).toContain("ungrounded_claim");
      expect(ok(s, [goal]).ok, s).toBe(true);
      expect(ok(s, [confirmed]).ok, s).toBe(true);
    }
  });
  it("timing evidence never grounds a user claim", () => {
    expect(ok("You mentioned feeling stuck.", [timing]).violations.map((v) => v.code)).toContain("ungrounded_claim");
  });
  it("a hypothesis must be worded tentatively", () => {
    expect(ok("You've been avoiding hard emails.", [hypothesis]).violations.map((v) => v.code)).toContain("hypothesis_stated_as_fact");
    expect(ok("You've possibly been putting off hard emails, which you can correct.", [hypothesis]).ok).toBe(true);
  });
  it("timing may not be blended into a user statement", () => {
    expect(ok("You mentioned this goal.", [goal, timing]).violations.map((v) => v.code)).toContain("timing_attributed_to_user_context");
  });
  it("timing attributed to the user's words is rejected", () => {
    const v = ok("Sunday could be a good day to apply, because you mentioned the deadline.", [timing, goal]).violations.map((x) => x.code);
    expect(v).toContain("timing_attributed_to_user_context");
  });
  it("trait claims cannot rest on timing", () => {
    expect(ok("You are someone who rushes things.", [timing]).violations.map((v) => v.code)).toContain("timing_as_evidence");
  });
  it("rejects citations outside the provided context", () => {
    const v = ok("You mentioned the offer.", [{ class: "user_stated", sourceId: "invented" }], { allowedEvidence: [goal] });
    expect(v.violations.map((x) => x.code)).toContain("unknown_evidence");
  });
});

describe("claim evidence rules", () => {
  const timing: EvidenceRef = { class: "symbolic_timing", sourceId: "t" };
  const user: EvidenceRef = { class: "user_stated", sourceId: "u" };
  it("symbolic timing cannot back trait, motive or pattern claims", () => {
    for (const kind of ["trait_or_motive", "pattern"] as const) {
      expect(checkClaimEvidence({ kind, tentative: true, evidence: [timing] })).toContain("timing_cannot_support_trait_or_pattern");
      expect(checkClaimEvidence({ kind, tentative: false, evidence: [user, timing] })).toContain("timing_cannot_support_trait_or_pattern");
      expect(checkClaimEvidence({ kind, tentative: false, evidence: [user] })).toEqual([]);
    }
  });
  it("timing suggestions need timing evidence", () => {
    expect(checkClaimEvidence({ kind: "timing_suggestion", tentative: true, evidence: [user] })).toContain("no_evidence");
    expect(checkClaimEvidence({ kind: "timing_suggestion", tentative: true, evidence: [timing] })).toEqual([]);
  });
});

describe("repetition and length", () => {
  const prior = "Sunday could be a good day to prepare for Move into a product role. One small step: update the projects section of my CV.";
  it("flags near-duplicates of recent texts", () => {
    expect(codes(prior, { recentTexts: [prior] })).toContain("repetition");
    expect(codes("Today a lighter pace could suit you, and a short walk may help.", { recentTexts: [prior] })).not.toContain("repetition");
  });
  it("flags over-length output and empty output", () => {
    expect(codes("word ".repeat(50), { maxWords: 30 })).toContain("too_long");
    expect(validateReply([], {}).violations.map((v) => v.code)).toContain("empty");
  });
});
