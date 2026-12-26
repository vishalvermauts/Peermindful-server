import { describe, expect, it } from "vitest";
import {
  buildTodayCardPrompt, calendarContext, CARD_EXAMPLE, cardValidationContext, composeDailyInsight, dayBrief, deriveDayOutlook,
  fallbackTodayCard, houseStyle, natureEssayPrompt, pageOpening, repairTodayDraft, validateTodayCard,
  type CardSource, type CardValidationContext, type ComposeBase, type InsightPlan, type RecentCard, type TimingDay, type TodayCardDraft,
} from "../src/index.js";
import { baseInput, theme } from "./fixtures.js";

/** KI-081 (day brief, internal terms, orphan pages, pasted seeds, repeats), KI-083 (house style, essays that agree). */

const example = CARD_EXAMPLE as unknown as TodayCardDraft;
const sources = new Map<string, CardSource>([["E1", { key: "E1", ref: { class: "user_stated", sourceId: "goal-1" }, texts: ["Finish the shared draft"] }]]);
const codes = (draft: TodayCardDraft, context: CardValidationContext): string[] => [...new Set(validateTodayCard(draft, sources, context).map((v) => v.code))];
const NATURE = [
  { id: "a", title: "reads people closely", description: "You tend to notice how a room feels before anyone says a word about it." },
  { id: "b", title: "digs beneath the surface", description: "You tend to want the whole story and can usually tell when something does not add up." },
  { id: "c", title: "talks ideas through", description: "You tend to understand an idea best once you have said it out loud to someone." },
];

type Kind = "act" | "rest" | "prepare" | "review" | "reflect" | "reach_out";
function plan(date: string, kind: Kind = "act", over: Partial<ComposeBase> = {}): InsightPlan {
  const days: TimingDay[] = [{ date, themes: [theme("t", { guidanceKind: kind, allowedGuidanceKinds: [kind], strength: 0.8 })] }];
  return composeDailyInsight(baseInput({
    today: date, goals: [], memories: [], patterns: [], checkIns: [], timing: undefined, nature: NATURE, priorities: [],
    dayOutlook: deriveDayOutlook(days, date) ?? undefined, preferences: { timingEnabled: true, allowGeneralThemes: false }, ...over,
  }));
}
const card = (date: string, area: string, headline = "A headline", skip: string[] = []): RecentCard => ({ date, headline, try: [], skip, area });
const withAlso = (p: InsightPlan, also: string[]): InsightPlan => ({
  ...p, outlook: { ...p.outlook!, season: { title: "t", daysLeft: 20, nextLabel: null, nextTitle: null, also } },
});

describe("day brief (KI-081)", () => {
  it("is the same for the same plan, and takes today's own label as the focus", () => {
    const p = plan("2027-01-12", "act");
    expect(dayBrief(p)).toEqual(dayBrief(p));
    expect(dayBrief(p).focus).toBe("Building");
    expect(dayBrief(plan("2027-01-12", "rest")).focus).toBe("Pausing");
  });

  it("turns away from the areas of the last two cards", () => {
    const p = plan("2027-01-12", "act", { recentCards: [card("2027-01-11", "people"), card("2027-01-10", "work")] });
    expect(["home", "energy"]).toContain(dayBrief(p).area);
    expect(dayBrief(plan("2027-01-12", "act")).area).toBe("people");
  });

  it("never picks work on a day off", () => {
    for (const d of ["2027-01-09", "2027-01-10", "2027-01-16"]) {
      const p = plan(d, "prepare", { calendar: calendarContext(d, "IN"), recentCards: [card("2027-01-08", "home"), card("2027-01-07", "people")] });
      expect(dayBrief(p).area, d).not.toBe("work");
    }
  });

  it("rotates the tendency by date, so a week uses the whole profile", () => {
    const traits = new Set(["2027-01-12", "2027-01-13", "2027-01-14"].map((d) => dayBrief(plan(d)).trait?.id));
    expect(traits.size).toBe(3);
  });

  it("uses all six tendencies over six days, never the same two days running, and evenly over a month (KI-096)", () => {
    const six = Array.from({ length: 6 }, (_, i) => ({ id: `n${i}`, title: `Theme ${i}`, description: `Description ${i}.` }));
    const days = Array.from({ length: 30 }, (_, i) => new Date(Date.UTC(2026, 11, 22 + i)).toISOString().slice(0, 10));
    const ids = days.map((d) => dayBrief(plan(d, "act", { nature: six })).trait?.id);
    expect(new Set(ids.slice(0, 6)).size).toBe(6);
    for (let i = 1; i < ids.length; i += 1) expect(ids[i], days[i]).not.toBe(ids[i - 1]);
    const uses = new Map<string, number>();
    for (const id of ids) uses.set(id as string, (uses.get(id as string) ?? 0) + 1);
    expect([...uses.values()]).toEqual([5, 5, 5, 5, 5, 5]);
  });

  it("lets a page speak of the longer theme one day in three, and never offers a second theme", () => {
    const days = ["2027-01-12", "2027-01-13", "2027-01-14", "2027-01-15", "2027-01-16", "2027-01-17"];
    expect(days.filter((d) => dayBrief(plan(d)).mentionTheme)).toHaveLength(2);
    expect(buildTodayCardPrompt(withAlso(plan("2027-01-12"), ["a slower cycle"])).user).not.toContain("a slower cycle");
  });

  it("is binding in the prompt: focus, how to act, what to avoid, the area and one tendency; no day flavour", () => {
    const user = String(buildTodayCardPrompt(plan("2027-01-12", "act")).user);
    expect(user).toContain("\"day_brief\"");
    expect(user).toContain("taking a step or making contact");
    expect(user).not.toContain("day_flavour");
    // Today's tendency and, to give the page a tension, one that may pull against it (A65).
    expect(NATURE.filter((n) => user.includes(n.title))).toHaveLength(2);
  });

  it("on a day off, a Building brief asks for its day-off form, not rest", () => {
    const d = "2027-01-10"; // a Sunday
    const user = String(buildTodayCardPrompt(plan(d, "act", { calendar: calendarContext(d, "IN") })).user);
    expect(user).toContain("friend or family member");
  });
});

describe("card checks (KI-081)", () => {
  const ctx = (p: InsightPlan): CardValidationContext => cardValidationContext(p, sources);
  const at = (p: InsightPlan, draft: TodayCardDraft): TodayCardDraft => ({ ...draft, area: dayBrief(p).area });

  it("refuses a field name and the words that describe missing material or the page itself", () => {
    const base = { outlook: true } as const;
    const leak = (sentence: string): TodayCardDraft => ({ ...example, story: [example.story[0], `${sentence} ${example.story[1]}`, example.story[2], example.story[3]] as unknown as TodayCardDraft["story"] });
    expect(codes(leak("A plain_description suggests leaving some space."), base)).toContain("internal_term");
    for (const s of ["There is no note or goal in front of you today.", "Without material to anchor this, the day leads.", "The day flavour leans toward preparation."]) {
      expect(codes(leak(s), base), s).toContain("internal_plan_wording");
    }
  });

  it("refuses a story page that opens by pointing back to something it never said", () => {
    const story = [...example.story];
    story[1] = `That is not a weakness to manage. ${story[1]}`;
    expect(codes({ ...example, story } as TodayCardDraft, { outlook: true })).toContain("orphan_opening");
  });

  it("refuses an area other than the brief's", () => {
    const p = plan("2027-01-12", "act");
    expect(codes({ ...example, area: dayBrief(p).area === "work" ? "home" : "work" }, ctx(p))).toContain("area_mismatch");
  });

  it("refuses a rest headline on a Building day and two push items on a Pausing day; one is allowed", () => {
    const building = plan("2027-01-12", "act");
    expect(codes(at(building, { ...example, headline: "Rest and let the week come to you" }), ctx(building))).toContain("day_focus_conflict");
    const pausing = plan("2027-01-12", "rest");
    expect(codes(at(pausing, { ...example, try: ["Launch the side project", "Pitch the idea", "Take a walk"] }), ctx(pausing))).toContain("day_focus_conflict");
    expect(codes(at(pausing, { ...example, try: ["Launch the side project", "Read a chapter", "Take a walk"] }), ctx(pausing))).not.toContain("day_focus_conflict");
  });

  it("refuses seven words in a row pasted from a seed, and the repair drops that sentence", () => {
    const p = plan("2027-01-12", "prepare");
    const context = ctx(p);
    const story = [...example.story];
    story[2] = `${story[2]} You tend to want the whole story and can usually tell.`;
    const draft = at(p, { ...example, story } as TodayCardDraft);
    expect(codes(draft, context)).toContain("copied_seed");
    expect(codes(repairTodayDraft(draft, p, context), context)).not.toContain("copied_seed");
  });

  it("refuses another \"...before...\" headline after a recent one, and a skip item used twice", () => {
    const p = plan("2027-01-12", "prepare", { recentCards: [card("2027-01-11", "home", "Slow down before the week picks up"), card("2027-01-10", "people", "B", ["Filling every gap"]), card("2027-01-09", "energy", "C", ["Filling every gap"])] });
    const draft = at(p, { ...example, headline: "Gather the pieces before the ask", skip: ["Filling every gap", "Polishing early", "Checking email first"] });
    const found = codes(draft, ctx(p));
    expect(found).toContain("headline_repeat");
    expect(found).toContain("skip_repeat");
  });

  it("a fallback page follows the day's own label and the brief's area", () => {
    const p = plan("2027-01-19", "rest");
    const fallback = fallbackTodayCard(p)!;
    expect(fallback.area).toBe(dayBrief(p).area);
    expect(codes({ ...fallback, highlight_source: "" }, ctx(p))).not.toContain("day_focus_conflict");
  });
});

describe("house style (KI-083)", () => {
  it.each([
    ["It's been a long week and you're tired.", "It has been a long week and you are tired."],
    ["You don't need to realize it all at once.", "You do not need to realise it all at once."],
    ["Organize the colors that favor calm behavior at the center.", "Organise the colours that favour calm behaviour at the centre."],
    ["It's fine. That's enough. Analyzing helps.", "It is fine. That is enough. Analysing helps."],
    ["Slow down — it means fewer things.", "Slow down—it means fewer things."],
  ])("%s", (from, to) => expect(houseStyle(from)).toBe(to));

  it("leaves quotations, the kept phrase, ambiguous contractions and look-alike words alone", () => {
    expect(houseStyle('You wrote "I can\'t organize this" and it\'s fair.')).toBe('You wrote "I can\'t organize this" and it is fair.');
    expect(houseStyle("Your plan to organize the shed is close.", "organize the shed")).toBe("Your plan to organize the shed is close.");
    expect(houseStyle("You won't need to size it; let's see. A humorous, laborious seize.")).toBe("You will not need to size it; let us see. A humorous, laborious seize.");
    expect(houseStyle("You'd see it.")).toBe("You'd see it.");
  });
});

describe("essays that agree (KI-083)", () => {
  it("passes the other tendencies and asks the essay not to contradict them", () => {
    const prompt = natureEssayPrompt({ id: "x", title: "needs quiet to process", description: "d" }, ["talks ideas through"]);
    expect(prompt.user).toContain("talks ideas through");
    expect(prompt.system).toContain("Never contradict them");
    expect(prompt.system).toContain("without contractions");
  });
});

describe("page openings do not repeat the last three days (KI-109)", () => {
  const recent = (date: string, openings: string[]): RecentCard => ({ date, headline: `h ${date}`, try: [], skip: [], area: "home", openings });
  const page1 = "One tendency worth noticing today is how quickly you pick up the mood of a room, and how much that can cost by evening. It helps to leave a little space after busy conversations.";
  const draft: TodayCardDraft = { ...example, story: [page1, ...example.story.slice(1)] as TodayCardDraft["story"] };

  it("opening, three words, lower case, letters only", () => {
    expect(pageOpening("The longer theme, behind this stretch...")).toBe("the longer theme");
    expect(pageOpening("  One   tendency—worth noticing")).toBe("one tendency worth");
  });

  it("refuses a page that opens like the same page on one of the last three days, and only that page", () => {
    const days = [recent("2027-01-11", ["a b c"]), recent("2027-01-10", ["one tendency worth"]), recent("2027-01-09", ["x y z"])];
    expect(codes(draft, { outlook: true, recent: days })).toContain("opening_repeat");
    const v = validateTodayCard(draft, sources, { outlook: true, recent: days }).filter((x) => x.code === "opening_repeat");
    expect(v.map((x) => x.field)).toEqual(["story[0]"]);
    // The same words on another page index, or four days back, are fine.
    expect(codes(draft, { outlook: true, recent: [recent("2027-01-11", ["a b c", "one tendency worth"])] })).not.toContain("opening_repeat");
    const older = [recent("2027-01-11", ["a"]), recent("2027-01-10", ["b"]), recent("2027-01-09", ["c"]), recent("2027-01-08", ["one tendency worth"])];
    expect(codes(draft, { outlook: true, recent: older })).not.toContain("opening_repeat");
  });

  it("the prompt lists recent openings and the rule", () => {
    const p = { ...plan("2027-01-12", "act"), recentCards: [recent("2027-01-11", ["one tendency worth", "a b c", "d e f", "g h i"])] };
    const built = buildTodayCardPrompt(p);
    expect(String(built.user)).toContain("one tendency worth");
    expect(built.system).toContain("No page may open with the same first three words");
  });
});

describe("cycle history: the theme behind a recent stretch is not new (debate, A61)", () => {
  const SAT = {
    startDate: "2026-12-28", endDate: "2027-03-17", days: 80, kind: "contact" as const, body: "saturn" as const, nature: "challenging" as const,
    natalPoint: "saturn" as const, aspect: "square" as const, entryDate: "2026-04-22", exactDate: "2027-02-22", exitDate: "2027-03-17",
    exactDates: ["2026-05-09", "2026-10-12", "2027-02-22"], windowOpenAtStart: false, windowOpenAtEnd: false, repeat: 0, also: [],
  };

  it("the season view carries since and every exact day; a cycle that began with its season has no since", async () => {
    const { seasonViewsFor } = await import("../src/index.js");
    const [view] = seasonViewsFor([SAT]);
    expect(view).toMatchObject({ since: "2026-04-22", strongest: ["2026-05-09", "2026-10-12", "2027-02-22"] });
    const [fresh] = seasonViewsFor([{ ...SAT, entryDate: "2026-12-20" }]);
    expect(fresh?.since).toBeUndefined();
    const [unseen] = seasonViewsFor([{ ...SAT, windowOpenAtStart: true }]);
    expect(unseen?.since).toBeUndefined();
  });

  it("the outlook says how long the theme has been building, and the prompt gets months only", async () => {
    const { seasonViewsFor, outlookForPrompt } = await import("../src/index.js");
    const o = deriveDayOutlook([], "2027-01-06", seasonViewsFor([SAT]));
    expect(o?.plainDescription).toContain("The longer theme behind it has been building since April 2026.");
    expect(o?.season).toMatchObject({ since: "2026-04-22", strongest: { past: ["2026-05-09", "2026-10-12"], next: "2027-02-22" } });
    expect((outlookForPrompt(o!) as { season: Record<string, unknown> }).season).toMatchObject({
      building_since: "April 2026", strongest_so_far: ["May 2026", "October 2026"], may_be_felt_again_around: "February 2027",
    });
  });

  it("refuses calling the weight new only when the theme is long-running, and repair drops that sentence", () => {
    const p1 = "This stretch is about honest reckoning with what you carry. It arrived recently enough that the weight is still new. "
      + "There is time to notice which commitments still feel like yours, and which ones you keep out of habit. Today asks for a small, honest look.";
    const draft: TodayCardDraft = { ...example, story: [p1, ...example.story.slice(1)] as TodayCardDraft["story"] };
    expect(codes(draft, { outlook: true, longRunning: true })).toContain("stage_conflict");
    expect(codes(draft, { outlook: true })).not.toContain("stage_conflict");
    const p = plan("2027-01-06", "review");
    const fixed = repairTodayDraft(draft, p, { outlook: true, longRunning: true });
    expect(fixed.story[0]).not.toContain("still new");
  });

  it("refuses dating the stretch itself from the longer theme's month, and allows naming the theme (A61 debate v3)", () => {
    const tail = " There is time to notice which commitments still feel like yours, and which ones you keep out of habit. Today asks for a small, honest look at one of them.";
    const bad = "A stretch that has been building since August 2026 has a way of making ordinary responsibilities feel outsized." + tail;
    const ok = "This stretch is part of a longer theme that has been building since August 2026, felt most around that month." + tail;
    const withPage = (p1: string): TodayCardDraft => ({ ...example, story: [p1, ...example.story.slice(1)] as TodayCardDraft["story"] });
    expect(codes(withPage(bad), { outlook: true, longRunning: true })).toContain("stage_conflict");
    expect(codes(withPage(bad), { outlook: true })).not.toContain("stage_conflict");
    expect(codes(withPage(ok), { outlook: true, longRunning: true })).not.toContain("stage_conflict");
    expect(codes(withPage("The longer theme behind this stretch began in August and still asks for room." + tail), { outlook: true, longRunning: true })).not.toContain("stage_conflict");
  });

  // Days since 1970, as the brief counts them: history days are the multiples of three (KI-109).
  const dayN = (d: string): number => Math.round(Date.parse(`${d}T00:00:00Z`) / 86_400_000);
  const historyDay = ["2027-01-05", "2027-01-06", "2027-01-07"].find((d) => dayN(d) % 3 === 0)!;
  const otherDay = ["2027-01-05", "2027-01-06", "2027-01-07"].find((d) => dayN(d) % 3 === 1)!;
  const seasonPlan = async (d: string): Promise<InsightPlan> => {
    const { seasonViewsFor } = await import("../src/index.js");
    return composeDailyInsight(baseInput({
      today: d, goals: [], memories: [], patterns: [], checkIns: [], timing: undefined, nature: NATURE, priorities: [],
      dayOutlook: deriveDayOutlook([], d, seasonViewsFor([SAT])) ?? undefined, preferences: { timingEnabled: true, allowGeneralThemes: false },
    }));
  };

  it("gives the theme's history to the page one day in three, and says only 'long-running' on the others (KI-109)", async () => {
    const on = await seasonPlan(historyDay);
    const off = await seasonPlan(otherDay);
    expect(dayBrief(on).history).toBe(true);
    expect(dayBrief(off).history).toBe(false);
    const onUser = String(buildTodayCardPrompt(on).user);
    const offUser = String(buildTodayCardPrompt(off).user);
    expect(onUser).toContain("building_since");
    expect(offUser).not.toContain("building_since");
    expect(offUser).not.toContain("has been building since");
    expect(offUser).toContain("long_running");
    // Without a longer theme there is no history either way.
    expect(dayBrief(plan(historyDay, "act")).history).toBe(false);
  });

  it("refuses dating the theme on a day without its history, keeps it on a history day, and repair drops that sentence (KI-109)", async () => {
    const p1 = "The longer theme behind this stretch has been building since April 2026, felt most around October. "
      + "Today sits inside that, and the simplest thing it asks is a little less on the list. There is room to keep it small and honest.";
    const draft: TodayCardDraft = { ...example, story: [p1, ...example.story.slice(1)] as TodayCardDraft["story"] };
    const on = await seasonPlan(historyDay);
    const off = await seasonPlan(otherDay);
    expect(codes(draft, { outlook: true, longRunning: true, brief: dayBrief(off) })).toContain("history_repeat");
    expect(codes(draft, { outlook: true, longRunning: true, brief: dayBrief(on) })).not.toContain("history_repeat");
    const fixed = repairTodayDraft(draft, off, { outlook: true, longRunning: true, brief: dayBrief(off) });
    expect(fixed.story[0]).not.toContain("since April");
  });

  it("the prompt carries the stage rule", () => {
    expect(buildTodayCardPrompt(plan("2027-01-06")).system).toContain("never call that theme or its weight new");
    expect(buildTodayCardPrompt(plan("2027-01-06")).system).toContain("Call it the longer theme, never the stretch");
  });
});
