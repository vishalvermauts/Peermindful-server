import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DevKeyProvider, EnvelopeCrypto } from "../src/index.js";
import { call, KEK, startHarness, uid, userIdOf, type Harness } from "./helpers.js";

let h: Harness;
beforeAll(async () => {
  h = await startHarness();
});
afterAll(async () => {
  await h.close();
});

const sys = <T>(sql: string, params: unknown[] = []) => h.db.withSystem((q) => q.query<T>(sql, params));
const mem = (content: string, over: object = {}) => ({ type: "episodic", content, ...over });
const syncMutation = (kind: string, rest: object) => ({ mutation_id: randomUUID(), kind, ...rest });

/* ============================================================ memory */

describe("/v1/memory", () => {
  it("proposes, reads, edits with versions, and lists with filters", async () => {
    const u = uid();
    const a = await call(h, u, "POST", "/v1/memory", mem("Prefers short audio sessions", { type: "preference" }));
    expect(a.status).toBe(201);
    expect(a.body).toMatchObject({ type: "preference", status: "active", sensitivity: "ordinary_personal_reflection", version: 1, source_ids: [] });
    const got = await call(h, u, "GET", `/v1/memory/${a.body.id}`);
    expect(got.body).toEqual(a.body);

    const edit = await call(h, u, "PATCH", `/v1/memory/${a.body.id}`, { version: 1, content: "Prefers short audio, in the evening" });
    expect(edit.body).toMatchObject({ version: 2, content: "Prefers short audio, in the evening", status: "active" });
    const stale = await call(h, u, "PATCH", `/v1/memory/${a.body.id}`, { version: 1, content: "x" });
    expect(stale.status).toBe(409);
    expect(stale.body.error.details.server).toMatchObject({ version: 2 });
    expect((await call(h, u, "PATCH", `/v1/memory/${a.body.id}`, { version: 2 })).status).toBe(400); // nothing to change
    expect((await call(h, u, "PATCH", `/v1/memory/${a.body.id}`, { version: 2, user_id: randomUUID(), content: "x" })).status).toBe(400);

    await call(h, u, "POST", "/v1/memory", mem("Started a new job", { type: "episodic" }));
    const byType = await call(h, u, "GET", "/v1/memory?type=preference");
    expect(byType.body.items.map((i: { id: string }) => i.id)).toEqual([a.body.id]);
    expect((await call(h, u, "GET", "/v1/memory?type=nonsense")).status).toBe(400);
  });

  it("paginates newest first with a stable cursor", async () => {
    const u = uid();
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push((await call(h, u, "POST", "/v1/memory", mem(`Memory number ${i}`))).body.id);
    const p1 = await call(h, u, "GET", "/v1/memory?limit=2");
    expect(p1.body.items.map((i: { id: string }) => i.id)).toEqual([ids[4], ids[3]]);
    expect(p1.body.next_cursor).toEqual(expect.any(String));
    const p2 = await call(h, u, "GET", `/v1/memory?limit=2&cursor=${p1.body.next_cursor}`);
    expect(p2.body.items.map((i: { id: string }) => i.id)).toEqual([ids[2], ids[1]]);
    const p3 = await call(h, u, "GET", `/v1/memory?limit=2&cursor=${p2.body.next_cursor}`);
    expect(p3.body.items.map((i: { id: string }) => i.id)).toEqual([ids[0]]);
    expect(p3.body.next_cursor).toBeNull();
    expect((await call(h, u, "GET", "/v1/memory?cursor=not-a-cursor")).status).toBe(400);
  });

  it("sensitive-category guard: sensitive content waits for confirmation, restricted content is refused, the client cannot under-declare", async () => {
    const u = uid();
    // Declared ordinary, but the content is health information: raised to sensitive and held.
    const s = await call(h, u, "POST", "/v1/memory", mem("I was diagnosed with ADHD last year"));
    expect(s.body).toMatchObject({ status: "pending_approval", sensitivity: "sensitive_personal" });
    // Declared sensitive, content ordinary: still held (the declaration is honoured).
    const d = await call(h, u, "POST", "/v1/memory", mem("Likes tea", { sensitivity: "sensitive_personal" }));
    expect(d.body.status).toBe("pending_approval");
    // Safety-event content is never an ordinary memory.
    const r = await call(h, u, "POST", "/v1/memory", mem("I have been thinking about suicide"));
    expect(r.status).toBe(400);
    expect(await sys("SELECT 1 FROM memory_items WHERE content LIKE '%suicide%'")).toHaveLength(0);
    expect((await call(h, u, "POST", "/v1/memory", mem("Plain text", { sensitivity: "restricted" }))).status).toBe(400);
  });

  it("confirm, reject and edit interact with the guard; reject removes embeddings", async () => {
    const u = uid();
    const id = await userIdOf(h, u).catch(async () => {
      await call(h, u, "GET", "/v1/me");
      return userIdOf(h, u);
    });
    const m = (await call(h, u, "POST", "/v1/memory", mem("My therapist suggested journaling"))).body;
    expect(m.status).toBe("pending_approval");
    const embed = `[${new Array(1536).fill(0.1).join(",")}]`;
    await sys("INSERT INTO memory_embeddings (user_id, memory_id, embedding, model_version) VALUES ($1,$2,$3::vector,'t')", [id, m.id, embed]);

    const wrong = await call(h, u, "POST", `/v1/memory/${m.id}/confirm`, { version: 99 });
    expect(wrong.status).toBe(409);
    const confirmed = await call(h, u, "POST", `/v1/memory/${m.id}/confirm`, { version: 1 });
    expect(confirmed.body).toMatchObject({ status: "active", version: 2 });
    expect((await call(h, u, "POST", `/v1/memory/${m.id}/confirm`, { version: 2 })).body.version).toBe(2); // idempotent
    expect(await sys("SELECT 1 FROM memory_embeddings WHERE memory_id=$1", [m.id])).toHaveLength(1);

    // Editing the text drops the stale embedding.
    const edited = await call(h, u, "PATCH", `/v1/memory/${m.id}`, { version: 2, content: "My therapist suggested evening journaling" });
    expect(edited.body.status).toBe("active"); // sensitivity unchanged, so the earlier confirmation stands
    expect(await sys("SELECT 1 FROM memory_embeddings WHERE memory_id=$1", [m.id])).toHaveLength(0);

    // Raising sensitivity on an ordinary memory sends it back for confirmation.
    const plain = (await call(h, u, "POST", "/v1/memory", mem("Went for a run"))).body;
    const raised = await call(h, u, "PATCH", `/v1/memory/${plain.id}`, { version: 1, sensitivity: "sensitive_personal" });
    expect(raised.body).toMatchObject({ status: "pending_approval", version: 2 });
    const rejected = await call(h, u, "POST", `/v1/memory/${plain.id}/reject`, { version: 2 });
    expect(rejected.body.status).toBe("rejected");
    // Rejected memories are hidden from the default list but can be listed on request, and re-confirmed.
    expect((await call(h, u, "GET", "/v1/memory")).body.items.some((i: { id: string }) => i.id === plain.id)).toBe(false);
    expect((await call(h, u, "GET", "/v1/memory?status=rejected")).body.items.map((i: { id: string }) => i.id)).toContain(plain.id);
    expect((await call(h, u, "POST", `/v1/memory/${plain.id}/confirm`, { version: 3 })).body.status).toBe("active");
  });

  it("delete tombstones, cascades embeddings, scrubs cached bodies and beats stale sync upserts", async () => {
    const u = uid();
    await call(h, u, "GET", "/v1/me");
    const id = await userIdOf(h, u);
    const created = await call(h, u, "POST", "/v1/memory", mem("A very private reflection about my week"));
    const m = created.body;
    await sys("INSERT INTO memory_embeddings (user_id, memory_id, embedding, model_version) VALUES ($1,$2,$3::vector,'t')", [id, m.id, `[${new Array(1536).fill(0.2).join(",")}]`]);
    const del = await call(h, u, "DELETE", `/v1/memory/${m.id}`);
    expect(del.status).toBe(204);
    expect(await sys("SELECT 1 FROM memory_items WHERE id=$1", [m.id])).toHaveLength(0);
    expect(await sys("SELECT 1 FROM memory_embeddings WHERE memory_id=$1", [m.id])).toHaveLength(0);
    expect(await sys("SELECT 1 FROM entity_tombstones WHERE entity_id=$1 AND entity_type='memory_item'", [m.id])).toHaveLength(1);
    expect(await sys("SELECT 1 FROM idempotency_keys WHERE response_body::text LIKE '%very private reflection%'")).toHaveLength(0);
    expect((await call(h, u, "GET", `/v1/memory/${m.id}`)).status).toBe(404);
    expect((await call(h, u, "DELETE", `/v1/memory/${m.id}`)).status).toBe(204); // idempotent
    // A stale offline upsert for the same id loses (delete wins) and a re-proposal under that id is refused.
    const stale = await call(h, u, "POST", "/v1/sync/mutations", { mutations: [syncMutation("memory_item.upsert", { id: m.id, base_version: 1, data: mem("zombie") })] });
    expect(stale.body.results[0].status).toBe("superseded");
    expect((await call(h, u, "POST", "/v1/memory", { ...mem("again"), id: m.id })).status).toBe(409);
    // The sync log tells other devices about the delete.
    const changes = (await call(h, u, "GET", "/v1/sync/changes")).body.changes.filter((c: { id: string }) => c.id === m.id);
    expect(changes.at(-1)).toMatchObject({ op: "delete" });
  });

  it("stays consistent with the sync path: REST changes are in the change log, and sync upserts obey the same guard", async () => {
    const u = uid();
    const rest = (await call(h, u, "POST", "/v1/memory", mem("Wants to read more"))).body;
    const sync = await call(h, u, "GET", "/v1/sync/changes");
    expect(sync.body.changes.find((c: { id: string }) => c.id === rest.id)).toMatchObject({ op: "upsert", entity: "memory_item", data: { content: "Wants to read more" } });
    // Offline client sends sensitive content: held for confirmation exactly like REST.
    const id = randomUUID();
    const r = await call(h, u, "POST", "/v1/sync/mutations", { mutations: [syncMutation("memory_item.upsert", { id, base_version: null, data: mem("I take antidepressants") })] });
    expect(r.body.results[0]).toMatchObject({ status: "applied", server: { status: "pending_approval", sensitivity: "sensitive_personal" } });
    expect((await call(h, u, "GET", `/v1/memory/${id}`)).body.status).toBe("pending_approval");
    // ...and restricted content is rejected through sync as well.
    const bad = await call(h, u, "POST", "/v1/sync/mutations", { mutations: [syncMutation("memory_item.upsert", { id: randomUUID(), base_version: null, data: mem("I want to kill myself") })] });
    expect(bad.body.results[0].status).toBe("rejected");
  });

  it("tenant isolation: another user cannot read, edit, confirm, reject or delete a memory by id (IDOR)", async () => {
    const a = uid();
    const b = uid();
    const m = (await call(h, a, "POST", "/v1/memory", mem("A's private memory"))).body;
    await call(h, b, "GET", "/v1/me");
    expect((await call(h, b, "GET", `/v1/memory/${m.id}`)).status).toBe(404);
    expect((await call(h, b, "PATCH", `/v1/memory/${m.id}`, { version: 1, content: "hijack" })).status).toBe(404);
    expect((await call(h, b, "POST", `/v1/memory/${m.id}/confirm`, { version: 1 })).status).toBe(404);
    expect((await call(h, b, "POST", `/v1/memory/${m.id}/reject`, { version: 1 })).status).toBe(404);
    // The same id under B is B's own namespace: it never collides with or reveals A's memory.
    expect((await call(h, b, "POST", "/v1/memory", { ...mem("B's memory"), id: m.id })).status).toBe(201);
    expect((await call(h, a, "GET", `/v1/memory/${m.id}`)).body.content).toBe("A's private memory");
    expect((await call(h, b, "DELETE", `/v1/memory/${m.id}`)).status).toBe(204); // a no-op in B's own space; A's row is untouched
    expect((await call(h, b, "GET", "/v1/memory")).body.items).toHaveLength(0);
    const still = await call(h, a, "GET", `/v1/memory/${m.id}`);
    expect(still.body).toMatchObject({ content: "A's private memory", version: 1, status: "active" });
  });

  it("filters by source and sensitivity", async () => {
    const u = uid();
    const src = randomUUID();
    await call(h, u, "POST", "/v1/memory", mem("From a conversation", { source_ids: [src] }));
    await call(h, u, "POST", "/v1/memory", mem("Unrelated"));
    await call(h, u, "POST", "/v1/memory", mem("I am pregnant"));
    expect((await call(h, u, "GET", `/v1/memory?source_id=${src}`)).body.items.map((i: { content: string }) => i.content)).toEqual(["From a conversation"]);
    expect((await call(h, u, "GET", "/v1/memory?sensitivity=sensitive_personal")).body.items.map((i: { content: string }) => i.content)).toEqual(["I am pregnant"]);
    expect((await call(h, u, "GET", "/v1/memory?status=pending_approval")).body.items).toHaveLength(1);
  });
});

/* ========================================================= check-ins */

describe("/v1/check-ins", () => {
  it("creates with the default 90 day retention, lists newest first, paginates and deletes", async () => {
    const u = uid();
    const c = await call(h, u, "POST", "/v1/check-ins", { mood_label: "calm", energy_label: "low", note: "Slow morning" });
    expect(c.status).toBe(201);
    expect(c.body).toMatchObject({ mood_label: "calm", energy_label: "low", note: "Slow morning" });
    const days = (new Date(c.body.retention_until).getTime() - new Date(c.body.created_at).getTime()) / 86_400_000;
    expect(days).toBeGreaterThan(89.99);
    expect(days).toBeLessThan(90.01);
    const ids = [c.body.id];
    for (let i = 0; i < 3; i++) ids.push((await call(h, u, "POST", "/v1/check-ins", { mood_label: `m${i}` })).body.id);
    const p1 = await call(h, u, "GET", "/v1/check-ins?limit=3");
    expect(p1.body.items.map((i: { id: string }) => i.id)).toEqual([ids[3], ids[2], ids[1]]);
    const p2 = await call(h, u, "GET", `/v1/check-ins?limit=3&cursor=${p1.body.next_cursor}`);
    expect(p2.body.items.map((i: { id: string }) => i.id)).toEqual([ids[0]]);
    expect(p2.body.next_cursor).toBeNull();
    expect((await call(h, u, "DELETE", `/v1/check-ins/${ids[0]}`)).status).toBe(204);
    expect((await call(h, u, "DELETE", `/v1/check-ins/${ids[0]}`)).status).toBe(404);
    expect((await call(h, u, "DELETE", "/v1/check-ins")).status).toBe(204);
    expect((await call(h, u, "GET", "/v1/check-ins")).body.items).toHaveLength(0);
  });

  it("validates input and infers nothing from it", async () => {
    const u = uid();
    expect((await call(h, u, "POST", "/v1/check-ins", {})).status).toBe(400);
    expect((await call(h, u, "POST", "/v1/check-ins", { mood_label: "   " })).status).toBe(400);
    expect((await call(h, u, "POST", "/v1/check-ins", { mood_label: "x".repeat(41) })).status).toBe(400);
    expect((await call(h, u, "POST", "/v1/check-ins", { mood_label: "ok", sentiment: "positive" })).status).toBe(400);
    // Free text in a note is stored verbatim: no score, label or memory is derived from it.
    const note = "Feeling hopeless and tired";
    const c = (await call(h, u, "POST", "/v1/check-ins", { note })).body;
    expect(c).toEqual({ id: c.id, mood_label: null, energy_label: null, note, created_at: c.created_at, retention_until: c.retention_until });
    expect((await call(h, u, "GET", "/v1/memory")).body.items).toHaveLength(0);
    const cols = await sys<{ column_name: string }>("SELECT column_name FROM information_schema.columns WHERE table_name='check_ins'");
    expect(cols.map((x) => x.column_name).sort()).toEqual(["created_at", "energy_label", "id", "mood_label", "note", "retention_until", "user_id"]);
  });

  it("retention is configurable, expired check-ins vanish at once and are purged by maintenance", async () => {
    const h2 = await startHarness({ CHECKIN_RETENTION_DAYS: "7" });
    try {
      const u = uid();
      const c = (await call(h2, u, "POST", "/v1/check-ins", { mood_label: "fine" })).body;
      const days = (new Date(c.retention_until).getTime() - new Date(c.created_at).getTime()) / 86_400_000;
      expect(days).toBeGreaterThan(6.99);
      expect(days).toBeLessThan(7.01);
      await h2.db.withSystem((q) => q.query("UPDATE check_ins SET retention_until = now() - interval '1 minute' WHERE id=$1", [c.id]));
      expect((await call(h2, u, "GET", "/v1/check-ins")).body.items).toHaveLength(0); // hidden immediately
      expect(await h2.db.withSystem((q) => q.query("SELECT 1 FROM check_ins WHERE id=$1", [c.id]))).toHaveLength(1);
      const m = await h2.app.calcWorker.maintain();
      expect(m.purgedCheckIns).toBe(1);
      expect(await h2.db.withSystem((q) => q.query("SELECT 1 FROM check_ins WHERE id=$1", [c.id]))).toHaveLength(0);
    } finally {
      await h2.close();
    }
  });

  it("supports from/to filters and a client supplied id, and rejects id reuse", async () => {
    const u = uid();
    const id = randomUUID();
    const c = await call(h, u, "POST", "/v1/check-ins", { id, mood_label: "a" });
    expect(c.body.id).toBe(id);
    expect((await call(h, u, "POST", "/v1/check-ins", { id, mood_label: "b" })).status).toBe(409);
    const future = new Date(Date.now() + 86_400_000).toISOString();
    expect((await call(h, u, "GET", `/v1/check-ins?from=${encodeURIComponent(future)}`)).body.items).toHaveLength(0);
    expect((await call(h, u, "GET", `/v1/check-ins?to=${encodeURIComponent(future)}`)).body.items).toHaveLength(1);
  });

  it("tenant isolation: ids from another account are invisible and undeletable (IDOR)", async () => {
    const a = uid();
    const b = uid();
    const c = (await call(h, a, "POST", "/v1/check-ins", { note: "A only" })).body;
    await call(h, b, "GET", "/v1/me");
    expect((await call(h, b, "DELETE", `/v1/check-ins/${c.id}`)).status).toBe(404);
    expect((await call(h, b, "GET", "/v1/check-ins")).body.items).toHaveLength(0);
    await call(h, b, "DELETE", "/v1/check-ins"); // B clearing everything must not touch A
    expect((await call(h, a, "GET", "/v1/check-ins")).body.items).toHaveLength(1);
  });
});

/* =============================================== conversations & messages */

describe("/v1/conversations", () => {
  it("creates, gets, renames, archives, lists (newest first, cursor) and filters archived", async () => {
    const u = uid();
    const ids: string[] = [];
    for (let i = 0; i < 4; i++) ids.push((await call(h, u, "POST", "/v1/conversations", { title: `Chat ${i}` })).body.id);
    const c = await call(h, u, "GET", `/v1/conversations/${ids[0]}`);
    expect(c.body).toMatchObject({ title: "Chat 0", version: 1, archived_at: null, intent: null });
    const p1 = await call(h, u, "GET", "/v1/conversations?limit=3");
    expect(p1.body.items.map((i: { id: string }) => i.id)).toEqual([ids[3], ids[2], ids[1]]);
    const p2 = await call(h, u, "GET", `/v1/conversations?limit=3&cursor=${p1.body.next_cursor}`);
    expect(p2.body.items.map((i: { id: string }) => i.id)).toEqual([ids[0]]);

    const renamed = await call(h, u, "PATCH", `/v1/conversations/${ids[0]}`, { version: 1, title: "Renamed" });
    expect(renamed.body).toMatchObject({ title: "Renamed", version: 2 });
    expect((await call(h, u, "PATCH", `/v1/conversations/${ids[0]}`, { version: 1, title: "stale" })).status).toBe(409);
    expect((await call(h, u, "PATCH", `/v1/conversations/${ids[0]}`, { version: 2 })).status).toBe(400);
    const archived = await call(h, u, "PATCH", `/v1/conversations/${ids[0]}`, { version: 2, archived: true });
    expect(archived.body.archived_at).not.toBeNull();
    expect((await call(h, u, "GET", "/v1/conversations?limit=10")).body.items.map((i: { id: string }) => i.id)).not.toContain(ids[0]);
    expect((await call(h, u, "GET", "/v1/conversations?archived=true")).body.items.map((i: { id: string }) => i.id)).toEqual([ids[0]]);
    const un = await call(h, u, "PATCH", `/v1/conversations/${ids[0]}`, { version: 3, archived: false });
    expect(un.body.archived_at).toBeNull();
    expect((await call(h, u, "POST", "/v1/conversations", { id: ids[1], title: "dup" })).status).toBe(409);
    expect((await call(h, u, "POST", "/v1/conversations", { title: "x", user_id: randomUUID() })).status).toBe(400);
  });

  it("messages: stored, paged in both directions, content round-trips", async () => {
    const u = uid();
    const conv = (await call(h, u, "POST", "/v1/conversations", {})).body;
    const sent: string[] = [];
    for (let i = 0; i < 5; i++) {
      const r = await call(h, u, "POST", `/v1/conversations/${conv.id}/messages`, { content: `Message ${i} with "quotes" and emoji 🙂` });
      expect(r.status).toBe(202);
      expect(r.body.message).toMatchObject({ role: "user", conversation_id: conv.id, content: `Message ${i} with "quotes" and emoji 🙂` });
      expect(r.body.job_id).toBe(r.body.message.id);
      sent.push(r.body.message.id);
    }
    const desc1 = await call(h, u, "GET", `/v1/conversations/${conv.id}/messages?limit=2`);
    expect(desc1.body.items.map((m: { id: string }) => m.id)).toEqual([sent[4], sent[3]]);
    const desc2 = await call(h, u, "GET", `/v1/conversations/${conv.id}/messages?limit=2&cursor=${desc1.body.next_cursor}`);
    expect(desc2.body.items.map((m: { id: string }) => m.id)).toEqual([sent[2], sent[1]]);
    const desc3 = await call(h, u, "GET", `/v1/conversations/${conv.id}/messages?limit=2&cursor=${desc2.body.next_cursor}`);
    expect(desc3.body.items.map((m: { id: string }) => m.id)).toEqual([sent[0]]);
    expect(desc3.body.next_cursor).toBeNull();
    const asc = await call(h, u, "GET", `/v1/conversations/${conv.id}/messages?order=asc&limit=3`);
    expect(asc.body.items.map((m: { id: string }) => m.id)).toEqual(sent.slice(0, 3));
    const asc2 = await call(h, u, "GET", `/v1/conversations/${conv.id}/messages?order=asc&limit=3&cursor=${asc.body.next_cursor}`);
    expect(asc2.body.items.map((m: { id: string }) => m.id)).toEqual(sent.slice(3));
    expect((await call(h, u, "POST", `/v1/conversations/${conv.id}/messages`, { content: "" })).status).toBe(400);
    expect((await call(h, u, "POST", `/v1/conversations/${conv.id}/messages`, { content: "x".repeat(8001) })).status).toBe(400);
    expect((await call(h, u, "POST", `/v1/conversations/${conv.id}/messages`, { content: "hi", role: "assistant" })).status).toBe(400);
    expect((await call(h, u, "POST", `/v1/conversations/${randomUUID()}/messages`, { content: "hi" })).status).toBe(404);
  });

  it("message content is encrypted at rest: no plaintext in message rows, idempotency records, sync log or logs", async () => {
    const u = uid();
    const secret = "My secret worry about the move to Perth";
    const conv = (await call(h, u, "POST", "/v1/conversations", { title: "Moving" })).body;
    const key = randomUUID();
    const sent = await call(h, u, "POST", `/v1/conversations/${conv.id}/messages`, { content: secret }, { key });
    expect(sent.status).toBe(202);
    const userId = await userIdOf(h, u);

    const row = (await sys<{ content_sealed: Record<string, unknown>; as_text: string }>("SELECT content_sealed, content_sealed::text AS as_text FROM messages WHERE id=$1", [sent.body.message.id]))[0]!;
    expect(row.as_text).not.toContain("worry");
    expect(row.as_text).not.toContain("Perth");
    expect(Object.keys(row.content_sealed).sort()).toEqual(["ct", "iv", "kid", "tag", "v", "wdek"]);
    // Nothing in the database holds the text: scan every table that could (idempotency, sync ledger, audit).
    for (const t of ["idempotency_keys", "sync_mutations", "sync_changes", "audit_events", "messages", "conversations"]) {
      const hit = await sys(`SELECT 1 FROM ${t} WHERE ${t}::text LIKE '%Perth%'`);
      expect(hit, t).toHaveLength(0);
    }
    expect(h.logs.join("")).not.toContain("Perth");

    // Round trip through the envelope, with the per-message purpose in the AAD.
    const crypto = new EnvelopeCrypto(new DevKeyProvider(KEK, "test"));
    const sealed = row.content_sealed as unknown as Parameters<typeof crypto.open>[0];
    expect(await crypto.open<string>(sealed, userId, `message.content:${sent.body.message.id}`)).toBe(secret);
    // A ciphertext moved to another message, another user, or another purpose does not open.
    await expect(crypto.open(sealed, userId, `message.content:${randomUUID()}`)).rejects.toThrow();
    await expect(crypto.open(sealed, randomUUID(), `message.content:${sent.body.message.id}`)).rejects.toThrow();
    // Two messages with the same text have different ciphertexts (fresh data key and nonce each time).
    const again = await call(h, u, "POST", `/v1/conversations/${conv.id}/messages`, { content: secret });
    const other = (await sys<{ as_text: string }>("SELECT content_sealed::text AS as_text FROM messages WHERE id=$1", [again.body.message.id]))[0]!;
    expect(other.as_text).not.toBe(row.as_text);

    // An idempotent retry returns the stored message (decrypted) and does not duplicate it.
    const replay = await call(h, u, "POST", `/v1/conversations/${conv.id}/messages`, { content: secret }, { key });
    expect(replay.status).toBe(202);
    expect(replay.headers["idempotent-replay"]).toBe("true");
    expect(replay.body.message).toEqual(sent.body.message);
    expect(await sys("SELECT 1 FROM messages WHERE conversation_id=$1", [conv.id])).toHaveLength(2);
    // Reusing a key for different content is refused.
    expect((await call(h, u, "POST", `/v1/conversations/${conv.id}/messages`, { content: "different" }, { key })).status).toBe(422);
  });

  it("a client supplied message id is idempotent for identical content and 409 otherwise", async () => {
    const u = uid();
    const conv = (await call(h, u, "POST", "/v1/conversations", {})).body;
    const id = randomUUID();
    const first = await call(h, u, "POST", `/v1/conversations/${conv.id}/messages`, { id, content: "hello" });
    const again = await call(h, u, "POST", `/v1/conversations/${conv.id}/messages`, { id, content: "hello" });
    expect(again.body.message).toEqual(first.body.message);
    expect((await call(h, u, "POST", `/v1/conversations/${conv.id}/messages`, { id, content: "changed" })).status).toBe(409);
    const conv2 = (await call(h, u, "POST", "/v1/conversations", {})).body;
    expect((await call(h, u, "POST", `/v1/conversations/${conv2.id}/messages`, { id, content: "hello" })).status).toBe(409);
  });

  it("deleting a conversation removes it and its messages but keeps derived memories, and lists them for separate deletion", async () => {
    const u = uid();
    const conv = (await call(h, u, "POST", "/v1/conversations", { title: "Career talk" })).body;
    const m1 = (await call(h, u, "POST", `/v1/conversations/${conv.id}/messages`, { content: "I want to change careers" })).body.message;
    await call(h, u, "POST", `/v1/conversations/${conv.id}/messages`, { content: "Maybe design" });
    const derived = (await call(h, u, "POST", "/v1/memory", mem("Considering a career change", { source_ids: [m1.id] }))).body;
    const viaConv = (await call(h, u, "POST", "/v1/memory", mem("Talked about work", { source_ids: [conv.id] }))).body;
    const unrelated = (await call(h, u, "POST", "/v1/memory", mem("Unrelated"))).body;

    const del = await call(h, u, "DELETE", `/v1/conversations/${conv.id}`);
    expect(del.status).toBe(200);
    expect(del.body).toMatchObject({ conversation_id: conv.id, deleted_message_count: 2 });
    expect(new Set(del.body.derived_memory_ids)).toEqual(new Set([derived.id, viaConv.id]));
    expect((await call(h, u, "GET", `/v1/conversations/${conv.id}`)).status).toBe(404);
    expect((await call(h, u, "GET", `/v1/conversations/${conv.id}/messages`)).status).toBe(404);
    expect(await sys("SELECT 1 FROM messages WHERE conversation_id=$1", [conv.id])).toHaveLength(0);
    // The memories survive until the user chooses to delete them: that is the second control.
    expect((await call(h, u, "GET", `/v1/memory/${derived.id}`)).status).toBe(200);
    expect((await call(h, u, "GET", `/v1/memory/${unrelated.id}`)).status).toBe(200);
    for (const id of del.body.derived_memory_ids) expect((await call(h, u, "DELETE", `/v1/memory/${id}`)).status).toBe(204);
    expect((await call(h, u, "GET", `/v1/memory/${derived.id}`)).status).toBe(404);
    expect((await call(h, u, "GET", `/v1/memory/${unrelated.id}`)).status).toBe(200);
    expect((await call(h, u, "DELETE", `/v1/conversations/${conv.id}`)).status).toBe(404);
  });

  it("tenant isolation: another account cannot read, write, rename or delete conversations or messages by id (IDOR)", async () => {
    const a = uid();
    const b = uid();
    const conv = (await call(h, a, "POST", "/v1/conversations", { title: "A's" })).body;
    const msg = (await call(h, a, "POST", `/v1/conversations/${conv.id}/messages`, { content: "A's private text" })).body.message;
    await call(h, b, "GET", "/v1/me");
    expect((await call(h, b, "GET", `/v1/conversations/${conv.id}`)).status).toBe(404);
    expect((await call(h, b, "GET", `/v1/conversations/${conv.id}/messages`)).status).toBe(404);
    expect((await call(h, b, "POST", `/v1/conversations/${conv.id}/messages`, { content: "injected" })).status).toBe(404);
    expect((await call(h, b, "PATCH", `/v1/conversations/${conv.id}`, { version: 1, title: "mine now" })).status).toBe(404);
    expect((await call(h, b, "DELETE", `/v1/conversations/${conv.id}`)).status).toBe(404);
    expect((await call(h, b, "GET", "/v1/conversations")).body.items).toHaveLength(0);
    // Same message id under B's own conversation is B's namespace and never reveals A's message.
    const bConv = (await call(h, b, "POST", "/v1/conversations", {})).body;
    const planted = await call(h, b, "POST", `/v1/conversations/${bConv.id}/messages`, { id: msg.id, content: "B text" });
    expect(planted.status).toBe(202);
    expect((await call(h, a, "GET", `/v1/conversations/${conv.id}/messages`)).body.items[0]).toMatchObject({ content: "A's private text" });
    expect(await call(h, a, "GET", `/v1/conversations/${conv.id}`)).toMatchObject({ status: 200 });
  });
});
