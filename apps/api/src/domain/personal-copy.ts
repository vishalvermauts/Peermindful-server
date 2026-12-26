import { createHash } from "node:crypto";
import type { NatureEssay, SeasonView } from "@peermindful/intelligence";
import type { UserTx } from "../db/database.js";
import type { LayerEntry } from "./personal-cache.js";
import { consumerThemeId, type LayerDeps } from "./personal-layers.js";

/**
 * Durable store for the model-written copy of the personal layers (migration 0012, KI-078).
 *
 * The in-memory layer cache lives for a day per process, so copy kept only there was written again after every restart,
 * every expiry and on every API instance: the same period showed a new title each day. Copy is now written once per
 * birth-input version, engine profile and ruleset, and read back into the cache entry on a miss. Keys are opaque hashes
 * (never engine vocabulary, rule 16). Rows are erased with the birth data (timing.ts) and cascade on account deletion;
 * period rows are purged by the calculation worker once the period has ended.
 */

export interface CopyScope {
  readonly version: number;
  readonly profile: string;
  readonly ruleset: string;
}

type Scope = "nature" | "season" | "essay";

export interface CopyItem {
  readonly scope: Scope;
  readonly itemKey: string;
  readonly copy: object;
  /** The period's last day, for period rows only. */
  readonly validUntil: string | null;
}

/** Opaque storage key of a period: its start date and theme, hashed. */
export const seasonCopyKey = (s: Pick<SeasonView, "startDate" | "themeId">): string =>
  `ss_${createHash("sha256").update(`season:${s.startDate}|${s.themeId}`).digest("hex").slice(0, 16)}`;

/** The in-memory key the cache entry uses for a period's copy. */
export const seasonKey = (s: Pick<SeasonView, "startDate" | "themeId">): string => `${s.startDate}|${s.themeId}`;

/** The scope copy is stored under for a ready layer read. */
export async function copyScope(deps: LayerDeps, version: number, profile: string): Promise<CopyScope> {
  await deps.engine.ready();
  return { version, profile, ruleset: deps.engine.profileMeta(profile as Parameters<LayerDeps["engine"]["profileMeta"]>[0]).rulesetVersion };
}

const isText = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;
const ESSAY_FIELDS = ["overview", "work", "relationships", "lowEnergy", "leanInto", "watchFor"] as const;

function titleBody(v: unknown): { title: string; body: string } | null {
  const o = v as { title?: unknown; body?: unknown } | null;
  return o !== null && typeof o === "object" && isText(o.title) && isText(o.body) ? { title: o.title, body: o.body } : null;
}

function essayOf(v: unknown): NatureEssay | null {
  const o = v as Record<string, unknown> | null;
  if (o === null || typeof o !== "object") return null;
  if (!ESSAY_FIELDS.every((f) => isText(o[f]))) return null;
  const q = o.questions;
  if (!Array.isArray(q) || q.length !== 2 || !q.every(isText)) return null;
  return {
    overview: o.overview as string, work: o.work as string, relationships: o.relationships as string, lowEnergy: o.lowEnergy as string,
    leanInto: o.leanInto as string, watchFor: o.watchFor as string, questions: [q[0] as string, q[1] as string],
  };
}

/**
 * Fills the entry with stored copy for the items it does not hold yet. Stored copy was validated when written; a row that
 * no longer has the expected shape is ignored (the item is then written again). Nature copy is all-or-nothing, as served.
 */
export async function loadStoredCopy(tx: UserTx, entry: LayerEntry, s: CopyScope): Promise<void> {
  const rows = await tx.query<{ scope: Scope; item_key: string; copy: unknown }>(
    "SELECT scope, item_key, copy FROM personal_copy WHERE user_id=$1 AND birth_input_version=$2 AND profile_id=$3 AND ruleset_version=$4",
    [tx.userId, s.version, s.profile, s.ruleset],
  );
  if (rows.length === 0) return;
  const byKey = new Map(rows.map((r) => [`${r.scope}:${r.item_key}`, r.copy]));

  for (const season of entry.seasons) {
    const key = seasonKey(season);
    if (entry.seasonCopy.has(key)) continue;
    const c = titleBody(byKey.get(`season:${seasonCopyKey(season)}`));
    if (c !== null) entry.seasonCopy.set(key, { key, ...c });
  }

  if (entry.natureCopy === undefined) {
    const copies = entry.nature.map((n) => ({ id: n.id, c: titleBody(byKey.get(`nature:${consumerThemeId(n.id)}`)) }));
    if (copies.length > 0 && copies.every((x) => x.c !== null)) entry.natureCopy = copies.map((x) => ({ id: x.id, ...(x.c as { title: string; body: string }) }));
  }

  for (const n of entry.nature) {
    if (entry.natureEssays.has(n.id)) continue;
    const e = essayOf(byKey.get(`essay:${consumerThemeId(n.id)}`));
    if (e !== null) entry.natureEssays.set(n.id, e);
  }
}

/**
 * Stores copy for the birth-input version it was written for. The first writer wins (a concurrent writer's rows are kept),
 * so callers read back with `loadStoredCopy`. Returns false, storing nothing, when the inputs were corrected or erased
 * meanwhile. The birth profile row is share-locked so an erase or correction waits for this transaction and then removes
 * these rows with the rest.
 */
export async function storeCopy(tx: UserTx, s: CopyScope, items: readonly CopyItem[]): Promise<boolean> {
  if (items.length === 0) return true;
  const current = (
    await tx.vault((q) => q.query<{ version: number }>("SELECT version FROM vault.birth_profiles WHERE user_id=$1 FOR SHARE", [tx.userId]))
  )[0];
  if (current?.version !== s.version) return false;
  for (const it of items) {
    await tx.query(
      `INSERT INTO personal_copy (user_id, birth_input_version, profile_id, ruleset_version, scope, item_key, copy, valid_until)
       VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::date) ON CONFLICT DO NOTHING`,
      [tx.userId, s.version, s.profile, s.ruleset, it.scope, it.itemKey, JSON.stringify(it.copy), it.validUntil],
    );
  }
  return true;
}
