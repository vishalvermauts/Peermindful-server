import { afterAll, describe, expect, it } from "vitest";
import { GatewayError, type ModelGateway, type ModelRequest, type ModelResponse } from "@peermindful/intelligence";
import { TodayInsight } from "@peermindful/contracts";
import { call, makeInternal, uid, userWithTiming, type Harness } from "./helpers.js";
import { CAREER_PREP, seedTimingContext, setPriorities, startInsightHarness, TODAY, UNCOPIED_CARD } from "./insight-helpers.js";

/**
 * KI-036 end to end: a DOB-only user (no goal) on a quiet day gets a full Today card whose period comes from the day outlook.
 * Day layout (computed days): today quiet, tomorrow themed "prepare" (Preparing), the day after "rest" (Pausing).
 */

const REST_THEME = { id: "wellbeing.rest_and_pace", strength: 0.8, lifeArea: "wellbeing", guidanceKind: "rest", allowedGuidanceKinds: ["rest"], description: "A good day to slow down and recover energy.", bannedUses: [] };
const NEXT_DAY = "2026-12-19";
const AFTER_NEXT = "2026-12-20";

/** Scripted model: records each request and answers with the shaped example page (no sources, so no highlight). */
function scriptedCard(): { gateway: ModelGateway; calls: ModelRequest<unknown>[] } {
  const calls: ModelRequest<unknown>[] = [];
  const gateway: ModelGateway = {
    async generate<T>(req: ModelRequest<T>): Promise<ModelResponse<T>> {
      calls.push(req as ModelRequest<unknown>);
      const parsed = req.output.parse({ ...UNCOPIED_CARD, story: [...UNCOPIED_CARD.story], try: [...UNCOPIED_CARD.try], skip: [...UNCOPIED_CARD.skip], highlight_phrase: "", highlight_source: "" });
      if (!parsed.ok) throw new GatewayError("invalid_output", parsed.error);
      return { output: parsed.value, usage: { inputTokens: 300, outputTokens: 400, costMicros: 900 }, modelId: "fake-model", provider: "fake" };
    },
  };
  return { gateway, calls };
}

const open: Harness[] = [];
afterAll(async () => { for (const h of open) await h.close(); });

describe("KI-036: a quiet day still gets a full card from the day outlook", () => {
  it("a DOB-only user with a quiet today gets a full card whose period is the current season", async () => {
    const scripted = scriptedCard();
    const h = await startInsightHarness({}, { modelGateway: scripted.gateway });
    open.push(h);
    const u = uid();
    await makeInternal(h, u);
    await userWithTiming(h, u);
    await setPriorities(h, u, ["career"]);
    await seedTimingContext(h, u, [], TODAY);
    await seedTimingContext(h, u, [CAREER_PREP], NEXT_DAY);
    await seedTimingContext(h, u, [REST_THEME], AFTER_NEXT);

    const r = await call(h, u, "GET", "/v1/insights/today");
    const body = TodayInsight.parse(r.body);
    if (body.state !== "ready") throw new Error(`expected ready, got ${body.state}`);
    expect(body.insight.today_card?.kind).toBe("full");
    // A47: the period is the season that contains today (from the birth profile), not the next themed day.
    const period = body.insight.today_card?.timing_period;
    expect(period).not.toBeNull();
    expect(["Preparing", "Building", "Pausing", "Clearing", "Steady"]).toContain(period?.label);
    expect(String(period?.until) >= TODAY).toBe(true);
    expect(scripted.calls).toHaveLength(1);
    expect(String(scripted.calls[0]?.user)).toContain("day_outlook");
    expect(String(scripted.calls[0]?.user)).not.toContain("timing_hint");
  });
});
