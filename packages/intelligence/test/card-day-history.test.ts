import { describe, expect, it } from "vitest";
import {
  calendarContext, CARD_EXAMPLE, cardValidationContext, composeDailyInsight, deriveDayOutlook, expressTodayCard, fallbackTodayCard, fixArticles, GatewayError,
  isNearDuplicateHeadline, isRestDay, pageOpening, plainBackgroundWords, pushesWork, repairTodayDraft, buildTodayCardPrompt, TODAY_CATALOGUE, validateTodayCard,
  type CardSource, type CardValidationContext, type ComposeBase, type ModelGateway, type ModelRequest, type ModelResponse, type TodayCardDraft,
  type TimingDay,
} from "../src/index.js";
import { baseInput, theme } from "./fixtures.js";

/** KI-057 (repair and catalogue card), KI-058 (repeats), KI-059 (invented past), KI-060 (calendar), KI-067 (a and an). */

const example = CARD_EXAMPLE as unknown as TodayCardDraft;
const sources = new Map<string, CardSource>([["E1", { key: "E1", ref: { class: "user_stated", sourceId: "goal-1" }, texts: ["Finish the shared draft"] }]]);
const clean: CardValidationContext = { outlook: true };
const codes = (draft: TodayCardDraft, context: CardValidationContext): string[] => [...new Set(validateTodayCard(draft, sources, context).map((v) => v.code))];
const noWords = { hasWords: false, hasActivity: false, daysAgo: [], texts: [] };

function outlookPlan(over: Partial<ComposeBase> = {}, date = "2026-12-22", kind: "act" | "rest" | "prepare" | "review" | "reflect" | "reach_out" = "act") {
  const days: TimingDay[] = [{ date, themes: [theme("t", { guidanceKind: kind, allowedGuidanceKinds: [kind], strength: 0.8 })] }];
  return composeDailyInsight(baseInput({
    today: date, goals: [], memories: [], patterns: [], checkIns: [], timing: undefined,
    dayOutlook: deriveDayOutlook(days, date) ?? undefined, preferences: { timingEnabled: true, allowGeneralThemes: false }, ...over,
  }));
}

describe("calendar", () => {
  it.each([
    ["2026-12-25", "AU", "Friday", false, "Christmas Day"],
    ["2026-12-26", "GB", "Saturday", true, "Boxing Day"],
    ["2026-12-28", "GB", "Monday", false, "Boxing Day (holiday)"],
    ["2026-12-28", "AU", "Monday", false, "Boxing Day (holiday)"],
    ["2027-12-27", "GB", "Monday", false, "Christmas Day (holiday)"],
    ["2027-12-28", "GB", "Tuesday", false, "Boxing Day (holiday)"],
    ["2027-12-31", "US", "Friday", false, "New Year's Day (holiday)"],
    ["2027-07-05", "US", "Monday", false, "Independence Day (holiday)"],
    ["2026-01-26", "IN", "Monday", false, "Republic Day"],
    ["2026-10-02", "IN", "Friday", false, "Gandhi Jayanti"],
    ["2026-12-28", "IN", "Monday", false, null],
    ["2027-01-01", "IN", "Friday", false, null],
    ["2026-12-25", "FR", "Friday", false, null],
    ["2026-12-22", null, "Tuesday", false, null],
  ])("%s in %s", (date, country, weekday, weekend, holiday) => {
    expect(calendarContext(date, country)).toEqual({ weekday, weekend, holiday });
  });
  it("treats weekends and holidays as rest days", () => {
    expect(isRestDay(calendarContext("2026-12-22", "AU"))).toBe(false);
    expect(isRestDay(calendarContext("2026-12-25", "AU"))).toBe(true);
    expect(isRestDay(calendarContext("2026-12-27", null))).toBe(true);
  });
});

describe("rest days (KI-060)", () => {
  it.each(["Send the prepared piece", "Send prepared work", "Submit the form", "Ask for feedback", "Email your manager", "Deliver the draft"])("work push: %s", (text) => {
    expect(pushesWork(text)).toBe(true);
  });
  it.each(["Send the honest text", "Send a photo home", "Call a friend", "Leave work emails unread", "No need to send anything", "Finish the chapter you enjoy", "What would you send tomorrow?"])("not a work push: %s", (text) => {
    expect(pushesWork(text)).toBe(false);
  });
  it("rejects a work push on a rest day but not in the skip list, and not on a working day", () => {
    const page = { ...example, area_lines: { ...example.area_lines, people: "Try a short walk with someone you like." } };
    const draft = { ...page, try: ["Send prepared work", "Short focused block", "Park new ideas"] };
    expect(codes(draft, { ...clean, restDay: true })).toContain("rest_day_work");
    expect(codes(draft, { ...clean, restDay: false })).not.toContain("rest_day_work");
    expect(codes({ ...page, skip: ["Sending work today", "Polishing early", "Checking messages"] }, { ...clean, restDay: true })).not.toContain("rest_day_work");
  });
  it("is not a rest day when the person wrote about work that day", () => {
    const calendar = calendarContext("2026-12-26", "GB");
    const about = (text: string) => outlookPlan({ calendar, notes: [{ id: "n", source: "check_in", at: "2026-12-26T08:00:00.000Z", text }] }, "2026-12-26");
    expect(cardValidationContext(about("The client deadline moved to today"), sources).restDay).toBe(false);
    expect(cardValidationContext(about("Slept in and made pancakes"), sources).restDay).toBe(true);
  });
  it("puts the calendar in the prompt", () => {
    const prompt = buildTodayCardPrompt(outlookPlan({ calendar: calendarContext("2026-12-25", "AU") }, "2026-12-25"));
    expect(prompt.user).toContain('"holiday":"Christmas Day"');
    expect(prompt.user).toContain('"rest_day":true');
  });
});

describe("invented past (KI-059)", () => {
  const context = { ...clean, history: noWords };
  const withHeadline = (headline: string): TodayCardDraft => ({ ...example, headline });
  const base = { ...example, teaser: example.teaser.replace(" you mentioned", ""), story: [example.story[0]!, example.story[1]!.replace("You wrote that", "Your goal means that").replace("the note you wrote", "one plain note"), example.story[2]!, example.story[3]!] };

  it("the neutral page is clean", () => expect(codes(base, context)).not.toContain("past_claim"));
  it.each([
    "Say the thing you kept softening yesterday", "Take the step you keep deferring", "Say the thing you have been softening",
    "Return to what you said before", "Pick up where last night ended", "Finish what last week started", "Finish the draft you've put off", "Try what you have been curious about", "Reach someone you have been meaning to",
  ])("rejects: %s", (headline) => {
    expect(codes({ ...base, headline }, context)).toContain("past_claim");
  });
  it.each([
    "Finish the last section before lunch", "If you keep adding tasks, pause", "Say what you mean today", "Notice what you tend to skip",
    "Give the task a lasting finish", "Plan before you have been asked twice",
  ])("allows: %s", (headline) => {
    expect(codes({ ...base, headline: withHeadline(headline).headline }, context)).not.toContain("past_claim");
  });
  it("allows what a dated note supports and nothing older or newer", () => {
    const history = { hasWords: true, hasActivity: true, daysAgo: [1], texts: ["I dodged the call"] };
    expect(codes({ ...base, headline: "Make the call you mentioned yesterday" }, { ...clean, history })).not.toContain("past_claim");
    expect(codes({ ...base, headline: "Make the call from last week" }, { ...clean, history })).toContain("past_claim");
  });
  it("allows \"you said\" about a goal they wrote, and rejects it about anything else", () => {
    const history = { ...noWords, texts: ["Update my CV and send two applications"] };
    const teaser = (t: string): TodayCardDraft => ({ ...base, teaser: t });
    expect(codes(teaser("You said you want to update the CV, and today may be a good moment to begin that with one small and simple step."), { ...clean, history })).not.toContain("past_claim");
    expect(codes(teaser("You said your manager keeps ignoring you, and today may be a good moment to raise it with them calmly."), { ...clean, history })).toContain("past_claim");
    expect(codes(teaser("The CV keeps coming up in your notes, and today may be a good moment to begin with one small simple step."), { ...clean, history })).toContain("past_claim");
    expect(codes(teaser("You have been putting off the CV, and today may be a good moment to begin with one small and simple step."), { ...clean, history })).toContain("past_claim");
  });
  it("accepts the shared example page for someone with no history at all", () => {
    expect(codes(example, { ...clean, history: noWords })).not.toContain("past_claim");
  });
  it("allows a time word the person used themselves", () => {
    const history = { ...noWords, texts: ["Finish last week's report"] };
    expect(codes({ ...base, headline: "Close out last week's report" }, { ...clean, history })).not.toContain("past_claim");
  });
});

describe("repetition (KI-058)", () => {
  it.each([
    ["Say the thing you have been softening", "Say the thing you kept softening yesterday"],
    ["Take the visible step you keep deferring", "Take one visible step today"],
  ])("near-duplicate: %s / %s", (a, b) => expect(isNearDuplicateHeadline(a, b)).toBe(true));
  it.each([
    ["Finish one thing before starting another", "Finish the draft before lunch"],
    ["A short hello could open a door", "Ease the pace and refill your energy"],
  ])("different: %s / %s", (a, b) => expect(isNearDuplicateHeadline(a, b)).toBe(false));

  const card = (headline: string, items: string[]) => ({ date: "2026-12-20", headline, try: items });
  it("rejects a repeated headline and an item already used twice; once is allowed", () => {
    const once = [card("You are nearer the end than you think", ["Close one section", "x", "y"])];
    expect(codes(example, { ...clean, recent: once })).toEqual(["headline_repeat"]);
    const twice = [card("A", ["Close one section"]), card("B", ["Close a section"])];
    expect(codes(example, { ...clean, recent: twice })).toContain("try_repeat");
  });
  it("shows the model the recent pages", () => {
    const prompt = buildTodayCardPrompt(outlookPlan({ recentCards: [card("Review open commitments first", ["Review open commitments"])] }));
    expect(prompt.user).toContain("recent_pages");
    expect(prompt.user).toContain("Review open commitments first");
  });
});

describe("a and an (KI-067)", () => {
  it.each([
    ["Take a honest look", "Take an honest look"], ["Give it a hour", "Give it an hour"], ["A easy start", "An easy start"],
    ["Send an quick note", "Send a quick note"], ["It is an unique day", "It is a unique day"], ["Be an user", "Be a user"],
  ])("%s", (wrong, right) => expect(fixArticles(wrong)).toBe(right));
  it.each(["An honest heir to an honour", "A one-off, a unique user", "An uninterrupted hour", "Choose plan A or B", "Send an SMS", "A European trip", "A useful usual step", "An understated start"])("leaves %s", (text) => {
    expect(fixArticles(text)).toBe(text);
  });
  it("is a validator violation, outside the user's own quoted phrase", () => {
    expect(codes({ ...example, try: ["Take a honest look", "Short focused block", "Park new ideas"] }, clean)).toContain("article_grammar");
    expect(fixArticles("you wrote a honest thing, a honest one", "a honest thing")).toBe("you wrote a honest thing, an honest one");
  });
});

describe("catalogue card and repair (KI-057)", () => {
  const kinds = ["prepare", "act", "reach_out", "reflect", "rest", "review"] as const;
  const calendars = ["2026-12-22", "2026-12-26"];

  it("every kind of day, over many days, gives a page that passes the validator with a strict context", () => {
    for (const kind of kinds) {
      for (let d = 1; d <= 28; d += 1) {
        const date = `2027-03-${String(d).padStart(2, "0")}`;
        const plan = outlookPlan({ calendar: calendarContext(date, "GB") }, date, kind);
        const card = fallbackTodayCard(plan)!;
        const context = cardValidationContext(plan, new Map());
        expect(validateTodayCard({ ...card, highlight_source: "" }, new Map(), context), `${kind} ${date}`).toEqual([]);
      }
    }
  });
  it("every authored string passes wherever it can appear", () => {
    const context: CardValidationContext = { outlook: true, history: noWords };
    for (const pack of Object.values(TODAY_CATALOGUE)) {
      const page = (over: Partial<TodayCardDraft>): TodayCardDraft => ({
        area: pack.area, headline: pack.headlines[0]!, teaser: pack.teasers[0]!, highlight_phrase: "", highlight_source: "",
        story: [...pack.story], try: pack.tryItems.slice(0, 3), skip: pack.skipItems.slice(0, 3), area_lines: { ...pack.areaLines }, ...over,
      });
      for (const headline of pack.headlines) expect(validateTodayCard(page({ headline }), new Map(), context)).toEqual([]);
      for (const teaser of pack.teasers) expect(validateTodayCard(page({ teaser }), new Map(), context)).toEqual([]);
      for (let i = 0; i < pack.tryItems.length; i += 3) expect(validateTodayCard(page({ try: [0, 1, 2].map((n) => pack.tryItems[(i + n) % pack.tryItems.length]!) }), new Map(), context)).toEqual([]);
      for (let i = 0; i < pack.skipItems.length; i += 3) expect(validateTodayCard(page({ skip: pack.skipItems.slice(i, i + 3) }), new Map(), context)).toEqual([]);
    }
    for (const id of ["rest_day", "rest", "connect", "reflect"] as const) {
      const pack = TODAY_CATALOGUE[id];
      for (const text of [...pack.headlines, ...pack.teasers, ...pack.story, ...pack.tryItems, ...Object.values(pack.areaLines)]) expect(pushesWork(text), text).toBe(false);
    }
  });
  it("does not repeat a headline on consecutive days when history is kept, and limits try items", () => {
    const recent: { date: string; headline: string; try: string[] }[] = [];
    for (let d = 1; d <= 7; d += 1) {
      const date = `2027-03-0${d}`;
      const card = fallbackTodayCard(outlookPlan({ recentCards: [...recent] }, date, "act"))!;
      expect(recent.slice(0, 2).map((r) => r.headline)).not.toContain(card.headline);
      for (const item of card.try) expect(recent.filter((r) => r.try.includes(item)).length).toBeLessThan(2);
      recent.unshift({ date, headline: card.headline, try: [...card.try] });
    }
  });
  it("is null for a blank plan", () => {
    expect(fallbackTodayCard(composeDailyInsight(baseInput({ safety: { crisis: true } })))).toBeNull();
  });

  const plan = outlookPlan();
  const context: CardValidationContext = { outlook: true, history: noWords, restDay: false, recent: [] };
  const neutral: TodayCardDraft = {
    ...TODAY_CATALOGUE.act, headline: "The thing within reach may matter most", teaser: TODAY_CATALOGUE.act.teasers[0]!, highlight_phrase: "", highlight_source: "",
    story: [...CARD_EXAMPLE.story], try: ["Draft one page", "Start a timer", "Close one loop"], skip: ["Planning all day", "Polishing too early", "Checking feeds first"],
    area_lines: { ...TODAY_CATALOGUE.act.areaLines }, area: "work",
  };
  it.each<[string, Partial<TodayCardDraft>]>([
    ["item_length", { try: ["Draft the one short honest ask", "Start", "Close one loop"] }],
    ["high_stakes_outlook", { skip: ["Signing a loan", "Polishing too early", "Checking feeds first"] }],
    ["internal_plan_wording", { teaser: `${neutral.teaser} Your intention for today is set.` }],
    ["story_no_question", { story: [neutral.story[0]!, neutral.story[1]!, neutral.story[2]!, "What could you finish in one sitting today? Adjust the size and try again when it suits you, because a smaller block is still a block and it counts for something real in the end of the week."] }],
    ["article_grammar", { try: ["Take a honest look", "Start a timer", "Close one loop"] }],
    ["past_claim", { teaser: `${neutral.teaser} You said this mattered yesterday.` }],
  ])("repairs %s", (code, over) => {
    const draft = { ...neutral, ...over };
    expect(validateTodayCard(draft, new Map(), context).map((v) => v.code)).toContain(code);
    expect(validateTodayCard(repairTodayDraft(draft, plan, context), new Map(), context)).toEqual([]);
  });
  it("adds a hedge when the teaser and page 3 have none", () => {
    const draft = { ...neutral, teaser: "A day for doing suits one small action. Picking one task and working on it for a short, steady stretch is enough to get things moving along again without any long plan.", story: [neutral.story[0]!, neutral.story[1]!, TODAY_CATALOGUE.act.story[2]!.replace("could make", "makes"), neutral.story[3]!] };
    expect(validateTodayCard(draft, new Map(), context).map((v) => v.code)).toContain("hedge_missing");
    expect(validateTodayCard(repairTodayDraft(draft, plan, context), new Map(), context)).toEqual([]);
  });
  it("swaps a closing question that pushes work, on the last attempt only", () => {
    const rest = { ...context, restDay: true };
    const page = `${neutral.story[3]!.slice(0, neutral.story[3]!.lastIndexOf(". ") + 1)} Which report could you submit today?`;
    const draft = { ...neutral, story: [neutral.story[0]!, neutral.story[1]!, neutral.story[2]!, page] };
    expect(repairTodayDraft(draft, plan, rest).story[3]).toContain("submit");
    expect(repairTodayDraft(draft, plan, rest, true).story[3]).not.toContain("submit");
  });
  it("replaces a repeated headline only on the last attempt", () => {
    const recent = [{ date: "2026-12-21", headline: neutral.headline, try: [] }];
    const withRecent = { ...context, recent };
    expect(repairTodayDraft(neutral, plan, withRecent).headline).toBe(neutral.headline);
    expect(repairTodayDraft(neutral, plan, withRecent, true).headline).not.toBe(neutral.headline);
  });
  it("completes a short closing page and a page that loses an invented sentence", () => {
    const short = { ...neutral, story: [neutral.story[0]!, neutral.story[1]!, neutral.story[2]!, "Rest and people may suit today more than tasks. Which person would you most like to give some time to before the year turns?"] };
    const repaired = repairTodayDraft(short, plan, context);
    expect(validateTodayCard(repaired, new Map(), context)).toEqual([]);
    expect(repaired.story[3]!.endsWith("?")).toBe(true);
    const invented = { ...neutral, story: [neutral.story[0]!, "A small start may be easier than it looks from here, and it need not take long. Pick something with a clear end. It is someone you have been meaning to reach.", neutral.story[2]!, neutral.story[3]!] };
    expect(validateTodayCard(repairTodayDraft(invented, plan, context), new Map(), context)).toEqual([]);
  });
  it("adds a suggestive sentence to a flat teaser", () => {
    const flat = { ...neutral, headline: "Start with the smallest piece first", teaser: "Today is built for stepping back rather than stepping up. A slower pace leaves room for people and for the small things that are easy to skip in a busy week.", story: [...neutral.story] };
    expect(validateTodayCard(flat, new Map(), context).map((v) => v.code)).toContain("outlook_not_suggestive");
    expect(validateTodayCard(repairTodayDraft(flat, plan, context), new Map(), context)).toEqual([]);
  });
  it("tells the model to write JSON only, and names no-note people's forbidden phrasings", () => {
    const system = buildTodayCardPrompt(plan).system;
    expect(system).toContain("Answer with the JSON object immediately");
    expect(system).toContain("has written no note or message");
  });
  it("never repairs engine vocabulary", () => {
    const draft = { ...neutral, area_lines: { ...neutral.area_lines, energy: "Mercury asks for a slower start." } };
    expect(repairTodayDraft(draft, plan, context)).toBe(draft);
  });
  it("removes a highlight the model made up when there is nothing to quote", async () => {
    const gateway: ModelGateway = {
      async generate<T>(req: ModelRequest<T>): Promise<ModelResponse<T>> {
        const parsed = req.output.parse({ ...neutral, highlight_phrase: "slowing down", highlight_source: "" });
        if (!parsed.ok) throw new GatewayError("invalid_output", parsed.error);
        return { output: parsed.value, usage: { inputTokens: 1, outputTokens: 1 }, modelId: "m", provider: "p" };
      },
    };
    const result = await expressTodayCard(plan, { gateway, budget: { maxInputTokens: 3000, maxOutputTokens: 900, timeoutMs: 1000, maxSteps: 3 }, attribution: { feature: "daily_insight", userScope: "s", requestId: "r" }, examples: [] });
    expect(result.card).toMatchObject({ kind: "full", highlight_phrase: "" });
  });
  const repeating = (draft: TodayCardDraft): { gateway: ModelGateway; calls: () => number } => {
    let calls = 0;
    return {
      calls: () => calls,
      gateway: {
        async generate<T>(req: ModelRequest<T>): Promise<ModelResponse<T>> {
          calls += 1;
          const parsed = req.output.parse(draft);
          if (!parsed.ok) throw new GatewayError("invalid_output", parsed.error);
          return { output: parsed.value, usage: { inputTokens: 1, outputTokens: 1 }, modelId: "m", provider: "p" };
        },
      },
    };
  };
  const budget = { maxInputTokens: 3000, maxOutputTokens: 900, timeoutMs: 1000, maxSteps: 3 };
  const attribution = { feature: "daily_insight", userScope: "s", requestId: "r" } as const;

  it("keeps a card on the last attempt when echoing a recent day is all that is wrong with it (KI-109)", async () => {
    const echoed = { ...plan, recentCards: [{ date: "2026-12-21", headline: "Something else entirely today", try: [], openings: [pageOpening(neutral.story[0]!)] }] };
    const m = repeating(neutral);
    const result = await expressTodayCard(echoed, { gateway: m.gateway, budget, attribution, examples: [] });
    expect(m.calls()).toBe(2);
    expect(result.card?.kind).toBe("full");
    expect(result.attempts.map((a) => [a.outcome, a.codes])).toEqual([["rejected_by_validator", ["opening_repeat"]], ["accepted", ["opening_repeat"]]]);
  });
  it("still refuses the card when something besides a repeat is left on the last attempt", async () => {
    const echoed = { ...plan, recentCards: [{ date: "2026-12-21", headline: "Something else entirely today", try: [], openings: [pageOpening(neutral.story[0]!)] }] };
    const m = repeating({ ...neutral, area_lines: { ...neutral.area_lines, energy: "Mercury asks for a slower start." } });
    const result = await expressTodayCard(echoed, { gateway: m.gateway, budget, attribution, examples: [] });
    expect(result.card).toBeNull();
  });
  it("says the slower cycle plainly instead of refusing \"in the background\" (KI-109)", () => {
    expect(plainBackgroundWords("A slower theme is also running in the background around home.")).toBe("A slower theme is also running underneath around home.");
    expect(plainBackgroundWords({ story: ["Background themes can wait.", "A background cycle, nothing more."] })).toEqual({ story: ["Slower themes can wait.", "A slower cycle, nothing more."] });
  });
  it("accepts a repairable model draft with one call and records what was repaired", async () => {
    let calls = 0;
    const gateway: ModelGateway = {
      async generate<T>(req: ModelRequest<T>): Promise<ModelResponse<T>> {
        calls += 1;
        const parsed = req.output.parse({ ...neutral, try: ["Draft the one short honest ask", "Start a timer", "Close one loop"] });
        if (!parsed.ok) throw new GatewayError("invalid_output", parsed.error);
        return { output: parsed.value, usage: { inputTokens: 1, outputTokens: 1 }, modelId: "m", provider: "p" };
      },
    };
    const result = await expressTodayCard(plan, { gateway, budget: { maxInputTokens: 3000, maxOutputTokens: 900, timeoutMs: 1000, maxSteps: 3 }, attribution: { feature: "daily_insight", userScope: "s", requestId: "r" }, examples: [] });
    expect(calls).toBe(1);
    expect(result.card?.kind).toBe("full");
    expect(result.attempts).toEqual([{ attempt: 1, outcome: "accepted", codes: ["item_length"] }]);
  });
});
