/**
 * Engine Lab (internal, role-gated). Exported from `@peermindful/contracts/internal` only so
 * consumer builds never bundle tradition names (rule 16 section 13, DEC-043).
 */
import { z } from "zod";
import { IsoDate, IsoDateTime, Uuid } from "./common.js";

export const EngineProfileId = z.enum(["western_tropical_v0", "vedic_sidereal_v0", "hybrid_western_vedic_v0"]);
export type EngineProfileId = z.infer<typeof EngineProfileId>;
export const InternalRole = z.enum(["internal_tester", "founder"]);
export type InternalRole = z.infer<typeof InternalRole>;

export const EngineTheme = z.object({
  id: z.string(),
  strength: z.number().min(0).max(1),
  life_area: z.string(),
  guidance_kind: z.string(),
  /** Plain-language catalogue description (the only wording the LLM would ever receive). */
  description: z.string(),
});
/** Internal explanation using internal vocabulary. Never forwarded to consumers or the LLM. */
export const EngineTraceEntry = z.object({ theme_id: z.string(), strength: z.number(), factor: z.string() });
export const EngineProvenance = z.object({
  engine_id: z.string(),
  engine_version: z.string(),
  data_version: z.string(),
  settings_hash: z.string(),
  tzdb_version: z.string(),
});
export const EngineLabProfileResult = z.object({
  profile: EngineProfileId,
  ruleset_version: z.string(),
  calculation_run_id: Uuid,
  themes: z.array(EngineTheme),
  /** Drafted insight text: a deterministic template over the theme descriptions (no LLM). */
  insight_draft_id: Uuid,
  insight_draft: z.string(),
  window: z.object({ start: z.string(), end: z.string(), tz: z.string() }),
  provenance: EngineProvenance,
  internal_trace: z.array(EngineTraceEntry),
  skipped_rules: z.array(z.string()),
  suppressed_outputs: z.array(z.string()),
});
export type EngineLabProfileResult = z.infer<typeof EngineLabProfileResult>;
export const EngineLabCompareQuery = z.object({ date: IsoDate });
export const EngineLabCompareResponse = z.object({
  date: IsoDate,
  results: z.array(EngineLabProfileResult).min(2).max(3),
});
export type EngineLabCompareResponse = z.infer<typeof EngineLabCompareResponse>;
export const EngineLabActiveProfileRequest = z.strictObject({ profile: EngineProfileId });
export const EngineLabProfileState = z.object({ profile: EngineProfileId, roles: z.array(InternalRole) });
export const EngineLabRatingRequest = z.strictObject({
  insight_draft_id: Uuid,
  profile: EngineProfileId,
  scores: z.strictObject({
    relevance: z.number().int().min(1).max(5),
    usefulness: z.number().int().min(1).max(5),
    accuracy: z.number().int().min(1).max(5).optional(),
    felt_personal: z.number().int().min(1).max(5).optional(),
    tone: z.number().int().min(1).max(5).optional(),
  }),
  notes: z.string().max(2000).nullish(),
});
export type EngineLabRatingRequest = z.infer<typeof EngineLabRatingRequest>;
export const EngineLabRating = z.object({ id: Uuid, created_at: IsoDateTime });

/**
 * Calculation job the API enqueues after a birth profile changes. The in-process worker (apps/api) claims it,
 * calls `@peermindful/astro-engine` and writes `vault.timing_contexts`.
 */
export const CalculationJob = z.object({
  run_id: Uuid,
  user_id: Uuid,
  profile_id: EngineProfileId,
  birth_profile_version: z.number().int(),
  idempotency_key: z.string(),
  reason: z.enum(["profile_created", "profile_corrected", "daily_window", "profile_switched"]),
  window: z.object({ local_date: IsoDate, timezone: z.string() }).nullable(),
});
export type CalculationJob = z.infer<typeof CalculationJob>;

export const internalOperations = {
  engineLabGetProfile: { method: "get", path: "/v1/internal/engine-lab/profile", summary: "Own active profile and internal roles", response: EngineLabProfileState, successStatus: 200 },
  engineLabCompare: { method: "get", path: "/v1/internal/engine-lab/compare", summary: "Both profiles' themes and drafts for a date", query: EngineLabCompareQuery, response: EngineLabCompareResponse, successStatus: 200 },
  engineLabSetProfile: { method: "put", path: "/v1/internal/engine-lab/profile", summary: "Choose own active profile", body: EngineLabActiveProfileRequest, response: EngineLabActiveProfileRequest, successStatus: 200 },
  engineLabRate: { method: "post", path: "/v1/internal/engine-lab/ratings", summary: "Submit blind rating", body: EngineLabRatingRequest, response: EngineLabRating, successStatus: 201 },
} as const;
export type InternalOperationId = keyof typeof internalOperations;
export { createInternalClient, type InternalClientOptions } from "./internal-client.js";
