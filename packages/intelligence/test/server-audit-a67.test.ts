/**
 * Regression tests for the server and writing findings of the A67 phone audit (PA-07, PA-11, PA-12, PA-13 and the odd
 * imagery seen in a Time travel reading).
 */
import { describe, expect, it } from "vitest";
import {
  buildMemberContext, calendarContext, echoingSentences, echoOveruse, goodFriday, hasCorrectionOpener, inventedTimeline, isClosedDay,
  memberCorrected, needsOpenVenue, repairReply, strangeImagery, suitHour, TIMING_SOURCE, TODAY_CATALOGUE, validateReply, voiceViolations,
  type ReplySentence, type VoiceInput,
} from "../src/index.js";

const reply = (...texts: string[]): ReplySentence[] => texts.map((text) => ({ text, evidence: [] }));
const member = buildMemberContext({ memoryAllowed: false, traits: [], goals: [], priorities: [], relevantMemories: [], memories: [], continuity: [] });
const ASKED = "I keep putting off my grant application. What could I do first?";
const voice: VoiceInput = { message: ASKED, member };
const SEEN = "Wait, that helps me see it: you hold steady for a long time before you move.";
const REST = "Open the grant application and write only the first sentence, then stop and notice how that went.";

describe("PA-07: correction-style openers", () => {
  it.each([
    SEEN, "Got it, the grant is the sticking point.", "I see now. The grant feels large.", "Thanks for clarifying, the grant matters.",
    "Ah, that makes sense. The grant can wait.", "Fair point: the grant is large.",
  ])("refuses %s when nothing was corrected", (text) => {
    expect(voiceViolations(reply(text, REST), voice)).toContain("unearned_correction");
  });

  it.each(["No, I meant the budget part of the grant.", "Actually it is the grant budget that stops me.", "To clarify, the grant is for my sister."])(
    "allows it after %s", (message) => {
      expect(memberCorrected(message)).toBe(true);
      expect(voiceViolations(reply("Got it, the grant budget is the sticking point.", REST), { ...voice, message })).not.toContain("unearned_correction");
    });

  it("does not treat advice that begins with wait or see as an opener", () => {
    for (const text of ["Wait before deciding about the grant.", "I see the grant as one long task.", "Waiting is common with a grant."]) {
      expect(hasCorrectionOpener(text)).toBe(false);
    }
  });

  it("repairs the reply by removing the opener only", () => {
    const fixed = repairReply(reply(SEEN, REST), ["unearned_correction"], (r) => voiceViolations(r, voice));
    expect(fixed?.[0]?.text).toBe("You hold steady for a long time before you move.");
    expect(fixed?.[1]?.text).toBe(REST);
    const alone = repairReply(reply("Got it.", REST), ["unearned_correction"], (r) => voiceViolations(r, voice));
    expect(alone?.map((s) => s.text)).toEqual([REST]);
  });
});

describe("odd imagery and invented timelines", () => {
  const codes = (text: string, record: { texts: string[]; since?: string[] }) => validateReply(reply(text), { record }).violations.map((v) => v.code);

  it.each(["Committees cannot settle this for you.", "The bruise that has been building is real.", "That remark may still wound.", "You may feel you are drowning in it."])(
    "refuses %s", (text) => {
      expect(codes(text, { texts: [] })).toContain("strange_imagery");
    });

  it("keeps the member's own word and ordinary uses", () => {
    expect(codes("The committee may take a while.", { texts: ["The committee meets on Friday"] })).toEqual([]);
    expect(strangeImagery("You may have wound up with more than you planned.")).toBeNull();
  });

  it.each(["This doubt has been building since May.", "It has weighed on you since last year.", "This has been on your mind for weeks."])(
    "refuses %s with nothing on record", (text) => {
      expect(codes(text, { texts: [] })).toContain("invented_timeline");
    });

  it("allows a month the records give, the member's own words, and the modal may", () => {
    expect(inventedTimeline("The longer theme has been building since May.", { texts: [], since: ["may 2026"] })).toBeNull();
    expect(inventedTimeline("It has been open since May.", { texts: ["I started it in May"] })).toBeNull();
    expect(inventedTimeline("It may help, since you may have less time.", { texts: [] })).toBeNull();
    expect(inventedTimeline("It has been building since May.", { texts: [], since: ["july 2026"] })).not.toBeNull();
  });
});

describe("PA-11: repetition within a page", () => {
  const parts = [
    "A day to prepare for the days ahead",
    "You may feel a pull towards getting ready for the days ahead.",
    "You may find that you are drawn to planning. This can be a helpful trait when you are getting ready for the days ahead.",
    "As you prepare for the days ahead, you may find that lists help. However, the lists can grow long.",
  ];

  it("finds the phrase and the stock frame, and names the sentences that only say it again", () => {
    expect(echoOveruse(parts)).toBe("for the days ahead");
    const drop = echoingSentences(parts);
    expect([...drop[2]!]).toEqual(["This can be a helpful trait when you are getting ready for the days ahead."]);
    expect([...drop[3]!]).toEqual(["As you prepare for the days ahead, you may find that lists help."]);
  });

  it("leaves varied writing and the member's own words alone", () => {
    expect(echoOveruse(["Finish the small thing", "One part is nearly done and waiting.", "The last section is where patience meets standards."])).toBeNull();
    const goal = "move into product management";
    expect(echoOveruse([`Your plan to ${goal}`, `You want to ${goal}.`, `To ${goal} takes a first step.`], [`I want to ${goal}`])).toBeNull();
  });
});

describe("PA-12: one name for the birth details", () => {
  it("is the same name the screen uses", () => {
    expect(TIMING_SOURCE).toBe("Your birth details");
  });
});

describe("PA-13: closed days", () => {
  it("knows 25 December, 1 January and Good Friday", () => {
    expect([2026, 2027, 2028].map(goodFriday)).toEqual(["2026-04-03", "2027-03-26", "2028-04-14"]);
    for (const date of ["2026-12-25", "2027-01-01", "2027-03-26"]) expect(isClosedDay(date)).toBe(true);
    expect(isClosedDay("2026-12-23")).toBe(false);
    expect(calendarContext("2027-03-26", "GB").holiday).toBe("Good Friday");
    expect(calendarContext("2027-03-26", "US").holiday).toBeNull();
  });

  it("swaps an item that needs a venue, at any hour or none", () => {
    for (const hour of [6, 12, null]) {
      const items = suitHour(["Visit a market", "Tidy one area", "Water the plants"], hour, true);
      expect(items.some(needsOpenVenue)).toBe(false);
      expect(items[1]).toBe("Tidy one area");
    }
    expect(suitHour(["Visit a market", "Tidy one area"], 11)).toEqual(["Visit a market", "Tidy one area"]);
    expect(needsOpenVenue("Check the job market")).toBe(false);
  });

  it("authors no try item that depends on a market being open", () => {
    for (const pack of Object.values(TODAY_CATALOGUE)) for (const item of pack.tryItems) expect(item).not.toMatch(/market/i);
  });
});
