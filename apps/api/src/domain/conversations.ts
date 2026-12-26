import { randomUUID } from "node:crypto";
import type { Conversation, ConversationCreate, ConversationDeleted, ConversationListQuery, ConversationUpdate, Message, MessageAccepted, MessageCreate, MessageListQuery } from "@peermindful/contracts";
import type { EnvelopeCrypto, Sealed } from "../crypto/envelope.js";
import type { UserTx } from "../db/database.js";
import { notFound } from "../errors.js";
import { audit, conflict, decodeCursor, encodeCursor, iso, isoOrNull } from "./common.js";
import { forgetSources } from "./forget.js";

/**
 * Message content is sealed with the envelope scheme (src/crypto/envelope.ts) before it reaches the database.
 *
 * Key scope: every message gets its own fresh 256-bit data key (DEK), wrapped by the KEK held by the KeyProvider.
 * The AAD binds user id and the purpose string `message.content:<message id>`, so a ciphertext copied to another
 * user, another message or another column fails authentication. There is no per-conversation or per-user key: a
 * compromised DEK exposes one message, and KEK rotation (key id `kid` per value) needs no re-encryption of rows.
 * Titles are plaintext (they are short labels the user chooses); see the README open issues.
 */
const purposeFor = (messageId: string) => `message.content:${messageId}`;

interface ConvRow {
  id: string; title: string | null; intent: string | null; version: number; created_at: Date; archived_at: Date | null; created_raw: string;
}
const CONV_COLS = "id, title, intent, version, created_at, archived_at, created_at::text AS created_raw";
const toConversation = (r: ConvRow): Conversation => ({
  id: r.id, title: r.title, intent: r.intent, created_at: iso(r.created_at), archived_at: isoOrNull(r.archived_at), version: r.version,
});

type Keyset = { c: string; i: string };
const isKeyset = (v: unknown): v is Keyset => typeof v === "object" && v !== null && typeof (v as Keyset).c === "string" && typeof (v as Keyset).i === "string" && /^[0-9a-f-]{36}$/.test((v as Keyset).i);

export async function findConversation(tx: UserTx, id: string): Promise<Conversation | null> {
  const r = await tx.query<ConvRow>(`SELECT ${CONV_COLS} FROM conversations WHERE user_id=$1 AND id=$2`, [tx.userId, id]);
  return r[0] ? toConversation(r[0]) : null;
}
export async function getConversation(tx: UserTx, id: string): Promise<Conversation> {
  const c = await findConversation(tx, id);
  if (!c) throw notFound("Conversation");
  return c;
}

export async function createConversation(tx: UserTx, input: ConversationCreate): Promise<Conversation> {
  const id = input.id ?? randomUUID();
  const r = await tx.query<{ id: string }>(
    "INSERT INTO conversations (id, user_id, title, created_at) VALUES ($1,$2,$3, clock_timestamp()) ON CONFLICT (user_id, id) DO NOTHING RETURNING id",
    [id, tx.userId, input.title ? input.title : null],
  );
  if (!r[0]) throw conflict("A conversation with this id already exists", await findConversation(tx, id));
  return getConversation(tx, id);
}

/** Newest first. Default lists unarchived conversations; `archived=true` lists only archived ones. */
export async function listConversations(tx: UserTx, q: ConversationListQuery) {
  const params: unknown[] = [tx.userId];
  let where = `user_id=$1 AND archived_at IS ${q.archived === "true" ? "NOT NULL" : "NULL"}`;
  if (q.cursor) {
    const c = decodeCursor(q.cursor, isKeyset);
    params.push(c.c, c.i);
    where += ` AND (created_at, id) < ($${params.length - 1}::timestamptz, $${params.length}::uuid)`;
  }
  params.push(q.limit + 1);
  const rows = await tx.query<ConvRow>(`SELECT ${CONV_COLS} FROM conversations WHERE ${where} ORDER BY created_at DESC, id DESC LIMIT $${params.length}`, params);
  const page = rows.slice(0, q.limit);
  const last = page[page.length - 1];
  return { items: page.map(toConversation), next_cursor: rows.length > q.limit && last ? encodeCursor({ c: last.created_raw, i: last.id }) : null };
}

export async function updateConversation(tx: UserTx, id: string, input: ConversationUpdate): Promise<Conversation> {
  const cur = await getConversation(tx, id);
  if (cur.version !== input.version) throw conflict("Conversation was changed elsewhere", cur);
  const params: unknown[] = [tx.userId, id];
  const sets: string[] = [];
  const add = (col: string, v: unknown) => { params.push(v); sets.push(`${col} = $${params.length}`); };
  if (input.title !== undefined) add("title", input.title === null || input.title === "" ? null : input.title);
  if (input.archived !== undefined) add("archived_at", input.archived ? (cur.archived_at ? new Date(cur.archived_at) : new Date()) : null);
  await tx.query(`UPDATE conversations SET ${sets.join(", ")}, version = version + 1 WHERE user_id=$1 AND id=$2`, params);
  return getConversation(tx, id);
}

/**
 * Deletes the conversation and its messages (rows cascade). Memories derived from it are deliberately kept (PRD 7.5:
 * conversation deletion is distinct from deleting derived memories); their ids are returned so the user can be offered
 * the second control, which is DELETE /v1/memory/{id}.
 */
export async function deleteConversation(tx: UserTx, id: string): Promise<ConversationDeleted> {
  await getConversation(tx, id);
  const messages = await tx.query<{ id: string }>("SELECT id FROM messages WHERE user_id=$1 AND conversation_id=$2", [tx.userId, id]);
  const sourceIds = [id, ...messages.map((m) => m.id)];
  const derived = await tx.query<{ id: string }>("SELECT id FROM memory_items WHERE user_id=$1 AND source_ids && $2::uuid[] ORDER BY created_at, id", [tx.userId, sourceIds]);
  await tx.query("DELETE FROM conversations WHERE user_id=$1 AND id=$2", [tx.userId, id]);
  // A report's note may repeat what was said (KI-127). The report itself holds no text and stays.
  await tx.query("UPDATE content_reports SET note_sealed = NULL WHERE user_id=$1 AND content_type='companion_reply' AND content_id = ANY($2::text[])", [tx.userId, messages.map((m) => m.id)]);
  await forgetSources(tx, messages.map((m) => m.id));
  await audit(tx, tx.userId, "conversation.deleted", "conversation", id);
  return { conversation_id: id, deleted_message_count: messages.length, derived_memory_ids: derived.map((d) => d.id) };
}

/* -------------------------------------------------------------- messages */

interface MsgRow {
  id: string; conversation_id: string; role: Message["role"]; content_sealed: Sealed; created_at: Date; created_raw: string;
}

async function toMessage(crypto: EnvelopeCrypto, userId: string, r: MsgRow): Promise<Message> {
  const content = await crypto.open<string>(r.content_sealed, userId, purposeFor(r.id));
  return { id: r.id, conversation_id: r.conversation_id, role: r.role, content, created_at: iso(r.created_at) };
}

/** The user's own most recent messages (role "user") since `since`, newest first, opened for the caller. Never the assistant's. */
export async function recentUserMessages(tx: UserTx, crypto: EnvelopeCrypto, since: Date, limit: number): Promise<{ id: string; content: string; at: Date }[]> {
  const rows = await tx.query<MsgRow>(
    `SELECT id, conversation_id, role, content_sealed, created_at, created_at::text AS created_raw FROM messages
     WHERE user_id=$1 AND role='user' AND created_at > $2::timestamptz ORDER BY created_at DESC, id DESC LIMIT $3`,
    [tx.userId, since, limit],
  );
  const out: { id: string; content: string; at: Date }[] = [];
  for (const r of rows) out.push({ id: r.id, content: (await toMessage(crypto, tx.userId, r)).content, at: r.created_at });
  return out;
}

export async function findMessage(tx: UserTx, crypto: EnvelopeCrypto, conversationId: string, id: string): Promise<Message | null> {
  const r = await tx.query<MsgRow>(
    "SELECT id, conversation_id, role, content_sealed, created_at, created_at::text AS created_raw FROM messages WHERE user_id=$1 AND conversation_id=$2 AND id=$3",
    [tx.userId, conversationId, id],
  );
  return r[0] ? toMessage(crypto, tx.userId, r[0]) : null;
}

/**
 * Appends a message to a conversation the caller owns. Shared by the REST user turn and by the agent (A6) when it
 * persists an assistant turn, so both go through the same encryption. Re-sending the same id and content is a no-op
 * that returns the stored message; the same id with different content is a 409.
 */
export async function appendMessage(tx: UserTx, crypto: EnvelopeCrypto, conversationId: string, role: Message["role"], input: MessageCreate): Promise<Message> {
  await getConversation(tx, conversationId);
  const id = input.id ?? randomUUID();
  const existing = await tx.query<{ conversation_id: string }>("SELECT conversation_id FROM messages WHERE user_id=$1 AND id=$2", [tx.userId, id]);
  if (existing[0]) {
    const prior = existing[0].conversation_id === conversationId ? await findMessage(tx, crypto, conversationId, id) : null;
    if (prior && prior.role === role && prior.content === input.content) return prior;
    throw conflict("A message with this id already exists", null);
  }
  const sealed = await crypto.seal(input.content, tx.userId, purposeFor(id));
  await tx.query(
    "INSERT INTO messages (id, user_id, conversation_id, role, content_sealed, created_at) VALUES ($1,$2,$3,$4,$5::jsonb, clock_timestamp())",
    [id, tx.userId, conversationId, role, JSON.stringify(sealed)],
  );
  return (await findMessage(tx, crypto, conversationId, id))!;
}

export async function createUserMessage(tx: UserTx, crypto: EnvelopeCrypto, conversationId: string, input: MessageCreate): Promise<MessageAccepted> {
  const message = await appendMessage(tx, crypto, conversationId, "user", input);
  return { message, job_id: message.id };
}

export async function listMessages(tx: UserTx, crypto: EnvelopeCrypto, conversationId: string, q: MessageListQuery) {
  await getConversation(tx, conversationId);
  const desc = q.order === "desc";
  const params: unknown[] = [tx.userId, conversationId];
  let where = "user_id=$1 AND conversation_id=$2 AND hidden_at IS NULL";
  if (q.cursor) {
    const c = decodeCursor(q.cursor, isKeyset);
    params.push(c.c, c.i);
    where += ` AND (created_at, id) ${desc ? "<" : ">"} ($${params.length - 1}::timestamptz, $${params.length}::uuid)`;
  }
  params.push(q.limit + 1);
  const dir = desc ? "DESC" : "ASC";
  const rows = await tx.query<MsgRow>(
    `SELECT id, conversation_id, role, content_sealed, created_at, created_at::text AS created_raw FROM messages WHERE ${where} ORDER BY created_at ${dir}, id ${dir} LIMIT $${params.length}`,
    params,
  );
  const page = rows.slice(0, q.limit);
  const last = page[page.length - 1];
  const items = await Promise.all(page.map((r) => toMessage(crypto, tx.userId, r)));
  return { items, next_cursor: rows.length > q.limit && last ? encodeCursor({ c: last.created_raw, i: last.id }) : null };
}
