import { describe, expect, it } from "vitest";
import {
  buildTodayCardPrompt, CARD_EXAMPLE, composeDailyInsight, countWords, deriveDayOutlook, fitTodayDraftLengths, validateTodayCard, type CardSource, type TimingDay, type TodayCardDraft,
} from "../src/index.js";
import { baseInput, theme } from "./fixtures.js";

/**
 * KI-038: the card prompt states the exact limits and shows one valid example. The example is held to the validator here, so
 * the model is never taught a page the rules would reject. Filler phrases and the outlook-only card path are covered too.
 */

const sources = (): Map<string, CardSource> => new Map([
  ["E1", { key: "E1", ref: { class: "user_stated", sourceId: "goal-1" }, texts: ["Finish the shared draft"] }],
]);

const outlookPlanInput = (): ReturnType<typeof baseInput> => {
  const days: TimingDay[] = [
    { date: "2026-12-20", themes: [theme("rest.today", { guidanceKind: "rest", strength: 0.8 })] },
    { date: "2026-12-21", themes: [theme("act.next", { guidanceKind: "act", strength: 0.8 })] },
  ];
  return baseInput({ goals: [], memories: [], timing: undefined, dayOutlook: deriveDayOutlook(days, "2026-12-20") ?? undefined, preferences: { timingEnabled: true, allowGeneralThemes: false } });
};

describe("card example", () => {
  it("the example page passes every validator rule with its own record cited", () => {
    const draft = CARD_EXAMPLE as unknown as TodayCardDraft;
    const violations = validateTodayCard(draft, sources(), { outlook: true });
    expect(violations.map((v) => `${v.code} ${v.field}`)).toEqual([]);
  });

  it("the prompt shows the example and states the exact word ranges", () => {
    const plan = composeDailyInsight(outlookPlanInput());
    const prompt = buildTodayCardPrompt(plan);
    expect(prompt.system).toContain(JSON.stringify(CARD_EXAMPLE));
    expect(prompt.system).toContain("headline: exactly one sentence of 4 to 9 words");
    expect(prompt.system).toContain("teaser: 25 to 45 words");
    expect(prompt.system).toContain("EVERY page is 110 to 150 words");
    expect(prompt.system).toContain("area_lines: exactly one sentence each");
    expect(prompt.system).toContain("its last character is a question mark");
    expect(prompt.system).toContain("Banned outcome topics");
  });

  it("the prompt names the filler phrases that are rejected", () => {
    const prompt = buildTodayCardPrompt(composeDailyInsight(outlookPlanInput()));
    expect(prompt.system).toContain("a blank page isn't empty");
  });
});

describe("filler phrases", () => {
  const withStory = (page1: string): TodayCardDraft => ({ ...(CARD_EXAMPLE as unknown as TodayCardDraft), story: [page1, ...(CARD_EXAMPLE.story.slice(1) as string[])] });

  it("rejects \"A blank page isn't empty\" in any field", () => {
    const page = "A blank page isn't empty, it is open. Today could be a good day for finishing rather than starting. The shared draft is close to done, so one short session could move it forward. Keep the day shaped around one finish line.";
    const codes = validateTodayCard(withStory(page), sources(), { outlook: true }).map((v) => v.code);
    expect(codes).toContain("filler_phrase");
  });

  it("rejects a curly-apostrophe version of the same filler", () => {
    const page = "A blank page isn\u2019t empty, it is open. Today could be a good day for finishing rather than starting. The shared draft is close to done, so one short session could move it forward. Keep the day shaped around one finish line.";
    expect(validateTodayCard(withStory(page), sources(), { outlook: true }).map((v) => v.code)).toContain("filler_phrase");
  });

  it("rejects \"a blank canvas\" as well", () => {
    const page = "A blank canvas is a good place to start. Today could be a good day for finishing rather than starting. The shared draft is close to done, so one short session could move it forward. Keep the day shaped around one finish line.";
    expect(validateTodayCard(withStory(page), sources(), { outlook: true }).map((v) => v.code)).toContain("filler_phrase");
  });
});

describe("repair feedback", () => {
  it("a length violation carries the measured word count", () => {
    const draft: TodayCardDraft = { ...(CARD_EXAMPLE as unknown as TodayCardDraft), story: [...(CARD_EXAMPLE.story as unknown as string[]).slice(0, 1), "Too short here.", ...(CARD_EXAMPLE.story.slice(2) as string[])] };
    const violation = validateTodayCard(draft, sources(), { outlook: true }).find((v) => v.code === "story_page_length");
    expect(violation).toEqual({ code: "story_page_length", field: "story[1]", detail: "3 words" });
  });

  it("the repair prompt names the field and the measured count", () => {
    const plan = composeDailyInsight(outlookPlanInput());
    const prompt = buildTodayCardPrompt(plan, ["story_page_length (story[1]: 3 words)"]);
    expect(prompt.system).toContain("story_page_length (story[1]: 3 words)");
    expect(prompt.system).toContain("Each count in brackets is the word count the validator measured");
  });

  it("the prompt bans engine words in ordinary use", () => {
    const prompt = buildTodayCardPrompt(composeDailyInsight(outlookPlanInput()));
    expect(prompt.system).toContain("aspect, degree, sign, house");
  });
});

/**
 * A45 (KI-038 follow-up): length tolerance band, one deterministic trim of over-long text, the good-day formula limit and the
 * leak check for the internal plan's wording. Each rule is tested on the same example page so a change shows up at once.
 */
describe("A45 length band, trim, formula and leak rules", () => {
  const example = (): TodayCardDraft => CARD_EXAMPLE as unknown as TodayCardDraft;
  /** A sentence of exactly n words (no digits, no hedges, no formula phrase). */
  const sentence = (n: number): string => `${Array.from({ length: n }, () => "steady").join(" ")}.`;
  const question = (n: number): string => `${Array.from({ length: n - 1 }, () => "steady").join(" ")}?`;
  const withStory = (index: number, page: string): TodayCardDraft => {
    const story = [...(example().story as unknown as string[])];
    story[index] = page;
    return { ...example(), story };
  };
  const codesOf = (d: TodayCardDraft): string[] => validateTodayCard(d, sources(), { outlook: true }).map((v) => v.code);

  it("accepts a story page 15 words over its target maximum, inside the tolerance band", () => {
    const page = [sentence(25), sentence(25), sentence(20)].join(" ");
    expect(words(page)).toBe(70);
    expect(codesOf(withStory(1, page))).not.toContain("story_page_length");
  });

  it("rejects a story page outside the band (191 words, and 19 words)", () => {
    expect(codesOf(withStory(1, [sentence(64), sentence(64), sentence(63)].join(" ")))).toContain("story_page_length");
    expect(codesOf(withStory(1, [sentence(10), sentence(9)].join(" ")))).toContain("story_page_length");
  });

  it("the band for teaser and headline: 19 to 56 words and 3 to 11 words pass, outside those fail", () => {
    const teaserOf = (n: number): string => `shared draft ${Array.from({ length: n - 2 }, () => "steady").join(" ")}.`;
    const headlineOf = (n: number): string => `${Array.from({ length: n - 1 }, () => "steady").join(" ")} today`;
    expect(words(teaserOf(56))).toBe(56);
    expect(codesOf({ ...example(), teaser: teaserOf(56) })).not.toContain("teaser_length");
    expect(codesOf({ ...example(), teaser: teaserOf(57) })).toContain("teaser_length");
    expect(codesOf({ ...example(), teaser: teaserOf(19) })).not.toContain("teaser_length");
    expect(codesOf({ ...example(), teaser: teaserOf(18) })).toContain("teaser_length");
    expect(codesOf({ ...example(), headline: headlineOf(11) })).not.toContain("headline_length");
    expect(codesOf({ ...example(), headline: headlineOf(12) })).toContain("headline_length");
    expect(codesOf({ ...example(), headline: headlineOf(3) })).not.toContain("headline_length");
    expect(codesOf({ ...example(), headline: headlineOf(2) })).toContain("headline_length");
  });

  it("trims an over-long story page at a sentence boundary to the last sentence that fits", () => {
    const page = [sentence(50), sentence(50), sentence(50), sentence(50)].join(" ");
    const fitted = fitTodayDraftLengths(withStory(1, page));
    expect(fitted.story[1]).toBe([sentence(50), sentence(50), sentence(50)].join(" "));
    expect(words(fitted.story[1] as string)).toBe(150);
  });

  it("on the closing-question page, removes the sentence before the question and keeps the question", () => {
    const page = [sentence(50), sentence(50), sentence(50), sentence(50), question(10)].join(" ");
    const fitted = fitTodayDraftLengths(withStory(3, page));
    expect(fitted.story[3]).toBe([sentence(50), sentence(50), sentence(50), question(10)].join(" "));
    expect(codesOf(fitted)).not.toContain("story_no_question");
  });

  it("never trims below the target minimum and never cuts a sentence", () => {
    const page = [sentence(100), sentence(100)].join(" "); // 200 words; dropping the last sentence leaves 100, below 110
    expect(fitTodayDraftLengths(withStory(1, page)).story[1]).toBe(page);
  });

  it("leaves text inside the band exactly as written", () => {
    const page = [sentence(25), sentence(25), sentence(20)].join(" ");
    expect(fitTodayDraftLengths(withStory(1, page)).story[1]).toBe(page);
  });

  it("the repetition limit: two uses of the good-day formula pass, three fail", () => {
    const two = codesOf(example());
    expect(two).not.toContain("formulaic_wording");
    const three = codesOf({ ...example(), area_lines: { ...example().area_lines, work: "A good day to review the draft.", home: "A good day to clear the desk." } });
    expect(three).toContain("formulaic_wording");
  });

  it("rejects the internal plan's wording in any field", () => {
    expect(codesOf(withStory(2, "Your intention for today is to reflect on the draft, and a quieter pace suits that. " + sentence(30)))).toContain("internal_plan_wording");
    expect(codesOf({ ...example(), area_lines: { ...example().area_lines, work: "Your focus is set to reflect on your career." } })).toContain("internal_plan_wording");
  });

  it("the prompt tells the model the labels are context, and names the wording rules", () => {
    const prompt = buildTodayCardPrompt(composeDailyInsight(outlookPlanInput()));
    expect(prompt.system).toContain("Internal labels");
    expect(prompt.system).toContain("Never write \"intention\"");
    expect(prompt.system).toContain("at most twice");
  });
});

const words = (text: string): number => countWords(text);

describe("A45 missing-material wording and how-the-page-was-built wording", () => {
  const example = (): TodayCardDraft => CARD_EXAMPLE as unknown as TodayCardDraft;
  const codesOf = (d: TodayCardDraft): string[] => validateTodayCard(d, sources(), { outlook: true }).map((v) => v.code);
  it.each([
    "No specific note came through today, so the page works from the direction you have set.",
    "There is no specific note or goal in front of us today.",
    "The page starts from the shape of the day itself.",
    "Without a specific note to draw from, the page rests on what this stretch suggests.",
  ])("rejects the leaked wording: %s", (text) => {
    const story = [...(example().story as unknown as string[])];
    story[1] = `${text} ${story[1]}`;
    expect(codesOf({ ...example(), story })).toContain("internal_plan_wording");
  });
  it("the prompt bans describing missing material", () => {
    const prompt = buildTodayCardPrompt(composeDailyInsight(outlookPlanInput()));
    expect(prompt.system).toContain("Missing material");
    expect(prompt.system).toContain("no note");
  });
});
