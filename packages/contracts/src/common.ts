import { z } from "zod";

/** Current API major version. Sent/echoed in the `X-PM-API-Version` header. */
export const API_VERSION = "1";
export const HEADER = {
  apiVersion: "x-pm-api-version",
  idempotencyKey: "idempotency-key",
  clientPlatform: "x-client-platform",
  clientVersion: "x-client-version",
  requestId: "x-request-id",
  idempotentReplay: "idempotent-replay",
} as const;

export const Uuid = z.uuid();
export const IsoDateTime = z.iso.datetime({ offset: true });
/** Calendar date without time, `YYYY-MM-DD`. */
export const IsoDate = z.iso.date();
export const EntityVersion = z.number().int().min(1);

export const ClientPlatform = z.enum(["web", "android", "ios"]);
export type ClientPlatform = z.infer<typeof ClientPlatform>;

/** Machine readable error codes. Clients branch on `code`, never on `message`. */
export const ErrorCode = z.enum([
  "validation_failed",
  "unauthenticated",
  "forbidden",
  "not_found",
  "version_conflict",
  "idempotency_key_required",
  "idempotency_key_reused",
  "idempotency_in_progress",
  "consent_required",
  "client_upgrade_required",
  "rate_limited",
  "payload_too_large",
  "unsupported_api_version",
  "account_deleted",
  /** Birth date shows the user is below the minimum age (PROPOSED 18, DEC-065c). Details carry `min_age`. */
  "age_requirement_not_met",
  /** A quota the user has reached (for example the people limit). Details carry the limit. */
  "limit_reached",
  "unavailable",
  "model_provider_not_configured",
  "internal_error",
]);
export type ErrorCode = z.infer<typeof ErrorCode>;

export const ErrorEnvelope = z
  .object({
    error: z.object({
      code: ErrorCode,
      message: z.string(),
      request_id: z.string(),
      /** Field issues for `validation_failed`; `server` copy for `version_conflict`. */
      details: z.record(z.string(), z.unknown()).optional(),
    }),
  })
  .meta({ id: "ErrorEnvelope" });
export type ErrorEnvelope = z.infer<typeof ErrorEnvelope>;

export const PageQuery = z.object({
  cursor: z.string().min(1).max(512).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});

/** Cursor pagination envelope. `next_cursor` is opaque; null when exhausted. */
export function Page<T extends z.ZodType>(item: T) {
  return z.object({ items: z.array(item), next_cursor: z.string().nullable() });
}

export const IdParam = z.object({ id: Uuid });
