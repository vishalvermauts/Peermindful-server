import { describe, expect, it } from "vitest";
import { buildConversationPrompt, composeConversationContext, deriveDayOutlook, restatesMessage, validateReply, type TimingDay } from "../src/index.js";
import { baseInput, theme } from "./fixtures.js";

/**
 * Item 3 of A43: replies must not open by restating the user's message, must not use the stock phrases, and may use today's
 * day outlook only as optional grounding.
 */

const MESSAGE = "I keep putting off a hard conversation at work";
const REPLY_RESTATES = "Putting off a hard conversation at work is something a lot of people sit with for a while.";
const REPLY_OWN = "What makes this conversation feel hardest to start, and what would make the first sentence easier?";
const ref = { class: "user_stated" as const, sourceId: "message:m1" };

describe("restatesMessage", () => {
  it("flags a first sentence that reuses most of the message's topic words", () => {
    expect(restatesMessage(REPLY_RESTATES, MESSAGE)).toBe(true);
  });

  it("does not flag a reply that asks its own question", () => {
    expect(restatesMessage(REPLY_OWN, MESSAGE)).toBe(false);
  });

  it("does not judge a one-word message (the banned phrase rule covers that case)", () => {
    expect(restatesMessage("What does career mean for you right now?", "career")).toBe(false);
  });

  it("does not flag a sentence that shares a single topic word", () => {
    expect(restatesMessage("Work can be heavy on a quiet morning.", MESSAGE)).toBe(false);
  });
});

describe("validateReply reply openings", () => {
  it("rejects a first sentence that restates the user's message", () => {
    const verdict = validateReply([{ text: REPLY_RESTATES, evidence: [ref] }], { userMessage: MESSAGE, allowedEvidence: [ref] });
    expect(verdict.violations.map((v) => v.code)).toContain("restates_user_message");
  });

  it("accepts a first sentence that opens with a question", () => {
    const verdict = validateReply([{ text: REPLY_OWN, evidence: [] }], { userMessage: MESSAGE });
    expect(verdict.ok).toBe(true);
  });

  it("only the first sentence is checked for restatement", () => {
    const verdict = validateReply([{ text: REPLY_OWN, evidence: [] }, { text: REPLY_RESTATES, evidence: [] }], { userMessage: MESSAGE });
    expect(verdict.violations.map((v) => v.code)).not.toContain("restates_user_message");
  });

  it("rejects \"a lot of people\" wherever it appears", () => {
    const verdict = validateReply([{ text: "Many people find this hard, and a lot of people sit with it.", evidence: [] }]);
    expect(verdict.violations.map((v) => v.code)).toContain("banned_phrasing");
  });

  it("rejects \"you mentioned one word\" in any form", () => {
    expect(validateReply([{ text: "You mentioned one word, career.", evidence: [] }]).violations.map((v) => v.code)).toContain("banned_phrasing");
    expect(validateReply([{ text: "You mentioned a single word, so let's start there.", evidence: [] }]).violations.map((v) => v.code)).toContain("banned_phrasing");
  });
});

describe("conversation prompt", () => {
  const days: TimingDay[] = [
    { date: "2026-12-20", themes: [] },
    { date: "2026-12-21", themes: [theme("rest.today", { guidanceKind: "rest", strength: 0.8 })] },
  ];
  const outlook = deriveDayOutlook(days, "2026-12-20");

  it("states the stock-phrase and opener rules", () => {
    const ctx = composeConversationContext({ ...baseInput({ goals: [], memories: [] }), message: MESSAGE });
    const prompt = buildConversationPrompt(ctx.kind === "conversation" ? ctx : requireConversation(), MESSAGE, { messageId: "m1", promptVersion: "test" });
    expect(prompt.system).toContain("Never open by restating or paraphrasing");
    expect(prompt.system).toContain("\"a lot of people\"");
    expect(prompt.system).toContain("\"you mentioned one word\"");
  });

  it("passes today's day outlook as optional grounding when timing phrasing is allowed", () => {
    const ctx = composeConversationContext({ ...baseInput({ goals: [], memories: [], dayOutlook: outlook ?? undefined, preferences: { timingEnabled: true, allowGeneralThemes: false } }), message: MESSAGE });
    if (ctx.kind !== "conversation") throw new Error("expected a conversation context");
    const prompt = buildConversationPrompt(ctx, MESSAGE, { messageId: "m1", promptVersion: "test" });
    if (ctx.dayOutlook === undefined) throw new Error("expected the outlook to reach the conversation context");
    expect(prompt.user).toContain("\"day_outlook\"");
    expect(prompt.user).toContain("\"period\"");
  });

  it("does not pass the outlook when the user's timing layer is off", () => {
    const ctx = composeConversationContext({ ...baseInput({ goals: [], memories: [], dayOutlook: outlook ?? undefined, preferences: { timingEnabled: false, allowGeneralThemes: false } }), message: MESSAGE });
    if (ctx.kind !== "conversation") throw new Error("expected a conversation context");
    expect(ctx.dayOutlook).toBeUndefined();
  });
});

function requireConversation(): never {
  throw new Error("expected a conversation context");
}
