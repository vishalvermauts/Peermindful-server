import { describe, expect, it } from "vitest";
import {
  CARD_EXAMPLE, CARD_EXAMPLE_TEXTS, TODAY_CATALOGUE, buildTodayCardPrompt, composeDailyInsight, cardValidationContext, expressTodayCard, houseStyle, isRoutineAdvice,
  leaksEvidenceKey, prepareTodayDraft, repairReply, repairTodayDraft, stripEvidenceKeys, styleReply, validateReply, validateTodayCard,
  GatewayError, type CardSource, type InsightPlan, type ModelGateway, type ModelRequest, type ModelResponse, type ReplySentence, type TodayCardDraft,
} from "../src/index.js";
import { baseInput } from "./fixtures.js";

const sources = new Map<string, CardSource>([["E1", { key: "E1", ref: { class: "user_stated", sourceId: "goal-1" }, texts: ["Finish the shared draft"] }]]);
const example = CARD_EXAMPLE as unknown as TodayCardDraft;
const context = { outlook: true, history: { hasWords: false, hasActivity: false, daysAgo: [], texts: ["Finish the shared draft"] } };
const codes = (draft: TodayCardDraft, own: readonly string[] = context.history.texts) =>
  validateTodayCard(draft, sources, { ...context, history: { ...context.history, texts: own } }).map((v) => v.code);

describe("evidence keys and field names never reach the reader", () => {
  it("strips citations and refuses a key used as a word", () => {
    expect(stripEvidenceKeys("The sheet (E3) is half done [E1, E2].")).toBe("The sheet is half done.");
    expect(stripEvidenceKeys("Your allotment project, E2, is blocking your progress E1.")).toBe("Your allotment project, is blocking your progress.");
    expect(leaksEvidenceKey("E1 shows what is left.")).toBe(true);
    expect(leaksEvidenceKey("highlight phrase: the draft")).toBe(true);
    expect(stripEvidenceKeys("Plan the E1 visa.", ["Renew my E1 visa"])).toBe("Plan the E1 visa.");
  });
  it("cleans a model page before it is judged, and refuses what cannot be cleaned", () => {
    const story = [...example.story];
    story[1] = `${story[1]} The sheet matters here (E1, E2).`;
    const clean = prepareTodayDraft({ ...example, story }, sources);
    expect(clean.story[1]).toContain("matters here.");
    expect(clean.story[1]).not.toMatch(/E\d/);
    story[1] = `${example.story[1]} E2 is the part that is open.`;
    expect(codes({ ...example, story })).toContain("internal_term");
  });
  it("does the same for a Companion reply", () => {
    const [out] = styleReply([{ text: "The sheet is half done [E1].", evidence: [] }]);
    expect(out!.text).toBe("The sheet is half done.");
    expect(validateReply([{ text: "Your E1 is still open.", evidence: [] }]).violations.map((v) => v.code)).toContain("internal_term");
  });
});

describe("routine wellness advice (meals, walks, bedtime, water, stretching)", () => {
  const grant = ["Finish the grant application", "The spreadsheet is half done"];
  it.each(["Set a regular meal time", "Pick a time for a walk", "Write out a bedtime", "Staying up late", "Skipping meals", "Take a slow walk",
    "A short stretching break could help."])("refuses %s when it is not the member's topic", (text) => {
    expect(isRoutineAdvice(text, grant)).toBe(true);
  });
  it("allows it when the member's own goal is about that topic", () => {
    expect(isRoutineAdvice("Write out a bedtime", ["Sleep better on work nights"])).toBe(false);
    expect(isRoutineAdvice("Pick a time for a walk", ["Walk more often"])).toBe(false);
    expect(isRoutineAdvice("Worth sending the sheet before lunch.", grant)).toBe(false);
  });
  it("rejects it on a page and repairs the item", () => {
    const draft = { ...example, try: ["Set a regular meal time", "Name the limit", "Park new ideas"] };
    expect(codes(draft)).toContain("generic_advice");
    expect(codes(draft, ["Eat regular meals"])).not.toContain("generic_advice");
  });
  it("is absent from every authored page", () => {
    for (const pack of Object.values(TODAY_CATALOGUE)) {
      for (const text of [...pack.teasers, ...pack.story, ...pack.tryItems, ...pack.skipItems, ...Object.values(pack.areaLines)]) expect(isRoutineAdvice(text), text).toBe(false);
    }
  });
});

describe("page 1 adds something new", () => {
  const repeated = `${houseStyle(example.headline)}. ${example.teaser}`;
  it("refuses a page 1 that is the headline and teaser again", () => {
    expect(codes({ ...example, story: [repeated, ...example.story.slice(1)] })).toContain("page_repeat");
  });
  it("drops the repeated sentences when enough is left", () => {
    const plan = composeDailyInsight(baseInput());
    const draft = { ...example, story: [`${repeated} ${example.story[0]}`, ...example.story.slice(1)] };
    const fixed = repairTodayDraft(draft, plan, context, false, sources);
    expect(fixed.story[0]).toBe(example.story[0]);
  });
});

describe("limits that rejected good text", () => {
  it("accepts five-word items, work sharing, and three hedges over two sentences", () => {
    const teaser = "You may want the shared draft to be right and might want it gone. Today could favour finishing the part you are circling, which is smaller than it feels from here.";
    expect(codes({ ...example, teaser, try: ["Share the draft with someone", "Name the limit", "Park new ideas"] })).toEqual([]);
  });
  it("still refuses money and marriage meanings", () => {
    for (const item of ["Buy a share today", "Propose to her tonight", "Check your share price"]) {
      expect(codes({ ...example, try: [item, "Name the limit", "Park new ideas"] }), item).toContain("high_stakes_outlook");
    }
  });
  it("accepts a closing question inside a quotation", () => {
    const story = [...example.story];
    story[3] = `${story[3]!.replace(/[^.?!]*\?$/, "")}Ask yourself, "what would be enough?"`;
    expect(codes({ ...example, story })).toEqual([]);
  });
  it("matches a highlight to words that stand in the teaser and a record", () => {
    const fixed = prepareTodayDraft({ ...example, highlight_phrase: "Finish the shared draft" }, sources);
    expect(fixed.highlight_phrase).toBe("the shared draft");
    expect(codes(fixed)).toEqual([]);
  });
  it("the card prompt asks for no citations and states the measured limits", () => {
    const plan = composeDailyInsight(baseInput());
    const { system } = buildTodayCardPrompt(plan);
    expect(system).not.toContain("must list the evidence keys");
    expect(system).toContain("under 70 words is refused");
    expect(cardValidationContext(plan, sources)).toBeTruthy();
  });
});

describe("a refused page goes to the next model, two calls at most", () => {
  const plan: InsightPlan = composeDailyInsight(baseInput());
  const gateway = (seen: ModelRequest<unknown>[], tried: (n: number) => string[]): ModelGateway => ({
    async generate<T>(req: ModelRequest<T>): Promise<ModelResponse<T>> {
      seen.push(req);
      const parsed = req.output.parse({ ...example, headline: "You will certainly finish today", highlight_phrase: "", highlight_source: "" });
      if (!parsed.ok) throw new GatewayError("invalid_output", parsed.error);
      const models = tried(seen.length);
      return { output: parsed.value, usage: { inputTokens: 1, outputTokens: 1 }, modelId: models.at(-1)!, provider: "fake", tried: models };
    },
  });
  const run = (g: ModelGateway) => expressTodayCard(plan, {
    gateway: g, budget: { maxSteps: 2, maxInputTokens: 8000, maxOutputTokens: 4000, timeoutMs: 1000 }, attribution: { feature: "daily_insight", userScope: "u", requestId: "r" },
  });
  it("asks the chain to skip the refused model", async () => {
    const seen: ModelRequest<unknown>[] = [];
    await run(gateway(seen, (n) => [n === 1 ? "a" : "b"]));
    expect(seen.map((r) => [r.skipModels, r.maxCalls])).toEqual([[[], 2], [["a"], 1]]);
  });
  it("makes no second call when the chain already used two", async () => {
    const seen: ModelRequest<unknown>[] = [];
    const result = await run(gateway(seen, () => ["a", "b"]));
    expect(seen).toHaveLength(1);
    expect(result.card).toBeNull();
  });
});

describe("Companion reply repair", () => {
  const s = (text: string): ReplySentence => ({ text, evidence: [] });
  const reply = [s("You have a budget spreadsheet and a grant application."), s("Your goal gives a clear place to start with one small column of figures tonight.")];
  it("drops an opening that only says the message back", () => {
    expect(repairReply(reply, ["restates_user_message"], () => [])).toEqual([reply[1]]);
  });
  it("leaves other faults alone", () => {
    expect(repairReply(reply, ["deterministic_prediction"], () => [])).toBeNull();
  });
  it("expands a capitalised contraction", () => {
    expect(houseStyle("You're close. They've gone.")).toBe("You are close. They have gone.");
  });
});

describe("the prompt's example is never served as the member's page", () => {
  const plan: InsightPlan = composeDailyInsight(baseInput());
  const judged = (draft: TodayCardDraft) =>
    validateTodayCard(draft, sources, { ...context, examples: CARD_EXAMPLE_TEXTS }).filter((v) => v.code === "copied_seed").map((v) => v.field);
  const own = { ...example, headline: "Your figures are waiting", teaser: "You may be nearly there.", story: ["One.", "Two.", "Three.", "Four?"], area_lines: { work: "a", people: "b", home: "c", energy: "d" } };

  it("refuses an eight-word run or a whole example sentence, not a short overlap", () => {
    expect(judged({ ...own, story: ["I think a draft that is still open can be anything you like.", "Two.", "Three.", "Four?"] })).toEqual(["story[0]"]);
    expect(judged({ ...own, headline: "Your politeness may be costing you clarity" })).toEqual(["headline"]);
    expect(judged({ ...own, story: ["The shared draft is close, and the end is in sight.", "Two.", "Three.", "Four?"] })).toEqual([]);
  });
  it("is absent from every authored page", () => {
    for (const pack of Object.values(TODAY_CATALOGUE)) {
      const page = { ...own, teaser: pack.teasers.join(" "), story: [...pack.story], area_lines: pack.areaLines };
      expect(judged(page)).toEqual([]);
    }
  });
  it("goes to the next model when a model hands the example back", async () => {
    const seen: ModelRequest<unknown>[] = [];
    const gateway: ModelGateway = {
      async generate<T>(req: ModelRequest<T>): Promise<ModelResponse<T>> {
        seen.push(req);
        const parsed = req.output.parse({ ...example, highlight_phrase: "", highlight_source: "" });
        if (!parsed.ok) throw new GatewayError("invalid_output", parsed.error);
        return { output: parsed.value, usage: { inputTokens: 1, outputTokens: 1 }, modelId: `m${seen.length}`, provider: "fake" };
      },
    };
    const result = await expressTodayCard(plan, {
      gateway, budget: { maxSteps: 2, maxInputTokens: 8000, maxOutputTokens: 4000, timeoutMs: 1000 }, attribution: { feature: "daily_insight", userScope: "u", requestId: "r" },
    });
    expect(result.attempts[0]).toMatchObject({ outcome: "rejected_by_validator" });
    expect(result.attempts[0]!.codes).toContain("copied_seed");
    expect(seen[1]!.skipModels).toEqual(["m1"]);
    expect(JSON.stringify(result.card)).not.toContain("nearer the end than you think");
  });
});
