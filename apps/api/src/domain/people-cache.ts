import type { DynamicKind, PeopleCopy, PeopleCatalogue } from "@peermindful/intelligence";

/**
 * In-memory cache of the People dynamics (STEP 3b): the ranked dynamics for one pair and, once validated, the model-written
 * copy. Nothing derived is persisted. An entry is keyed by user, the user's birth-input version, the person, the person's
 * version and the engine profile, lives for PEOPLE_CACHE_TTL_MS, and is evicted when the user's birth data or timing consent
 * is erased, or when a person is changed or deleted. The map is bounded (LRU), so memory does not grow with the user count.
 */
export const PEOPLE_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
export const PEOPLE_CACHE_LIMIT = 500;

export interface PeopleDynamicSeed {
  /** Opaque consumer id (`dy_` + 10 hex). */
  readonly id: string;
  readonly kind: DynamicKind;
  readonly title: string;
  readonly body: string;
}

export interface PeopleEntry {
  readonly userId: string;
  readonly computedAt: number;
  readonly dynamics: readonly PeopleDynamicSeed[];
  readonly catalogue: PeopleCatalogue;
  /** Model-written copy once validated; absent means the catalogue text is shown. */
  copy?: PeopleCopy;
}

const entries = new Map<string, PeopleEntry>();

export const peopleKey = (userId: string, userVersion: number, personId: string, personVersion: number, profile: string): string =>
  `${userId}|${userVersion}|${personId}|${personVersion}|${profile}`;

/** The entry for `key`, or undefined when missing or older than the TTL. A hit moves the entry to most-recently-used. */
export function getPeopleEntry(key: string, nowMs: number): PeopleEntry | undefined {
  const entry = entries.get(key);
  if (entry === undefined) return undefined;
  entries.delete(key);
  if (nowMs - entry.computedAt > PEOPLE_CACHE_TTL_MS) return undefined;
  entries.set(key, entry);
  return entry;
}

export function putPeopleEntry(key: string, entry: PeopleEntry): void {
  entries.delete(key);
  entries.set(key, entry);
  while (entries.size > PEOPLE_CACHE_LIMIT) {
    const oldest = entries.keys().next().value;
    if (oldest === undefined) break;
    entries.delete(oldest);
  }
}

/** True when `entry` is still the cached entry for `key` (a write to an evicted or replaced entry is dropped). */
export const isCachedPeopleEntry = (key: string, entry: PeopleEntry): boolean => entries.get(key) === entry;

/** Removes every entry of one user. Returns the count removed. */
export function evictUserPeople(userId: string): number {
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
export const peopleCacheSize = (): number => entries.size;
/** Empties the cache. Tests only. */
export const clearPeopleCache = (): void => entries.clear();
