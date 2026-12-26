import type { Goal, GoalCreate, GoalStep, GoalStepCreate, GoalStepUpdate, GoalUpdate } from "@peermindful/contracts";
import { randomUUID } from "node:crypto";
import type { UserTx } from "../db/database.js";
import { AppError, notFound } from "../errors.js";
import { conflict, decodeCursor, encodeCursor, iso, isoOrNull, isTombstoned, logChange, recordDelete } from "./common.js";
import { forgetGoal, forgetStep } from "./forget.js";

const GOAL_COLS = `id, title, reason, status, to_char(target_date,'YYYY-MM-DD') AS target_date, priority, version, completed_at, created_at, updated_at, created_at::text AS created_raw`;
const STEP_COLS = `id, goal_id, title, scheduled_at, status, completed_at, version, created_at, updated_at, created_at::text AS created_raw`;

interface GoalRow extends Omit<Goal, "completed_at" | "created_at" | "updated_at"> {
  completed_at: Date | null; created_at: Date; updated_at: Date; created_raw: string;
}
interface StepRow extends Omit<GoalStep, "scheduled_at" | "completed_at" | "created_at" | "updated_at"> {
  scheduled_at: Date | null; completed_at: Date | null; created_at: Date; updated_at: Date; created_raw: string;
}
const toGoal = (r: GoalRow): Goal => ({
  id: r.id, title: r.title, reason: r.reason, status: r.status, target_date: r.target_date, priority: r.priority, version: r.version,
  completed_at: isoOrNull(r.completed_at), created_at: iso(r.created_at), updated_at: iso(r.updated_at),
});
const toStep = (r: StepRow): GoalStep => ({
  id: r.id, goal_id: r.goal_id, title: r.title, scheduled_at: isoOrNull(r.scheduled_at), status: r.status, completed_at: isoOrNull(r.completed_at),
  version: r.version, created_at: iso(r.created_at), updated_at: iso(r.updated_at),
});

type KeysetCursor = { c: string; i: string };
const isKeyset = (v: unknown): v is KeysetCursor => typeof v === "object" && v !== null && typeof (v as KeysetCursor).c === "string" && typeof (v as KeysetCursor).i === "string" && /^[0-9a-f-]{36}$/.test((v as KeysetCursor).i);

export async function findGoal(tx: UserTx, id: string): Promise<Goal | null> {
  const r = await tx.query<GoalRow>(`SELECT ${GOAL_COLS} FROM goals WHERE user_id=$1 AND id=$2`, [tx.userId, id]);
  return r[0] ? toGoal(r[0]) : null;
}
export async function getGoal(tx: UserTx, id: string): Promise<Goal> {
  const g = await findGoal(tx, id);
  if (!g) throw notFound("Goal");
  return g;
}

export async function listGoals(tx: UserTx, q: { cursor?: string | undefined; limit: number; status?: string | undefined }) {
  const params: unknown[] = [tx.userId];
  let where = "user_id=$1";
  if (q.status) { params.push(q.status); where += ` AND status=$${params.length}`; }
  if (q.cursor) {
    const c = decodeCursor(q.cursor, isKeyset);
    params.push(c.c, c.i);
    where += ` AND (created_at, id) > ($${params.length - 1}::timestamptz, $${params.length}::uuid)`;
  }
  params.push(q.limit + 1);
  const rows = await tx.query<GoalRow>(`SELECT ${GOAL_COLS} FROM goals WHERE ${where} ORDER BY created_at, id LIMIT $${params.length}`, params);
  const page = rows.slice(0, q.limit);
  const last = page[page.length - 1];
  return { items: page.map(toGoal), next_cursor: rows.length > q.limit && last ? encodeCursor({ c: last.created_raw, i: last.id }) : null };
}

export async function createGoal(tx: UserTx, input: GoalCreate): Promise<Goal> {
  const id = input.id ?? randomUUID();
  if (await isTombstoned(tx, tx.userId, "goal", id)) throw new AppError("version_conflict", "This id was deleted and cannot be reused");
  const r = await tx.query<{ version: number }>(
    `INSERT INTO goals (id, user_id, title, reason, target_date, priority) VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT (user_id, id) DO NOTHING RETURNING version`,
    [id, tx.userId, input.title, input.reason ?? null, input.target_date ?? null, input.priority ?? "medium"],
  );
  if (!r[0]) throw conflict("A goal with this id already exists", await getGoal(tx, id));
  await logChange(tx, tx.userId, "goal", id, "upsert", r[0].version);
  return getGoal(tx, id);
}

export async function updateGoal(tx: UserTx, id: string, input: GoalUpdate): Promise<Goal> {
  const params: unknown[] = [tx.userId, id, input.version];
  const sets: string[] = [];
  const add = (col: string, v: unknown) => { params.push(v); sets.push(`${col} = $${params.length}`); };
  if (input.title !== undefined) add("title", input.title);
  if (input.reason !== undefined) add("reason", input.reason);
  if (input.target_date !== undefined) add("target_date", input.target_date);
  if (input.priority !== undefined) add("priority", input.priority);
  if (input.status !== undefined) {
    add("status", input.status);
    add("completed_at", input.status === "completed" ? new Date() : null);
  }
  const r = await tx.query<{ version: number }>(
    `UPDATE goals SET ${sets.join(", ")}, version = version + 1, updated_at = now() WHERE user_id=$1 AND id=$2 AND version=$3 RETURNING version`,
    params,
  );
  if (!r[0]) {
    const cur = await findGoal(tx, id);
    if (!cur) throw notFound("Goal");
    throw conflict("Goal was changed elsewhere", cur);
  }
  await logChange(tx, tx.userId, "goal", id, "upsert", r[0].version);
  return getGoal(tx, id);
}

/** Deletes the goal and its steps, leaving tombstones for both. `version` null = unconditional (sync). */
export async function deleteGoal(tx: UserTx, id: string, version: number | null): Promise<"applied" | "noop"> {
  const cur = await findGoal(tx, id);
  if (!cur) {
    if (await isTombstoned(tx, tx.userId, "goal", id)) return "noop";
    if (version === null) { await recordDelete(tx, tx.userId, "goal", id, 1); return "applied"; }
    throw notFound("Goal");
  }
  if (version !== null && cur.version !== version) throw conflict("Goal was changed elsewhere", cur);
  const steps = await tx.query<{ id: string; version: number }>("SELECT id, version FROM goal_steps WHERE user_id=$1 AND goal_id=$2", [tx.userId, id]);
  for (const s of steps) await recordDelete(tx, tx.userId, "goal_step", s.id, s.version + 1);
  await tx.query("DELETE FROM goals WHERE user_id=$1 AND id=$2", [tx.userId, id]);
  await forgetGoal(tx, id, steps.map((s) => s.id));
  await recordDelete(tx, tx.userId, "goal", id, cur.version + 1);
  return "applied";
}

/* ----------------------------------------------------------------- steps */

export async function findStep(tx: UserTx, id: string): Promise<GoalStep | null> {
  const r = await tx.query<StepRow>(`SELECT ${STEP_COLS} FROM goal_steps WHERE user_id=$1 AND id=$2`, [tx.userId, id]);
  return r[0] ? toStep(r[0]) : null;
}

export async function listSteps(tx: UserTx, goalId: string, q: { cursor?: string | undefined; limit: number }) {
  await getGoal(tx, goalId);
  const params: unknown[] = [tx.userId, goalId];
  let where = "user_id=$1 AND goal_id=$2";
  if (q.cursor) {
    const c = decodeCursor(q.cursor, isKeyset);
    params.push(c.c, c.i);
    where += ` AND (created_at, id) > ($3::timestamptz, $4::uuid)`;
  }
  params.push(q.limit + 1);
  const rows = await tx.query<StepRow>(`SELECT ${STEP_COLS} FROM goal_steps WHERE ${where} ORDER BY created_at, id LIMIT $${params.length}`, params);
  const page = rows.slice(0, q.limit);
  const last = page[page.length - 1];
  return { items: page.map(toStep), next_cursor: rows.length > q.limit && last ? encodeCursor({ c: last.created_raw, i: last.id }) : null };
}

export async function createStep(tx: UserTx, goalId: string, input: GoalStepCreate): Promise<GoalStep> {
  await getGoal(tx, goalId);
  const id = input.id ?? randomUUID();
  if (await isTombstoned(tx, tx.userId, "goal_step", id)) throw new AppError("version_conflict", "This id was deleted and cannot be reused");
  const r = await tx.query<{ version: number }>(
    `INSERT INTO goal_steps (id, user_id, goal_id, title, scheduled_at) VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (user_id, id) DO NOTHING RETURNING version`,
    [id, tx.userId, goalId, input.title, input.scheduled_at ?? null],
  );
  if (!r[0]) throw conflict("A step with this id already exists", await findStep(tx, id));
  await logChange(tx, tx.userId, "goal_step", id, "upsert", r[0].version);
  const s = await findStep(tx, id);
  return s!;
}

export async function updateStep(tx: UserTx, goalId: string | null, id: string, input: GoalStepUpdate): Promise<GoalStep> {
  const params: unknown[] = [tx.userId, id, input.version];
  const sets: string[] = [];
  const add = (col: string, v: unknown) => { params.push(v); sets.push(`${col} = $${params.length}`); };
  if (input.title !== undefined) add("title", input.title);
  if (input.scheduled_at !== undefined) add("scheduled_at", input.scheduled_at);
  if (input.status !== undefined) {
    add("status", input.status);
    add("completed_at", input.status === "done" ? new Date() : null);
  }
  let scope = "";
  if (goalId) { params.push(goalId); scope = ` AND goal_id=$${params.length}`; }
  const r = await tx.query<{ version: number }>(
    `UPDATE goal_steps SET ${sets.join(", ")}, version = version + 1, updated_at = now() WHERE user_id=$1 AND id=$2 AND version=$3${scope} RETURNING version`,
    params,
  );
  if (!r[0]) {
    const cur = await findStep(tx, id);
    if (!cur || (goalId && cur.goal_id !== goalId)) throw notFound("Step");
    throw conflict("Step was changed elsewhere", cur);
  }
  await logChange(tx, tx.userId, "goal_step", id, "upsert", r[0].version);
  return (await findStep(tx, id))!;
}

export async function deleteStep(tx: UserTx, goalId: string | null, id: string, version: number | null): Promise<"applied" | "noop"> {
  const cur = await findStep(tx, id);
  if (!cur || (goalId && cur.goal_id !== goalId)) {
    if (!cur && (await isTombstoned(tx, tx.userId, "goal_step", id))) return "noop";
    if (!cur && version === null) { await recordDelete(tx, tx.userId, "goal_step", id, 1); return "applied"; }
    throw notFound("Step");
  }
  if (version !== null && cur.version !== version) throw conflict("Step was changed elsewhere", cur);
  await tx.query("DELETE FROM goal_steps WHERE user_id=$1 AND id=$2", [tx.userId, id]);
  await forgetStep(tx, cur.goal_id, id, cur.title);
  await recordDelete(tx, tx.userId, "goal_step", id, cur.version + 1);
  return "applied";
}
