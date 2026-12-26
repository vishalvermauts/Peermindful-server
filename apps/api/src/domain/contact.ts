import type { ContactMessageCreate, ContactMessageReceipt } from "@peermindful/contracts";
import type { EnvelopeCrypto, Sealed } from "../crypto/envelope.js";
import type { Database, UserTx } from "../db/database.js";
import { AppError } from "../errors.js";
import { iso } from "./common.js";

/** Contact us (A66). Message text and reply address are never logged. */
export const CONTACT_PER_MINUTE = 5;
export const CONTACT_PER_DAY = 20;
/** Cap on unauthenticated web deletion requests accepted in a day, so the form cannot fill the database. */
export const WEB_DELETION_PER_DAY = 500;

const BODY = "contact.message";
const REPLY = "contact.reply_email";

export async function createContactMessage(tx: UserTx, crypto: EnvelopeCrypto, input: ContactMessageCreate): Promise<ContactMessageReceipt> {
  const counts = (await tx.query<{ minute: number; day: number }>(
    `SELECT count(*) FILTER (WHERE created_at > now() - interval '1 minute')::int AS minute, count(*)::int AS day
     FROM contact_messages WHERE user_id=$1 AND created_at > now() - interval '24 hours'`, [tx.userId]))[0]!;
  if (counts.minute >= CONTACT_PER_MINUTE || counts.day >= CONTACT_PER_DAY) throw new AppError("rate_limited", "Too many messages. Please try again later.");
  const message = await crypto.seal(input.message, tx.userId, BODY);
  const reply = input.reply_email ? await crypto.seal(input.reply_email, tx.userId, REPLY) : null;
  const row = (await tx.query<{ id: string; created_at: Date }>(
    `INSERT INTO contact_messages (user_id, topic, message_sealed, reply_email_sealed, app_version)
     VALUES ($1,$2,$3::jsonb,$4::jsonb,$5) RETURNING id, created_at`,
    [tx.userId, input.topic, JSON.stringify(message), reply === null ? null : JSON.stringify(reply), input.app_version]))[0]!;
  return { id: row.id, received_at: iso(row.created_at) };
}

interface MessageRow { user_id: string; topic: string; message_sealed: Sealed; reply_email_sealed: Sealed | null; app_version: string; created_at: Date }

async function openRow(crypto: EnvelopeCrypto, r: MessageRow) {
  return {
    topic: r.topic,
    message: await crypto.open<string>(r.message_sealed, r.user_id, BODY),
    reply_email: r.reply_email_sealed === null ? null : await crypto.open<string>(r.reply_email_sealed, r.user_id, REPLY),
    app_version: r.app_version,
    created_at: iso(r.created_at),
  };
}

/** The caller's own messages, for the account export. */
export async function exportContactMessages(tx: UserTx, crypto: EnvelopeCrypto) {
  const rows = await tx.query<MessageRow>(
    "SELECT user_id, topic, message_sealed, reply_email_sealed, app_version, created_at FROM contact_messages WHERE user_id=$1 ORDER BY created_at, id", [tx.userId]);
  return Promise.all(rows.map((r) => openRow(crypto, r)));
}

/** Records a request from the public page. A second request for the same address within a day is not stored twice. */
export async function recordWebDeletionRequest(db: Database, email: string): Promise<"recorded" | "full"> {
  const address = email.toLowerCase();
  return db.withSystem(async (q) => {
    const same = await q.query("SELECT 1 FROM web_deletion_requests WHERE email=$1 AND handled_at IS NULL AND requested_at > now() - interval '24 hours'", [address]);
    if (same.length > 0) return "recorded";
    const total = (await q.query<{ n: number }>("SELECT count(*)::int AS n FROM web_deletion_requests WHERE requested_at > now() - interval '24 hours'"))[0]!.n;
    if (total >= WEB_DELETION_PER_DAY) return "full";
    await q.query("INSERT INTO web_deletion_requests (email) VALUES ($1)", [address]);
    return "recorded";
  });
}

/** For the person who handles messages and deletion requests (admin/inbox-cli.ts). Never served over HTTP. */
export async function readInbox(db: Database, crypto: EnvelopeCrypto) {
  const { messages, deletions } = await db.withSystem(async (q) => ({
    messages: await q.query<MessageRow>("SELECT user_id, topic, message_sealed, reply_email_sealed, app_version, created_at FROM contact_messages ORDER BY created_at"),
    deletions: await q.query<{ id: string; email: string; requested_at: Date }>("SELECT id, email, requested_at FROM web_deletion_requests WHERE handled_at IS NULL ORDER BY requested_at"),
  }));
  return {
    messages: await Promise.all(messages.map(async (r) => ({ account: r.user_id, ...(await openRow(crypto, r)) }))),
    deletion_requests: deletions.map((d) => ({ id: d.id, email: d.email, requested_at: iso(d.requested_at) })),
  };
}

export async function markWebDeletionHandled(db: Database, id: string): Promise<boolean> {
  return db.withSystem(async (q) => (await q.query("UPDATE web_deletion_requests SET handled_at=now() WHERE id=$1 AND handled_at IS NULL RETURNING id", [id])).length > 0);
}

/**
 * For the admin panel: counts and metadata only. Message text, reply addresses and the addresses typed into the deletion
 * form stay with admin/inbox-cli.ts and are not selected here.
 */
export async function summariseInbox(db: Database, page: { limit: number; offset: number }) {
  return db.withSystem(async (q) => {
    const topics = await q.query<{ topic: string; total: number; last_30_days: number }>(
      `SELECT topic, count(*)::int AS total, count(*) FILTER (WHERE created_at > now() - interval '30 days')::int AS last_30_days
       FROM contact_messages GROUP BY topic ORDER BY topic`);
    const recent = await q.query<{ user_id: string; topic: string; app_version: string; has_reply_address: boolean; created_at: Date }>(
      `SELECT user_id, topic, app_version, reply_email_sealed IS NOT NULL AS has_reply_address, created_at
       FROM contact_messages ORDER BY created_at DESC, id LIMIT $1 OFFSET $2`, [page.limit, page.offset]);
    const deletions = (await q.query<{ open: number; oldest: Date | null }>(
      "SELECT count(*)::int AS open, min(requested_at) AS oldest FROM web_deletion_requests WHERE handled_at IS NULL"))[0]!;
    return { total: topics.reduce((n, t) => n + t.total, 0), topics, recent, deletions };
  });
}
