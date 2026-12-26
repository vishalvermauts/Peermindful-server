import type { TimingProfile } from "@peermindful/contracts";

/** Stable codes stored in vault.calculation_runs.error_code. They never carry user data or engine message text. */
export type FailureCode =
  | "out_of_ephemeris_range"
  | "birth_timezone_required"
  | "birth_location_required"
  | "birth_time_not_usable"
  | "invalid_birth_input"
  | "engine_unavailable"
  | "engine_failure"
  | "key_provider_unavailable"
  | "storage_failure"
  | "lease_expired"
  | "consent_revoked"
  | "inputs_changed"
  | "profile_not_enabled";

/** A failure that retrying cannot fix (bad inputs, out-of-range dates, layer not enabled). */
export class PermanentFailure extends Error {
  constructor(readonly failureCode: FailureCode) {
    super(failureCode);
    this.name = "PermanentFailure";
  }
}
/** A failure worth retrying with backoff (engine load, key provider, storage). */
export class TransientFailure extends Error {
  constructor(readonly failureCode: FailureCode, options?: { cause?: unknown }) {
    super(failureCode, options);
    this.name = "TransientFailure";
  }
}

export type ReadinessReason = NonNullable<TimingProfile["readiness_reason"]>;

export function readinessReason(code: string | null): ReadinessReason {
  switch (code) {
    case "out_of_ephemeris_range": return "date_out_of_range";
    case "birth_timezone_required": return "birth_timezone_required";
    case "birth_location_required": return "birth_location_required";
    case "birth_time_not_usable": return "birth_time_not_usable";
    case "profile_not_enabled":
    case "consent_revoked": return "not_enabled";
    default: return "calculation_failed";
  }
}

export function engineErrorToFailure(code: "INVALID_INPUT" | "NONEXISTENT_LOCAL_TIME" | "AMBIGUOUS_LOCAL_TIME" | "OUT_OF_EPHEMERIS_RANGE" | "LOCATION_REQUIRED"): FailureCode {
  switch (code) {
    case "OUT_OF_EPHEMERIS_RANGE": return "out_of_ephemeris_range";
    case "LOCATION_REQUIRED": return "birth_location_required";
    case "NONEXISTENT_LOCAL_TIME":
    case "AMBIGUOUS_LOCAL_TIME": return "birth_time_not_usable";
    case "INVALID_INPUT": return "invalid_birth_input";
  }
}
