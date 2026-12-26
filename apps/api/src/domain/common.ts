import { AppError } from "../errors.js";
import type { Queryable } from "../db/database.js";

export const iso = (d: Date | string): string => (d instanceof Date ? d.toISOString() : new Date(d).toISOString());
export const isoOrNull = (d: Date | string | null): string | null => (d === null ? null : iso(d));

export type EntityType = "profile" | "goal" | "goal_step" | "memory_item";

/** Appends to the per-user change log. The log is reference-only: it carries no user content. */
export async function logChange(q: Queryable, userId: string, entity: EntityType, id: string, op: "upsert" | "delete", version: number): Promise<void> {
  await q.query("INSERT INTO sync_changes (user_id, entity_type, entity_id, op, version) VALUES ($1,$2,$3,$4,$5)", [userId, entity, id, op, version]);
}

export async function isTombstoned(q: Queryable, userId: string, entity: EntityType, id: string): Promise<boolean> {
  const r = await q.query("SELECT 1 FROM entity_tombstones WHERE user_id=$1 AND entity_type=$2 AND entity_id=$3", [userId, entity, id]);
  return r.length > 0;
}

/**
 * Records a delete: tombstone + change-log entry, and scrubs stored copies of the entity from the mutation and
 * idempotency ledgers so deleted content does not linger in replay caches.
 */
export async function recordDelete(q: Queryable, userId: string, entity: EntityType, id: string, version: number): Promise<void> {
  await q.query(
    `INSERT INTO entity_tombstones (user_id, entity_type, entity_id, version) VALUES ($1,$2,$3,$4)
     ON CONFLICT (user_id, entity_type, entity_id) DO NOTHING`,
    [userId, entity, id, version],
  );
  await logChange(q, userId, entity, id, "delete", version);
  await q.query(`UPDATE sync_mutations SET result = jsonb_set(result, '{server}', 'null'::jsonb) WHERE user_id=$1 AND entity_type=$2 AND entity_id=$3`, [userId, entity, id]);
  await q.query(`UPDATE idempotency_keys SET response_body = NULL WHERE user_id=$1 AND entity_type=$2 AND entity_id=$3 AND status_code <> 204`, [userId, entity, id]);
}

export function conflict(message: string, server: unknown): AppError {
  return new AppError("version_conflict", message, { server });
}

export function encodeCursor(payload: unknown): string {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}
export function decodeCursor<T>(cursor: string, check: (v: unknown) => v is T): T {
  try {
    const v: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (check(v)) return v;
  } catch {
    /* fall through */
  }
  throw new AppError("validation_failed", "Invalid cursor");
}

export async function audit(q: Queryable, userId: string, action: string, objectType?: string, objectId?: string): Promise<void> {
  await q.query("INSERT INTO audit_events (actor_id, user_id, action, object_type, object_id) VALUES ($1,$1,$2,$3,$4)", [userId, action, objectType ?? null, objectId ?? null]);
}
