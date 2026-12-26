import { randomUUID } from "node:crypto";
import type { MemoryEdit, MemoryItem, MemoryItemData, MemoryListQuery, MemoryProposal } from "@peermindful/contracts";
import type { UserTx } from "../db/database.js";
import { AppError, notFound } from "../errors.js";
import { audit, conflict, decodeCursor, encodeCursor, iso, isoOrNull, isTombstoned, logChange, recordDelete } from "./common.js";

interface Row extends Omit<MemoryItem, "created_at" | "updated_at" | "retention_until"> {
  created_at: Date; updated_at: Date; retention_until: Date | null; created_raw: string;
}
const COLS = "id, type, content, status, sensitivity, source_ids, confidence, retention_until, version, created_at, updated_at, created_at::text AS created_raw";
const toItem = (r: Row): MemoryItem => ({
  id: r.id, type: r.type, content: r.content, status: r.status, sensitivity: r.sensitivity, source_ids: r.source_ids,
  confidence: r.confidence, retention_until: isoOrNull(r.retention_until), version: r.version, created_at: iso(r.created_at), updated_at: iso(r.updated_at),
});

/* ------------------------------------------------------- sensitive guard */

type Sensitivity = MemoryItem["sensitivity"];
const RANK: Record<Sensitivity, number> = { ordinary_personal_reflection: 0, sensitive_personal: 1, restricted: 2 };

/**
 * Safety-event vocabulary. Crisis content is handled by the safety policy (restricted access, minimum retention,
 * separate security policy; PRD 9.1), never stored as an ordinary memory.
 */
const RESTRICTED = /\b(suicid\w*|self[- ]?harm\w*|kill(ing)? myself|end(ing)? my life|abuse report)\b/i;
/**
 * Sensitive personal categories (PRD 9.4/9.5, rule 09): health and diagnoses, sexuality and gender identity, religion,
 * politics, immigration and criminal history. A heuristic over English text. It only ever raises sensitivity, so a
 * client or an agent cannot under-declare; it is not a diagnosis detector and never labels the user.
 */
const SENSITIVE = new RegExp(
  "\\b(diagnos(ed|is|es)|psychiatr\\w*|psycholog(ist|ical disorder)|therap(y|ist)|medication|antidepressant\\w*|bipolar|schizophren\\w*|adhd|autis(m|tic)|ptsd|" +
    "anxiety disorder|depress(ion|ed)|eating disorder|anorexi\\w*|bulimi\\w*|cancer|hiv|pregnan\\w*|miscarriage|abortion|chronic (illness|pain)|disabilit\\w*|" +
    "gay|lesbian|bisexual|transgender|queer|sexual orientation|gender identity|" +
    "religio\\w*|church|mosque|synagogue|temple|atheis\\w*|" +
    "political (party|views?)|vote[ds]? for|immigration status|visa status|asylum|criminal record|arrest(ed)?|convict(ed|ion)|trade union)\\b",
  "i",
);

export function classifySensitivity(content: string): Sensitivity {
  if (RESTRICTED.test(content)) return "restricted";
  if (SENSITIVE.test(content)) return "sensitive_personal";
  return "ordinary_personal_reflection";
}

/** Effective sensitivity is the higher of what the caller declared and what the content shows. */
export function effectiveSensitivity(declared: Sensitivity, content: string): Sensitivity {
  const seen = classifySensitivity(content);
  return RANK[seen] > RANK[declared] ? seen : declared;
}

function guardOrThrow(s: Sensitivity): void {
  if (s === "restricted") {
    throw new AppError("validation_failed", "Restricted information is not stored as memory", { issues: [{ path: "sensitivity", code: "restricted_not_storable" }] });
  }
}

/* ----------------------------------------------------------------- reads */

export async function findMemory(tx: UserTx, id: string): Promise<MemoryItem | null> {
  const r = await tx.query<Row>(`SELECT ${COLS} FROM memory_items WHERE user_id=$1 AND id=$2`, [tx.userId, id]);
  return r[0] ? toItem(r[0]) : null;
}
export async function getMemory(tx: UserTx, id: string): Promise<MemoryItem> {
  const m = await findMemory(tx, id);
  if (!m) throw notFound("Memory");
  return m;
}

type KeysetCursor = { c: string; i: string };
const isKeyset = (v: unknown): v is KeysetCursor => typeof v === "object" && v !== null && typeof (v as KeysetCursor).c === "string" && typeof (v as KeysetCursor).i === "string" && /^[0-9a-f-]{36}$/.test((v as KeysetCursor).i);

/** Newest first. Without a status filter, rejected memories are omitted. */
export async function listMemory(tx: UserTx, q: MemoryListQuery) {
  const params: unknown[] = [tx.userId];
  let where = "user_id=$1";
  if (q.status) { params.push(q.status); where += ` AND status=$${params.length}`; } else where += " AND status IN ('active','pending_approval')";
  if (q.type) { params.push(q.type); where += ` AND type=$${params.length}`; }
  if (q.sensitivity) { params.push(q.sensitivity); where += ` AND sensitivity=$${params.length}`; }
  if (q.source_id) { params.push([q.source_id]); where += ` AND source_ids @> $${params.length}::uuid[]`; }
  if (q.cursor) {
    const c = decodeCursor(q.cursor, isKeyset);
    params.push(c.c, c.i);
    where += ` AND (created_at, id) < ($${params.length - 1}::timestamptz, $${params.length}::uuid)`;
  }
  params.push(q.limit + 1);
  const rows = await tx.query<Row>(`SELECT ${COLS} FROM memory_items WHERE ${where} ORDER BY created_at DESC, id DESC LIMIT $${params.length}`, params);
  const page = rows.slice(0, q.limit);
  const last = page[page.length - 1];
  return { items: page.map(toItem), next_cursor: rows.length > q.limit && last ? encodeCursor({ c: last.created_raw, i: last.id }) : null };
}

/* ---------------------------------------------------------------- writes */

type Status = MemoryItem["status"];

/** Embeddings describe the old content; they are removed and rebuilt by the indexer when needed. */
async function dropEmbedding(tx: UserTx, id: string): Promise<void> {
  await tx.query("DELETE FROM memory_embeddings WHERE user_id=$1 AND memory_id=$2", [tx.userId, id]);
}

/**
 * REST create/propose. Sensitive content is stored as `pending_approval`: it needs the user's explicit confirmation
 * before it counts as an active memory (PRD 7.5: no silent persistence of sensitive inferences).
 */
export async function createMemory(tx: UserTx, input: MemoryProposal): Promise<MemoryItem> {
  const id = input.id ?? randomUUID();
  if (await isTombstoned(tx, tx.userId, "memory_item", id)) throw new AppError("version_conflict", "This id was deleted and cannot be reused");
  const existing = await findMemory(tx, id);
  if (existing) throw conflict("A memory with this id already exists", existing);
  const data = input as MemoryItemData & { id?: string };
  const sensitivity = effectiveSensitivity(data.sensitivity ?? "ordinary_personal_reflection", data.content);
  guardOrThrow(sensitivity);
  const status: Status = sensitivity === "ordinary_personal_reflection" ? "active" : "pending_approval";
  await tx.query(
    `INSERT INTO memory_items (id, user_id, type, content, status, sensitivity, source_ids, retention_until) VALUES ($1,$2,$3,$4,$5,$6,$7::uuid[],$8)`,
    [id, tx.userId, data.type, data.content, status, sensitivity, data.source_ids ?? [], data.retention_until ?? null],
  );
  await logChange(tx, tx.userId, "memory_item", id, "upsert", 1);
  return getMemory(tx, id);
}

export async function editMemory(tx: UserTx, id: string, input: MemoryEdit): Promise<MemoryItem> {
  const cur = await getMemory(tx, id);
  if (cur.version !== input.version) throw conflict("Memory was changed elsewhere", cur);
  const next = {
    type: input.type ?? cur.type,
    content: input.content ?? cur.content,
    sensitivity: input.sensitivity ?? cur.sensitivity,
    source_ids: input.source_ids ?? cur.source_ids,
    retention_until: input.retention_until === undefined ? cur.retention_until : input.retention_until,
  };
  const reclassify = input.content !== undefined || input.sensitivity !== undefined;
  const sensitivity = reclassify ? effectiveSensitivity(next.sensitivity, next.content) : next.sensitivity;
  guardOrThrow(sensitivity);
  // New or raised sensitivity needs a fresh confirmation; a rejected memory stays rejected until confirmed.
  const status: Status = reclassify && sensitivity !== "ordinary_personal_reflection" && cur.status === "active" && sensitivity !== cur.sensitivity ? "pending_approval" : cur.status;
  await tx.query(
    `UPDATE memory_items SET type=$3, content=$4, sensitivity=$5, status=$6, source_ids=$7::uuid[], retention_until=$8, version=version+1, updated_at=now() WHERE user_id=$1 AND id=$2`,
    [tx.userId, id, next.type, next.content, sensitivity, status, next.source_ids, next.retention_until],
  );
  if (input.content !== undefined && input.content !== cur.content) await dropEmbedding(tx, id);
  await logChange(tx, tx.userId, "memory_item", id, "upsert", cur.version + 1);
  return getMemory(tx, id);
}

async function setStatus(tx: UserTx, id: string, version: number, to: Status, action: string): Promise<MemoryItem> {
  const cur = await getMemory(tx, id);
  if (cur.status === to) return cur; // idempotent
  if (cur.version !== version) throw conflict("Memory was changed elsewhere", cur);
  await tx.query("UPDATE memory_items SET status=$3, version=version+1, updated_at=now() WHERE user_id=$1 AND id=$2", [tx.userId, id, to]);
  if (to === "rejected") await dropEmbedding(tx, id);
  await logChange(tx, tx.userId, "memory_item", id, "upsert", cur.version + 1);
  await audit(tx, tx.userId, action, "memory_item", id);
  return getMemory(tx, id);
}
export const confirmMemory = (tx: UserTx, id: string, version: number) => setStatus(tx, id, version, "active", "memory.confirmed");
export const rejectMemory = (tx: UserTx, id: string, version: number) => setStatus(tx, id, version, "rejected", "memory.rejected");

export type MemoryUpsertOutcome = { status: "applied"; item: MemoryItem } | { status: "conflict"; item: MemoryItem } | { status: "superseded" };

/**
 * Sync path upsert (offline clients). Same guard as REST: restricted content is rejected, sensitive content is held as
 * `pending_approval`. Delete wins: an upsert for a tombstoned id never resurrects the memory.
 */
export async function upsertMemory(tx: UserTx, id: string, baseVersion: number | null, data: MemoryItemData): Promise<MemoryUpsertOutcome> {
  if (await isTombstoned(tx, tx.userId, "memory_item", id)) return { status: "superseded" };
  const cur = await findMemory(tx, id);
  const d = { source_ids: [] as string[], retention_until: null, ...data };
  const sensitivity = effectiveSensitivity(data.sensitivity ?? "ordinary_personal_reflection", d.content);
  guardOrThrow(sensitivity);
  if (!cur) {
    const status: Status = sensitivity === "ordinary_personal_reflection" ? "active" : "pending_approval";
    await tx.query(
      `INSERT INTO memory_items (id, user_id, type, content, status, sensitivity, source_ids, retention_until) VALUES ($1,$2,$3,$4,$5,$6,$7::uuid[],$8)`,
      [id, tx.userId, d.type, d.content, status, sensitivity, d.source_ids, d.retention_until ?? null],
    );
    await logChange(tx, tx.userId, "memory_item", id, "upsert", 1);
    return { status: "applied", item: (await findMemory(tx, id))! };
  }
  if (baseVersion !== cur.version) return { status: "conflict", item: cur };
  const status: Status = sensitivity !== "ordinary_personal_reflection" && sensitivity !== cur.sensitivity && cur.status === "active" ? "pending_approval" : cur.status;
  await tx.query(
    `UPDATE memory_items SET type=$3, content=$4, sensitivity=$5, status=$6, source_ids=$7::uuid[], retention_until=$8, version=version+1, updated_at=now() WHERE user_id=$1 AND id=$2`,
    [tx.userId, id, d.type, d.content, sensitivity, status, d.source_ids, d.retention_until ?? null],
  );
  if (d.content !== cur.content) await dropEmbedding(tx, id);
  await logChange(tx, tx.userId, "memory_item", id, "upsert", cur.version + 1);
  return { status: "applied", item: (await findMemory(tx, id))! };
}

/** Always succeeds, even for ids never seen: the tombstone makes later stale upserts lose. Embeddings cascade. */
export async function deleteMemory(tx: UserTx, id: string): Promise<"applied" | "noop"> {
  const cur = await findMemory(tx, id);
  if (!cur) {
    if (await isTombstoned(tx, tx.userId, "memory_item", id)) return "noop";
    await recordDelete(tx, tx.userId, "memory_item", id, 1);
    return "applied";
  }
  // memory_embeddings references memory_items with ON DELETE CASCADE; the explicit delete keeps the intent visible.
  await dropEmbedding(tx, id);
  await tx.query("DELETE FROM memory_items WHERE user_id=$1 AND id=$2", [tx.userId, id]);
  await recordDelete(tx, tx.userId, "memory_item", id, cur.version + 1);
  await audit(tx, tx.userId, "memory.deleted", "memory_item", id);
  return "applied";
}
