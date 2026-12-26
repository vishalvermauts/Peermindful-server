import type { UserTx } from "../db/database.js";

/**
 * Called in the transaction that deletes check-ins or messages: nothing derived from them may be used again (KI-115).
 * Patterns that cite one are removed (their wording was written from it), a daily page that cites one is withdrawn, a
 * cached time travel reading is dropped and a stored copy of a request response is emptied. Kept memories stay (PRD 7.5).
 */
export async function forgetSources(tx: UserTx, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return;
  const params = [tx.userId, [...ids]];
  await tx.query("DELETE FROM pattern_hypotheses WHERE user_id=$1 AND evidence_ids && $2::uuid[]", params);
  await tx.query("UPDATE insights SET withdrawn_at = now() WHERE user_id=$1 AND withdrawn_at IS NULL AND evidence_ids && $2::uuid[]", params);
  await tx.query("DELETE FROM time_machine_readings WHERE user_id=$1 AND evidence_ids && $2::uuid[]", params);
  // The weekly review's prose is emptied; it is written again from what is left when next opened.
  await tx.query("UPDATE weekly_reviews SET content = NULL, evidence_ids = '{}' WHERE user_id=$1 AND evidence_ids && $2::uuid[]", params);
  await tx.query("UPDATE idempotency_keys SET response_body = NULL WHERE user_id=$1 AND entity_type='check_in' AND entity_id = ANY($2::uuid[]) AND status_code <> 204", params);
}

/**
 * Called in the transaction that deletes a goal (with its steps): stored text written from them goes too (KI-127).
 * A weekly review records the goals and steps it was given, so it is emptied and written again when next opened; one
 * written before that was recorded cannot be told apart and is emptied as well.
 */
export async function forgetGoal(tx: UserTx, goalId: string, stepIds: readonly string[]): Promise<void> {
  const ids = [goalId, ...stepIds];
  await forgetSources(tx, ids);
  await emptyReviews(tx, ids);
}

/**
 * Called in the transaction that deletes one step. Daily pages and Time travel readings cite the goal, not the step, so
 * only those of that goal that quote the step's title are withdrawn or dropped.
 */
export async function forgetStep(tx: UserTx, goalId: string, stepId: string, title: string): Promise<void> {
  // Compared inside the stored JSON, so the title is escaped the way it is there.
  const params = [tx.userId, goalId, JSON.stringify(title).slice(1, -1).toLowerCase()];
  await tx.query(
    `UPDATE insights SET withdrawn_at = now() WHERE user_id=$1 AND withdrawn_at IS NULL AND $2::uuid = ANY(evidence_ids)
       AND strpos(lower(concat(to_jsonb(content)::text, to_jsonb(why)::text, today_card::text)), $3) > 0`, params);
  await tx.query("DELETE FROM time_machine_readings WHERE user_id=$1 AND $2::uuid = ANY(evidence_ids) AND strpos(lower(reading::text), $3) > 0", params);
  await emptyReviews(tx, [stepId]);
}

async function emptyReviews(tx: UserTx, sourceIds: readonly string[]): Promise<void> {
  await tx.query(
    `UPDATE weekly_reviews SET content = NULL, evidence_ids = '{}'
     WHERE user_id=$1 AND content IS NOT NULL AND (NOT content ? 'sources' OR content->'sources' ?| $2::text[])`,
    [tx.userId, [...sourceIds]],
  );
}
