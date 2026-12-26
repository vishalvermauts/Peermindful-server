import type { NatureCopy, NatureEssay, NatureView, SeasonCopy, SeasonView } from "@peermindful/intelligence";

/**
 * In-memory cache of the personal layers (nature themes and the season timeline) and of their model-written copy.
 *
 * The themes and seasons are computed on demand and not persisted. Model-written copy is also stored durably
 * (`personal-copy.ts`, migration 0012) so it stays the same across restarts; this cache holds it for fast reads. The user's
 * nature answers live in `nature_feedback`. An entry is keyed by user, birth-input version and
 * engine profile, lives for LAYER_TTL_MS and is evicted whenever the user's birth data or timing consent is erased or
 * corrected (`evictUserLayers`, called from the timing erase path). The cache is bounded (LRU) so memory cannot grow with
 * the user count. Birth-derived values exist here only in computed form (themes and seasons), never as birth inputs.
 */
export const LAYER_TTL_MS = 24 * 60 * 60 * 1000;
export const LAYER_CACHE_LIMIT = 500;

export interface LayerEntry {
  readonly userId: string;
  readonly version: number;
  readonly profile: string;
  readonly computedAt: number;
  /** First local day of the season timeline (YYYY-MM-DD). */
  readonly fromDate: string;
  /** Last day covered by the timeline (inclusive). */
  readonly coveredUntil: string;
  readonly nature: readonly NatureView[];
  /** Every trait of the profile, for the long chapters (`chapters.ts`). `nature` holds the few the member is shown. */
  readonly natureAll?: readonly NatureView[];
  readonly seasons: readonly SeasonView[];
  /** Model-written nature copy once validated; absent means the editorial seeds are shown. */
  natureCopy?: readonly NatureCopy[];
  /** Model-written season copy by season key (`startDate|themeId`); missing keys show the seed text. */
  readonly seasonCopy: Map<string, SeasonCopy>;
  /** Model-written deep essay by internal nature theme id; generated lazily on detail read. */
  readonly natureEssays: Map<string, NatureEssay>;
}

const entries = new Map<string, LayerEntry>();

export const layerKey = (userId: string, version: number, profile: string): string => `${userId}|${version}|${profile}`;

/** The entry for `key`, or undefined when missing or older than the TTL. A hit moves the entry to most-recently-used. */
export function getLayerEntry(key: string, nowMs: number): LayerEntry | undefined {
  const entry = entries.get(key);
  if (entry === undefined) return undefined;
  entries.delete(key);
  if (nowMs - entry.computedAt > LAYER_TTL_MS) return undefined;
  entries.set(key, entry);
  return entry;
}

export function putLayerEntry(key: string, entry: LayerEntry): void {
  entries.delete(key);
  entries.set(key, entry);
  while (entries.size > LAYER_CACHE_LIMIT) {
    const oldest = entries.keys().next().value;
    if (oldest === undefined) break;
    entries.delete(oldest);
  }
}

/** True when `entry` is still the cached entry for `key` (a write to an evicted or replaced entry is dropped). */
export const isCachedEntry = (key: string, entry: LayerEntry): boolean => entries.get(key) === entry;

/** Removes every entry of one user (birth data deleted, corrected, or timing consent revoked). Returns the count removed. */
export function evictUserLayers(userId: string): number {
  let removed = 0;
  for (const key of [...entries.keys()]) {
    if (key.startsWith(`${userId}|`)) {
      entries.delete(key);
      removed += 1;
    }
  }
  return removed;
}

/** Entry count, for tests and the health of the bound. */
export const layerCacheSize = (): number => entries.size;
/** Empties the cache. Tests only. */
export const clearLayerCache = (): void => entries.clear();
