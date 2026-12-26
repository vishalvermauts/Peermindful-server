import { afterAll, describe, expect, it } from "vitest";
import { AstroTimingEngine, loadConfig } from "../src/index.js";
import { call, consentBody, makeWorker, uid, userIdOf, type Harness } from "./helpers.js";
import { internalUserWithTiming, seedTimingContext, startInsightHarness } from "./insight-helpers.js";

const ENGINE = new AstroTimingEngine();
await ENGINE.ready();
const open: Harness[] = [];
afterAll(async () => { for (const h of open) await h.close(); });
async function start() {
  const h = await startInsightHarness({});
  open.push(h);
  return h;
}

const rows = (h: Harness, sql: string, params: unknown[]) => h.db.withSystem((q) => q.query<Record<string, unknown>>(sql, params));

/** A pattern written from `ids`, as the background run would store it. */
async function patternFrom(h: Harness, userId: string, title: string, ids: string[]): Promise<void> {
  await rows(h, `INSERT INTO pattern_hypotheses (id, user_id, title, summary, status, confidence, evidence_ids, first_observed_at, last_observed_at)
    VALUES (gen_random_uuid(),$1,$2,'A summary of what was written','confirmed',0.6,$3::uuid[],now(),now())`, [userId, title, ids]);
}
/** Today's page, made to cite `id` as something the member said. */
async function pageCiting(h: Harness, who: string, id: string): Promise<string> {
  const insight = (await call(h, who, "GET", "/v1/insights/today")).body.insight;
  await rows(h, "UPDATE insights SET evidence_ids=ARRAY[$2]::uuid[], evidence_refs=$3::jsonb WHERE id=$1",
    [insight.id, id, JSON.stringify([{ class: "user_stated", source_id: id }])]);
  return insight.id as string;
}
async function member(h: Harness): Promise<{ u: string; userId: string }> {
  const u = uid();
  await internalUserWithTiming(h, u);
  await seedTimingContext(h, u);
  return { u, userId: await userIdOf(h, u) };
}

describe("deleting one check-in (KI-115)", () => {
  it("removes it and everything written from it, records the deletion, and only for its owner", async () => {
    const h = await start();
    const { u, userId } = await member(h);
    const gone = (await call(h, u, "POST", "/v1/check-ins", { note: "Held the slides back again" })).body.id as string;
    const kept = (await call(h, u, "POST", "/v1/check-ins", { note: "Walked after lunch" })).body.id as string;
    await patternFrom(h, userId, "Cites the deleted one", [gone, kept]);
    await patternFrom(h, userId, "Cites only the kept one", [kept]);
    const page = await pageCiting(h, u, gone);

    const other = uid();
    expect((await call(h, other, "DELETE", `/v1/check-ins/${gone}`)).status).toBe(404);
    expect((await call(h, u, "DELETE", `/v1/check-ins/${gone}`)).status).toBe(204);

    expect((await rows(h, "SELECT title FROM pattern_hypotheses WHERE user_id=$1", [userId])).map((r) => r["title"])).toEqual(["Cites only the kept one"]);
    expect((await call(h, u, "GET", `/v1/insights/${page}`)).status).toBe(404);
    const next = (await call(h, u, "GET", "/v1/insights/today")).body.insight;
    expect(next.id).not.toBe(page);
    expect(next.evidence_ids).not.toContain(gone);
    expect(await rows(h, "SELECT 1 FROM audit_events WHERE user_id=$1 AND action='check_in.deleted' AND object_id=$2", [userId, gone])).toHaveLength(1);
  });
});

describe("deleting one conversation (KI-115)", () => {
  it("removes its messages and what cited them; a page citing a live message stays", async () => {
    const h = await start();
    const { u, userId } = await member(h);
    const conversation = (await call(h, u, "POST", "/v1/conversations", { title: "Slides" })).body.id as string;
    const message = (await call(h, u, "POST", `/v1/conversations/${conversation}/messages`, { content: "I keep holding the slides back" })).body.message.id as string;
    await patternFrom(h, userId, "From a message", [message]);
    const page = await pageCiting(h, u, message);
    expect((await call(h, u, "GET", `/v1/insights/${page}`)).status).toBe(200);

    expect((await call(h, uid(), "DELETE", `/v1/conversations/${conversation}`)).status).toBe(404);
    expect((await call(h, u, "DELETE", `/v1/conversations/${conversation}`)).status).toBe(200);

    expect(await rows(h, "SELECT 1 FROM messages WHERE user_id=$1", [userId])).toHaveLength(0);
    expect(await rows(h, "SELECT 1 FROM pattern_hypotheses WHERE user_id=$1", [userId])).toHaveLength(0);
    expect((await call(h, u, "GET", `/v1/insights/${page}`)).status).toBe(404);
    expect(await rows(h, "SELECT 1 FROM audit_events WHERE user_id=$1 AND action='conversation.deleted'", [userId])).toHaveLength(1);
  });
});

describe("clean-up worker (KI-114)", () => {
  const production = { NODE_ENV: "production", AUTH_MODE: "firebase", AUTH_FIREBASE_PROJECT_ID: "peermindful-app", LOG_PSEUDONYM_SALT: "a-long-random-salt", DATABASE_DIR: "/data", KEY_PROVIDER: "aws_kms", AWS_KMS_KEY_ID: "arn:aws:kms:ap-southeast-2:111111111111:key/test", PGLITE_PRODUCTION_ACKNOWLEDGED: "true" };

  it("is on by default in production and can be switched off", () => {
    expect(loadConfig(production).calcWorker.enabled).toBe(true);
    expect(loadConfig({ ...production, CALC_WORKER_ENABLED: "false" }).calcWorker.enabled).toBe(false);
  });

  it("removes a check-in past its 90 days on an ordinary round", async () => {
    const h = await start();
    const u = uid();
    await call(h, u, "POST", "/v1/consents", consentBody("memory_personalisation"));
    const c = (await call(h, u, "POST", "/v1/check-ins", { mood_label: "fine" })).body;
    const kept = (await call(h, u, "POST", "/v1/check-ins", { mood_label: "calm" })).body;
    expect((Date.parse(c.retention_until) - Date.parse(c.created_at)) / 86_400_000).toBeCloseTo(90, 1);
    await rows(h, "UPDATE check_ins SET retention_until = now() - interval '1 minute' WHERE id=$1", [c.id]);
    await makeWorker(h, ENGINE).tick();
    expect((await rows(h, "SELECT id FROM check_ins WHERE user_id=$1", [await userIdOf(h, u)])).map((r) => r["id"])).toEqual([kept.id]);
  });
});
