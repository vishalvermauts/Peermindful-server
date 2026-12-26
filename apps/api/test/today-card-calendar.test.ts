import { afterEach, describe, expect, it } from "vitest";
import { GatewayError, type ModelGateway, type ModelRequest, type ModelResponse } from "@peermindful/intelligence";
import { TodayInsight } from "@peermindful/contracts";
import { call, uid, userIdOf, type Harness } from "./helpers.js";
import { internalUserWithTiming, seedTimingContext, startInsightHarness } from "./insight-helpers.js";

/** KI-057, KI-058 and KI-060 through the API: the catalogue card, recent pages and the country calendar. */

/** A model that always fails; it records what it was asked. */
function failingModel(): { requests: ModelRequest<unknown>[]; gateway: ModelGateway } {
  const requests: ModelRequest<unknown>[] = [];
  return {
    requests,
    gateway: {
      async generate<T>(req: ModelRequest<T>): Promise<ModelResponse<T>> {
        requests.push(req as ModelRequest<unknown>);
        throw new GatewayError("timeout", "slow");
      },
    },
  };
}

const open: Harness[] = [];
afterEach(async () => { for (const h of open.splice(0)) await h.close(); });

async function start(env: Record<string, string> = {}) {
  const model = failingModel();
  const h = await startInsightHarness(env, { modelGateway: model.gateway });
  open.push(h);
  return { h, model };
}
const card = async (h: Harness, who: string) => {
  const body = TodayInsight.parse((await call(h, who, "GET", "/v1/insights/today")).body);
  if (body.state !== "ready" || body.insight.today_card?.kind !== "full") throw new Error("expected a full card");
  return body.insight.today_card;
};

describe("today card: calendar and history", () => {
  it("tells the model the holiday in the user's country and serves a rest-day catalogue card", async () => {
    const { h, model } = await start();
    const u = uid();
    await internalUserWithTiming(h, u);
    const me = await call(h, u, "GET", "/v1/me");
    expect((await call(h, u, "PATCH", "/v1/me", { version: me.body.version, country: "AU" })).status).toBe(200);
    h.clock.now = new Date("2026-12-25T02:00:00.000Z");
    await seedTimingContext(h, u, undefined, "2026-12-25");
    const served = await card(h, u);
    expect(model.requests[0]?.user).toContain('"holiday":"Christmas Day"');
    expect(model.requests[0]?.user).toContain('"rest_day":true');
    expect(served.area).not.toBe("work");
    expect(served.try.join(" ")).not.toMatch(/send|submit|feedback/i);
  });

  it("gives the next day's model call the earlier headline and try items, and a different headline", async () => {
    const { h, model } = await start();
    const u = uid();
    await internalUserWithTiming(h, u);
    await seedTimingContext(h, u);
    const first = await card(h, u);
    h.clock.now = new Date("2026-12-19T02:00:00.000Z");
    await seedTimingContext(h, u, undefined, "2026-12-19");
    const second = await card(h, u);
    expect(model.requests[1]?.user).toContain("recent_pages");
    expect(model.requests[1]?.user).toContain(first.headline);
    expect(second.headline).not.toBe(first.headline);
  });

  it("also gives the model the headlines of the week before, but not older ones (KI-081)", async () => {
    const { h, model } = await start();
    const u = uid();
    await internalUserWithTiming(h, u);
    await seedTimingContext(h, u);
    const userId = await userIdOf(h, u);
    const past = (date: string, headline: string) => h.db.withSystem((q) => q.query(
      `INSERT INTO insights (id, user_id, insight_type, content, why, provenance_label, evidence_ids, evidence_refs, evidence_views, provenance, generation_version, local_date, input_fingerprint, today_card)
       VALUES (gen_random_uuid(),$1,'daily','x','From what you shared','based_on_what_you_shared','{}','[]','[]','{}','template:test',$2::date,'fp',$3::jsonb)`,
      [userId, date, JSON.stringify({ kind: "full", area: "home", headline, teaser: "t", highlight_phrase: "", story: ["a", "b", "c", "d"], try: ["a", "b", "c"], skip: ["a", "b", "c"], area_lines: { work: "w", people: "p", home: "h", energy: "e" } })],
    ));
    const today = h.clock.now.toISOString().slice(0, 10);
    const daysBefore = (n: number) => new Date(Date.parse(`${today}T00:00:00Z`) - n * 86_400_000).toISOString().slice(0, 10);
    await past(daysBefore(10), "Less on the list means more in the tank");
    await past(daysBefore(20), "A headline from three weeks ago");
    await card(h, u);
    expect(model.requests[0]?.user).toContain("Less on the list means more in the tank");
    expect(model.requests[0]?.user).not.toContain("A headline from three weeks ago");
  });

  it("a failed pre-generation leaves no live row, so the user's own open retries and can get the catalogue card", async () => {
    const { h, model } = await start({ TODAY_PREGEN_ENABLED: "true", TODAY_PREGEN_INTERVAL_MS: "3600000" });
    const u = uid();
    await internalUserWithTiming(h, u);
    await seedTimingContext(h, u);
    expect((await call(h, u, "POST", "/v1/check-ins", { energy_label: "high" })).status).toBe(201);
    h.clock.now = new Date("2026-12-18T06:00:00.000Z");
    expect(await h.app.todayPregen!.tick()).toMatchObject({ claimed: 1, discarded: 1 });
    const id = await userIdOf(h, u);
    const live = () => h.db.withSystem((q) => q.query("SELECT 1 FROM insights WHERE user_id=$1 AND replaced_at IS NULL", [id]));
    expect(await live()).toHaveLength(0);
    const calls = model.requests.length;
    await card(h, u);
    expect(model.requests.length).toBeGreaterThan(calls);
    expect(await live()).toHaveLength(1);
  });
});
