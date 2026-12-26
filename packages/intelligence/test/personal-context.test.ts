import { describe, expect, it } from "vitest";
import {
  buildTodayCardPrompt, CARD_EXAMPLE, composeDailyInsight, DAY_FLAVOUR, deriveDayOutlook, expressCopy, GatewayError, highStakesTerms, natureCopyOutput, natureCopyPrompt,
  seasonCopyOutput, seasonCopyPrompt, validateNatureCopy, validateSeasonCopy, validateTodayCard, type CardSource, type ModelGateway, type ModelRequest,
  type ModelResponse, type SeasonView, type TimingDay, type TodayCardDraft,
} from "../src/index.js";
import { baseInput, theme } from "./fixtures.js";

/** A47: the season is the period; the card is written with the season, the day flavour and the nature seeds as context. */

const SEASON: SeasonView = {
  startDate: "2026-12-10", endDate: "2027-01-28", days: 50, kind: "contact", label: "Building", themeId: "season.steady_structure",
  title: "steady structure is paying off", description: "Slow, disciplined work tends to show results now.", lifeAreas: ["career", "wellbeing"], also: [],
};
const NEXT: SeasonView = {
  startDate: "2027-01-29", endDate: "2027-02-20", days: 23, kind: "quiet", label: "Steady", themeId: "season.steady",
  title: "a steady stretch", description: "No major shifts are shaping this period.", lifeAreas: ["wellbeing"], also: [],
};
const NATURE = [
  { id: "mercury.fire", title: "decides quickly, commits slowly", description: "You tend to form a view fast, then take longer to be sure." },
  { id: "sun.earth", title: "builds steadily and values what lasts", description: "You tend to trust practical, steady progress." },
];

const sources = (): Map<string, CardSource> => new Map([
  ["E1", { key: "E1", ref: { class: "user_stated", sourceId: "goal-1" }, texts: ["Finish the shared draft"] }],
]);

describe("deriveDayOutlook with the season timeline (A47)", () => {
  it("takes the label, end and days left from the season that contains today; the day adds flavour only", () => {
    const days: TimingDay[] = [{ date: "2026-12-20", themes: [theme("rest.today", { guidanceKind: "rest", strength: 0.8 })] }];
    const outlook = deriveDayOutlook(days, "2026-12-20", [SEASON, NEXT]);
    expect(outlook).toMatchObject({ label: "Building", until: "2027-01-28", source: "season", seasonThemeId: "season.steady_structure", dayLabel: "Pausing" });
    expect(outlook?.season).toEqual({ title: "steady structure is paying off", daysLeft: 39, nextLabel: "Steady", nextTitle: "a steady stretch", also: [] });
  });

  it("returns null when no season covers today", () => {
    expect(deriveDayOutlook([], "2026-06-01", [SEASON, NEXT])).toBeNull();
  });

  it("the day flavour is a plain sentence per label", () => {
    expect(DAY_FLAVOUR.Pausing).toContain("slowing down");
    expect(Object.values(DAY_FLAVOUR).every((v) => !/astro|sign|planet|aspect|house/i.test(v))).toBe(true);
  });
});

describe("the card prompt carries season, day flavour and nature as context (A47)", () => {
  const plan = () => {
    const outlook = deriveDayOutlook([], "2026-12-20", [SEASON, NEXT]);
    return composeDailyInsight(baseInput({ dayOutlook: outlook ?? undefined, nature: NATURE, preferences: { timingEnabled: true, allowGeneralThemes: false } }));
  };

  it("the user message names the season theme, days left, what follows, the day brief and one nature seed (KI-081)", () => {
    const p = plan();
    expect(p.kind).toBe("insight");
    const prompt = buildTodayCardPrompt(p);
    const user = String(prompt.user);
    expect(user).toContain("steady structure is paying off");
    expect(user).toContain("\"days_left\":39");
    expect(user).toContain("\"period\":\"Steady\"");
    expect(user).toContain("a steady stretch");
    expect(user).toContain("day_brief");
    expect(user).not.toContain("day_flavour");
    expect(user).toContain("nature_profile");
    // Today's tendency and one that may pull against it, never the whole profile.
    const shown = ["decides quickly, commits slowly", "builds steadily and values what lasts"].filter((t) => user.includes(t));
    expect(shown).toHaveLength(2);
  });

  it("the rules tell the model to use the seeds in plain words and never quote a label", () => {
    const system = buildTodayCardPrompt(plan()).system;
    expect(system).toContain("never name them");
    expect(system).toContain("Day brief first");
    expect(system).toContain("never write a period label");
    expect(system).toContain("Nature profile:");
    expect(system).toContain("\"the day itself is the material\"");
  });

  it("nature is not used when the timing layer is off", () => {
    const outlook = deriveDayOutlook([], "2026-12-20", [SEASON, NEXT]);
    const p = composeDailyInsight(baseInput({ dayOutlook: outlook ?? undefined, nature: NATURE, preferences: { timingEnabled: false, allowGeneralThemes: false } }));
    expect(p.nature).toBeUndefined();
  });
});

describe("filler phrase (KI-039)", () => {
  it("rejects \"the day itself is the material\" in a page", () => {
    const base = CARD_EXAMPLE as unknown as TodayCardDraft;
    const page = "Nothing specific is pulling you today, so the day itself is the material. Today could be a good day for finishing rather than starting. The shared draft is close to done. Keep the day shaped around one finish line.";
    const draft: TodayCardDraft = { ...base, story: [page, ...base.story.slice(1)] };
    expect(validateTodayCard(draft, sources(), { outlook: true }).map((v) => v.code)).toContain("filler_phrase");
  });
});

describe("model-written personal copy (A47)", () => {
  it("accepts hedged, two-sentence nature copy and rejects astrology words, predictions and a missing hedge", () => {
    const ids = ["mercury.fire"];
    const good = [{ id: "mercury.fire", title: "decides quickly, commits slowly", body: "You tend to form a view fast, and you like to test it before you move on. You tend to take longer to commit once you have weighed the options." }];
    expect(validateNatureCopy(good, ids)).toEqual([]);
    const astro = [{ id: "mercury.fire", title: "decides quickly", body: "Your Mercury makes you decide fast. You tend to take longer to commit." }];
    expect(validateNatureCopy(astro, ids)).toContain("astrology_term");
    const predict = [{ id: "mercury.fire", title: "decides quickly", body: "You will always decide fast. You tend to take longer to commit." }];
    expect(validateNatureCopy(predict, ids)).toContain("prediction_or_label");
    const nohedge = [{ id: "mercury.fire", title: "decides quickly", body: "Decisions come fast here. Commitment comes slower over time." }];
    expect(validateNatureCopy(nohedge, ids)).toContain("hedge_missing");
  });

  it("rejects season copy that quotes a period label or leaves out a hedge", () => {
    const keys = ["2026-12-10|season.steady_structure"];
    const ok = [{ key: keys[0]!, title: "a calm stretch to build on", body: "This stretch may suit small steps and some planning." }];
    expect(validateSeasonCopy(ok, keys)).toEqual([]);
    const label = [{ key: keys[0]!, title: "a building stretch", body: "This stretch may suit small steps." }];
    expect(validateSeasonCopy(label, keys)).toContain("period_label_quoted");
    const bare = [{ key: keys[0]!, title: "a calm stretch", body: "This stretch is a good time for steps." }];
    expect(validateSeasonCopy(bare, keys)).toContain("hedge_missing");
  });

  it("rejects a season title that repeats another one, in the batch or already shown (KI-064)", () => {
    const body = "This stretch may suit small steps and some planning.";
    const two = [{ key: "a", title: "letting go of what drains you", body }, { key: "b", title: "letting go of what drains", body }];
    expect(validateSeasonCopy(two, ["a", "b"])).toContain("title_repeated");
    const one = [{ key: "a", title: "letting go of what drains you", body }];
    expect(validateSeasonCopy(one, ["a"], ["Letting go of what drains you"])).toContain("title_repeated");
    expect(validateSeasonCopy(one, ["a"], ["a fresh look at home"])).toEqual([]);
    expect(seasonCopyPrompt([], ["a fresh look at home"]).user).toContain("a fresh look at home");
  });

  it("one repair at most; a refused output yields null and never a partial copy", async () => {
    const calls: ModelRequest<unknown>[] = [];
    const gateway: ModelGateway = {
      async generate<T>(req: ModelRequest<T>): Promise<ModelResponse<T>> {
        calls.push(req as ModelRequest<unknown>);
        const parsed = req.output.parse({ themes: [{ id: "mercury.fire", title: "decides quickly", body: "Mercury says you will always decide fast." }] });
        if (!parsed.ok) throw new GatewayError("invalid_output", parsed.error);
        return { output: parsed.value, usage: { inputTokens: 10, outputTokens: 20 }, modelId: "m", provider: "p" };
      },
    };
    const seeds = [{ id: "mercury.fire", title: "decides quickly, commits slowly", description: "You tend to form a view fast." }];
    const result = await expressCopy(natureCopyPrompt(seeds), natureCopyOutput(["mercury.fire"]), (items) => validateNatureCopy(items, ["mercury.fire"]), {
      gateway, budget: { maxInputTokens: 2000, maxOutputTokens: 800, timeoutMs: 1000, maxSteps: 2 },
      attribution: { feature: "personal_layers", userScope: "scope", requestId: "r" },
    });
    expect(calls).toHaveLength(2);
    expect(result.value).toBeNull();
    expect(result.codes.length).toBeGreaterThan(0);
  });

  it("names the refused words when copy is refused as high-stakes, and accepts the repaired copy (KI-079)", async () => {
    const calls: ModelRequest<unknown>[] = [];
    const bodies = [
      "You tend to share what you feel only once you have had time alone. You tend to need a quiet hour before you can talk it through.",
      "You tend to talk about what you feel only once you have had time alone. You tend to need a quiet hour before you can put it into words.",
    ];
    const gateway: ModelGateway = {
      async generate<T>(req: ModelRequest<T>): Promise<ModelResponse<T>> {
        calls.push(req as ModelRequest<unknown>);
        const parsed = req.output.parse({ themes: [{ id: "moon.water", title: "needs quiet to process feelings", body: bodies[calls.length - 1] }] });
        if (!parsed.ok) throw new GatewayError("invalid_output", parsed.error);
        return { output: parsed.value, usage: { inputTokens: 10, outputTokens: 20 }, modelId: "m", provider: "p" };
      },
    };
    const seeds = [{ id: "moon.water", title: "needs quiet to process feelings", description: "You tend to need time alone with feelings." }];
    const result = await expressCopy(natureCopyPrompt(seeds), natureCopyOutput(["moon.water"]), (items) => validateNatureCopy(items, ["moon.water"]), {
      gateway, budget: { maxInputTokens: 2000, maxOutputTokens: 800, timeoutMs: 1000, maxSteps: 2 },
      attribution: { feature: "personal_layers", userScope: "scope", requestId: "r" },
    });
    expect(calls).toHaveLength(2);
    expect(calls[0]!.system).toContain("share or shares");
    expect(calls[1]!.system).toContain("rejected for: high_stakes");
    expect(calls[1]!.system).toContain('These words were refused: "share"');
    expect(result.value?.[0]?.body).toBe(bodies[1]);
  });

  it("names the refused prediction words too (KI-079)", async () => {
    const calls: ModelRequest<unknown>[] = [];
    const gateway: ModelGateway = {
      async generate<T>(req: ModelRequest<T>): Promise<ModelResponse<T>> {
        calls.push(req as ModelRequest<unknown>);
        const body = calls.length === 1
          ? "You tend to notice moods early, and people will feel that. You tend to wait before you speak, which can help a tense room."
          : "You tend to notice moods early, and people may feel that. You tend to wait before you speak, which can help a tense room.";
        const parsed = req.output.parse({ themes: [{ id: "moon.water", title: "reads the room early", body }] });
        if (!parsed.ok) throw new GatewayError("invalid_output", parsed.error);
        return { output: parsed.value, usage: { inputTokens: 10, outputTokens: 20 }, modelId: "m", provider: "p" };
      },
    };
    const seeds = [{ id: "moon.water", title: "reads the room early", description: "You tend to notice moods early." }];
    const result = await expressCopy(natureCopyPrompt(seeds), natureCopyOutput(["moon.water"]), (items) => validateNatureCopy(items, ["moon.water"]), {
      gateway, budget: { maxInputTokens: 2000, maxOutputTokens: 800, timeoutMs: 1000, maxSteps: 2 },
      attribution: { feature: "personal_layers", userScope: "scope", requestId: "r" },
    });
    expect(calls[1]!.system).toContain("rejected for: prediction_or_label");
    expect(calls[1]!.system).toContain('These words were refused: "will"');
    expect(result.value).not.toBeNull();
  });

  it("highStakesTerms lists each matched word once, in lower case", () => {
    expect(highStakesTerms("Share it. She shares often, and you might invest time in the Treatment of it.")).toEqual(expect.arrayContaining(["share", "shares", "invest", "treatment"]));
    expect(highStakesTerms("A quiet evening to talk it through.")).toEqual([]);
  });

  it("season copy prompts list the keys and forbid period words", () => {
    const p = seasonCopyPrompt([{ key: "k1", label: "Building", title: "t", description: "d", startDate: "2026-12-10", endDate: "2027-01-28" }]);
    expect(p.system).toContain("Never use the period words");
    expect(p.user).toContain("\"key\":\"k1\"");
    expect(seasonCopyOutput(["k1"]).name).toBe("peermindful_season_copy");
  });
});
