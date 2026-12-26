import { describe, expect, it } from "vitest";
import {
  buildTodayCardPrompt, cardKind, composeDailyInsight, starterCard, countWords, deriveTimingPeriod, expressTodayCard, GatewayError, validateTodayCard,
  type CostAttribution, type GenerationBudget, type ModelGateway, type ModelRequest, type ModelResponse, type StarterCardBody, type TodayCardDraft,
} from "../src/index.js";
import { baseInput, careerTheme, theme } from "./fixtures.js";

const budget: GenerationBudget = { maxInputTokens: 3000, maxOutputTokens: 900, timeoutMs: 10_000, maxSteps: 3 };
const attribution: CostAttribution = { feature: "daily_insight", userScope: "scope-abc", requestId: "req-1" };

/** Pads a lead sentence with plain words up to exactly `n` words (test data only). */
function pad(lead: string, n: number, tail = "", step = 1): string {
  const need = n - countWords(lead) - countWords(tail);
  // `step` gives each story page its own order, so the padding itself is not one phrase said on every page (PA-11).
  const fillers = ["slowly", "plainly", "again", "today", "gently", "calmly", "simply", "clearly", "quietly", "softly", "partly"];
  const filler = Array.from({ length: need }, (_, i) => fillers[(i * step) % fillers.length]).join(" ");
  return `${lead} ${filler}${tail}`.replace(/\s+/g, " ").trim();
}

const PHRASE = "Move into a product role";
function goodDraft(over: Partial<TodayCardDraft> = {}): TodayCardDraft {
  return {
    area: "work",
    headline: "Your first application may be closer than it feels",
    teaser: pad(`Your goal to ${PHRASE} may start with one small draft`, 30, "."),
    highlight_phrase: PHRASE,
    highlight_source: "E1",
    story: [
      `You said you want to move into a product role. ${pad("It", 100, ".", 2)}`,
      `Drafting the night before keeps coming up in your notes. ${pad("It", 100, ".", 3)}`,
      `This could point to the evening as where your best work begins. ${pad("It", 100, ".", 4)}`,
      `The answer is yours. ${pad("What would you send tomorrow if the draft were already done", 100, "?", 5)}`,
    ],
    try: ["Draft the ask", "Lunch outside", "One honest no"],
    skip: ["Polishing slides", "Late email", "Waiting for permission"],
    area_lines: {
      work: "Send one application before lunch.", people: "Tell one colleague what you are aiming for.",
      home: "Clear the desk before you start.", energy: "Keep the hardest task for the morning.",
    },
    ...over,
  };
}
// The last story page must end in exactly one "?".
const fixQuestion = (d: TodayCardDraft): TodayCardDraft => (d.story.length !== 4 ? d : { ...d, story: [d.story[0]!, d.story[1]!, d.story[2]!, `${(d.story[3] as string).replace(/[?.]+$/, "")}?`] });

const plan = composeDailyInsight(baseInput());
const sources = buildTodayCardPrompt(plan).sources;
const codes = (d: TodayCardDraft): string[] => [...new Set(validateTodayCard(fixQuestion(d), sources).map((v) => v.code))];

describe("validateTodayCard", () => {
  it("builds sources from the user's own goal, next step and notes only", () => {
    const s = [...sources.values()].flatMap((x) => x.texts);
    expect(s).toContain("Move into a product role");
    expect(s).toContain("Update the projects section of my CV");
    expect([...sources.values()].every((x) => x.ref.class === "user_stated" || x.ref.class === "user_confirmed")).toBe(true);
  });

  it("accepts a good card", () => {
    expect(codes(goodDraft())).toEqual([]);
  });

  it("accepts a phrase from the next step and from a memory", () => {
    const d = goodDraft({ highlight_phrase: "projects section of my CV", teaser: pad("Your next step, the projects section of my CV, may be small enough to finish", 30, ".") });
    expect(codes(d)).toEqual([]);
  });

  it.each<[string, (d: TodayCardDraft) => TodayCardDraft, string]>([
    ["area", (d) => ({ ...d, area: "stars" as never }), "area_invalid"],
    ["short headline", (d) => ({ ...d, headline: "Send it" }), "headline_length"],
    ["long headline", (d) => ({ ...d, headline: "Send the first application to the one company you want before lunch today" }), "headline_length"],
    ["two-sentence headline", (d) => ({ ...d, headline: "Send it today. Then rest." }), "headline_not_one_sentence"],
    ["short teaser", (d) => ({ ...d, teaser: `${PHRASE} may help.` }), "teaser_length"],
    ["phrase not in teaser", (d) => ({ ...d, teaser: pad("Your goal may start with one small draft of the cover note", 30, ".") }), "highlight_not_in_teaser"],
    ["phrase not in a cited record", (d) => ({ ...d, highlight_phrase: "land the dream job", teaser: pad("You want to land the dream job and it may start small", 30, ".") }), "highlight_not_in_source"],
    ["unknown source key", (d) => ({ ...d, highlight_source: "E99" }), "highlight_not_in_source"],
    ["three story pages", (d) => ({ ...d, story: d.story.slice(0, 3) }), "story_pages"],
    ["short story page", (d) => ({ ...d, story: [d.story[0] as string, "Too short.", d.story[2] as string, d.story[3] as string] }), "story_page_length"],
    ["no hedge", (d) => ({ ...d, teaser: pad(`Your goal to ${PHRASE} starts with one small draft`, 30, "."), story: [d.story[0] as string, d.story[1] as string, pad("This is the evening where your best work begins", 45, "."), d.story[3] as string] }), "hedge_missing"],
    ["two try items", (d) => ({ ...d, try: ["Draft the ask", "Lunch outside"] }), "items_count"],
    ["long skip item", (d) => ({ ...d, skip: ["Polishing all of the old slides again", "Late email", "Waiting"] }), "item_length"],
    ["missing area line", (d) => ({ ...d, area_lines: { ...d.area_lines, home: "" } }), "area_line_missing"],
    ["long area line", (d) => ({ ...d, area_lines: { ...d.area_lines, home: "Clear the desk and the shelf and the floor and the window before you begin the work now" } }), "area_line_length"],
    ["astrology term", (d) => ({ ...d, area_lines: { ...d.area_lines, energy: "Mercury asks for a slower start." } }), "astrology_term"],
    ["prediction", (d) => ({ ...d, area_lines: { ...d.area_lines, work: "You will get the role." } }), "deterministic_prediction"],
    ["count tell", (d) => ({ ...d, story: [pad("You said this three times this week and more", 45, "."), d.story[1] as string, d.story[2] as string, d.story[3] as string] }), "count_tell"],
    ["percentage", (d) => ({ ...d, area_lines: { ...d.area_lines, people: "Most of your notes, 80%, mention a colleague." } }), "percentage_tell"],
    ["streak", (d) => ({ ...d, area_lines: { ...d.area_lines, people: "Keep your streak going with one call." } }), "streak_tell"],
    ["greeting", (d) => ({ ...d, headline: "Hi Sam, send the first application" }), "greeting_tell"],
    ["arrow", (d) => ({ ...d, try: ["Draft → send", "Lunch outside", "One honest no"] }), "arrow_tell"],
  ])("rejects: %s", (_name, mutate, code) => {
    expect(codes(mutate(goodDraft()))).toContain(code);
  });

  it("requires page 4 to end with a single question mark", () => {
    const d = goodDraft();
    expect(validateTodayCard({ ...d, story: [d.story[0]!, d.story[1]!, d.story[2]!, pad("Plan the next step", 45, ".")] }, sources).map((v) => v.code)).toContain("story_no_question");
    expect(validateTodayCard({ ...d, story: [d.story[0]!, d.story[1]!, d.story[2]!, pad("What is next? And after that", 45, "?")] }, sources).map((v) => v.code)).toContain("story_no_question");
  });
});

/** Test double for the gateway port: no provider, no network. */
function fakeGateway(replies: Array<(req: ModelRequest<unknown>) => unknown>): { gateway: ModelGateway; calls: ModelRequest<unknown>[] } {
  const calls: ModelRequest<unknown>[] = [];
  const gateway: ModelGateway = {
    async generate<T>(req: ModelRequest<T>): Promise<ModelResponse<T>> {
      calls.push(req as ModelRequest<unknown>);
      const next = replies[calls.length - 1];
      if (next === undefined) throw new GatewayError("unavailable", "no more scripted replies");
      const raw = next(req as ModelRequest<unknown>);
      if (raw instanceof Error) throw raw;
      const parsed = req.output.parse(raw);
      if (!parsed.ok) throw new GatewayError("invalid_output", parsed.error);
      return { output: parsed.value, usage: { inputTokens: 100, outputTokens: 40, costMicros: 500 }, modelId: "fake-model", provider: "fake" };
    },
  };
  return { gateway, calls };
}
const goodRaw = (): unknown => fixQuestion(goodDraft());
const badRaw = (): unknown => ({ ...fixQuestion(goodDraft()), area_lines: { ...goodDraft().area_lines, energy: "Mercury asks for a slower start." } });

describe("expressTodayCard", () => {
  it("makes one call and returns the card without the source key", async () => {
    const { gateway, calls } = fakeGateway([goodRaw]);
    const r = await expressTodayCard(plan, { gateway, budget, attribution });
    if (calls.length > 1) console.log(JSON.stringify(r.attempts), calls[1]?.system.split("rejected for:")[1]?.slice(0, 600));
    expect(calls).toHaveLength(1);
    expect(r.card?.headline).toBe("Your first application may be closer than it feels");
    expect(r.card).not.toHaveProperty("highlight_source");
    expect(r.attempts.map((a) => a.outcome)).toEqual(["accepted"]);
    expect(r.usage.inputTokens).toBe(100);
  });

  it("repairs once with the violation codes in the retry prompt", async () => {
    const { gateway, calls } = fakeGateway([badRaw, goodRaw]);
    const r = await expressTodayCard(plan, { gateway, budget, attribution });
    expect(calls).toHaveLength(2);
    expect(calls[1]?.system).toContain("astrology_term");
    expect(calls[1]?.system).toMatch(/astrology_term \([^)]+\)/); // the repair names the field too
    expect(r.card).not.toBeNull();
    expect(r.usage.inputTokens).toBe(200);
  });

  it("returns null (never fabricated content) when the repair also fails, within maxSteps", async () => {
    const { gateway, calls } = fakeGateway([badRaw, badRaw, goodRaw]);
    const r = await expressTodayCard(plan, { gateway, budget, attribution });
    expect(r.card).toBeNull();
    expect(calls).toHaveLength(2);
    expect(r.attempts.map((a) => a.outcome)).toEqual(["rejected_by_validator", "rejected_by_validator"]);
  });

  it("respects maxSteps = 1 and the cost budget", async () => {
    const one = fakeGateway([badRaw, goodRaw]);
    await expressTodayCard(plan, { gateway: one.gateway, budget: { ...budget, maxSteps: 1 }, attribution });
    expect(one.calls).toHaveLength(1);
    const cost = fakeGateway([badRaw, goodRaw]);
    const r = await expressTodayCard(plan, { gateway: cost.gateway, budget: { ...budget, maxCostMicros: 400 }, attribution });
    expect(cost.calls).toHaveLength(1);
    expect(r.card).toBeNull();
  });

  it("returns null on a gateway error without retrying, and on unparseable output after a retry", async () => {
    const t = fakeGateway([() => new GatewayError("timeout", "slow")]);
    expect((await expressTodayCard(plan, { gateway: t.gateway, budget, attribution })).card).toBeNull();
    expect(t.calls).toHaveLength(1);
    const junk = fakeGateway([() => ({ nope: true }), () => ({ nope: true })]);
    const r = await expressTodayCard(plan, { gateway: junk.gateway, budget, attribution });
    expect(r.card).toBeNull();
    expect(r.attempts.map((a) => a.outcome)).toEqual(["invalid_output", "invalid_output"]);
  });

  it("makes no call for a blank plan or when there is no user text to quote", async () => {
    const { gateway, calls } = fakeGateway([goodRaw]);
    const blank = composeDailyInsight(baseInput({ goals: [], memories: [], timing: undefined, priorities: [] }));
    expect((await expressTodayCard(blank, { gateway, budget, attribution })).card).toBeNull();
    expect(calls).toHaveLength(0);
  });
});

describe("a day with a priority but no goal", () => {
  // A day with a timing context is always a full outlook card (rule 16), so the starter cases use a plan without one.
  const { timing: _timing, ...planWithoutTiming } = plan;
  const priorityOnly = {
    ...planWithoutTiming,
    action: { guidanceKind: "reflect" as const, priorityLabel: "Relationships", evidence: [{ class: "user_stated" as const, sourceId: "priority-1" }] },
    observations: [],
    material: [],
  };
  it("does not treat the bare priority word as quotable material", () => {
    const p = buildTodayCardPrompt(priorityOnly);
    expect([...p.sources.values()].flatMap((x) => x.texts)).toEqual([]);
    expect(cardKind(priorityOnly)).toBe("starter");
  });
  it("returns the starter card without a model call, naming the priority and inviting one action", async () => {
    const { gateway, calls } = fakeGateway([goodRaw]);
    const r = await expressTodayCard(priorityOnly, { gateway, budget, attribution });
    expect(calls).toHaveLength(0);
    expect(r.card).toMatchObject({ kind: "starter", next: "check_in" });
    const card = r.card as StarterCardBody;
    expect(card.teaser).toContain("Relationships");
    // A51: the starter asks for a two-line check-in or Companion, never for a goal.
    expect(card.teaser).toContain("Write a two-line check-in, or talk with Companion, and tomorrow's page will start from your words.");
    expect(card.teaser).not.toMatch(/add one goal/i);
    expect(countWords(card.headline)).toBeGreaterThanOrEqual(4);
    expect(countWords(card.headline)).toBeLessThanOrEqual(9);
    expect(card).not.toHaveProperty("story");
    // The starter copy itself passes the same slop and tell rules as a model card.
    const out: string[] = [];
    for (const text of [card.headline, card.teaser]) if (FILLER_PROBE.test(text)) out.push(text);
    expect(out).toEqual([]);
  });
  it("starter for a thin goal title asks for a next step, and for no text at all stays generic", () => {
    const thin = { ...priorityOnly, action: { guidanceKind: "review" as const, goalTitle: "Run", evidence: [{ class: "user_stated" as const, sourceId: "g1" }] } };
    expect(cardKind(thin)).toBe("starter");
    expect(starterCard(thin)).toMatchObject({ kind: "starter", next: "check_in" });
    expect(starterCard(thin).teaser).toContain('"Run"');
    const none = { ...priorityOnly, action: { guidanceKind: "rest" as const, evidence: [{ class: "user_stated" as const, sourceId: "c1" }] } };
    expect(starterCard(none).teaser).not.toContain("undefined");
  });
  it("makes no model call for a rest day with nothing the user wrote", async () => {
    const { gateway, calls } = fakeGateway([goodRaw]);
    const rest = { ...priorityOnly, action: { guidanceKind: "rest" as const, evidence: [{ class: "user_stated" as const, sourceId: "check-in-1" }] } };
    expect((await expressTodayCard(rest, { gateway, budget, attribution })).card).toMatchObject({ kind: "starter" });
    expect(calls).toHaveLength(0);
  });
});

const FILLER_PROBE = /can hold a lot|surfacing|sit with|it might mean|on your mind today/i;
const note = (id: string, source: "check_in" | "reflect", text: string, at = "2026-12-19T09:00:00.000Z", energy?: number) => ({ id, source, at, text, ...(energy === undefined ? {} : { energy }) });

describe("richer material (A39)", () => {
  const withNotes = composeDailyInsight(baseInput({
    notes: [
      note("ci-1", "check_in", "Dreaded the standup because nobody asked what I wanted to own", "2026-12-18T09:00:00.000Z", 2),
      note("ci-0", "check_in", "Old note from long ago that should not appear", "2026-11-01T09:00:00.000Z"),
      note("m-1", "reflect", "I keep waiting to be handed the bigger project"),
    ],
  }));
  it("puts notes from the last 7 days into the plan, newest first, with their evidence", () => {
    expect(withNotes.material.map((m) => m.evidence.sourceId)).toEqual(["m-1", "ci-1"]);
    expect(withNotes.material.map((m) => m.kind)).toEqual(["reflect_message", "check_in_note"]);
    expect(withNotes.evidence.some((e) => e.sourceId === "ci-1" && e.class === "user_stated")).toBe(true);
    expect(withNotes.material.find((m) => m.evidence.sourceId === "ci-1")?.energy).toBe(2);
  });
  it("drops notes that are unsafe to quote", () => {
    const p = composeDailyInsight(baseInput({ notes: [note("ci-9", "check_in", "my horoscope says Mercury is in retrograde so I should wait")] }));
    expect(p.material).toEqual([]);
  });
  it("gives the model the notes under their own keys and lets the highlight come from a note", () => {
    const p = buildTodayCardPrompt(withNotes);
    expect(p.user).toContain("nobody asked what I wanted to own");
    expect(p.user).toContain("check_in_note");
    const key = [...p.sources.entries()].find(([, v]) => v.texts.some((t) => t.includes("handed the bigger project")))?.[0];
    expect(key).toBeDefined();
    const phrase = "waiting to be handed the bigger project";
    const draft = goodDraft({ teaser: pad(`You wrote that you keep ${phrase}, and today could be the day to ask for it`, 30, "."), highlight_phrase: phrase, highlight_source: key as string });
    expect(validateTodayCard(fixQuestion(draft), p.sources)).toEqual([]);
  });
  it("is a full card when a goal or a note has three or more words", () => {
    expect(cardKind(plan)).toBe("full");
    expect(cardKind(withNotes)).toBe("full");
  });
});

describe("filler and padding rules", () => {
  it.each([
    "You named Relationships as your priority, and that single word can hold a lot.",
    "It might mean something specific is surfacing for you.",
    "It could be a good day to sit with that before acting on it.",
    "Relationships are on your mind today.",
  ])("rejects %s", (text) => {
    const d = goodDraft({ teaser: pad(`Your goal to ${PHRASE} ${text}`, 30, "."), });
    expect(codes(d)).toContain("filler_phrase");
  });
  it("rejects a headline that pads", () => {
    expect(codes(goodDraft({ headline: "Work is on your mind today" }))).toContain("filler_phrase");
  });
  it("rejects a pile of hedges in the teaser", () => {
    const d = goodDraft({ teaser: pad(`Your goal to ${PHRASE} may help, it might matter, and you could perhaps start`, 30, ".") });
    expect(codes(d)).toContain("stacked_hedges");
  });
  it("keeps accepting a concrete card", () => {
    expect(codes(goodDraft())).toEqual([]);
  });
});

describe("today card prompt", () => {
  it("contains no astrology vocabulary or engine numbers, and marks user text untrusted", () => {
    const p = buildTodayCardPrompt(plan);
    expect(p.system + p.user).not.toMatch(/mercury|zodiac|horoscope|natal|retrograde|ephemeris|ruleset|run-123|internal_profile_x|0\.8/i);
    expect(p.user).toContain("<untrusted_user_data>");
    expect(p.promptVersion).toBe("today-card-12");
  });
});

describe("deriveTimingPeriod", () => {
  const day = (date: string, ...themes: ReturnType<typeof theme>[]) => ({ date, themes });
  const prep = theme("a", { guidanceKind: "prepare" });
  const act = theme("b", { guidanceKind: "act", allowedGuidanceKinds: ["act"] });
  const reach = theme("c", { guidanceKind: "reach_out", allowedGuidanceKinds: ["reach_out"] });
  const rest = theme("d", { guidanceKind: "rest", allowedGuidanceKinds: ["rest"] });
  const reflect = theme("e", { guidanceKind: "reflect", allowedGuidanceKinds: ["reflect"] });
  const review = theme("f", { guidanceKind: "review", allowedGuidanceKinds: ["review"] });

  it("maps each guidance kind to a plain label", () => {
    const label = (t: ReturnType<typeof theme>) => deriveTimingPeriod([day("2026-12-20", t), day("2026-12-21", review === t ? prep : review)], "2026-12-20")?.label;
    expect([prep, act, reach, rest, reflect, review].map(label)).toEqual(["Preparing", "Building", "Building", "Pausing", "Pausing", "Clearing"]);
  });

  it("ends the period on the last consecutive day with the same label", () => {
    const days = [day("2026-12-20", prep), day("2026-12-21", prep), day("2026-12-22", careerTheme), day("2026-12-23", rest)];
    expect(deriveTimingPeriod(days, "2026-12-20")).toEqual({ label: "Preparing", until: "2026-12-22" });
  });

  it("merges act and reach_out into one Building period and uses the strongest theme", () => {
    const days = [day("2026-12-20", act, theme("weak", { guidanceKind: "rest", strength: 0.4 })), day("2026-12-21", reach), day("2026-12-22", review)];
    expect(deriveTimingPeriod(days, "2026-12-20")).toEqual({ label: "Building", until: "2026-12-21" });
  });

  it("is null when the end is unknown, today has no strong theme, or there is no data", () => {
    expect(deriveTimingPeriod([day("2026-12-20", prep), day("2026-12-21", prep)], "2026-12-20")).toBeNull();
    expect(deriveTimingPeriod([day("2026-12-20", theme("w", { strength: 0.1 })), day("2026-12-21", prep)], "2026-12-20")).toBeNull();
    expect(deriveTimingPeriod([], "2026-12-20")).toBeNull();
    expect(deriveTimingPeriod([day("2026-12-20", prep), day("2026-12-22", rest)], "2026-12-20")).toBeNull();
  });
});
