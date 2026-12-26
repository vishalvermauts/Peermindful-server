import { randomUUID } from "node:crypto";
import type { EngineLabCompareResponse, EngineLabProfileResult, EngineLabRatingRequest, EngineProfileId, InternalRole } from "@peermindful/contracts/internal";
import type { EnvelopeCrypto } from "../crypto/envelope.js";
import type { UserTx } from "../db/database.js";
import type { DayOutput, TimingEngine } from "../engine/timing-engine.js";
import { AppError, notFound } from "../errors.js";
import { PermanentFailure, engineErrorToFailure } from "../worker/failure.js";
import { toBirthInput, openBirthInputs } from "./birth-inputs.js";
import type { CalculationQueue } from "./calculation.js";
import { audit, iso } from "./common.js";
import { hasConsent } from "./consents.js";
import type { ProfilePolicy } from "./engine-access.js";
import { evictUserLayers } from "./personal-cache.js";
import { createHash } from "node:crypto";

export interface LabDeps {
  crypto: EnvelopeCrypto;
  engine: TimingEngine;
  policy: ProfilePolicy;
  queue: CalculationQueue;
  defaultProfile: EngineProfileId;
}

const PROFILES: readonly EngineProfileId[] = ["western_tropical_v0", "vedic_sidereal_v0", "hybrid_western_vedic_v0"];

/** The route gate: only accounts with an internal role may see the Engine Lab at all. */
export async function isInternal(tx: UserTx, policy: ProfilePolicy): Promise<boolean> {
  return (await policy.roles(tx, tx.userId)).length > 0;
}

export async function getLabState(tx: UserTx, deps: LabDeps): Promise<{ profile: EngineProfileId; roles: InternalRole[] }> {
  const roles = await deps.policy.roles(tx, tx.userId);
  const profile = (await deps.policy.resolve(tx, tx.userId)) ?? deps.defaultProfile;
  return { profile, roles };
}

/**
 * Chooses which profile powers the caller's own account. Contexts of the other profile are erased and any pending
 * run for it is cancelled; a run for the new profile is queued when birth inputs exist.
 */
export async function setActiveProfile(tx: UserTx, deps: LabDeps, profile: EngineProfileId): Promise<{ profile: EngineProfileId }> {
  await tx.query(
    `INSERT INTO engine_lab_settings (user_id, active_profile) VALUES ($1,$2)
     ON CONFLICT (user_id) DO UPDATE SET active_profile = EXCLUDED.active_profile, updated_at = now()`,
    [tx.userId, profile],
  );
  // Invalidate cached nature/season layers and replace today's live insight so the next read reflects the new profile immediately.
  evictUserLayers(tx.userId);
  await tx.query(
    "UPDATE insights SET replaced_at = now() WHERE user_id = $1 AND insight_type = 'daily' AND replaced_at IS NULL AND withdrawn_at IS NULL",
    [tx.userId],
  );
  const birthVersion = await tx.vault(async (q) => {
    await q.query("DELETE FROM vault.timing_contexts WHERE user_id=$1 AND profile_id <> $2", [tx.userId, profile]);
    await q.query(
      "UPDATE vault.calculation_runs SET status='cancelled', error_code='profile_not_enabled', finished_at=now(), locked_at=NULL, locked_by=NULL WHERE user_id=$1 AND profile_id <> $2 AND status IN ('queued','running')",
      [tx.userId, profile],
    );
    const b = await q.query<{ version: number }>(
      "SELECT b.version FROM vault.birth_profiles b WHERE b.user_id=$1 AND EXISTS (SELECT 1 FROM public.timing_consents c WHERE c.user_id=b.user_id AND c.revoked_at IS NULL)",
      [tx.userId],
    );
    return b[0]?.version;
  });
  if (birthVersion !== undefined) {
    await tx.vault((q) =>
      deps.queue.enqueue(q, {
        run_id: randomUUID(),
        user_id: tx.userId,
        profile_id: profile,
        birth_profile_version: birthVersion,
        idempotency_key: createHash("sha256").update(`${tx.userId}|${birthVersion}|${profile}|natal`).digest("hex"),
        reason: "profile_switched",
        window: null,
      }),
    );
  }
  await audit(tx, tx.userId, "engine_lab.profile_set");
  return { profile };
}

function draftText(themes: DayOutput["themes"]): string {
  if (themes.length === 0) return "Template draft (no model involved): no timing themes for this day, so nothing to add to the day's guidance.";
  const lines = themes.map((t) => `- ${t.description} (suggested focus: ${t.guidanceKind.replaceAll("_", " ")})`);
  return `Template draft (no model involved): themes for the day, strongest first.\n${lines.join("\n")}`;
}

const failureToApi = (code: string): AppError =>
  new AppError("validation_failed", "Timing could not be computed for these inputs", { issues: [{ path: "birth_profile", code }] });

/**
 * Both profiles side by side for the caller's own birth inputs and a user-local date. Computed live (the engine is
 * deterministic and cheap); only expression-safe theme ids and the draft text are stored, so a rating can reference a
 * stable draft id. The internal trace is returned to the caller and never persisted.
 */
export async function compare(tx: UserTx, deps: LabDeps, date: string): Promise<EngineLabCompareResponse> {
  if (!(await hasConsent(tx, "personal_timing"))) throw new AppError("consent_required", "Consent for personal timing is required", { consent: "personal_timing" });
  const birth = await openBirthInputs(tx, deps.crypto);
  if (!birth) throw notFound("Timing profile");
  const tz = (await tx.query<{ timezone: string }>("SELECT timezone FROM user_profiles WHERE user_id=$1", [tx.userId]))[0]?.timezone ?? "UTC";
  await deps.engine.ready();
  try {
    if (!deps.engine.isValidTimezone(tz)) throw new PermanentFailure("invalid_birth_input");
    const input = toBirthInput(deps.engine, birth.inputs, birth.precision);
    const results: EngineLabProfileResult[] = [];
    for (const profile of PROFILES) {
      const natal = deps.engine.prepare(profile, input);
      if (!natal.ok) throw new PermanentFailure(engineErrorToFailure(natal.code));
      const day = await deps.engine.day(natal.value, { date, ianaTz: tz });
      if (!day.ok) throw new PermanentFailure(engineErrorToFailure(day.code));
      const meta = deps.engine.profileMeta(profile);
      const text = draftText(day.value.themes);
      const row = (
        await tx.query<{ id: string; calculation_run_id: string }>(
          `INSERT INTO engine_lab_drafts (user_id, local_date, profile_id, ruleset_version, settings_hash, engine_version, calculation_run_id, theme_ids, draft_text)
           VALUES ($1,$2::date,$3,$4,$5,$6,$7,$8::text[],$9)
           ON CONFLICT (user_id, local_date, profile_id, ruleset_version, settings_hash)
           DO UPDATE SET theme_ids = EXCLUDED.theme_ids, draft_text = EXCLUDED.draft_text, engine_version = EXCLUDED.engine_version
           RETURNING id, calculation_run_id`,
          [tx.userId, date, profile, meta.rulesetVersion, meta.settingsHash, day.value.provenance.engine_version, randomUUID(), day.value.themes.map((t) => t.id), text],
        )
      )[0]!;
      const p = day.value.provenance;
      results.push({
        profile,
        ruleset_version: meta.rulesetVersion,
        calculation_run_id: row.calculation_run_id,
        themes: day.value.themes.map((t) => ({ id: t.id, strength: t.strength, life_area: t.lifeArea, guidance_kind: t.guidanceKind, description: t.description })),
        insight_draft_id: row.id,
        insight_draft: text,
        window: day.value.window,
        provenance: { engine_id: p.engine_id, engine_version: p.engine_version, data_version: p.data_version, settings_hash: p.settings_hash, tzdb_version: p.tzdb_version },
        internal_trace: day.value.internalTrace.map((t) => ({ theme_id: t.themeId, strength: t.strength, factor: t.factor })),
        skipped_rules: day.value.skippedRules,
        suppressed_outputs: [...natal.value.suppressed],
      });
    }
    await audit(tx, tx.userId, "engine_lab.compare");
    return { date, results };
  } catch (e) {
    if (e instanceof PermanentFailure) throw failureToApi(e.failureCode);
    throw e;
  }
}

/** One rating per (rater, draft); sending it again replaces the scores. The draft must be the caller's own. */
export async function rate(tx: UserTx, req: EngineLabRatingRequest): Promise<{ id: string; created_at: string }> {
  const draft = (
    await tx.query<{ profile_id: EngineProfileId; local_date: string; ruleset_version: string; settings_hash: string; engine_version: string }>(
      "SELECT profile_id, local_date::text AS local_date, ruleset_version, settings_hash, engine_version FROM engine_lab_drafts WHERE user_id=$1 AND id=$2",
      [tx.userId, req.insight_draft_id],
    )
  )[0];
  if (!draft) throw notFound("Draft");
  if (draft.profile_id !== req.profile) throw new AppError("validation_failed", "Profile does not match the draft", { issues: [{ path: "profile", code: "profile_mismatch" }] });
  const row = (
    await tx.query<{ id: string; created_at: Date }>(
      `INSERT INTO engine_lab_ratings (rater_id, subject_user_id, rating_date, profile_id, insight_draft_id, scores, notes, ruleset_version, settings_hash, engine_version)
       VALUES ($1,$1,$2::date,$3,$4,$5::jsonb,$6,$7,$8,$9)
       ON CONFLICT (rater_id, insight_draft_id) DO UPDATE SET scores = EXCLUDED.scores, notes = EXCLUDED.notes
       RETURNING id, created_at`,
      [tx.userId, draft.local_date, draft.profile_id, req.insight_draft_id, JSON.stringify(req.scores), req.notes ?? null, draft.ruleset_version, draft.settings_hash, draft.engine_version],
    )
  )[0]!;
  await audit(tx, tx.userId, "engine_lab.rated", "engine_lab_draft", req.insight_draft_id);
  return { id: row.id, created_at: iso(row.created_at) };
}
