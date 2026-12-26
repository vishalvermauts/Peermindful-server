import type { DeletionRequest } from "@peermindful/contracts";
import type { Database, Queryable } from "../db/database.js";
import { AppError, notFound } from "../errors.js";
import { iso, isoOrNull } from "./common.js";
import { subjectHash } from "./users.js";
import { evictUserLayers } from "./personal-cache.js";
import { evictUserPeople } from "./people-cache.js";

interface ReqRow { id: string; status: "in_progress" | "completed"; requested_at: Date; completed_at: Date | null }
interface StepRow { store: string; status: "completed" | "pending" | "not_applicable"; completed_at: Date | null }

async function render(q: Queryable, id: string, note: string): Promise<DeletionRequest> {
  const r = (await q.query<ReqRow>("SELECT id, status, requested_at, completed_at FROM deletion_requests WHERE id=$1", [id]))[0];
  if (!r) throw notFound("Deletion request");
  const steps = await q.query<StepRow>("SELECT store, status, completed_at FROM deletion_tombstones WHERE deletion_request_id=$1 ORDER BY store", [id]);
  return {
    id: r.id, status: r.status, requested_at: iso(r.requested_at), completed_at: isoOrNull(r.completed_at),
    steps: steps.map((s) => ({ store: s.store, status: s.status, completed_at: isoOrNull(s.completed_at) })), backup_purge_note: note,
  };
}

/**
 * Explicit, confirmed erasure. One transaction deletes the vault (birth inputs, runs, contexts), then the user row,
 * which cascades through every user-owned table including embeddings. Stores that do not exist yet are recorded as
 * not_applicable so the status stays truthful when they are added. Sessions are stateless JWTs; the identity
 * provider account must be removed separately (open item, see README).
 */
export async function requestDeletion(db: Database, userId: string, subject: string, note: string): Promise<DeletionRequest> {
  return db.withSystem(async (q) => {
    const exists = await q.query("SELECT 1 FROM users WHERE id=$1", [userId]);
    if (exists.length === 0) throw new AppError("account_deleted", "Account already deleted");
    const req = (await q.query<{ id: string }>(
      "INSERT INTO deletion_requests (user_id, auth_subject_hash, status) VALUES ($1,$2,'in_progress') RETURNING id",
      [userId, subjectHash(subject)],
    ))[0]!;
    const step = (store: string, status: StepRow["status"]) =>
      q.query("INSERT INTO deletion_tombstones (deletion_request_id, store, status, completed_at) VALUES ($1,$2,$3, CASE WHEN $3 = 'completed' THEN now() END)", [req.id, store, status]);
    await q.query("DELETE FROM vault.timing_contexts WHERE user_id=$1", [userId]);
    await q.query("DELETE FROM vault.calculation_runs WHERE user_id=$1", [userId]);
    await q.query("DELETE FROM vault.birth_profiles WHERE user_id=$1", [userId]);
    await q.query("DELETE FROM vault.people WHERE user_id=$1", [userId]);
    await step("birth_data_vault", "completed");
    await q.query("DELETE FROM push_tickets WHERE user_id=$1", [userId]);
    await q.query("DELETE FROM push_deliveries WHERE user_id=$1", [userId]);
    await q.query("DELETE FROM push_registrations WHERE user_id=$1", [userId]);
    await step("push_registrations", "completed");
    evictUserLayers(userId);
    evictUserPeople(userId);
    await q.query("DELETE FROM users WHERE id=$1", [userId]);
    await step("primary_database", "completed");
    await step("embeddings", "completed");
    await step("object_storage", "not_applicable");
    await step("search_index_and_caches", "not_applicable");
    await step("llm_and_tts_processors", "not_applicable");
    await q.query("UPDATE deletion_requests SET status='completed', completed_at=now() WHERE id=$1", [req.id]);
    await q.query("INSERT INTO audit_events (actor_id, user_id, action) VALUES ($1,$1,'account.deleted')", [userId]);
    return render(q, req.id, note);
  });
}

export async function latestDeletion(db: Database, userId: string | null, subject: string, note: string): Promise<DeletionRequest> {
  return db.withSystem(async (q) => {
    const rows = await q.query<{ id: string }>(
      "SELECT id FROM deletion_requests WHERE auth_subject_hash=$1 ORDER BY requested_at DESC LIMIT 1",
      [subjectHash(subject)],
    );
    void userId;
    if (!rows[0]) throw notFound("Deletion request");
    return render(q, rows[0].id, note);
  });
}
