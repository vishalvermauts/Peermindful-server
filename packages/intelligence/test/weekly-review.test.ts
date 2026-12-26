import { describe, expect, it } from "vitest";
import {
  authoredWeeklyReview, generateWeeklyReview, loggedDates, repairWeeklyReview, validateWeeklyReview, weekScore, weeklyReviewPrompt, weeklyReviewWords,
  containsAstrologyTerm, weeklyReviewFloor, WEEKLY_REVIEW_MIN_WORDS, type ModelGateway, type ModelRequest, type ModelResponse, type WeekDayRecord, type WeekMaterial, type WeeklyReviewText,
} from "../src/index.js";

const day = (date: string, over: Partial<WeekDayRecord> = {}): WeekDayRecord => ({ date, headline: null, mood: null, energy: null, note: null, area: null, checkedIn: false, verdict: null, ...over });
const logged = (date: string, note: string, over: Partial<WeekDayRecord> = {}): WeekDayRecord => day(date, { note, checkedIn: true, area: "Work and study", headline: "A small start may count", ...over });

/** Monday 14 to Sunday 20 December 2026. Tuesday, Friday and Sunday have nothing. */
const material = (over: Partial<WeekMaterial> = {}): WeekMaterial => ({
  days: [
    logged("2026-12-14", "The budget spreadsheet is still half done.", { mood: "Low", verdict: "partly" }),
    day("2026-12-15"),
    logged("2026-12-16", "Good hour on the grant this morning.", { mood: "Good", verdict: "yes" }),
    logged("2026-12-17", "I keep rewriting the first paragraph."),
    day("2026-12-18"),
    logged("2026-12-19", "Family visiting, no time for the application.", { verdict: "no" }),
    day("2026-12-20"),
  ],
  steps: [
    { title: "Draft the summary", goal: "Finish the grant application", status: "done", date: "2026-12-16" },
    { title: "Ask Jo to read it", goal: "Finish the grant application", status: "waiting", date: null },
  ],
  goals: ["Finish the grant application"],
  ahead: ["21", "22", "23", "24", "25", "26", "27"].map((d, i) => ({ date: `2026-12-${d}`, leaning: i === 0 ? "outward" as const : i === 5 ? "quiet" as const : "between" as const })),
  memoryAllowed: true,
  ...over,
});

const good: WeeklyReviewText = {
  headline: "A week where the grant moved on Wednesday after a slow Monday.",
  opening: "The week opened on Monday with the spreadsheet still half done and a low mood beside it. By Wednesday the tone had changed: you wrote that you had a “good hour on the grant”, and you said the page fitted. Thursday brought you back to the first paragraph, rewriting it again, and on Saturday family came to stay. None of this reads as a week that stalled. It reads as one with a clear high point in the middle and a gentle slope on either side of it. The hour on the grant is the detail that stands apart, because it is the only time you described the work as going well. Around it, the notes speak of a half-finished sheet, a paragraph that would not settle and a house with visitors in it, each of which took some of the room the work might have had.",
  themes: [{ title: "The grant application", detail: "The application ran through Monday, Wednesday, Thursday and Saturday, first as a spreadsheet, then as a good hour, then as a paragraph that would not settle, and finally as something there was no room for.", days: ["2026-12-14", "2026-12-16"] }],
  moved: "You marked “Draft the summary” done on Wednesday, the same day you wrote about a good hour. The two belong together: once there was a clear piece to finish, the work seemed to go. It may be worth noticing that morning was when it happened, since that is the one detail you recorded about the conditions.",
  stuck: "“Ask Jo to read it” is still waiting. On Thursday you kept rewriting the first paragraph, which can happen when nobody else has seen a draft yet. Saturday had no room for the work at all, and that was a choice about family more than about the grant. The spreadsheet from Monday does not appear again in your notes, so whether it was finished is still open, and it may be worth a line the next time you check in.",
  next: "Monday suits reaching outward, so it may be the day to send Jo the draft as it stands. Saturday looks like a quieter day, which could be left free of the application altogether.",
};

const codes = (over: Partial<WeeklyReviewText>, m = material()) => validateWeeklyReview({ ...good, ...over }, m);

describe("weekly review: validator", () => {
  it("accepts a page grounded in the week", () => expect(validateWeeklyReview(good, material())).toEqual([]));

  it.each([
    ["contraction", { moved: `${good.moved} That isn't small.` }],
    ["us_spelling", { moved: `${good.moved} Your favorite hour was early.` }],
    ["astrology_term", { moved: `${good.moved} Mercury may have played a part.` }],
    ["astrology_symbol", { moved: `${good.moved} A good sign ♈ for you.` }],
    ["prediction_or_label", { next: `${good.next} It will go well.` }],
    ["slop", { moved: `${good.moved} Your journey continues.` }],
    ["generic_advice", { next: `${good.next} Remember to take a deep breath.` }],
    ["field_leak", { moved: `${good.moved} The did_it_fit answer was yes.` }],
    ["field_leak", { moved: `${good.moved} D3 was the best.` }],
    ["day_not_logged", { moved: `${good.moved} You pushed hard on Tuesday.` }],
    ["quote_not_theirs", { moved: `${good.moved} You wrote “I am finally winning”.` }],
    ["ahead_wrong", { next: `${good.next} Wednesday is an outward day too.` }],
  ])("refuses %s", (code, over) => expect(codes(over)).toContain(code));

  it("allows a blank day to be named as blank, and requires real days", () => {
    expect(codes({ stuck: `${good.stuck} Nothing was logged on Tuesday.` })).toEqual([]);
    const vague = { headline: "A week with some movement and some waiting in it.", opening: good.opening.replace(/Monday|Wednesday|Thursday|Saturday/g, "one day"), moved: good.moved.replace(/Wednesday/g, "one day"), stuck: good.stuck.replace(/Thursday|Saturday/g, "one day") };
    expect(codes(vague)).toContain("days_not_referenced");
  });

  it("requires a theme to recur, and none at all without memory use", () => {
    expect(codes({ themes: [{ ...good.themes[0]!, days: ["2026-12-14"] }] })).toContain("theme_not_recurring");
    expect(validateWeeklyReview(good, material({ memoryAllowed: false }))).toContain("themes_without_consent");
  });

  it("lets the week ahead link back to a day gone by, and still refuses a wrong kind of day", () => {
    expect(codes({ next: "Monday suits reaching outward, which could follow from the hour you found on Wednesday. Saturday looks like a quieter day to leave free of it." })).toEqual([]);
    expect(codes({ next: `${good.next} Wednesday and Monday suit reaching outward.` })).toContain("ahead_wrong");
  });

  it("reads a possessive day as a link back, not as a day ahead", () => {
    expect(codes({ next: "Monday suits reaching outward, perhaps to build on Wednesday's good hour. Saturday looks like a quieter day to leave free of it." })).toEqual([]);
  });

  it("reads the sentences the live check refused as links back", () => {
    for (const next of [
      "Monday suits reaching outward again, perhaps to build on Saturday's good hour. Saturday looks like a quieter day to leave free of it.",
      "Monday suits reaching outward, perhaps to send Jo the part you wrote on Wednesday. Saturday looks like a quieter day to leave free of it.",
      "Monday suits reaching outward, perhaps to follow the good hour on Wednesday. Saturday looks like a quieter day to leave free of it.",
    ]) expect(codes({ next }), next).not.toContain("ahead_wrong");
  });

  it("leaves no sentence leaning on one that was dropped", () => {
    const next = "Wednesday suits reaching outward. Monday also suits reaching outward, while Saturday is for a quieter pace. It may help.";
    expect(repairWeeklyReview({ ...good, next }, material()).next).toBe("Monday suits reaching outward, while Saturday is for a quieter pace. It may help.");
    expect(repairWeeklyReview({ ...good, next: "Wednesday suits reaching outward. That could be the time. Saturday looks like a quieter day." }, material()).next).toBe("Saturday looks like a quieter day.");
  });

  it("refuses a step claimed as done when none was, and the first person", () => {
    const none = material({ steps: [{ title: "Ask Jo to read it", goal: "Finish the grant application", status: "waiting", date: null }] });
    expect(codes({ moved: "A step was marked done this week. Nothing else changed on Monday or Wednesday, and the grant work carried on much as before for you." }, none)).toContain("step_not_done");
    expect(codes({ moved: "No step was marked done this week. Monday and Wednesday still show the grant in your notes, with a half done sheet and then a good hour." }, none)).not.toContain("step_not_done");
    expect(codes({ stuck: `${good.stuck} It was a hard week with my application.` })).toContain("first_person");
  });

  it("accepts the ways a blank day was put in the live check", () => {
    for (const s of ["The week ended without a log on Sunday.", "Tuesday had nothing logged.", "Friday had no record."]) expect(codes({ stuck: `${good.stuck} ${s}` }), s).toEqual([]);
  });

  it("needs two days whose own records speak of the theme", () => {
    const theme = good.themes[0]!;
    // Tuesday has nothing at all; Saturday's note is about family, not about the sheet.
    expect(codes({ themes: [{ ...theme, days: ["2026-12-14", "2026-12-15"] }] })).toContain("theme_not_recurring");
    expect(codes({ themes: [{ title: "Waiting for Jo", detail: "On Monday and Wednesday you were still waiting to hear from Jo about reading what had been sent across.", days: ["2026-12-14", "2026-12-16"] }] })).toContain("theme_not_recurring");
  });

  it("refuses a theme about the app's own answers", () => {
    for (const title of ["Fitting the page", "Mood swings", "Your check-ins"]) expect(codes({ themes: [{ ...good.themes[0]!, title }] }), title).toContain("theme_about_app");
  });

  it("refuses counts the records do not show", () => {
    for (const s of ["The grant came up twice.", "You returned to it three times.", "You worked on it every day.", "It sat with you all week.", "Two days passed in silence."]) {
      expect(codes({ stuck: `${good.stuck} ${s}` }), s).toContain("count_unsupported");
    }
    const m = material();
    const twice = { ...m, days: m.days.map((d, i) => (i === 2 ? { ...d, note: "Good hour on the grant, twice." } : d)) };
    expect(codes({ stuck: `${good.stuck} You found the hour twice.` }, twice)).not.toContain("count_unsupported");
  });

  it("checks single-quoted words too", () => expect(codes({ moved: `${good.moved} You wrote ‘I am finally winning’.` })).toContain("quote_not_theirs"));

  it("repairs by dropping only the refused sentences", () => {
    const fixed = repairWeeklyReview({ ...good, moved: `${good.moved} Your journey continues.` }, material());
    expect(fixed.moved).toBe(good.moved);
    expect(validateWeeklyReview(fixed, material())).toEqual([]);
  });
});

describe("weekly review: records and prompt", () => {
  it("counts days with something recorded and the answers that fitted", () => {
    expect(loggedDates(material())).toEqual(["2026-12-14", "2026-12-16", "2026-12-17", "2026-12-19"]);
    expect(weekScore(material().days)).toEqual({ matched: 1, partly: 1, answered: 3 });
  });

  it("sends no note when memory use is off, and no high-stakes note ever", () => {
    expect(weeklyReviewPrompt(material()).user).toContain("Good hour on the grant");
    const off = weeklyReviewPrompt(material({ memoryAllowed: false }));
    expect(off.user).not.toContain("Good hour on the grant");
    expect(off.system).toContain("themes: return an empty list");
    const m = material();
    const sick = weeklyReviewPrompt({ ...m, days: [logged("2026-12-14", "My medication was changed."), ...m.days.slice(1)] });
    expect(sick.user).not.toContain("medication");
  });
});

describe("weekly review: authored page", () => {
  const cases: [string, WeekMaterial][] = [
    ["a full week", material()],
    ["memory off", material({ memoryAllowed: false })],
    ["no steps, goals or days ahead", material({ steps: [], goals: [], ahead: [] })],
    ["three check-ins with labels only", material({ steps: [], days: material().days.map((d, i) => (i < 3 ? day(d.date, { checkedIn: true, mood: "Flat" }) : day(d.date))) })],
  ];
  it.each(cases)("is valid and substantial: %s", (_name, m) => {
    const text = authoredWeeklyReview(m);
    expect(validateWeeklyReview(text, m, WEEKLY_REVIEW_MIN_WORDS)).toEqual([]);
    expect(weeklyReviewWords(text)).toBeGreaterThanOrEqual(220);
    expect(containsAstrologyTerm(JSON.stringify(text))).toBe(false);
  });
});

describe("weekly review: generation", () => {
  const budget = { maxInputTokens: 8000, maxOutputTokens: 2000, timeoutMs: 1000, maxSteps: 2 };
  const attribution = { feature: "weekly_review" as const, userScope: "s", requestId: "r" };
  const gateway = (answers: WeeklyReviewText[], seen: string[] = []): ModelGateway => ({
    async generate<T>(req: ModelRequest<T>): Promise<ModelResponse<T>> {
      seen.push(req.system);
      const next = answers.shift() ?? good;
      const parsed = req.output.parse({ ...next, themes: next.themes.map((t) => ({ ...t, days: ["D1", "D3"] })) });
      if (!parsed.ok) throw new Error(parsed.error);
      return { output: parsed.value, usage: { inputTokens: 1, outputTokens: 1 }, modelId: "m", provider: "p" };
    },
  });

  it("turns day keys into dates", async () => {
    const out = await generateWeeklyReview(material(), { gateway: gateway([good]), budget, attribution });
    expect(out.calls).toBe(1);
    expect(out.text?.themes[0]?.days).toEqual(["2026-12-14", "2026-12-16"]);
  });

  it("accepts weekday names where day keys were asked for", async () => {
    const named: ModelGateway = {
      async generate<T>(req: ModelRequest<T>): Promise<ModelResponse<T>> {
        const parsed = req.output.parse({ ...good, themes: [{ ...good.themes[0]!, days: ["Monday", "Wednesday"] }] });
        if (!parsed.ok) throw new Error(parsed.error);
        return { output: parsed.value, usage: { inputTokens: 1, outputTokens: 1 }, modelId: "m", provider: "p" };
      },
    };
    const out = await generateWeeklyReview(material(), { gateway: named, budget, attribution });
    expect(out.text?.themes[0]?.days).toEqual(["2026-12-14", "2026-12-16"]);
  });

  const recording = (answers: WeeklyReviewText[]) => {
    const requests: { system: string; user: string; skip: readonly string[] }[] = [];
    const chain = ["first", "second"];
    const gw: ModelGateway = {
      async generate<T>(req: ModelRequest<T>): Promise<ModelResponse<T>> {
        requests.push({ system: req.system, user: req.user, skip: req.skipModels ?? [] });
        const parsed = req.output.parse(answers.shift());
        if (!parsed.ok) throw new Error(parsed.error);
        return { output: parsed.value, usage: { inputTokens: 1, outputTokens: 1 }, modelId: chain.find((c) => !req.skipModels?.includes(c)) ?? "first", provider: "p" };
      },
    };
    return { gw, requests };
  };

  it("lets the first model repair its own draft, then the next model, then gives up", async () => {
    const bad = { ...good, opening: "Short." };
    const { gw, requests } = recording([bad, bad, bad, bad]);
    const out = await generateWeeklyReview(material(), { gateway: gw, budget, attribution });
    expect(out.text).toBeNull();
    expect(out.calls).toBe(3);
    expect(requests.map((r) => r.skip)).toEqual([[], [], ["first"]]);
    expect(requests[1]!.system).toContain("opening_short");
    expect(requests[1]!.user).toContain("<previous_answer>");
    expect(requests[2]!.user).not.toContain("<previous_answer>");
  });

  it("keeps a clean draft that is only short of the target rather than a thinner authored page", async () => {
    const full = material();
    const m = material({ days: full.days.map((d, i) => (i === 1 ? logged("2026-12-15", "Read the guidance notes.", { verdict: "yes" }) : d)) });
    expect(weeklyReviewFloor(m)).toBe(380);
    expect(validateWeeklyReview(good, m)).toEqual(["too_short"]);
    const { gw } = recording([good, good, good]);
    const out = await generateWeeklyReview(m, { gateway: gw, budget, attribution });
    expect(out.calls).toBe(3);
    expect(out.text?.moved).toBe(good.moved);
  });
});
