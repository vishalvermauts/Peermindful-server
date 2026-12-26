import { CARD_EXAMPLE } from "@peermindful/intelligence";
import { randomUUID } from "node:crypto";
import { Writable } from "node:stream";
import type { CrisisResourceProvider, ModelGateway } from "@peermindful/intelligence";
import { buildApp, migrate, PgliteDatabase, type UsageGovernor } from "../src/index.js";
import { call, KEK, testConfig, userIdOf, userWithTiming, makeInternal, type Harness } from "./helpers.js";

export const NOW = new Date("2026-12-18T02:00:00.000Z"); // a Friday, user-local date 2026-12-18 in UTC
export const TODAY = "2026-12-18";

export interface AppExtras { pushSender?: import("../src/push/sender.js").PushSender; modelGateway?: ModelGateway | undefined; crisisResources?: CrisisResourceProvider; usageGovernor?: UsageGovernor; now?: () => Date; synthesizer?: import("../src/speech/synthesizer.js").Synthesizer }

/** Harness with a fixed clock and optional agent fakes. */
export async function startInsightHarness(over: Record<string, string> = {}, extras: AppExtras = {}): Promise<Harness & { clock: { now: Date } }> {
  const db = await PgliteDatabase.open();
  await migrate(db);
  const logs: string[] = [];
  const logStream = new Writable({ write(chunk, _enc, cb) { logs.push(String(chunk)); cb(); } });
  const clock = { now: NOW };
  const { modelGateway, ...rest } = extras;
  const app = await buildApp({ config: testConfig(over), db, logStream, now: () => clock.now, ...rest, ...(modelGateway ? { modelGateway } : {}) });
  await app.ready();
  return { app, db, logs, clock, close: async () => { await app.close(); await db.close(); } };
}

export async function setPriorities(h: Harness, who: string, priorities: string[], timezone?: string): Promise<void> {
  const me = await call(h, who, "GET", "/v1/me");
  const r = await call(h, who, "PATCH", "/v1/me", { version: me.body.version, priorities, ...(timezone ? { timezone } : {}) });
  if (r.status !== 200) throw new Error(`profile update failed ${r.status} ${r.raw}`);
}
export async function addGoal(h: Harness, who: string, title: string): Promise<string> {
  const r = await call(h, who, "POST", "/v1/goals", { title });
  if (r.status !== 201) throw new Error(`goal failed ${r.status} ${r.raw}`);
  return r.body.id as string;
}

/** The plain catalogue entries the worker would have written (expression-safe: no tradition vocabulary). */
export const CAREER_PREP = {
  id: "career.preparation_window", strength: 0.8, lifeArea: "career", guidanceKind: "prepare", allowedGuidanceKinds: ["prepare", "review"],
  description: "A good day to get ready for something that matters at work: organise your materials, plan the next steps or rehearse.",
  bannedUses: ["health", "medication", "pregnancy", "death", "legal", "investment", "relationship_outcome", "employment_outcome"],
};

/**
 * A synthetic timing context, as the worker would leave it: succeeded run for the current birth profile plus one
 * context row for the user-local `date`. Needs consent and a birth profile (created through the real routes).
 */
export async function seedTimingContext(h: Harness, who: string, themes: object[] = [CAREER_PREP], date = TODAY, profile = "western_tropical_v0"): Promise<{ runId: string; contextId: string }> {
  const userId = await userIdOf(h, who);
  return h.db.withSystem(async (q) => {
    const b = (await q.query<{ version: number }>("SELECT version FROM vault.birth_profiles WHERE user_id=$1", [userId]))[0];
    if (!b) throw new Error("no birth profile");
    let run = (await q.query<{ id: string }>("SELECT id FROM vault.calculation_runs WHERE user_id=$1 AND profile_id=$2 ORDER BY created_at DESC LIMIT 1", [userId, profile]))[0];
    if (!run) {
      run = (await q.query<{ id: string }>(
        `INSERT INTO vault.calculation_runs (user_id, birth_profile_version, profile_id, ruleset_version, settings_hash, idempotency_key, status)
         VALUES ($1,$2,$3,'ruleset-test-1','hash-test',$4,'succeeded') RETURNING id`, [userId, b.version, profile, randomUUID()]))[0]!;
    }
    await q.query("UPDATE vault.calculation_runs SET status='succeeded', ruleset_version='ruleset-test-1' WHERE id=$1", [run.id]);
    const tz = (await q.query<{ timezone: string }>("SELECT timezone FROM user_profiles WHERE user_id=$1", [userId]))[0]!.timezone;
    const ctx = (await q.query<{ id: string }>(
      `INSERT INTO vault.timing_contexts (user_id, run_id, window_start, window_end, tz_id, themes, expires_at, profile_id, local_date, provenance)
       VALUES ($1,$2,$3::timestamptz,$4::timestamptz,$5,$6::jsonb, now() + interval '30 days',$7,$8::date,$9::jsonb) RETURNING id`,
      [userId, run.id, `${date}T00:00:00Z`, `${date}T23:59:59Z`, tz, JSON.stringify(themes), profile, date, JSON.stringify({ ruleset_version: "ruleset-test-1" })],
    ))[0]!;
    return { runId: run.id, contextId: ctx.id };
  });
}

/** An internal tester with timing consent, a birth profile, a Career priority and a goal. */
export async function internalUserWithTiming(h: Harness, who: string, goal = "Update my CV and send two applications"): Promise<{ goalId: string }> {
  await makeInternal(h, who);
  await userWithTiming(h, who);
  await setPriorities(h, who, ["career"]);
  const goalId = await addGoal(h, who, goal);
  return { goalId };
}

/**
 * A sound page for fake models. The prompt's own example is refused as a copy, so a word is added every few words.
 */
const reword = (text: string): string => text.split(" ").map((word, i, all) => (i % 5 === 3 && i < all.length - 1 ? `${word} really` : word)).join(" ");
export const UNCOPIED_CARD = {
  ...CARD_EXAMPLE, headline: reword(CARD_EXAMPLE.headline), teaser: reword(CARD_EXAMPLE.teaser), story: CARD_EXAMPLE.story.map(reword),
  try: [...CARD_EXAMPLE.try], skip: [...CARD_EXAMPLE.skip],
  area_lines: Object.fromEntries(Object.entries(CARD_EXAMPLE.area_lines).map(([area, line]) => [area, reword(line)])),
};
