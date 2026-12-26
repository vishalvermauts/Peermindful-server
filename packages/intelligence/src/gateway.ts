/**
 * Provider-neutral model gateway port (PRD 8.1, 16.3; rules 9, 12, 18). No provider SDK lives in this package:
 * the adapter is a later task once DEC-006 is decided. Every call carries explicit budgets and cost attribution.
 */

export interface GenerationBudget {
  readonly maxInputTokens: number;
  readonly maxOutputTokens: number;
  readonly timeoutMs: number;
  /** Maximum model calls in one turn, regeneration included. */
  readonly maxSteps: number;
  /** Optional spend cap in micro-currency units of the configured billing currency. */
  readonly maxCostMicros?: number;
}

export interface CostAttribution {
  readonly feature: "daily_insight" | "conversation" | "audio_script" | "intent_classification" | "pattern_inference" | "personal_layers" | "people_dynamics" | "weekly_review";
  /** Opaque scope key (never an email or name). */
  readonly userScope: string;
  readonly requestId: string;
  readonly entitlementTier?: string;
}

export interface JsonSchema {
  readonly [key: string]: unknown;
}

export type ParseResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: string };

export interface StructuredOutputSpec<T> {
  readonly name: string;
  readonly jsonSchema: JsonSchema;
  /** Validates untrusted model output. Never coerces silently. */
  parse(raw: unknown): ParseResult<T>;
}

export interface ModelRequest<T> {
  readonly system: string;
  readonly user: string;
  readonly output: StructuredOutputSpec<T>;
  readonly budget: GenerationBudget;
  readonly attribution: CostAttribution;
  readonly promptVersion: string;
  readonly signal?: AbortSignal;
  /** Models whose draft was already refused: a chain starts at the next one, or repeats them when there is no other. */
  readonly skipModels?: readonly string[];
  /** Most models a chain may try for this request (rule 18). */
  readonly maxCalls?: number;
}

export interface Usage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly costMicros?: number;
}

export interface ModelResponse<T> {
  readonly output: T;
  readonly usage: Usage;
  readonly modelId: string;
  readonly provider: string;
  /** Every model called for this response, in order, when a chain called them. */
  readonly tried?: readonly string[];
}

export type GatewayErrorCode = "timeout" | "budget_exceeded" | "provider_error" | "invalid_output" | "aborted" | "unavailable";

export class GatewayError extends Error {
  readonly code: GatewayErrorCode;
  /** Every model a chain called before giving up. */
  tried?: readonly string[];
  constructor(code: GatewayErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "GatewayError";
    this.code = code;
  }
}

export interface ModelGateway {
  /** Must reject with GatewayError on timeout, budget breach, provider failure or unparseable output. */
  generate<T>(request: ModelRequest<T>): Promise<ModelResponse<T>>;
}
