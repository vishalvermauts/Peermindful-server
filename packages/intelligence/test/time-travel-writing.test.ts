import { describe, expect, it } from "vitest";
import {
  buildTodayCardPrompt, CARD_EXAMPLE, cardValidationContext, composeDailyInsight, dayBrief, deriveDayOutlook, expressTodayCard, fitsHour, GatewayError,
  prepareTodayDraft, suitHour, validateTodayCard, type InsightPlan, type ModelGateway, type ModelRequest, type ModelResponse, type TimingDay, type TodayCardDraft,
} from "../src/index.js";
import { baseInput, theme } from "./fixtures.js";

/** Time travel readings (A67): one rewrite by the writer, a date called "that day", and suggestions that fit the hour. */

const DATE = "2026-12-22";
function plan(dayReference?: "that day" | "this day"): InsightPlan {
  const days: TimingDay[] = [{ date: DATE, themes: [theme("t", { guidanceKind: "act", allowedGuidanceKinds: ["act"], strength: 0.8 })] }];
  const composed = composeDailyInsight(baseInput({
    today: DATE, memories: [], patterns: [], checkIns: [], timing: undefined,
    dayOutlook: deriveDayOutlook(days, DATE) ?? undefined, preferences: { timingEnabled: true, allowGeneralThemes: false },
  }));
  return dayReference === undefined ? composed : { ...composed, dayReference };
}

const draft = (p: InsightPlan, over: Partial<TodayCardDraft> = {}): TodayCardDraft => ({
  ...(CARD_EXAMPLE as unknown as TodayCardDraft), area: dayBrief(p).area,
  teaser: "You may want the move into a product role to be right, while part of you wants it done. Today could favour a first step, since the part you are circling is smaller than it feels.",
  highlight_phrase: "product role", highlight_source: [...buildTodayCardPrompt(p).sources.keys()][0] as string, ...over,
});
/** A prediction is never repaired, so this draft is always refused. */
const refused = (p: InsightPlan): TodayCardDraft => draft(p, { headline: "You will get there before long" });

function scripted(replies: ReadonlyArray<{ model: string; card: TodayCardDraft }>) {
  const requests: Array<{ system: string; user: string; skip: readonly string[] }> = [];
  const gateway: ModelGateway = {
    async generate<T>(req: ModelRequest<T>): Promise<ModelResponse<T>> {
      const next = replies[requests.length];
      requests.push({ system: req.system, user: req.user, skip: req.skipModels ?? [] });
      if (next === undefined) throw new GatewayError("unavailable", "no reply");
      const parsed = req.output.parse(next.card);
      if (!parsed.ok) throw new GatewayError("invalid_output", parsed.error);
      return { output: parsed.value, usage: { inputTokens: 1, outputTokens: 1 }, modelId: next.model, provider: "fake", tried: [next.model] };
    },
  };
  return { gateway, requests };
}
const express = (p: InsightPlan, gateway: ModelGateway, selfRepair: boolean, maxAttempts: number) => expressTodayCard(p, {
  gateway, selfRepair, maxAttempts, budget: { maxSteps: 3, maxInputTokens: 8000, maxOutputTokens: 4000, timeoutMs: 1000 },
  attribution: { feature: "daily_insight", userScope: "u", requestId: "r" }, examples: [],
});

describe("the writer rewrites its own refused draft once", () => {
  it("sends the draft and the codes back to the same model", async () => {
    const p = plan("that day");
    const m = scripted([{ model: "first", card: refused(p) }, { model: "first", card: draft(p) }]);
    const r = await express(p, m.gateway, true, 3);
    expect(r.card).toMatchObject({ kind: "full" });
    expect(m.requests).toHaveLength(2);
    expect(m.requests[1]!.skip).toEqual([]); // the writer is not skipped
    expect(m.requests[1]!.user).toContain("<previous_answer>");
    expect(m.requests[1]!.user).toContain("You will get there before long");
    expect(m.requests[1]!.system).toContain("deterministic_prediction");
  });

  it("then gives the next model its own page, and stops at three calls", async () => {
    const p = plan("that day");
    const m = scripted([{ model: "first", card: refused(p) }, { model: "first", card: refused(p) }, { model: "second", card: refused(p) }, { model: "third", card: draft(p) }]);
    const r = await express(p, m.gateway, true, 3);
    expect(r.card).toBeNull();
    expect(m.requests).toHaveLength(3);
    expect(m.requests[2]!.skip).toEqual(["first", "first"]);
    expect(m.requests[2]!.user).not.toContain("<previous_answer>");
  });

  it("leaves the Today page as it was: the next model at once, without the draft", async () => {
    const p = plan();
    const m = scripted([{ model: "first", card: refused(p) }, { model: "second", card: draft(p) }]);
    expect((await express(p, m.gateway, false, 2)).card).toMatchObject({ kind: "full" });
    expect(m.requests[1]!.skip).toEqual(["first"]);
    expect(m.requests[1]!.user).not.toContain("<previous_answer>");
  });
});

describe("a page for another date", () => {
  const codes = (p: InsightPlan, page: string) => {
    const sources = buildTodayCardPrompt(p).sources;
    const story = [`${page} ${CARD_EXAMPLE.story[0]}`, ...CARD_EXAMPLE.story.slice(1)];
    return validateTodayCard(draft(p, { story }), sources, cardValidationContext(p, sources)).map((v) => v.code);
  };
  it("may open a page with the words it was told to use for the date", () => {
    expect(codes(plan("that day"), "That day may have suited a small first step.")).not.toContain("orphan_opening");
  });
  it("still may not open by pointing back, and neither may the Today page", () => {
    expect(codes(plan("that day"), "That is why it matters.")).toContain("orphan_opening");
    expect(codes(plan(), "That day may have suited a small first step.")).toContain("orphan_opening");
  });
  it("is told not to say what happened on a date that has passed", () => {
    expect(buildTodayCardPrompt(plan("that day")).system).toContain("That date has passed");
    expect(buildTodayCardPrompt(plan("this day")).system).not.toContain("That date has passed");
    expect(buildTodayCardPrompt(plan()).system).not.toContain("That date has passed");
  });
});

describe("wording the live run showed", () => {
  const context = (p: InsightPlan) => cardValidationContext(p, buildTodayCardPrompt(p).sources);
  it.each(["The timing hint for that day favoured a visible step.", "The first tendency in your profile is to wait.", "Taking one step was the brief."])("refuses the internal wording in %s", (s) => {
    const p = plan("that day");
    const card = draft(p, { story: [`${CARD_EXAMPLE.story[0]} ${s}`, ...CARD_EXAMPLE.story.slice(1)] });
    expect(validateTodayCard(card, buildTodayCardPrompt(p).sources, context(p)).map((v) => v.code)).toContain("internal_plan_wording");
  });
});

describe("the person's own \"my\" on a page for another date", () => {
  it("is served as \"your\", outside quotation marks only", async () => {
    const p = plan("that day");
    const card = draft(p, { teaser: "You may want the move into a product role to settle. Phone my brother is one step; \u201cmy turn\u201d can wait.", highlight_phrase: "product role" });
    const r = await express(p, scripted([{ model: "first", card }, { model: "first", card }]).gateway, true, 3);
    expect(r.card).toMatchObject({ kind: "full" });
    expect(r.card!.teaser).toContain("Phone your brother");
    expect(r.card!.teaser).toContain("\u201cmy turn\u201d");
  });
});

describe("the teaser (KI-123)", () => {
  it("loses a tacked-on \"both at once\"", () => {
    const p = plan();
    const out = prepareTodayDraft(draft(p, { teaser: "You may want to tidy up and want to rest, both at once. Today could favour one small shelf." }), new Map());
    expect(out.teaser).toBe("You may want to tidy up and want to rest. Today could favour one small shelf.");
  });
  it("is not taught by the example", () => {
    expect(CARD_EXAMPLE.teaser).not.toContain("both at once");
  });
});

describe("suggestions fit the hour (KI-123)", () => {
  it.each(["Visit a market", "Call someone close", "Text a friend", "Watch the sunset"])("holds %s back after midnight", (item) => {
    expect(fitsHour(item, 0)).toBe(false);
    expect(fitsHour(item, 11)).toBe(true);
  });
  it("keeps morning advice to the morning", () => {
    expect(fitsHour("Act before noon", 9)).toBe(true);
    expect(fitsHour("Act before noon", 15)).toBe(false);
  });
  it("swaps only what does not fit, without repeating an item", () => {
    const out = suitHour(["Visit a market", "Write it down", "Call someone close"], 23);
    expect(out[1]).toBe("Write it down");
    expect(out.every((i) => fitsHour(i, 23))).toBe(true);
    expect(new Set(out).size).toBe(3);
  });
});
