import type { SyncChange, SyncMutation, SyncMutationResult, SyncMutationsRequest } from "@peermindful/contracts";
import type { UserTx } from "../db/database.js";
import { AppError } from "../errors.js";
import { iso, type EntityType } from "./common.js";
import { deleteGoal, deleteStep, createGoal, createStep, findGoal, findStep, updateGoal, updateStep } from "./goals.js";
import { deleteMemory, findMemory, upsertMemory } from "./memory.js";
import { getProfile, updateProfile } from "./profile.js";

const encode = (seq: number) => Buffer.from(`v1:${seq}`, "utf8").toString("base64url");
function decode(cursor: string | undefined): number {
  if (cursor === undefined) return 0;
  const m = /^v1:(\d{1,15})$/.exec(Buffer.from(cursor, "base64url").toString("utf8"));
  if (!m?.[1]) throw new AppError("validation_failed", "Invalid cursor");
  return Number(m[1]);
}

async function currentState(tx: UserTx, entity: EntityType, id: string): Promise<{ version: number } | null> {
  switch (entity) {
    case "profile": return id === tx.userId ? await getProfile(tx) : null;
    case "goal": return findGoal(tx, id);
    case "goal_step": return findStep(tx, id);
    case "memory_item": return findMemory(tx, id);
  }
}

/**
 * Incremental changes after `cursor`. The log is reference-only, so each entry is resolved against current state:
 * an entity that still exists is sent as an upsert of its latest copy, otherwise as a delete. Repeated entries for
 * one entity within a page collapse into one.
 */
export async function getChanges(tx: UserTx, q: { cursor?: string | undefined; limit: number }) {
  const after = decode(q.cursor);
  const rows = await tx.query<{ seq: number; entity_type: EntityType; entity_id: string; version: number; changed_at: Date }>(
    "SELECT seq, entity_type, entity_id, version, changed_at FROM sync_changes WHERE user_id=$1 AND seq > $2 ORDER BY seq LIMIT $3",
    [tx.userId, after, q.limit + 1],
  );
  const page = rows.slice(0, q.limit);
  const latest = new Map<string, (typeof page)[number]>();
  for (const r of page) {
    const key = `${r.entity_type}:${r.entity_id}`;
    latest.delete(key);
    latest.set(key, r);
  }
  const changes: SyncChange[] = [];
  for (const r of latest.values()) {
    const data = await currentState(tx, r.entity_type, r.entity_id);
    if (data) changes.push({ op: "upsert", entity: r.entity_type, id: r.entity_id, version: data.version, changed_at: iso(r.changed_at), data } as SyncChange);
    else changes.push({ op: "delete", entity: r.entity_type, id: r.entity_id, version: r.version, changed_at: iso(r.changed_at) });
  }
  const lastSeq = page[page.length - 1]?.seq ?? after;
  return { changes, next_cursor: encode(lastSeq), has_more: rows.length > q.limit };
}

type Result = SyncMutationResult;
const rejected = (m: SyncMutation, entity: EntityType, id: string, code: string, message: string): Result => ({
  mutation_id: m.mutation_id, status: "rejected", entity, id, version: null, server: null, error: { code, message },
});

async function apply(tx: UserTx, m: SyncMutation): Promise<Result> {
  const ok = (entity: EntityType, id: string, item: { version: number }, status: Result["status"] = "applied"): Result => ({
    mutation_id: m.mutation_id, status, entity, id, version: item.version, server: status === "applied" ? (item as Result["server"]) : null, error: null,
  });
  const gone = (entity: EntityType, id: string, status: "applied" | "noop"): Result => ({ mutation_id: m.mutation_id, status, entity, id, version: null, server: null, error: null });
  switch (m.kind) {
    case "profile.update": return ok("profile", tx.userId, await updateProfile(tx, m.fields));
    case "goal.create": return ok("goal", m.data.id, await createGoal(tx, m.data));
    case "goal.update": return ok("goal", m.id, await updateGoal(tx, m.id, m.fields));
    case "goal.delete": return gone("goal", m.id, await deleteGoal(tx, m.id, null));
    case "goal_step.create": return ok("goal_step", m.data.id, await createStep(tx, m.goal_id, m.data));
    case "goal_step.update": return ok("goal_step", m.id, await updateStep(tx, null, m.id, m.fields));
    case "goal_step.delete": return gone("goal_step", m.id, await deleteStep(tx, null, m.id, null));
    case "memory_item.upsert": {
      const o = await upsertMemory(tx, m.id, m.base_version, m.data);
      if (o.status === "superseded") return { mutation_id: m.mutation_id, status: "superseded", entity: "memory_item", id: m.id, version: null, server: null, error: null };
      if (o.status === "conflict") return { mutation_id: m.mutation_id, status: "conflict", entity: "memory_item", id: m.id, version: o.item.version, server: o.item, error: null };
      return ok("memory_item", m.id, o.item);
    }
    case "memory_item.delete": return gone("memory_item", m.id, await deleteMemory(tx, m.id));
  }
}

function target(m: SyncMutation, userId: string): { entity: EntityType; id: string } {
  const entity = m.kind.split(".")[0] as EntityType;
  if (m.kind === "profile.update") return { entity, id: userId };
  if ("data" in m && "id" in m.data && typeof m.data.id === "string") return { entity, id: m.data.id };
  return { entity, id: (m as { id: string }).id };
}

/**
 * Applies a batch. Each mutation runs in its own savepoint and is recorded by `mutation_id`, so redelivery returns
 * the stored result without re-applying. Per-entity policy: version mismatches report `conflict` with the server
 * copy and change nothing; memory deletes win over stale upserts (`superseded`).
 */
export async function applyMutations(tx: UserTx, req: SyncMutationsRequest): Promise<{ results: Result[] }> {
  const results: Result[] = [];
  for (const m of req.mutations) {
    const prior = await tx.query<{ result: Result }>("SELECT result FROM sync_mutations WHERE user_id=$1 AND mutation_id=$2", [tx.userId, m.mutation_id]);
    if (prior[0]) { results.push(prior[0].result); continue; }
    const t = target(m, tx.userId);
    await tx.query("SAVEPOINT mutation");
    let result: Result;
    try {
      result = await apply(tx, m);
      await tx.query("RELEASE SAVEPOINT mutation");
    } catch (e) {
      await tx.query("ROLLBACK TO SAVEPOINT mutation");
      if (!(e instanceof AppError)) throw e;
      if (e.code === "version_conflict") {
        const server = (e.details?.["server"] ?? null) as Result["server"];
        result = { mutation_id: m.mutation_id, status: server ? "conflict" : "rejected", entity: t.entity, id: t.id, version: server ? (server as { version: number }).version : null, server, error: server ? null : { code: e.code, message: e.message } };
      } else {
        result = rejected(m, t.entity, t.id, e.code, e.message);
      }
    }
    // Ledger insert is not subject to rollback: only deterministic outcomes are stored.
    await tx.query(
      "INSERT INTO sync_mutations (user_id, mutation_id, entity_type, entity_id, result) VALUES ($1,$2,$3,$4,$5::jsonb)",
      [tx.userId, m.mutation_id, t.entity, t.id, JSON.stringify(result)],
    );
    results.push(result);
  }
  return { results };
}
