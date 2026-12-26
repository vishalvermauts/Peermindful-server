import type { ErrorCode } from "@peermindful/contracts";

const STATUS: Record<ErrorCode, number> = {
  validation_failed: 400,
  unauthenticated: 401,
  forbidden: 403,
  not_found: 404,
  version_conflict: 409,
  idempotency_key_required: 400,
  idempotency_key_reused: 422,
  idempotency_in_progress: 409,
  consent_required: 403,
  limit_reached: 409,
  client_upgrade_required: 426,
  rate_limited: 429,
  payload_too_large: 413,
  unsupported_api_version: 400,
  account_deleted: 403,
  age_requirement_not_met: 403,
  unavailable: 503,
  model_provider_not_configured: 503,
  internal_error: 500,
};

/** Expected, client-safe failure. Messages must never contain user content. */
export class AppError extends Error {
  readonly status: number;
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "AppError";
    this.status = STATUS[code];
  }
}

export const notFound = (what: string) => new AppError("not_found", `${what} not found`);
