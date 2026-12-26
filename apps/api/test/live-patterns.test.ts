import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { createModelGateway } from "../src/model/create-gateway.js";
import { call, consentBody, uid } from "./helpers.js";
import { startInsightHarness } from "./insight-helpers.js";

/**
 * Opt-in live check of pattern inference through the real API stack (in-process, in-memory database) with the configured
 * model. Skipped unless LIVE_PATTERNS=1. Costs a few cents. Synthetic notes only.
 *   LIVE_PATTERNS=1 node --env-file=../../.env node_modules/vitest/vitest.mjs run test/live-patterns.test.ts
 * Prints per user: state, number of patterns, latency, validator codes (never the key or any prompt).
 */
const live = process.env.LIVE_PATTERNS === "1";

const SETS: Record<string, { themed: boolean; notes: string[] }> = {
  polishing: { themed: true, notes: [
    "Finished the first draft of the Q4 proposal in a day.", "Held the slides back to tidy them up before sharing.", "Rewrote the intro twice. Still not sent.",
    "Told Sam I would share it once it is right.", "Went for a run before work and felt clear.", "Waiting until the deck feels finished before I show anyone.",
    "Booked the dentist for Thursday.", "Another pass on the proposal, moving the charts around, still not ready to send." ] },
  overcommit: { themed: true, notes: [
    "Said yes to running the offsite even though my calendar is already full.", "Stayed late to cover Dana's report and skipped dinner.",
    "Agreed to mentor two new starters on top of my own project.", "Cooked a big batch of food for the week.",
    "Told my manager I could take the extra client, then lay awake worrying about the hours.", "Could not say no to the weekend task, again.",
    "Walked the dog in the park.", "Added another committee to my list because nobody else volunteered." ] },
  avoiding: { themed: true, notes: [
    "Put off talking to my manager about the deadline.", "Drafted the message to Priya and did not send it.", "Changed the subject when rent came up with my flatmate.",
    "Had a quiet coffee with Jo.", "Left the feedback email in drafts for a third day.", "Told myself I will raise the budget issue after the weekend.",
    "Tidied the garage.", "Skipped the team call where the tough topic was on the agenda." ] },
  scattered: { themed: false, notes: [
    "Bought tomatoes and basil at the market.", "The train was late so I read half a chapter.", "Fixed the squeaky door hinge.", "Called my aunt about her birthday.",
    "Watched the football with the neighbours.", "Renewed my library card.", "Tried a new route to work along the river.", "Planted herbs on the balcony." ] },
  tooLittle: { themed: false, notes: ["Went for a walk.", "Made soup."] },
};

describe.skipIf(!live)("live pattern inference", () => {
  it("runs the real stack on synthetic data", { timeout: 600_000 }, async () => {
    const cfg = loadConfig({ ...process.env, NODE_ENV: "development", MODEL_PROVIDER: "openai_compatible", AUTH_MODE: "dev", AUTH_DEV_ENABLED: "true", KEY_PROVIDER: "dev" });
    const gateway = createModelGateway(cfg);
    const h = await startInsightHarness({}, { ...(gateway ? { modelGateway: gateway } : {}) });
    const rows: string[] = [];
    let valid = 0; let themedRuns = 0;
    for (const [name, set] of Object.entries(SETS)) {
      const u = uid();
      await call(h, u, "POST", "/v1/consents", consentBody("pattern_inference"));
      for (const [i, note] of set.notes.entries()) {
        const r = await call(h, u, "POST", "/v1/check-ins", { note });
        const at = new Date(h.clock.now.getTime() - (set.notes.length - i) * 86_400_000);
        await h.db.withSystem((q) => q.query("UPDATE check_ins SET created_at=$2 WHERE id=$1", [r.body.id, at]));
      }
      const t0 = Date.now();
      const first = await call(h, u, "GET", "/v1/patterns");
      await h.app.patterns.idle();
      const ms = Date.now() - t0;
      const done = await call(h, u, "GET", "/v1/patterns");
      const run = await h.db.withSystem((q) => q.query<{ status: string; produced: number }>("SELECT status, produced FROM pattern_runs ORDER BY started_at DESC LIMIT 1"));
      const titles = (done.body.items as { title: string; evidence_count: number }[]).map((p) => `"${p.title}" (${p.evidence_count} records)`).join("; ");
      rows.push(`LIVE ${name}: first=${first.body.state} final=${done.body.state} patterns=${done.body.items.length} run=${run[0]?.status ?? "none"} latencyMs=${ms} ${titles}`);
      if (set.themed) { themedRuns += 1; if (done.body.items.length > 0) valid += 1; }
      await h.db.withSystem((q) => q.query("DELETE FROM pattern_runs"));
    }
    console.log(rows.join("\n"));
    console.log(`LIVE themed users with a valid pattern: ${valid}/${themedRuns}`);
    await h.close();
    expect(rows.length).toBe(Object.keys(SETS).length);
  });
});
