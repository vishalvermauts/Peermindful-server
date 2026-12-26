import { describe, expect, it } from "vitest";
import {
  buildTodayCardPrompt, CARD_EXAMPLE, cardValidationContext, cardWhy, composeDailyInsight, dayBrief, deriveDayOutlook, expressTodayCard, fallbackTodayCard,
  renderInsightTemplate, repairTodayDraft, RESERVE_PAGES, RESERVE_QUESTIONS, RESERVE_TEASER_SENTENCES, splitSentences, validateTodayCard,
  type InsightPlan, type ModelGateway, type ModelRequest, type ModelResponse, type RecentCard, type TimingDay, type TodayCardBody, type TodayCardDraft,
} from "../src/index.js";
import { baseInput, theme } from "./fixtures.js";

/** Day-to-day repetition found in the golden-persona run (2026-12-24), one test per finding, using the repeated strings. */

const day = (n: number): string => `2026-12-${String(20 + n).padStart(2, "0")}`;
const WEEK = [0, 1, 2, 3, 4, 5, 6];
const QUESTION = "What would make the first step feel easier today?";
const TEASER_LINE = "You may want to reach out and want to avoid the awkward feeling, both at once.";
const PAGE_LINE = "You are in the middle of a focused stretch for setting up the groundwork.";

function plan(date: string, recentCards: readonly RecentCard[] = [], personSeed = "member-1", goals?: []): InsightPlan {
  const days: TimingDay[] = [{ date, themes: [theme("t", { guidanceKind: "act", allowedGuidanceKinds: ["act"], strength: 0.8 })] }];
  return {
    ...composeDailyInsight(baseInput({
      today: date, memories: [], patterns: [], checkIns: [], timing: undefined, recentCards, ...(goals === undefined ? {} : { goals }),
      dayOutlook: deriveDayOutlook(days, date) ?? undefined, preferences: { timingEnabled: true, allowGeneralThemes: false },
    })),
    personSeed,
  };
}

const shown = (date: string, card: Pick<TodayCardBody, "headline" | "teaser" | "story" | "try" | "skip">): RecentCard =>
  ({ date, headline: card.headline, try: card.try, skip: card.skip, texts: [card.teaser, ...card.story] });

/** Seven days of one person, each page remembering the ones before it. */
async function week(make: (p: InsightPlan) => Promise<TodayCardBody> | TodayCardBody, goals?: []): Promise<TodayCardBody[]> {
  const recent: RecentCard[] = [];
  const cards: TodayCardBody[] = [];
  for (const n of WEEK) {
    const card = await make(plan(day(n), [...recent], "member-1", goals));
    cards.push(card);
    recent.unshift(shown(day(n), card));
  }
  return cards;
}

/** A model that writes the same page every day. */
const sameEveryDay = (p: InsightPlan, over: Partial<TodayCardDraft> = {}): ModelGateway => ({
  generate: <T>(_r: ModelRequest<T>): Promise<ModelResponse<T>> => Promise.resolve({
    output: { ...(CARD_EXAMPLE as unknown as TodayCardDraft), area: dayBrief(p).area, highlight_phrase: "", highlight_source: "", ...over } as T,
    modelId: "fake", provider: "fake", usage: { inputTokens: 1, outputTokens: 1 },
  }),
});
const written = async (p: InsightPlan, over: Partial<TodayCardDraft>): Promise<TodayCardBody> => {
  const result = await expressTodayCard(p, {
    gateway: sameEveryDay(p, over), budget: { maxInputTokens: 9000, maxOutputTokens: 4000, timeoutMs: 1000, maxSteps: 2 },
    attribution: { feature: "daily_insight", userScope: "u", requestId: "r" }, examples: [],
  });
  return result.card as TodayCardBody;
};

const duplicates = (lines: readonly string[]): string[] => [...new Set(lines.filter((l, i) => lines.indexOf(l) !== i))];

describe("why this timing", () => {
  it("names the stretch and varies across the week", () => {
    const lines = WEEK.map((n) => cardWhy(plan(day(n)), { goal: false, checkIn: null }));
    for (const line of lines) {
      expect(line).toMatch(/your Building stretch/);
      expect(line).not.toContain("your birth details");
    }
    expect(new Set(lines).size).toBeGreaterThanOrEqual(3);
    expect(renderInsightTemplate(plan(day(0)))?.whyText).toContain("your Building stretch");
  });
});

describe("page 4's question", () => {
  it("is not the same repaired question day after day", () => {
    const statement = "Finishing asks you to let something be seen as it is, and that may be the real hesitation.".repeat(2);
    const recent: RecentCard[] = [];
    const asked: string[] = [];
    for (const n of WEEK) {
      const p = plan(day(n), [...recent]);
      const draft = { ...(CARD_EXAMPLE as unknown as TodayCardDraft), area: dayBrief(p).area, story: [...CARD_EXAMPLE.story.slice(0, 3), statement] };
      const repaired = repairTodayDraft(draft, p, cardValidationContext(p, buildTodayCardPrompt(p).sources), true);
      const question = splitSentences(repaired.story[3] as string).at(-1) as string;
      expect(question.endsWith("?")).toBe(true);
      asked.push(question);
      recent.unshift({ date: day(n), headline: `h${n}`, try: [], texts: [question] });
    }
    expect(duplicates(asked)).toEqual([]);
  });

  it("replaces a question the model asks again", async () => {
    const story = [...CARD_EXAMPLE.story.slice(0, 3), `${"You care how it lands, perhaps more than you let on. ".repeat(2)}${QUESTION}`];
    const card = await written(plan(day(1), [{ date: day(0), headline: "x", try: [], texts: [QUESTION] }], "member-1", []), { story });
    expect(card.story[3]).not.toContain(QUESTION);
    expect(card.story[3]?.endsWith("?")).toBe(true);
  });
});

describe("repeated sentences on every served path", () => {
  const teaser = `${TEASER_LINE} Today could favour one short message, since the part you are circling is smaller than it feels from here.`;
  const story = [`${PAGE_LINE} ${CARD_EXAMPLE.story[0]}`, ...CARD_EXAMPLE.story.slice(1)];

  it("drops them from a page kept on the last attempt", async () => {
    const earlier: RecentCard = { date: day(0), headline: "x", try: [], texts: [TEASER_LINE, PAGE_LINE] };
    const card = await written(plan(day(1), [earlier], "member-1", []), { teaser, story });
    expect(card.teaser).not.toContain("awkward feeling");
    expect(card.story.join(" ")).not.toContain("setting up the groundwork");
  });

  it("never serves the same sentence twice from a model that repeats itself all week", async () => {
    const cards = await week((p) => written(p, { teaser, story }), []);
    expect(duplicates(cards.flatMap((c) => splitSentences(c.teaser)))).toEqual([]);
    expect(duplicates(cards.flatMap((c) => c.story.flatMap((s) => splitSentences(s))))).toEqual([]);
  });

  it("turns the authored page's sentences across a week, and each page stays sound", async () => {
    const cards = await week((p) => {
      const card = fallbackTodayCard(p)!;
      expect(validateTodayCard({ ...card, highlight_source: "" }, new Map(), cardValidationContext(p, new Map()))
        .filter((v) => !["headline_repeat", "opening_repeat", "try_repeat", "skip_repeat"].includes(v.code))).toEqual([]);
      return card;
    });
    expect(duplicates(cards.flatMap((c) => splitSentences(c.teaser)))).toEqual([]);
    expect(duplicates(cards.flatMap((c) => c.story.flatMap((s) => splitSentences(s))))).toEqual([]);
  });

  it("starts different people at different places", () => {
    const pages = ["a", "b", "c"].map((who) => fallbackTodayCard(plan(day(0), [], who))!.story[0]);
    expect(new Set(pages).size).toBeGreaterThan(1);
  });
});

describe("try and skip items", () => {
  it("shows an item at most twice in seven days", async () => {
    const over = { try: ["Send a message", "Clear one surface", "Ask a question"], skip: ["Putting it off", "Waiting for perfection", "Avoiding the call"] };
    const cards = await week((p) => written(p, over), []);
    for (const list of ["try", "skip"] as const) {
      const all = cards.flatMap((c) => [...c[list]]);
      for (const item of all) expect(all.filter((i) => i === item).length, item).toBeLessThanOrEqual(2);
    }
  });
});

describe("the reserve wording", () => {
  // No goal, note or past of any kind, on a rest-leaning and a push-leaning day: what every line must survive.
  const contexts = (["rest", "act"] as const).map((kind) => {
    const days: TimingDay[] = [{ date: day(0), themes: [theme("t", { guidanceKind: kind, allowedGuidanceKinds: [kind], strength: 0.8 })] }];
    const p = composeDailyInsight(baseInput({ today: day(0), goals: [], memories: [], patterns: [], checkIns: [], timing: undefined, dayOutlook: deriveDayOutlook(days, day(0)) ?? undefined, preferences: { timingEnabled: true, allowGeneralThemes: false } }));
    const { brief: _brief, ...context } = cardValidationContext(p, new Map());
    return { ...context, restDay: true };
  });
  const faults = (over: Partial<TodayCardDraft>, field: string): string[] => contexts.flatMap((c) =>
    validateTodayCard({ ...(CARD_EXAMPLE as unknown as TodayCardDraft), highlight_phrase: "", ...over }, new Map(), { ...c, highlightDropped: true })
      .filter((v) => v.field === field || v.field === "outlook").map((v) => `${v.code} ${JSON.stringify(over)}`));
  const page = (i: number, text: string): Partial<TodayCardDraft> => ({ story: CARD_EXAMPLE.story.map((s, at) => (at === i ? text : s)) });

  it("passes the validator line by line", () => {
    const found = [
      ...RESERVE_PAGES.slice(0, 3).flatMap((units, i) => units.flatMap((u) => faults(page(i, u), `story[${i}]`))),
      ...RESERVE_PAGES[3].flatMap((statement, n) => faults(page(3, `${statement} ${RESERVE_QUESTIONS.any[n % RESERVE_QUESTIONS.any.length]}`), "story[3]")),
      ...Object.values(RESERVE_QUESTIONS).flat().flatMap((q) => faults(page(3, `${RESERVE_PAGES[3][0]} There is room to think about it first, and no answer is owed to anyone today. ${q}`), "story[3]")),
      ...RESERVE_TEASER_SENTENCES.flatMap((line) => faults({ teaser: `${line} ${RESERVE_TEASER_SENTENCES[0]}` }, "teaser")),
    ];
    expect(found).toEqual([]);
  });
});
