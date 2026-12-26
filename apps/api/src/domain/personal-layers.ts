import { createHash } from "node:crypto";
import type { NatureFeedback, PersonalReason } from "@peermindful/contracts";
import { natureThemesFor, seasonViewsFor } from "@peermindful/intelligence";
import type { EnvelopeCrypto } from "../crypto/envelope.js";
import type { UserTx } from "../db/database.js";
import { EngineUnavailableError, type TimingEngine } from "../engine/timing-engine.js";
import { engineErrorToFailure, PermanentFailure, readinessReason } from "../worker/failure.js";
import { toBirthInput, openBirthInputs } from "./birth-inputs.js";
import { hasConsent } from "./consents.js";
import { layerKey, getLayerEntry, isCachedEntry, putLayerEntry, type LayerEntry } from "./personal-cache.js";
import type { ProfilePolicy } from "./engine-access.js";
import { readReadiness } from "./timing.js";

/**
 * Nature themes and the season timeline, computed on demand from the birth inputs (A47). Used by GET /v1/nature,
 * GET /v1/outlook and the Today card. Gating is the same as the timing layer: personal_timing consent, a profile the
 * account is entitled to, and a succeeded calculation for the current birth-input version. Birth inputs are opened only
 * through `openBirthInputs` (the vault role); nothing derived is written to the database.
 */

/** Season timeline length computed per entry (the outlook shows up to the requested months within it). */
export const TIMELINE_MONTHS = 12;
/** Nature themes kept per entry (the nature page shows them all; the card uses the top three). */
export const NATURE_THEME_COUNT = 6;

export interface LayerDeps {
  crypto: EnvelopeCrypto;
  engine: TimingEngine;
  policy: ProfilePolicy;
  now: () => Date;
}

export type Layers =
  | { state: "consent_required" }
  | { state: "timing_unavailable"; reason: PersonalReason }
  | { state: "ready"; key: string; version: number; entry: LayerEntry };

const unavailable = (reason: PersonalReason): Layers => ({ state: "timing_unavailable", reason });

/**
 * The personal layers for `fromDate` (user-local day). Consent and readiness are checked on every call; only the
 * computation is cached. Never throws for a user-data problem: those become `timing_unavailable` with a reason.
 */
export async function readLayers(tx: UserTx, deps: LayerDeps, fromDate: string): Promise<Layers> {
  if (!(await hasConsent(tx, "personal_timing"))) return { state: "consent_required" };
  const profile = await deps.policy.resolve(tx, tx.userId);
  if (profile === null) return unavailable("not_enabled");
  const row = (await tx.vault((q) => q.query<{ version: number }>("SELECT version FROM vault.birth_profiles WHERE user_id=$1", [tx.userId])))[0];
  if (!row) return unavailable("no_birth_profile");
  const readiness = await readReadiness(tx, { policy: deps.policy }, row.version);
  if (readiness.readiness === "preparing") return unavailable("preparing");
  if (readiness.readiness === "unavailable") return unavailable(readiness.readiness_reason ?? "calculation_failed");

  const key = layerKey(tx.userId, row.version, profile);
  const cached = getLayerEntry(key, deps.now().getTime());
  if (cached && cached.fromDate <= fromDate && fromDate <= cached.coveredUntil) return { state: "ready", key, version: row.version, entry: cached };

  const built = await compute(tx, deps, { userId: tx.userId, version: row.version, profile, fromDate });
  if ("reason" in built) return unavailable(built.reason);
  putLayerEntry(key, built.entry);
  return { state: "ready", key, version: row.version, entry: built.entry };
}

interface Target {
  readonly userId: string;
  readonly version: number;
  readonly profile: string;
  readonly fromDate: string;
}

/** Opens the inputs, computes nature and seasons. Engine-side refusals are mapped to plain reasons; unknown faults throw. */
async function compute(tx: UserTx, deps: LayerDeps, t: Target): Promise<{ entry: LayerEntry } | { reason: PersonalReason }> {
  const opened = await openBirthInputs(tx, deps.crypto);
  if (!opened) return { reason: "no_birth_profile" };
  try {
    await deps.engine.ready();
    const birth = toBirthInput(deps.engine, opened.inputs, opened.precision);
    const prepared = deps.engine.prepare(t.profile as Parameters<TimingEngine["prepare"]>[0], birth);
    if (!prepared.ok) return { reason: personalReason(engineErrorToFailure(prepared.code)) };
    const nature = deps.engine.nature(prepared.value);
    if (!nature.ok) return { reason: "calculation_failed" };
    const timeline = deps.engine.seasons(prepared.value, t.fromDate, TIMELINE_MONTHS);
    if (!timeline.ok) return { reason: personalReason(engineErrorToFailure(timeline.code)) };
    const seasons = seasonViewsFor(timeline.value);
    const coveredUntil = seasons[seasons.length - 1]?.endDate;
    if (coveredUntil === undefined) return { reason: "calculation_failed" };
    return {
      entry: {
        userId: t.userId, version: t.version, profile: t.profile, computedAt: deps.now().getTime(), fromDate: t.fromDate, coveredUntil,
        nature: natureThemesFor(nature.value, NATURE_THEME_COUNT), natureAll: natureThemesFor(nature.value, Number.MAX_SAFE_INTEGER), seasons, seasonCopy: new Map(), natureEssays: new Map(),
      },
    };
  } catch (e) {
    if (e instanceof PermanentFailure) return { reason: personalReason(e.failureCode) };
    if (e instanceof EngineUnavailableError) return { reason: "calculation_failed" };
    throw e;
  }
}

/** Maps a worker failure code to the consumer reason (only the reasons the contract names). */
export function personalReason(code: Parameters<typeof readinessReason>[0]): PersonalReason {
  const r = readinessReason(code);
  return r === "not_enabled" || r === "birth_timezone_required" || r === "birth_location_required" || r === "birth_time_not_usable" || r === "date_out_of_range" ? r : "calculation_failed";
}

/** The cache entry is still the current one (a write after an erase or a correction is dropped). */
export const stillCurrent = (key: string, entry: LayerEntry): boolean => isCachedEntry(key, entry);

/**
 * The consumer id of a nature theme. Engine factor ids (for example "ascendant.fire") are internal vocabulary and never
 * leave the API; this opaque id is stable for the same factor and does not reveal it.
 */
export const consumerThemeId = (engineId: string): string => `nt_${createHash("sha256").update(`nature:${engineId}`).digest("hex").slice(0, 10)}`;

/** The user's stored answers for the current birth-input version, by consumer theme id. */
export async function natureVerdicts(tx: UserTx, version: number): Promise<Map<string, NatureFeedback>> {
  const rows = await tx.query<{ theme_id: string; verdict: NatureFeedback }>(
    "SELECT theme_id, verdict FROM nature_feedback WHERE user_id=$1 AND birth_input_version=$2",
    [tx.userId, version],
  );
  return carryEarlierVerdicts(new Map(rows.map((r) => [r.theme_id, r.verdict])));
}

/**
 * Sun, Moon and rising traits were four-way ("sun.fire") and are now twelve-way ("sun.s0"). An answer given to the earlier
 * trait counts for the ones that came out of it, until the person answers the new one.
 */
export function carryEarlierVerdicts(verdicts: Map<string, NatureFeedback>): Map<string, NatureFeedback> {
  const elements = ["fire", "earth", "air", "water"];
  for (const point of ["sun", "moon", "ascendant"]) {
    for (let sign = 0; sign < 12; sign += 1) {
      const earlier = verdicts.get(consumerThemeId(`${point}.${elements[sign % 4]}`));
      const id = consumerThemeId(`${point}.s${sign}`);
      if (earlier !== undefined && !verdicts.has(id)) verdicts.set(id, earlier);
    }
  }
  return verdicts;
}
