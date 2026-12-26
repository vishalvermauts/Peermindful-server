import { describe, it } from "vitest";
import { composeDailyInsight, expressTodayCard } from "@peermindful/intelligence";
import { loadConfig } from "../src/config.js";
import { OpenAiCompatibleModel } from "../src/model/openai-compatible.js";
import { baseInput } from "../../../packages/intelligence/test/fixtures.js";

/**
 * Opt-in live check against the configured router (costs a few cents). Skipped unless LIVE_MODEL_SMOKE=1.
 *   LIVE_MODEL_SMOKE=1 node --env-file=../../.env node_modules/vitest/vitest.mjs run test/live-smoke.test.ts
 * Uses synthetic input only and prints model id, parse result and latency; never the key, prompt or output text.
 */
const live = process.env.LIVE_MODEL_SMOKE === "1";
const models = (process.env.LIVE_SMOKE_MODELS ?? "").split(",").map((s) => s.trim()).filter(Boolean);

describe.skipIf(!live)("live model smoke", () => {
  // Collection must not fail when the key is absent, so the config is only read when the suite is enabled.
  const cfg = live ? loadConfig({ ...process.env, NODE_ENV: "development", MODEL_PROVIDER: "openai_compatible", AUTH_MODE: "dev", AUTH_DEV_ENABLED: "true", KEY_PROVIDER: "dev" }) : undefined;
  const m = cfg?.model.provider === "openai_compatible" ? cfg.model : undefined;
  for (const id of models.length > 0 ? models : (m?.chain ?? [])) {
    it(`daily-insight card from ${id}`, { timeout: 180_000 }, async () => {
      const plan = composeDailyInsight(baseInput());
      if (cfg === undefined || m === undefined) throw new Error("not configured");
      const gw = new OpenAiCompatibleModel({ baseUrl: m.baseUrl, apiKey: m.apiKey, model: id });
      // The same call path as GET /v1/insights/today: one call plus one repair, with the default card budget.
      const budget = { maxInputTokens: 6000, maxOutputTokens: cfg.insight.maxOutputTokens, timeoutMs: cfg.agent.timeoutMs, maxSteps: 2 };
      const started = Date.now();
      const res = await expressTodayCard(plan, { gateway: gw, budget, attribution: { feature: "daily_insight", userScope: "smoke", requestId: "smoke" } });
      const attempts = res.attempts.map((a) => `${a.outcome}${a.codes.length ? `[${a.codes.join(",")}]` : ""}`).join(" > ");
      console.log(`SMOKE model=${id} json_schema=${gw.usesJsonObjectFallback ? "rejected(json_object used)" : "accepted"} latencyMs=${Date.now() - started} card=${res.card ? "valid" : "none"} attempts=${attempts} tokens=${res.usage.inputTokens}/${res.usage.outputTokens}`);
    });
  }
});
