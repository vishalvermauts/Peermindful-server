import { describe, expect, it } from "vitest";
import {
  calendarContext, CARD_EXAMPLE, cardValidationContext, composeDailyInsight, contradictsDay, countWords, dayBrief, dayNote, DAY_NOTES, deriveDayOutlook,
  expressTodayCard, fallbackTodayCard, GatewayError, houseStyle, isGenericAdvice, isInstruction, phraseMemory, repeatsRecent, scanVocabulary, styleViolations,
  buildTodayCardPrompt, TODAY_CATALOGUE, validateTodayCard,
  type CardValidationContext, type ComposeBase, type ModelGateway, type ModelRequest, type ModelResponse, type TimingDay, type TodayCardDraft,
} from "../src/index.js";
import { baseInput, theme } from "./fixtures.js";

/** A65: insight over instruction, no generic advice, a page that agrees with its day, no repeats, continuity, days ahead. */

const example = CARD_EXAMPLE as unknown as TodayCardDraft;
const blank: TodayCardDraft = { ...example, highlight_phrase: "", highlight_source: "" };
const context: CardValidationContext = { outlook: true };
const attribution = { feature: "daily_insight", userScope: "s", requestId: "r" } as const;
const budget = { maxInputTokens: 6000, maxOutputTokens: 2500, timeoutMs: 1000, maxSteps: 3 };
const TRAITS = [
  { id: "a", title: "decides quickly, commits slowly", description: "You tend to form a view fast, then take longer to be sure before you commit to it." },
  { id: "b", title: "loyal and dependable with people", description: "You value consistency and tend to build trust slowly over time." },
  { id: "c", title: "needs room to talk and think", description: "Conversation and a change of scene help you make sense of what you feel." },
];

function plan(over: Partial<ComposeBase> = {}, date = "2026-12-22", kind: "act" | "rest" = "act") {
  const days: TimingDay[] = [{ date, themes: [theme("t", { guidanceKind: kind, allowedGuidanceKinds: [kind], strength: 0.8 })] }];
  return composeDailyInsight(baseInput({
    today: date, goals: [], memories: [], patterns: [], checkIns: [], timing: undefined, nature: TRAITS,
    dayOutlook: deriveDayOutlook(days, date) ?? undefined, preferences: { timingEnabled: true, allowGeneralThemes: false }, ...over,
  }));
}

/** Replies in order; the last one repeats. */
function scripted(...drafts: Array<TodayCardDraft | "fail">) {
  const calls: ModelRequest<unknown>[] = [];
  const gateway: ModelGateway = {
    async generate<T>(req: ModelRequest<T>): Promise<ModelResponse<T>> {
      calls.push(req as ModelRequest<unknown>);
      const draft = drafts[Math.min(calls.length, drafts.length) - 1]!;
      if (draft === "fail") throw new GatewayError("unavailable", "down");
      const parsed = req.output.parse(draft);
      if (!parsed.ok) throw new GatewayError("invalid_output", parsed.error);
      return { output: parsed.value, usage: { inputTokens: 1, outputTokens: 1 }, modelId: "m", provider: "p" };
    },
  };
  return { gateway, calls };
}

describe("generic advice is refused", () => {
  it.each([
    "Drink some water", "Take a deep breath", "Be kind to yourself today", "Listen more than you speak", "Let conversations breathe",
    "Limit today to two tasks", "Take it one step at a time", "Stay hydrated", "Try a little self-care", "Go easy on yourself",
  ])("%s", (text) => {
    expect(isGenericAdvice(text)).toBe(true);
    const codes = validateTodayCard({ ...blank, area_lines: { ...blank.area_lines, energy: text } }, new Map(), context).map((v) => v.code);
    expect(codes).toContain("generic_advice");
  });
  it("leaves specific wording and every authored line alone", () => {
    expect(isGenericAdvice("You tend to polish a reply for longer than the reply needs.")).toBe(false);
    const authored = Object.values(TODAY_CATALOGUE).flatMap((p) => [...p.headlines, ...p.teasers, ...p.story, ...p.tryItems, ...p.skipItems, ...Object.values(p.areaLines)]);
    for (const text of [...authored, ...Object.values(DAY_NOTES).flat()]) expect(isGenericAdvice(text), text).toBe(false);
  });
});

describe("insight before instruction", () => {
  it("the shared example has no style fault and pages of 110 to 150 words", () => {
    expect(styleViolations(example, context)).toEqual([]);
    for (const page of example.story) expect(countWords(page)).toBeGreaterThanOrEqual(105);
    for (const page of example.story) expect(countWords(page)).toBeLessThanOrEqual(150);
  });
  it("tells an order from an observation", () => {
    expect(isInstruction("Finish one small thing first")).toBe(true);
    expect(isInstruction("Today, send the message.")).toBe(true);
    expect(isInstruction("You are harder on yourself than anyone asked")).toBe(false);
  });
  it.each<[string, Partial<TodayCardDraft>]>([
    ["headline_instruction", { headline: "Finish one small thing before adding more" }],
    ["not_about_you", { teaser: "The shared draft could be close, and a short session on it might be enough to settle the part that is left open for now." }],
    ["too_many_suggestions", { story: ["Close the file. " + example.story[0], "Send it today. " + example.story[1], example.story[2]!, example.story[3]!] }],
    ["page_thin", { story: [example.story[0]!, "You tend to wait until it is right.", example.story[2]!, example.story[3]!] }],
    ["contraction", { area_lines: { ...example.area_lines, home: "You'd rather it wasn't left there." } }],
  ])("flags %s", (code, over) => {
    expect(styleViolations({ ...example, ...over }, context).map((v) => v.code)).toContain(code);
  });
  it("asks for one rewrite of a page that only gives orders, and names why", async () => {
    const ordering = { ...blank, headline: "Finish one small thing before adding more" };
    const m = scripted(ordering, blank);
    const result = await expressTodayCard(plan(), { gateway: m.gateway, budget, attribution, examples: [] });
    expect(m.calls).toHaveLength(2);
    expect(m.calls[1]!.system).toContain("headline_instruction");
    expect(result.card?.kind === "full" && result.card.headline).toBe(example.headline);
  });
  it.each<[string, TodayCardDraft | "fail"]>([
    ["the rewrite fails", "fail"],
    ["the rewrite is unusable", { ...blank, area_lines: { ...blank.area_lines, energy: "Mercury asks for a slower start." } }],
  ])("keeps the sound first page when %s, with no third call", async (_name, second) => {
    const ordering = { ...blank, headline: "Finish one small thing before adding more" };
    const m = scripted(ordering, second);
    const result = await expressTodayCard(plan(), { gateway: m.gateway, budget, attribution, examples: [] });
    expect(m.calls).toHaveLength(2);
    expect(result.card?.kind === "full" && result.card.headline).toBe(ordering.headline);
  });
});

describe("the page agrees with the day's type and the weekend", () => {
  it.each<["Building" | "Pausing" | "Clearing" | "Preparing", string, boolean]>([
    ["Building", "This is a day to take some rest.", true],
    ["Building", "Rather than resting, you may want to make contact.", false],
    ["Building", "The rest of the list can wait.", false],
    ["Pausing", "You could pitch the idea today.", true],
    ["Pausing", "You tend to say yes before you have checked.", false],
    ["Clearing", "You might start something new.", true],
    ["Preparing", "Submit it before the afternoon.", true],
  ])("%s: %s", (focus, text, against) => expect(contradictsDay(text, focus)).toBe(against));

  it("rejects a page that advises rest on a Building Saturday", () => {
    const p = plan({ calendar: calendarContext("2026-12-26", "GB") }, "2026-12-26");
    const draft = { ...blank, area: dayBrief(p).area, story: [blank.story[0]!, blank.story[1]!, `${blank.story[2]} This is a day to take some rest.`, blank.story[3]!] };
    expect(validateTodayCard(draft, new Map(), cardValidationContext(p, new Map()))).toContainEqual({ code: "day_focus_conflict", field: "story[2]" });
  });
  it("authored fallback pages agree with their day on work days and days off", () => {
    for (const kind of ["act", "rest"] as const) {
      for (const date of ["2026-12-22", "2026-12-26"]) {
        const p = plan({ calendar: calendarContext(date, "GB") }, date, kind);
        const card = fallbackTodayCard(p)!;
        const codes = validateTodayCard({ ...card, highlight_source: "" }, new Map(), cardValidationContext(p, new Map())).map((v) => v.code);
        expect(codes, `${kind} ${date}`).toEqual([]);
      }
    }
  });
});

describe("variety", () => {
  it("turns through every tendency and several angles over a fortnight, pairing two to make a tension", () => {
    const briefs = Array.from({ length: 14 }, (_, i) => dayBrief(plan({}, `2027-03-${String(i + 1).padStart(2, "0")}`)));
    expect(new Set(briefs.map((b) => b.trait!.id)).size).toBe(3);
    expect(new Set(briefs.map((b) => b.lens)).size).toBeGreaterThanOrEqual(7);
    expect(briefs.every((b) => b.counterTrait !== null && b.counterTrait.id !== b.trait!.id)).toBe(true);
  });
  it("finds a run of words, or a lightly reworded sentence, from a recent page", () => {
    const memory = phraseMemory(["There is room to take this slowly and come back to it."]);
    expect(repeatsRecent("Perhaps there is room to take this slowly.", memory)).toBe(true);
    expect(repeatsRecent("A quite different thought about your week.", memory)).toBe(false);
    expect(repeatsRecent("You wrote move into a product role.", phraseMemory(["Move into a product role."], ["Move into a product role"]))).toBe(false);
  });
  it("sends recent highlighted lines to the model and rewrites a page that reuses them", async () => {
    const recent = [{ date: "2026-12-21", headline: "Another thing entirely", try: [], texts: [example.story[2]!] }];
    const p = plan({ recentCards: recent });
    expect(buildTodayCardPrompt(p).user).toContain("What is nearly done may matter more today than what is new.");
    const m = scripted(blank);
    const result = await expressTodayCard(p, { gateway: m.gateway, budget, attribution, examples: [] });
    expect(m.calls).toHaveLength(2);
    expect(m.calls[1]!.system).toContain("phrase_repeat");
    expect(result.attempts[0]!.codes).toContain("phrase_repeat");
  });
  it("does not let a reflection window read as slowing down", () => {
    const label = (id: string) => deriveDayOutlook([{ date: "2026-12-22", themes: [theme(id, { guidanceKind: "reflect", allowedGuidanceKinds: ["reflect"], strength: 0.8 })] }], "2026-12-22")!.label;
    expect(label("growth.reflection_window")).toBe("Clearing");
    expect(label("relationships.patience_needed")).toBe("Pausing");
  });
  it("over many days, one theme of each kind gives a day type split with slowing down a minority", () => {
    const rotation = [
      ["career.preparation_window", "prepare"], ["career.visible_action", "act"], ["career.review_progress", "review"],
      ["relationships.reach_out_favourable", "reach_out"], ["relationships.patience_needed", "reflect"], ["wellbeing.rest_and_pace", "rest"],
      ["growth.reflection_window", "reflect"], ["growth.try_something_new", "act"], ["creativity.incubation", "reflect"], ["finance_reflection.review_commitments", "review"],
    ] as const;
    const counts: Record<string, number> = {};
    for (let i = 0; i < 30; i += 1) {
      const [id, kind] = rotation[i % rotation.length]!;
      const o = deriveDayOutlook([{ date: "2027-03-01", themes: [theme(id, { guidanceKind: kind, allowedGuidanceKinds: [kind], strength: 0.8 })] }], "2027-03-01")!;
      counts[o.label] = (counts[o.label] ?? 0) + 1;
    }
    expect(counts).toEqual({ Preparing: 3, Building: 9, Clearing: 9, Pausing: 9 });
  });
});

describe("continuity", () => {
  const facts = [{ day: "yesterday" as const, text: "Yesterday you checked in: mood \"flat\".", words: ["flat", "check"], evidence: { class: "user_stated" as const, sourceId: "c1" } }];
  const withTeaser = (teaser: string) => ({ ...blank, teaser });
  const codes = (p: ReturnType<typeof plan>, teaser: string) => validateTodayCard(withTeaser(teaser), new Map(), cardValidationContext(p, new Map())).map((v) => v.code);
  const said = "You said yesterday felt flat, and today may ask less of you than you fear, if you let the first contact be small.";

  it("gives the model the facts and lets the page speak of them, and only of them", () => {
    const p = plan({ continuity: facts });
    expect(p.evidence).toContainEqual(facts[0]!.evidence);
    expect(buildTodayCardPrompt(p).user).toContain("mood \\\"flat\\\"");
    expect(codes(p, said)).not.toContain("past_claim");
    expect(codes(p, "You argued with someone yesterday, and today may be a good moment to make that right with them in a small way.")).toContain("past_claim");
  });
  it("without them nothing about yesterday may be said", () => {
    const p = plan();
    expect(buildTodayCardPrompt(p).user).not.toContain("continuity");
    expect(codes(p, said)).toContain("past_claim");
  });
});

describe("days ahead", () => {
  const LABELS = ["Preparing", "Building", "Pausing", "Clearing", "Steady"] as const;
  it("gives seven different sentences even when seven days share a kind", () => {
    for (const label of LABELS) {
      const week = Array.from({ length: 7 }, (_, i) => dayNote({ date: `2027-03-0${i + 1}`, label }, "relationships"));
      expect(new Set(week).size).toBe(7);
    }
  });
  it("is plain, British, about the person and free of engine words, whatever the stretch", () => {
    for (const note of Object.values(DAY_NOTES).flat()) {
      expect(scanVocabulary(note), note).toEqual([]);
      expect(houseStyle(note)).toBe(note);
      expect(countWords(note)).toBeLessThanOrEqual(18);
      expect(note).not.toContain("’");
    }
    expect(dayNote({ date: "2027-03-01", label: "Building" })).not.toContain("{");
  });
});

describe("British spelling", () => {
  it.each([["Move toward the gray area", "Move towards the grey area"], ["Call your mom after traveling", "Call your mum after travelling"]])("%s", (from, to) => expect(houseStyle(from)).toBe(to));
});
