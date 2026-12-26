import { createHash, randomUUID } from "node:crypto";
import { LEGACY_PERSONAL_TIMING_DISCLOSURE_VERSIONS, PERSONAL_TIMING_DISCLOSURE_VERSION, type TimingProfile, type TimingProfileInput } from "@peermindful/contracts";
import type { UserTx } from "../db/database.js";
import type { EnvelopeCrypto, Sealed } from "../crypto/envelope.js";
import { AppError, notFound } from "../errors.js";
import { audit, iso } from "./common.js";
import { hasConsent } from "./consents.js";
import type { CalculationQueue } from "./calculation.js";
import type { ProfilePolicy } from "./engine-access.js";
import { assertMinimumAge } from "./age.js";
import { readinessReason } from "../worker/failure.js";
import { evictUserLayers } from "./personal-cache.js";
import { evictUserPeople } from "./people-cache.js";
import { checkBirthTime, type BirthInputs as Inputs } from "./birth-inputs.js";

const PURPOSE = "birth_profile.inputs";

interface Row {
  inputs_sealed: Sealed;
  time_precision: TimingProfile["time_precision"];
  version: number;
  updated_at: Date;
}

export interface TimingDeps {
  crypto: EnvelopeCrypto;
  queue: CalculationQueue;
  policy: ProfilePolicy;
  /** Clock for the age check; defaults to the system clock. */
  now?: () => Date;
}

async function requireConsent(tx: UserTx): Promise<void> {
  if (!(await hasConsent(tx, "personal_timing"))) throw new AppError("consent_required", "Consent for personal timing is required", { consent: "personal_timing" });
}

/**
 * Readiness comes from the latest run for the current inputs and the profile the account is entitled to:
 * no entitled profile (consumer accounts until DEC-044) is `unavailable/not_enabled`, never a fake "preparing".
 */
export async function readReadiness(v: UserTx, deps: Pick<TimingDeps, "policy">, version: number): Promise<Pick<TimingProfile, "readiness" | "readiness_reason">> {
  const profile = await deps.policy.resolve(v, v.userId);
  if (!profile) return { readiness: "unavailable", readiness_reason: "not_enabled" };
  const run = await v.vault(async (q) => {
    const r = await q.query<{ status: string; error_code: string | null }>(
      "SELECT status, error_code FROM vault.calculation_runs WHERE user_id=$1 AND birth_profile_version=$2 AND profile_id=$3 ORDER BY created_at DESC, id DESC LIMIT 1",
      [v.userId, version, profile],
    );
    return r[0];
  });
  if (!run || run.status === "queued" || run.status === "running") return { readiness: "preparing", readiness_reason: null };
  if (run.status === "succeeded") return { readiness: "ready", readiness_reason: null };
  return { readiness: "unavailable", readiness_reason: readinessReason(run.status === "cancelled" ? "profile_not_enabled" : run.error_code) };
}

async function load(tx: UserTx, deps: TimingDeps): Promise<TimingProfile | null> {
  const rows = await tx.vault((q) => q.query<Row>("SELECT inputs_sealed, time_precision, version, updated_at FROM vault.birth_profiles WHERE user_id=$1", [tx.userId]));
  const r = rows[0];
  if (!r) return null;
  const i = await deps.crypto.open<Inputs>(r.inputs_sealed, tx.userId, PURPOSE);
  return {
    birth_date: i.birth_date,
    birth_time: i.birth_time,
    time_precision: r.time_precision,
    ...(i.birth_time_fold ? { time_fold: i.birth_time_fold } : {}),
    birth_place: i.place_text ? { text: i.place_text, latitude: i.latitude, longitude: i.longitude, timezone: i.timezone } : null,
    ...(await readReadiness(tx, deps, r.version)),
    version: r.version,
    updated_at: iso(r.updated_at),
  };
}

export async function getTimingProfile(tx: UserTx, deps: TimingDeps): Promise<TimingProfile> {
  await requireConsent(tx);
  const p = await load(tx, deps);
  if (!p) throw notFound("Timing profile");
  return p;
}

/**
 * Store (base_version null) or correct (base_version = current) birth inputs. Inputs are sealed with a fresh data key
 * before they reach the database. Derived runs from older versions are erased, then a new calculation is queued.
 */
export async function putTimingProfile(tx: UserTx, deps: TimingDeps, input: TimingProfileInput): Promise<TimingProfile> {
  await requireConsent(tx);
  // The user must have seen the disclosure that the current consent record refers to (DEC-065, rule 16.3).
  const granted = await tx.vault((q) => q.query<{ text_version: string }>("SELECT text_version FROM timing_consents WHERE user_id=$1 AND revoked_at IS NULL", [tx.userId]));
  // The client must send the canonical version. A grant made under a legacy draft version (clients before the shared
  // constant) still counts, because the copy was the same draft wording; new grants are canonical only (see grantConsent).
  const grantedVersion = granted[0]?.text_version;
  const grantOk = grantedVersion === PERSONAL_TIMING_DISCLOSURE_VERSION || (LEGACY_PERSONAL_TIMING_DISCLOSURE_VERSIONS as readonly (string | undefined)[]).includes(grantedVersion);
  if (input.disclosure_version !== PERSONAL_TIMING_DISCLOSURE_VERSION || !grantOk) {
    throw new AppError("consent_required", "Consent for personal timing is required for the disclosure version shown", { consent: "personal_timing", reason: "disclosure_version_mismatch" });
  }
  assertMinimumAge(input.birth_date, (deps.now ?? (() => new Date()))());
  const precision = input.time_precision ?? (input.birth_time === null ? "unknown" : "exact");
  const place = input.birth_place;
  const fold =
    precision === "exact" && input.birth_time !== null && place?.timezone
      ? checkBirthTime(input.birth_date, input.birth_time, place.timezone, input.time_fold)
      : undefined;
  const existing = await tx.vault((q) => q.query<{ version: number }>("SELECT version FROM vault.birth_profiles WHERE user_id=$1", [tx.userId]));
  const cur = existing[0];
  if ((cur?.version ?? null) !== input.base_version) {
    const server = cur ? await load(tx, deps) : null;
    throw new AppError("version_conflict", "Timing profile was changed elsewhere", { server });
  }
  const sealed = await deps.crypto.seal(
    {
      birth_date: input.birth_date, birth_time: input.birth_time, place_text: place?.text ?? "",
      latitude: place?.latitude ?? null, longitude: place?.longitude ?? null, timezone: place?.timezone ?? null,
      ...(fold ? { birth_time_fold: fold } : {}),
    } satisfies Inputs,
    tx.userId,
    PURPOSE,
  );
  const geo = place?.latitude != null && place.longitude != null ? "user_entered" : "unresolved";
  const version = await tx.vault(async (q) => {
    const consent = await q.query<{ id: string }>("SELECT id FROM timing_consents WHERE user_id=$1 AND revoked_at IS NULL", [tx.userId]);
    const consentId = consent[0]?.id;
    if (!consentId) throw new AppError("consent_required", "Consent for personal timing is required", { consent: "personal_timing" });
    if (!cur) {
      await q.query(
        "INSERT INTO vault.birth_profiles (user_id, inputs_sealed, time_precision, geo_source, consent_id) VALUES ($1,$2::jsonb,$3,$4,$5)",
        [tx.userId, JSON.stringify(sealed), precision, geo, consentId],
      );
      return 1;
    }
    // Derived data belongs to the old inputs.
    await q.query("DELETE FROM vault.timing_contexts WHERE user_id=$1", [tx.userId]);
    await q.query("DELETE FROM vault.calculation_runs WHERE user_id=$1", [tx.userId]);
    await q.query(
      "UPDATE vault.birth_profiles SET inputs_sealed=$2::jsonb, time_precision=$3, geo_source=$4, consent_id=$5, version=version+1, updated_at=now() WHERE user_id=$1",
      [tx.userId, JSON.stringify(sealed), precision, geo, consentId],
    );
    return cur.version + 1;
  });
  evictUserLayers(tx.userId);
  // Nature answers (migration 0009) and the stored layer copy (0012) belong to the previous inputs. A first profile has none.
  if (cur) {
    await tx.query("DELETE FROM nature_feedback WHERE user_id=$1", [tx.userId]);
    await tx.query("DELETE FROM personal_copy WHERE user_id=$1", [tx.userId]);
    await tx.query("DELETE FROM library_chapters WHERE user_id=$1", [tx.userId]);
    await eraseTimeMachine(tx);
  }
  // Only an entitled profile is computed. Consumer accounts get no run (and readiness says so) until DEC-044.
  const engineProfile = await deps.policy.resolve(tx, tx.userId);
  if (engineProfile) {
    await tx.vault((q) =>
      deps.queue.enqueue(q, {
        run_id: randomUUID(),
        user_id: tx.userId,
        profile_id: engineProfile,
        birth_profile_version: version,
        idempotency_key: createHash("sha256").update(`${tx.userId}|${version}|${engineProfile}|natal`).digest("hex"),
        reason: cur ? "profile_corrected" : "profile_created",
        window: null,
      }),
    );
  }
  await audit(tx, tx.userId, cur ? "timing_profile.corrected" : "timing_profile.created");
  return (await load(tx, deps))!;
}

/** Erases birth inputs, calculation runs and timing contexts. Idempotent. Does not revoke consent. */
export async function eraseTimingData(tx: UserTx): Promise<void> {
  // Insights that used a timing theme go with it (their timing provenance rows cascade in the vault).
  await tx.query("DELETE FROM insights WHERE user_id=$1 AND timing_context_id IS NOT NULL", [tx.userId]);
  await tx.vault(async (q) => {
    await q.query("DELETE FROM vault.timing_contexts WHERE user_id=$1", [tx.userId]);
    await q.query("DELETE FROM vault.calculation_runs WHERE user_id=$1", [tx.userId]);
    await q.query("DELETE FROM vault.birth_profiles WHERE user_id=$1", [tx.userId]);
    await q.query("DELETE FROM vault.people WHERE user_id=$1", [tx.userId]);
  });
  // The personal layers (nature, seasons, copy) are derived from the birth data: drop them with it, and the nature answers.
  evictUserLayers(tx.userId);
  evictUserPeople(tx.userId);
  await tx.query("DELETE FROM nature_feedback WHERE user_id=$1", [tx.userId]);
  await tx.query("DELETE FROM personal_copy WHERE user_id=$1", [tx.userId]);
  await tx.query("DELETE FROM library_chapters WHERE user_id=$1", [tx.userId]);
  await eraseTimeMachine(tx);
}

/** Time machine readings and the answers about them belong to the birth data they were worked out from. */
async function eraseTimeMachine(tx: UserTx): Promise<void> {
  await tx.query("DELETE FROM time_machine_readings WHERE user_id=$1", [tx.userId]);
  await tx.query("DELETE FROM time_machine_answers WHERE user_id=$1", [tx.userId]);
  // A weekly review speaks of the days ahead from the same data: its prose is written again without it.
  await tx.query("UPDATE weekly_reviews SET content = NULL, evidence_ids = '{}' WHERE user_id=$1", [tx.userId]);
}

export async function deleteTimingProfile(tx: UserTx): Promise<void> {
  await eraseTimingData(tx);
  await audit(tx, tx.userId, "timing_profile.deleted");
}
