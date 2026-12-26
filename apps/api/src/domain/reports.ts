import type { ContentReportCreate, ContentReportReceipt } from "@peermindful/contracts";
import type { EnvelopeCrypto, Sealed } from "../crypto/envelope.js";
import type { Database, UserTx } from "../db/database.js";
import { AppError, notFound } from "../errors.js";
import { audit, iso } from "./common.js";

/** "Report this" on AI-written text. The note is never logged. */
export const REPORTS_PER_MINUTE = 10;
export const REPORTS_PER_DAY = 50;

const NOTE = "report.note";

export async function createContentReport(tx: UserTx, crypto: EnvelopeCrypto, input: ContentReportCreate): Promise<ContentReportReceipt> {
  const counts = (await tx.query<{ minute: number; day: number }>(
    `SELECT count(*) FILTER (WHERE created_at > now() - interval '1 minute')::int AS minute, count(*)::int AS day
     FROM content_reports WHERE user_id=$1 AND created_at > now() - interval '24 hours'`, [tx.userId]))[0]!;
  if (counts.minute >= REPORTS_PER_MINUTE || counts.day >= REPORTS_PER_DAY) throw new AppError("rate_limited", "Too many reports. Please try again later.");

  let hidden = false;
  if (input.content_type === "companion_reply") {
    // Only the caller's own reply can be named; anything else reads as missing.
    const rows = await tx.query("SELECT 1 FROM messages WHERE user_id=$1 AND id::text=$2 AND role='assistant'", [tx.userId, input.content_id]);
    if (rows.length === 0) throw notFound("Reply");
    if (input.hide === true) {
      await tx.query("UPDATE messages SET hidden_at = coalesce(hidden_at, now()) WHERE user_id=$1 AND id::text=$2", [tx.userId, input.content_id]);
      hidden = true;
    }
  }
  const note = input.note ? await crypto.seal(input.note, tx.userId, NOTE) : null;
  const row = (await tx.query<{ id: string; created_at: Date }>(
    `INSERT INTO content_reports (user_id, content_type, content_id, reason, note_sealed, hidden)
     VALUES ($1,$2,$3,$4,$5::jsonb,$6) RETURNING id, created_at`,
    [tx.userId, input.content_type, input.content_id, input.reason, note === null ? null : JSON.stringify(note), hidden]))[0]!;
  await audit(tx, tx.userId, "content.reported", "content_report", row.id);
  return { id: row.id, received_at: iso(row.created_at), hidden };
}

interface ReportRow { id: string; user_id: string; content_type: string; content_id: string; reason: string; note_sealed: Sealed | null; hidden: boolean; created_at: Date }
const COLUMNS = "id, user_id, content_type, content_id, reason, note_sealed, hidden, created_at";

async function openRow(crypto: EnvelopeCrypto, r: ReportRow) {
  return {
    content_type: r.content_type,
    content_id: r.content_id,
    reason: r.reason,
    note: r.note_sealed === null ? null : await crypto.open<string>(r.note_sealed, r.user_id, NOTE),
    hidden: r.hidden,
    created_at: iso(r.created_at),
  };
}

/** The caller's own reports, for the account export. */
export async function exportContentReports(tx: UserTx, crypto: EnvelopeCrypto) {
  const rows = await tx.query<ReportRow>(`SELECT ${COLUMNS} FROM content_reports WHERE user_id=$1 ORDER BY created_at, id`, [tx.userId]);
  return Promise.all(rows.map((r) => openRow(crypto, r)));
}

/** For the person who reads reports (admin/inbox-cli.ts). Never served over HTTP. A reported reply is shown with its text. */
export async function readReports(db: Database, crypto: EnvelopeCrypto) {
  const rows = await db.withSystem((q) => q.query<ReportRow & { reply_sealed: Sealed | null }>(
    `SELECT r.id, r.user_id, r.content_type, r.content_id, r.reason, r.note_sealed, r.hidden, r.created_at, m.content_sealed AS reply_sealed
     FROM content_reports r LEFT JOIN messages m ON r.content_type='companion_reply' AND m.user_id=r.user_id AND m.id::text=r.content_id
     ORDER BY r.created_at`));
  return Promise.all(rows.map(async (r) => ({
    id: r.id,
    account: r.user_id,
    ...(await openRow(crypto, r)),
    ...(r.reply_sealed === null ? {} : { reply: await crypto.open<string>(r.reply_sealed, r.user_id, `message.content:${r.content_id}`) }),
  })));
}

/** For the admin panel: counts and metadata only. Notes and reported text are not selected (admin/inbox-cli.ts reads them). */
export async function summariseReports(db: Database, page: { limit: number; offset: number }) {
  return db.withSystem(async (q) => {
    const groups = await q.query<{ content_type: string; reason: string; total: number; hidden: number }>(
      `SELECT content_type, reason, count(*)::int AS total, count(*) FILTER (WHERE hidden)::int AS hidden
       FROM content_reports GROUP BY content_type, reason ORDER BY content_type, reason`);
    const recent = await q.query<{ user_id: string; content_type: string; reason: string; hidden: boolean; has_note: boolean; created_at: Date }>(
      `SELECT user_id, content_type, reason, hidden, note_sealed IS NOT NULL AS has_note, created_at
       FROM content_reports ORDER BY created_at DESC, id LIMIT $1 OFFSET $2`, [page.limit, page.offset]);
    return { total: groups.reduce((n, g) => n + g.total, 0), groups, recent };
  });
}
