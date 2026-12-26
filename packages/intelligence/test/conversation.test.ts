import { describe, expect, it } from "vitest";
import {
  buildConversationPrompt, buildMemberContext, composeConversationContext, fallbackReply, hasStockOpening, styleReply, validateReply, voiceViolations,
  type MemberContextInput,
} from "../src/index.js";
import { baseInput } from "./fixtures.js";

const ref = { class: "user_stated" as const, sourceId: "message:m1" };
const input = (over: Partial<MemberContextInput> = {}): MemberContextInput => ({
  memoryAllowed: true,
  traits: [
    { id: "a", title: "builds steadily", body: "You tend to build things step by step. More text.", verdict: "fits" },
    { id: "b", title: "enjoys a challenge", body: "You tend to like a test.", verdict: "not_me" },
    { id: "c", title: "reads moods closely", body: "You tend to notice how people feel.", verdict: null },
  ],
  goals: [{ id: "g1", title: "Finish the grant application", lifeArea: "career", status: "active", epistemicStatus: "user_stated" }],
  priorities: [{ id: "p1", lifeArea: "career", label: "Career", rank: 1 }],
  relevantMemories: [],
  memories: [{ id: "mem1", content: "Mornings are when writing comes easiest", epistemicStatus: "user_stated", sensitivity: "normal", observedAt: "2026-12-01T00:00:00Z" }],
  continuity: [{ day: "today", text: 'Today you checked in: mood "flat", energy "low".', words: ["flat", "low", "check"], evidence: { class: "user_stated", sourceId: "c1" } }],
  fit: { insightId: "i1", day: "today", verdict: "partly" },
  ...over,
});
const reply = (...texts: string[]) => texts.map((text) => ({ text, evidence: [] }));

describe("buildMemberContext", () => {
  it("keeps shown and confirmed traits with one line each and drops \"Not me\"", () => {
    const m = buildMemberContext(input());
    expect(m.traits.map((t) => [t.title, t.line, t.confirmed])).toEqual([
      ["builds steadily", "You tend to build things step by step.", true],
      ["reads moods closely", "You tend to notice how people feel.", false],
    ]);
    expect(m.checkIns).toEqual([{ day: "today", label: 'mood "flat", energy "low"', evidence: { class: "user_stated", sourceId: "c1" } }]);
    expect(m.memories.map((x) => x.id)).toEqual(["mem1"]);
    expect(m.fit?.answer).toBe("it partly fitted");
  });

  it("without memory consent carries no memories, check-ins or fit answer", () => {
    const m = buildMemberContext(input({ memoryAllowed: false }));
    expect([m.memories, m.checkIns, m.fit]).toEqual([[], [], undefined]);
    expect(m.goals).toHaveLength(1);
  });

  it("is empty with no data", () => {
    const bare = input({ traits: [], goals: [], priorities: [], memories: [], continuity: [] });
    delete (bare as { fit?: unknown }).fit;
    const m = buildMemberContext(bare);
    expect(m).toEqual({ traits: [], goals: [], priorities: [], memories: [], checkIns: [] });
  });

  it("reaches the prompt, without the \"Not me\" trait", () => {
    const ctx = composeConversationContext({ ...baseInput({ goals: [], memories: [] }), message: "I keep putting off the application" });
    if (ctx.kind !== "conversation") throw new Error("expected a conversation context");
    const p = buildConversationPrompt(ctx, "I keep putting off the application", { messageId: "m1", promptVersion: "t", member: buildMemberContext(input()) });
    for (const s of ["nature_profile", "builds steadily", "Finish the grant application", "Career", "check_ins", "latest_fit", "Mornings are when"]) expect(p.user).toContain(s);
    expect(p.user).not.toContain("enjoys a challenge");
  });
});

describe("opening validator", () => {
  it.each([
    "What's making it hard to start?", "What is making it hard to begin?", "What’s getting in the way?", "What is getting in the way of the draft?",
    "So, what's been getting in your way?", "What is it that is making this feel difficult?", "What makes starting feel so hard?", "What's stopping you?",
  ])("rejects %s", (text) => expect(hasStockOpening(text)).toBe(true));

  it.each(["What would a first paragraph look like?", "Your grant draft is the thing on the table."])("accepts %s", (text) => expect(hasStockOpening(text)).toBe(false));
});

describe("voiceViolations", () => {
  const member = buildMemberContext(input());
  const long = "I have been circling this for most of the week and cannot begin";

  it("needs the member's own material before the question", () => {
    expect(voiceViolations(reply("Starting is often the slow bit.", "Which step is smallest?"), { message: long, member })).toContain("no_member_reference");
    expect(voiceViolations(reply("The grant application is a big thing to hold.", "Which paragraph is smallest?"), { message: long, member })).toEqual([]);
  });

  it("accepts a question that names two or more of the member's own words, so a new member is not always given the authored reply", () => {
    const { fit: _fit, ...noFit } = input({ traits: [], goals: [], priorities: [], memories: [], continuity: [] });
    const fresh = buildMemberContext(noFit);
    const message = "I keep putting off the money conversation with my partner.";
    expect(voiceViolations(reply("What makes the money conversation with your partner hard to start?"), { message, member: fresh })).not.toContain("no_member_reference");
    expect(voiceViolations(reply("Which step is smallest?"), { message, member: fresh })).toContain("no_member_reference");
  });

  it("does not count an unconfirmed trait", () => {
    expect(voiceViolations(reply("Noticing moods matters.", "Which step is smallest?"), { message: long, member })).toContain("no_member_reference");
  });

  it("limits questions, refuses contractions and asks for a brief message to be mirrored", () => {
    expect(voiceViolations(reply("The grant is waiting.", "Which page? Which day?"), { message: long, member })).toContain("too_many_questions");
    expect(voiceViolations(reply("The grant isn't going anywhere."), { message: long, member })).toContain("contraction");
    expect(voiceViolations(reply("The grant application is close.", "Where would you start?"), { message: "stuck", member })).toContain("not_mirrored");
    expect(voiceViolations(reply("Stuck, with the grant still open.", "Where would you start?"), { message: "stuck", member })).toEqual([]);
  });

  it("leaves a refusal alone", () => {
    expect(voiceViolations(reply("I cannot make that decision for you."), { message: long, member })).toEqual([]);
  });
});

describe("house style on replies", () => {
  it("uses British spelling and no contractions, and keeps quoted words", () => {
    expect(styleReply(reply("It's fine to organize it, so don't rush “I can't”."))[0]!.text).toBe("It is fine to organise it, so do not rush “I can't”.");
  });
});

describe("fallbackReply", () => {
  const base = { messageId: "m1", messageRef: ref };

  it("quotes the member, names their check-in and passes both validators", () => {
    const i = { ...base, message: "I can't face it", member: buildMemberContext(input()) };
    const out = fallbackReply(i);
    expect(out[0]!.text).toBe("You wrote “I can't face it”.");
    expect(out[1]!.text).toContain('energy "low"');
    expect(validateReply(out).ok).toBe(true);
    expect(voiceViolations(out, i)).toEqual([]);
  });

  it("uses the goal when there is no check-in, and never repeats unsafe words", () => {
    const out = fallbackReply({ ...base, message: "my horoscope says no", member: buildMemberContext(input({ continuity: [] })) });
    const text = out.map((s) => s.text).join(" ");
    expect(text).toContain("Finish the grant application");
    expect(text).not.toContain("horoscope");
  });
});
