import { describe, expect, it } from "vitest";
import {
  expressCopy, natureCopyOutput, natureCopyPrompt, repairNatureCopy, repairSeasonCopy, validateNatureCopy, validateSeasonCopy,
  type ModelGateway, type ModelRequest, type ModelResponse,
} from "../src/index.js";

/** Style slips in model copy are repaired without a second call; anything else is still refused. */

const nature = (title: string, body: string) => [{ id: "a", title, body }];
const HEDGED = "You tend to form a view fast, and you like to test it before you move on. Committing may take you longer once you have weighed it.";

describe("repairNatureCopy", () => {
  it("adds the missing hedge after you", () => {
    const [out] = repairNatureCopy(nature("decides quickly, commits slowly", "You often form a view fast and test it before moving on. Committing may take you longer once you have weighed every option."));
    expect(out!.body).toMatch(/^You tend to form a view fast/);
    expect(validateNatureCopy([out!], ["a"])).toEqual([]);
  });

  it("hedges a sentence that does not speak to you", () => {
    const [out] = repairNatureCopy(nature("decides quickly, commits slowly", "Decisions come to you fast in most rooms you walk into. Commitment comes more slowly, once the choice has had time to settle."));
    expect(out!.body).toMatch(/^You tend to find that decisions come to you fast/);
    expect(validateNatureCopy([out!], ["a"])).toEqual([]);
  });

  it("shortens an over-long title at a clause break", () => {
    const [out] = repairNatureCopy(nature("decides things quickly in the moment, but takes far longer to commit.", HEDGED));
    expect(out!.title).toBe("decides things quickly in the moment");
    expect(validateNatureCopy([out!], ["a"])).toEqual([]);
  });

  it("leaves refused content refused", () => {
    const out = repairNatureCopy(nature("decides quickly", "Your Mercury means you will always decide fast. Commitment comes slower, after you have looked at it from every side."));
    expect(validateNatureCopy(out, ["a"])).toEqual(expect.arrayContaining(["astrology_term", "prediction_or_label"]));
  });
});

describe("repairSeasonCopy", () => {
  const fix = (title: string, body: string) => repairSeasonCopy([{ key: "k", title, body }]);

  it("swaps period words so the sentence still reads", () => {
    const out = fix("a steady building stretch", "Steady effort may suit this stretch of building and pausing.");
    expect(out[0]).toEqual({ key: "k", title: "an even shaping stretch", body: "Even effort may suit this stretch of shaping and resting." });
    expect(validateSeasonCopy(out, ["k"])).toEqual([]);
  });

  it("adds a missing hedge and shortens a long title", () => {
    const out = fix("room to look again at what you have already promised to other people", "This stretch is a good time for small steps and some planning.");
    expect(out[0]!.title).toBe("room to look again at what you have");
    expect(out[0]!.body).toBe("Perhaps this stretch is a good time for small steps and some planning.");
    expect(validateSeasonCopy(out, ["k"])).toEqual([]);
  });
});

describe("repairSeasonCopy with seeds", () => {
  const seed = { key: "k", label: "Clearing", title: "limits make themselves felt", description: "d", startDate: "2026-12-01", endDate: "2027-01-01" };
  const body = "This stretch may suit small steps and some planning.";

  it("drops a quoted label and replaces a title that cannot be reshaped or repeats another", () => {
    const quoted = repairSeasonCopy([{ key: "k", title: "the \"Clearing\" weeks ahead", body }], [seed]);
    expect(quoted[0]!.title).toBe("the weeks ahead");
    expect(repairSeasonCopy([{ key: "k", title: "Clearing", body }], [seed])[0]!.title).toBe(seed.title);
    expect(repairSeasonCopy([{ key: "k", title: "a look at home", body }], [seed], ["a look at home"])[0]!.title).toBe(seed.title);
  });
});

describe("expressCopy with repair", () => {
  function gatewayFor(body: string): { gateway: ModelGateway; calls: () => number } {
    let n = 0;
    return {
      calls: () => n,
      gateway: {
        async generate<T>(req: ModelRequest<T>): Promise<ModelResponse<T>> {
          n += 1;
          const parsed = req.output.parse({ themes: [{ id: "a", title: "decides quickly, commits slowly", body }] });
          if (!parsed.ok) throw new Error(parsed.error);
          return { output: parsed.value, usage: { inputTokens: 1, outputTokens: 1 }, modelId: "m", provider: "p" };
        },
      },
    };
  }
  const run = (gateway: ModelGateway) => expressCopy(natureCopyPrompt([]), natureCopyOutput(["a"]), (i) => validateNatureCopy(i, ["a"]), {
    gateway, budget: { maxInputTokens: 2000, maxOutputTokens: 800, timeoutMs: 1000, maxSteps: 2 },
    attribution: { feature: "personal_layers", userScope: "scope", requestId: "r" },
  }, repairNatureCopy);

  it("serves repaired copy after one call", async () => {
    const g = gatewayFor("You form a view fast and like to test it before you move on. Committing may take you longer once you have weighed every option.");
    const result = await run(g.gateway);
    expect(g.calls()).toBe(1);
    expect(result.codes).toEqual([]);
    expect(result.value![0]!.body).toContain("You tend to form");
  });

  it("retries once, then gives nothing, when repair cannot help", async () => {
    const g = gatewayFor("Mercury says you will always decide fast.");
    const result = await run(g.gateway);
    expect(g.calls()).toBe(2);
    expect(result.value).toBeNull();
  });
});
