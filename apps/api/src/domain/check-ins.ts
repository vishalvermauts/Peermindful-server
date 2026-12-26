import { randomUUID } from "node:crypto";
import type { CheckIn, CheckInCreate, CheckInListQuery } from "@peermindful/contracts";
import type { UserTx } from "../db/database.js";
import { notFound } from "../errors.js";
import { audit, conflict, decodeCursor, encodeCursor, iso, isoOrNull } from "./common.js";
import { forgetSources } from "./forget.js";

interface Row {
  id: string; mood_label: string | null; energy_label: string | null; note: string | null;
  created_at: Date; retention_until: Date | null; created_raw: string;
}
const COLS = "id, mood_label, energy_label, note, created_at, retention_until, created_at::text AS created_raw";
const toCheckIn = (r: Row): CheckIn => ({
  id: r.id, mood_label: r.mood_label, energy_label: r.energy_label, note: r.note, created_at: iso(r.created_at), retention_until: isoOrNull(r.retention_until),
});
/** Past retention a check-in is invisible immediately and physically removed by the next maintenance pass. */
const LIVE = "(retention_until IS NULL OR retention_until > now())";

type Keyset = { c: string; i: string };
const isKeyset = (v: unknown): v is Keyset => typeof v === "object" && v !== null && typeof (v as Keyset).c === "string" && typeof (v as Keyset).i === "string" && /^[0-9a-f-]{36}$/.test((v as Keyset).i);

async function find(tx: UserTx, id: string): Promise<CheckIn | null> {
  const r = await tx.query<Row>(`SELECT ${COLS} FROM check_ins WHERE user_id=$1 AND id=$2 AND ${LIVE}`, [tx.userId, id]);
  return r[0] ? toCheckIn(r[0]) : null;
}

/**
 * Stores exactly what the user entered. Nothing is inferred, scored or classified from a check-in.
 * `retentionDays` (CHECKIN_RETENTION_DAYS, default 90 per PRD 14.2) sets `retention_until`.
 */
export async function createCheckIn(tx: UserTx, input: CheckInCreate, retentionDays: number): Promise<CheckIn> {
  const id = input.id ?? randomUUID();
  const r = await tx.query<{ id: string }>(
    `INSERT INTO check_ins (id, user_id, mood_label, energy_label, note, retention_until)
     VALUES ($1,$2,$3,$4,$5, now() + make_interval(days => $6::int)) ON CONFLICT (user_id, id) DO NOTHING RETURNING id`,
    [id, tx.userId, input.mood_label ?? null, input.energy_label ?? null, input.note ?? null, retentionDays],
  );
  if (!r[0]) {
    const existing = await tx.query<Row>(`SELECT ${COLS} FROM check_ins WHERE user_id=$1 AND id=$2`, [tx.userId, id]);
    throw conflict("A check-in with this id already exists", existing[0] ? toCheckIn(existing[0]) : null);
  }
  return (await find(tx, id))!;
}

export async function listCheckIns(tx: UserTx, q: CheckInListQuery) {
  const params: unknown[] = [tx.userId];
  let where = `user_id=$1 AND ${LIVE}`;
  if (q.from) { params.push(q.from); where += ` AND created_at >= $${params.length}::timestamptz`; }
  if (q.to) { params.push(q.to); where += ` AND created_at < $${params.length}::timestamptz`; }
  if (q.cursor) {
    const c = decodeCursor(q.cursor, isKeyset);
    params.push(c.c, c.i);
    where += ` AND (created_at, id) < ($${params.length - 1}::timestamptz, $${params.length}::uuid)`;
  }
  params.push(q.limit + 1);
  const rows = await tx.query<Row>(`SELECT ${COLS} FROM check_ins WHERE ${where} ORDER BY created_at DESC, id DESC LIMIT $${params.length}`, params);
  const page = rows.slice(0, q.limit);
  const last = page[page.length - 1];
  return { items: page.map(toCheckIn), next_cursor: rows.length > q.limit && last ? encodeCursor({ c: last.created_raw, i: last.id }) : null };
}

export async function removeCheckIn(tx: UserTx, id: string): Promise<void> {
  const r = await tx.query<{ id: string }>("DELETE FROM check_ins WHERE user_id=$1 AND id=$2 RETURNING id", [tx.userId, id]);
  if (!r[0]) throw notFound("Check-in");
  await forgetSources(tx, [id]);
  await audit(tx, tx.userId, "check_in.deleted", "check_in", id);
}

export async function removeAllCheckIns(tx: UserTx): Promise<void> {
  const gone = await tx.query<{ id: string }>("DELETE FROM check_ins WHERE user_id=$1 RETURNING id", [tx.userId]);
  await forgetSources(tx, gone.map((r) => r.id));
  await audit(tx, tx.userId, "check_in.deleted_all");
}
