/** Structured error info returned (not thrown) for input and time-resolution problems. */
export type EngineErrorCode =
  | "INVALID_INPUT"
  | "NONEXISTENT_LOCAL_TIME"
  | "AMBIGUOUS_LOCAL_TIME"
  | "OUT_OF_EPHEMERIS_RANGE"
  | "LOCATION_REQUIRED";

export interface EngineErrorInfo {
  readonly code: EngineErrorCode;
  readonly message: string;
  /** Machine-readable extra detail, e.g. the two candidate instants of an ambiguous local time. */
  readonly details?: Readonly<Record<string, unknown>>;
}

export type Result<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: EngineErrorInfo };

export const ok = <T>(value: T): Result<T> => ({ ok: true, value });

export const fail = <T = never>(
  code: EngineErrorCode,
  message: string,
  details?: Readonly<Record<string, unknown>>,
): Result<T> => ({ ok: false, error: details === undefined ? { code, message } : { code, message, details } });

/** Thrown for failures of the underlying calculation engine (programmer/runtime faults, not user input). */
export class EphemerisFailure extends Error {
  readonly code: "OUT_OF_EPHEMERIS_RANGE" | "ENGINE_FAILURE";
  constructor(code: "OUT_OF_EPHEMERIS_RANGE" | "ENGINE_FAILURE", message: string) {
    super(message);
    this.name = "EphemerisFailure";
    this.code = code;
  }
}
