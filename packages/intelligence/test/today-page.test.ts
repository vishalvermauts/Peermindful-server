import { describe, expect, it } from "vitest";
import {
  buildTodayCardPrompt, CARD_EXAMPLE, cardUsesGoal, cardValidationContext, cardWhy, catalogueUses, composeDailyInsight, countWords, DAY_LINES, dayBrief, dayFlavour, dayNote,
  deriveDayOutlook, expressTodayCard, fallbackTodayCard, fitTodayDraftLengths, GatewayError, keepSentences, leansBack, repairTodayDraft, validateTodayCard,
  type CardViolationCode, type ContinuityFact, type InsightPlan, type ModelGateway, type ModelRequest, type ModelResponse, type TimingDay, type TodayCardDraft,
} from "../src/index.js";
import { baseInput, careerGoal, theme } from "./fixtures.js";

/** Golden-persona baseline, Today page: rejected drafts are repaired, fallback pages claim only what they show. */

const DATE = "2026-12-22";
function plan(over: Parameters<typeof baseInput>[0] = {}): InsightPlan {
  const days: TimingDay[] = [{ date: DATE, themes: [theme("t", { guidanceKind: "act", allowedGuidanceKinds: ["act"], strength: 0.8 })] }];
  return composeDailyInsight(baseInput({
    today: DATE, memories: [], patterns: [], checkIns: [], timing: undefined,
    dayOutlook: deriveDayOutlook(days, DATE) ?? undefined, preferences: { timingEnabled: true, allowGeneralThemes: false }, ...over,
  }));
}

const PHRASE = "product role";
const draftFor = (p: InsightPlan, over: Partial<TodayCardDraft> = {}): TodayCardDraft => ({
  ...(CARD_EXAMPLE as unknown as TodayCardDraft),
  area: dayBrief(p).area,
  teaser: `You may want the move into a ${PHRASE} to be right and want it done, both at once. Today could favour a first step, since the part you are circling is smaller than it feels.`,
  highlight_phrase: PHRASE,
  ...over,
});
function setup(over: Parameters<typeof baseInput>[0] = {}) {
  const p = plan(over);
  const sources = buildTodayCardPrompt(p).sources;
  const context = cardValidationContext(p, sources);
  const key = [...sources.keys()][0] as string;
  const good = draftFor(p, { highlight_source: key });
  const codes = (d: TodayCardDraft): CardViolationCode[] => validateTodayCard(d, sources, context).map((v) => v.code);
  return { p, sources, context, good, codes };
}

/** Replies are used in order; a missing one is a gateway failure. */
function scripted(replies: readonly TodayCardDraft[]): ModelGateway {
  let n = 0;
  return {
    async generate<T>(req: ModelRequest<T>): Promise<ModelResponse<T>> {
      const next = replies[n++];
      if (next === undefined) throw new GatewayError("unavailable", "no reply");
      const parsed = req.output.parse(next);
      if (!parsed.ok) throw new GatewayError("invalid_output", parsed.error);
      return { output: parsed.value, usage: { inputTokens: 1, outputTokens: 1 }, modelId: "fake", provider: "fake" };
    },
  };
}
const express = (p: InsightPlan, replies: readonly TodayCardDraft[]) => expressTodayCard(p, {
  gateway: scripted(replies), budget: { maxSteps: 2, maxInputTokens: 8000, maxOutputTokens: 4000, timeoutMs: 1000 }, attribution: { feature: "daily_insight", userScope: "u", requestId: "r" }, examples: [],
});

describe("a rejected draft is repaired, not thrown away", () => {
  it("takes the teaser's own casing for a highlight", () => {
    const { p, sources, context, good, codes } = setup();
    const draft = { ...good, highlight_phrase: "Product Role" };
    expect(codes(draft)).toContain("highlight_not_in_teaser");
    const fixed = repairTodayDraft(draft, p, context, false, sources);
    expect(fixed.highlight_phrase).toBe(PHRASE);
    expect(validateTodayCard(fixed, sources, context)).toEqual([]);
  });

  it("drops a highlight that is not in the teaser, and keeps the page", async () => {
    const { p, good } = setup();
    const r = await express(p, [{ ...good, highlight_phrase: "words that are nowhere" }]);
    expect(r.card).toMatchObject({ kind: "full", highlight_phrase: "", headline: good.headline });
    expect(r.attempts).toHaveLength(1);
    expect(r.attempts[0]!.codes).toContain("highlight_not_in_teaser");
  });

  it("keeps a page whose only fault is a recent opening", async () => {
    const opening = CARD_EXAMPLE.story[0].toLowerCase().replace(/[^a-z' ]+/g, " ").trim().split(/\s+/).slice(0, 3).join(" ");
    const { p, good } = setup({ recentCards: [{ date: "2026-12-21", headline: "Something else entirely happened here", try: [], openings: [opening] }] });
    const r = await express(p, [good, good]);
    expect(r.card).toMatchObject({ kind: "full", headline: good.headline });
  });

  it.each([
    ["Open the draft after lunch today", "Open the draft"],
    ["Draft the one short honest ask", undefined],
  ])("trims the long item %s", (item, expected) => {
    const { p, sources, context, good, codes } = setup();
    const draft = { ...good, try: [item, "Name the limit", "Park new ideas"] };
    expect(codes(draft)).toContain("item_length");
    const fixed = repairTodayDraft(draft, p, context, false, sources);
    expect(countWords(fixed.try[0]!)).toBeLessThanOrEqual(5);
    if (expected !== undefined) expect(fixed.try[0]).toBe(expected);
    expect(validateTodayCard(fixed, sources, context)).toEqual([]);
  });

  it("removes a count about the person", () => {
    const { p, sources, context, good, codes } = setup();
    const draft = { ...good, story: [`${good.story[0]} You have circled it three times.`, ...good.story.slice(1)] };
    expect(codes(draft)).toContain("count_tell");
    const fixed = repairTodayDraft(draft, p, context, false, sources);
    expect(fixed.story[0]).not.toContain("three times");
    expect(validateTodayCard(fixed, sources, context)).toEqual([]);
  });

  it("replaces a prediction and keeps the rest of the page, but refuses a page that names the engine", async () => {
    const { p, good } = setup();
    const bad = { ...good, area_lines: { ...good.area_lines, work: "You will get the role." } };
    const card = (await express(p, [bad, bad])).card;
    expect(card).toMatchObject({ kind: "full", headline: good.headline });
    expect(JSON.stringify(card)).not.toContain("You will get the role");
    const leak = { ...good, area_lines: { ...good.area_lines, work: "Your horoscope suggests rest." } };
    expect((await express(p, [leak, leak])).card).toBeNull();
  });

  it("serves the repaired first draft when the retry never comes", async () => {
    const recent = [{ date: "2026-12-21", headline: CARD_EXAMPLE.headline, try: [] }];
    const { p, good } = setup({ recentCards: recent });
    const r = await express(p, [good]); // headline repeats; the second call fails
    expect(r.card).toMatchObject({ kind: "full" });
    expect(r.card!.headline).not.toBe(good.headline);
    expect(r.attempts.map((a) => a.outcome)).toEqual(["rejected_by_validator", "gateway_error"]);
  });
});

describe("no sentence is left pointing at a removed one", () => {
  it.each(["Today sits just ahead of that.", "That is not a weakness.", "This may be why.", "It costs you time.", "Those can wait."])("sees that %s leans back", (s) => {
    expect(leansBack(s)).toBe(true);
  });
  it.each(["This week could be busy.", "It could be a day to make one move.", "You tend to see the whole picture."])("sees that %s stands alone", (s) => {
    expect(leansBack(s)).toBe(false);
  });
  it("drops the dependants of a removed sentence, and only those", () => {
    expect(keepSentences(["Bad one.", "That follows from it.", "You stand here.", "This stays."], (_s, i) => i !== 0)).toEqual(["You stand here.", "This stays."]);
  });
  it("applies to page repair", () => {
    const { p, sources, context, good } = setup();
    const page = `You circled it three times. Today sits just ahead of that. ${good.story[3]}`;
    const fixed = repairTodayDraft({ ...good, story: [good.story[0]!, good.story[1]!, good.story[2]!, page] }, p, context, false, sources);
    expect(fixed.story[3]).not.toContain("ahead of that");
  });
  it("applies to length trimming", () => {
    const filler = "You notice the small things early. ".repeat(31);
    const fitted = fitTodayDraftLengths({ ...(CARD_EXAMPLE as unknown as TodayCardDraft), story: [`${filler}You pause. That pause matters a great deal.`, ...CARD_EXAMPLE.story.slice(1)] });
    expect(fitted.story[0]!.startsWith("You notice")).toBe(true);
    expect(fitted.story[0]).not.toMatch(/early\. That pause/);
  });
});

const fact: ContinuityFact = { day: "today", text: "Today you checked in: mood \"flat\".", words: ["flat", "check"], evidence: { class: "user_stated", sourceId: "ci-1" } };

describe("the authored page and its why", () => {
  it("shows the goal and the latest check-in, passes the validator, and claims exactly those", () => {
    const p = { ...plan(), continuity: [fact] };
    const card = fallbackTodayCard(p)!;
    expect(card.story[0]).toContain(fact.text);
    expect(card.story[1]).toContain(careerGoal.title);
    expect(validateTodayCard({ ...card, highlight_source: "" }, new Map(), cardValidationContext(p, new Map()))).toEqual([]);
    const used = catalogueUses(p, card);
    expect(used).toEqual({ goal: true, checkIn: fact });
    const why = cardWhy(p, { goal: used.goal, checkIn: "today" });
    expect(why).toContain(careerGoal.title);
    expect(why).toContain("check-in from today");
  });
  it("claims neither when the page shows neither", () => {
    const p = plan({ goals: [] });
    expect(catalogueUses(p, fallbackTodayCard(p)!)).toEqual({ goal: false, checkIn: null });
    expect(cardWhy(p, { goal: false, checkIn: null })).toContain("your Building stretch");
  });
  it("tells whether a written page draws on the goal", () => {
    const p = plan();
    expect(cardUsesGoal(p, { teaser: "The move into a product role may be closer.", story: [] })).toBe(true);
    expect(cardUsesGoal(p, { teaser: "You may want a quiet day.", story: [] })).toBe(false);
  });
});

describe("the reading", () => {
  it("turns the lens per person and keeps it stable", () => {
    const p = plan();
    const lenses = ["a", "b", "c", "d"].map((personSeed) => dayBrief({ ...p, personSeed }).lens);
    expect(new Set(lenses).size).toBeGreaterThan(1);
    expect(dayBrief({ ...p, personSeed: "a" }).lens).toBe(lenses[0]);
  });
  it("tells the model to open on the person and to keep to one theme", () => {
    const { system, user } = buildTodayCardPrompt({ ...plan(), personSeed: "member-secret" });
    expect(system).toContain("opens on something this person does");
    expect(system).toContain("never mention a second or slower theme");
    expect(user).toContain("mention_longer_theme");
    expect(user).not.toContain("member-secret");
  });
});

describe("the week strip", () => {
  const week = Array.from({ length: 7 }, (_, i) => `2027-03-0${i + 1}`);
  const lines = (seed: string) => week.map((date) => dayFlavour({ date, label: "Pausing" }, "Preparing", "relationships", seed));
  it("never repeats inside a week, differs between people and is stable", () => {
    expect(new Set(lines("a")).size).toBe(7);
    expect(lines("a")).not.toEqual(lines("b"));
    expect(lines("a")).toEqual(lines("a"));
    expect(dayNote({ date: week[0]!, label: "Pausing" }, undefined, "a")).not.toBe(dayNote({ date: week[0]!, label: "Pausing" }, undefined, "b"));
  });
  it("names the kind of day in a few words, without repeating the stretch or the part of life on every row", () => {
    expect(lines("a")[0]).toMatch(/^Quieter day: [a-z]/);
    for (const line of lines("a")) {
      expect(line).not.toMatch(/within|stretch|\{where\}|in how you|with the people|in the plans/);
      expect(line.length).toBeLessThanOrEqual(48);
    }
    expect(dayFlavour({ date: week[0]!, label: "Pausing" }, "Pausing")).toMatch(/^Quieter day: /);
  });
  it("uses no engine words or contractions", () => {
    expect(Object.values(DAY_LINES).flat().join(" ")).not.toMatch(/\b(?:sign|planet|aspect|house|degree)\b|['\u2019]/i);
  });
});
