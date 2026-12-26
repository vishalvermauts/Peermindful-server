import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { call, consentBody, startHarness, timingBody, TRADITION_TERMS, userIdOf, userWithTiming, type Harness } from "./helpers.js";

let h: Harness;
beforeAll(async () => { h = await startHarness(); });
afterAll(async () => { await h.close(); });

const uid = () => `x${randomUUID().slice(0, 12)}`;
const decode = (url: string) => JSON.parse(decodeURIComponent(url.slice(url.indexOf(",") + 1)));

async function seed(who: string, mark: string) {
  await call(h, who, "GET", "/v1/me");
  await call(h, who, "PATCH", "/v1/me", { version: 1, display_name: `Name ${mark}`, country: "AU" });
  await userWithTiming(h, who, timingBody({ birth_place: { text: `Town ${mark}`, latitude: -42.88, longitude: 147.33, timezone: "Australia/Hobart" } }));
  await call(h, who, "POST", "/v1/check-ins", { mood_label: "calm", note: `check ${mark}` });
  await call(h, who, "POST", "/v1/memory", { type: "preference", content: `memory ${mark}` });
  await call(h, who, "POST", "/v1/goals", { id: randomUUID(), title: `goal ${mark}` });
  const conv = (await call(h, who, "POST", "/v1/conversations", { title: `talk ${mark}` })).body;
  await call(h, who, "POST", `/v1/conversations/${conv.id}/messages`, { content: `message ${mark}` });
  const person = await call(h, who, "POST", "/v1/people", { display_name: `Friend ${mark}`, relationship: "friend", birth_date: "1988-02-03", birth_time: null, birth_place: null });
  expect(person.status).toBe(201);
}

async function exportFor(who: string) {
  const made = await call(h, who, "POST", "/v1/account/export");
  expect(made.status).toBe(202);
  expect(made.body).toMatchObject({ status: "ready", format: "json", download_url: null });
  const got = await call(h, who, "GET", `/v1/account/export/${made.body.id}`);
  expect(got.status).toBe(200);
  return { id: made.body.id as string, url: got.body.download_url as string, data: decode(got.body.download_url) };
}

describe("account export", () => {
  it("returns the caller's own data in the documented shape, and no one else's", async () => {
    const a = uid();
    const b = uid();
    await seed(a, "ALPHA");
    await seed(b, "BRAVO");
    const { data } = await exportFor(a);
    const text = JSON.stringify(data);
    expect(text).not.toContain("BRAVO");
    expect(Object.keys(data).sort()).toEqual(["account", "app_activity", "check_ins", "consents", "contact_messages", "content_reports", "conversations", "exported_at", "fit_answers", "format_version", "goals", "memories", "nature_chapters", "notification_devices", "pattern_feedback", "patterns", "people", "portrait_answers", "profile", "reading_feedback", "readings", "time_machine_answers", "time_machine_readings", "timing_profile", "weekly_review_answers", "weekly_reviews"]);
    expect(data.profile).toMatchObject({ display_name: "Name ALPHA", country: "AU" });
    expect(data.consents).toContainEqual(expect.objectContaining({ type: "personal_timing", granted: true }));
    expect(data.timing_profile).toMatchObject({ birth_date: "1990-05-17", birth_time: "08:30", time_precision: "exact", birth_place: { text: "Town ALPHA" } });
    expect(data.people).toEqual([expect.objectContaining({ name: "Friend ALPHA", relationship: "friend", birth_date: "1988-02-03" })]);
    expect(data.check_ins[0]).toMatchObject({ mood: "calm", note: "check ALPHA" });
    expect(data.memories[0]).toMatchObject({ content: "memory ALPHA" });
    expect(data.goals[0]).toMatchObject({ title: "goal ALPHA", steps: [] });
    expect(data.conversations[0]).toMatchObject({ title: "talk ALPHA", messages: [expect.objectContaining({ role: "user", content: "message ALPHA" })] });
    expect(text).not.toMatch(TRADITION_TERMS);
    expect(text).not.toMatch(/theme_ids|calculation|ruleset|profile_id|inputs_sealed|auth_subject/);
  });

  it("includes the answer about a birth time that happened twice, for the member and a person", async () => {
    const who = uid();
    const place = { text: "New York, New York, United States", latitude: 40.7128, longitude: -74.006, timezone: "America/New_York" };
    await userWithTiming(h, who, timingBody({ birth_date: "1990-10-28", birth_time: "01:30", time_fold: "later", birth_place: place }));
    const person = await call(h, who, "POST", "/v1/people", { display_name: "Sam", relationship: "friend", birth_date: "1998-10-25", birth_time: "01:30", time_fold: "earlier", birth_place: place });
    expect(person.status).toBe(201);
    const { data } = await exportFor(who);
    expect(data.timing_profile).toMatchObject({ birth_time: "01:30", time_fold: "later" });
    expect(data.people).toEqual([expect.objectContaining({ name: "Sam", time_fold: "earlier" })]);
  });

  it("stores no copy of the document and records audit events", async () => {
    const who = uid();
    await seed(who, "CHARLIE");
    const { id } = await exportFor(who);
    const user = await userIdOf(h, who);
    const cached = await h.db.withSystem((q) => q.query<{ response_body: unknown }>("SELECT response_body FROM idempotency_keys WHERE user_id=$1 AND status_code=202", [user]));
    expect(JSON.stringify(cached)).not.toContain("data:");
    const audit = await h.db.withSystem((q) => q.query<{ action: string }>("SELECT action FROM audit_events WHERE user_id=$1 AND object_id=$2 ORDER BY id", [user, id]));
    expect(audit.map((r) => r.action)).toEqual(["account.export_requested", "account.export_downloaded"]);
    expect(h.logs.join("")).not.toContain("CHARLIE");
  });

  it("needs a signed-in caller, and one account cannot read another's export", async () => {
    const a = uid();
    const b = uid();
    await call(h, a, "POST", "/v1/consents", consentBody("analytics"));
    const { id } = await exportFor(a);
    expect((await call(h, a, "POST", "/v1/account/export", undefined, { token: null })).status).toBe(401);
    expect((await call(h, a, "GET", `/v1/account/export/${id}`, undefined, { token: null })).status).toBe(401);
    expect((await call(h, b, "GET", `/v1/account/export/${id}`)).status).toBe(404);
  });

  it("answers expired with no download once the job has aged out", async () => {
    const who = uid();
    const { id } = await exportFor(who);
    await h.db.withSystem((q) => q.query("UPDATE export_jobs SET expires_at = now() - interval '1 minute' WHERE id=$1", [id]));
    const got = await call(h, who, "GET", `/v1/account/export/${id}`);
    expect(got.body).toMatchObject({ status: "expired", download_url: null });
  });

  it("is gone for a deleted account", async () => {
    const who = uid();
    await seed(who, "DELTA");
    const { id } = await exportFor(who);
    expect((await call(h, who, "POST", "/v1/account/deletion", { confirm: "DELETE_MY_ACCOUNT" })).status).toBe(201);
    for (const r of [await call(h, who, "POST", "/v1/account/export"), await call(h, who, "GET", `/v1/account/export/${id}`)]) {
      expect(r.status).toBeGreaterThanOrEqual(400);
      expect(r.body.error.code).toBe("account_deleted");
    }
    expect(await h.db.withSystem((q) => q.query("SELECT 1 FROM export_jobs WHERE id=$1", [id]))).toHaveLength(0);
  });
});
