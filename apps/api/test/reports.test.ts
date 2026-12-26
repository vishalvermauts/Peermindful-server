import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DevKeyProvider, EnvelopeCrypto } from "../src/index.js";
import { readReports, REPORTS_PER_MINUTE } from "../src/domain/reports.js";
import { appendMessage } from "../src/domain/conversations.js";
import { call, KEK, startHarness, userIdOf, type Harness } from "./helpers.js";

let h: Harness;
beforeAll(async () => { h = await startHarness(); });
afterAll(async () => { await h.close(); });

const crypto = new EnvelopeCrypto(new DevKeyProvider(KEK, "test"));
const rows = <T>(sql: string, params: unknown[] = []) => h.db.withSystem((q) => q.query<T>(sql, params));
const page = (over: object = {}) => ({ content_type: "daily_page", content_id: randomUUID(), reason: "wrong_or_misleading", ...over });

/** A conversation with one question and one reply, as the agent stores them. */
async function withReply(who: string) {
  const conversation = (await call(h, who, "POST", "/v1/conversations", { title: "Synthetic" })).body.id as string;
  const userId = await userIdOf(h, who);
  const reply = await h.db.withUser(userId, (tx) => appendMessage(tx, crypto, conversation, "assistant", { content: "SYNTHETIC-REPLY" }), { write: true });
  return { conversation, replyId: reply.id };
}

describe("reporting AI-written text", () => {
  it("stores type, id, reason and a sealed note, audits it and logs no words", async () => {
    const id = randomUUID();
    const res = await call(h, "rep-a", "POST", "/v1/reports", page({ content_id: id, note: "SECRET-NOTE about this page" }));
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ hidden: false });
    const stored = await rows<{ content_type: string; content_id: string; reason: string; note_sealed: unknown }>("SELECT content_type, content_id, reason, note_sealed FROM content_reports WHERE id=$1", [res.body.id]);
    expect(stored[0]).toMatchObject({ content_type: "daily_page", content_id: id, reason: "wrong_or_misleading" });
    expect(JSON.stringify(stored[0]!.note_sealed)).not.toContain("SECRET-NOTE");
    expect(await rows("SELECT 1 FROM audit_events WHERE action='content.reported' AND object_id=$1", [res.body.id])).toHaveLength(1);
    expect(h.logs.join("")).not.toContain("SECRET-NOTE");
    const cached = await rows("SELECT response_body FROM idempotency_keys WHERE user_id=$1", [await userIdOf(h, "rep-a")]);
    expect(JSON.stringify(cached)).not.toContain("SECRET-NOTE");
  });

  it("does not store a repeated submission twice", async () => {
    const body = page();
    const key = randomUUID();
    const first = await call(h, "rep-b", "POST", "/v1/reports", body, { key });
    const again = await call(h, "rep-b", "POST", "/v1/reports", body, { key });
    expect(again.body.id).toBe(first.body.id);
    expect(await rows("SELECT 1 FROM content_reports WHERE content_id=$1", [body.content_id])).toHaveLength(1);
  });

  it("refuses words in the id, unknown reasons and extra fields", async () => {
    for (const bad of [page({ content_id: "some words here" }), page({ reason: "rude" }), page({ extra: 1 }), page({ note: "x".repeat(1001) })]) {
      expect((await call(h, "rep-c", "POST", "/v1/reports", bad)).status).toBe(400);
    }
  });

  it("hides a reported Companion reply only when asked, and keeps it in the export", async () => {
    const { conversation, replyId } = await withReply("rep-d");
    const report = (hide: boolean) => call(h, "rep-d", "POST", "/v1/reports", { content_type: "companion_reply", content_id: replyId, reason: "offensive_or_harmful", hide });
    const list = async () => (await call(h, "rep-d", "GET", `/v1/conversations/${conversation}/messages`)).body.items as { id: string }[];
    expect((await report(false)).body.hidden).toBe(false);
    expect((await list()).map((m) => m.id)).toContain(replyId);
    expect((await report(true)).body.hidden).toBe(true);
    expect((await list()).map((m) => m.id)).not.toContain(replyId);

    const job = (await call(h, "rep-d", "POST", "/v1/account/export")).body;
    const url = (await call(h, "rep-d", "GET", `/v1/account/export/${job.id}`)).body.download_url as string;
    const doc = JSON.parse(decodeURIComponent(url.slice(url.indexOf(",") + 1)));
    expect(doc.content_reports).toHaveLength(2);
    expect(doc.content_reports[1]).toMatchObject({ content_type: "companion_reply", content_id: replyId, hidden: true });
    expect(JSON.stringify(doc.conversations)).toContain("SYNTHETIC-REPLY");

    const read = (await readReports(h.db, crypto)).filter((r) => r.content_id === replyId);
    expect(read[0]).toMatchObject({ reply: "SYNTHETIC-REPLY", reason: "offensive_or_harmful" });
  });

  it("cannot report or hide another member's reply", async () => {
    const { conversation, replyId } = await withReply("rep-e");
    const res = await call(h, "rep-f", "POST", "/v1/reports", { content_type: "companion_reply", content_id: replyId, reason: "other", hide: true });
    expect(res.status).toBe(404);
    expect((await call(h, "rep-e", "GET", `/v1/conversations/${conversation}/messages`)).body.items).toHaveLength(1);
  });

  it("limits how fast one member can report", async () => {
    let last = 0;
    for (let i = 0; i <= REPORTS_PER_MINUTE; i++) last = (await call(h, "rep-g", "POST", "/v1/reports", page())).status;
    expect(last).toBe(429);
  });

  it("removes reports when the account is deleted", async () => {
    await call(h, "rep-h", "POST", "/v1/reports", page({ note: "to be removed" }));
    const userId = await userIdOf(h, "rep-h");
    expect(await rows("SELECT 1 FROM content_reports WHERE user_id=$1", [userId])).toHaveLength(1);
    expect((await call(h, "rep-h", "POST", "/v1/account/deletion", { confirm: "DELETE_MY_ACCOUNT" })).status).toBe(201);
    expect(await rows("SELECT 1 FROM content_reports WHERE user_id=$1", [userId])).toHaveLength(0);
  });
});

describe("crisis lines for an app that is too old", () => {
  it("are still served while everything else answers 426", async () => {
    const old = { headers: { "x-client-platform": "android", "x-client-version": "0.0.1" } };
    expect((await call(h, "rep-i", "GET", "/v1/safety/crisis-resources?country=AU", undefined, old)).status).toBe(200);
    expect((await call(h, "rep-i", "GET", "/v1/me", undefined, old)).status).toBe(426);
  });
});
