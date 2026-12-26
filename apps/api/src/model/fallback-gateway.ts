import { GatewayError, type GatewayErrorCode, type ModelGateway, type ModelRequest, type ModelResponse } from "@peermindful/intelligence";

export interface ChainMember {
  readonly modelId: string;
  readonly gateway: ModelGateway;
}

/** What is logged per model attempt: model id and outcome only. Never prompts, user content or credentials. */
export interface ModelAttemptEvent {
  readonly model: string;
  readonly outcome: "ok" | GatewayErrorCode;
  readonly latencyMs: number;
  readonly attempt: number;
}

/** Codes after which the next model may be tried. `aborted` (the caller gave up) and `budget_exceeded` are final. */
const FALLBACK_CODES: ReadonlySet<GatewayErrorCode> = new Set(["timeout", "provider_error", "unavailable", "invalid_output"]);

/**
 * Tries the models in order. The whole chain shares one deadline of twice the per-call timeout, so a chain of slow models
 * cannot hold a request for N times the budget. A fallback is a retry after a failure: it can make more provider calls
 * than `maxSteps`, but never returns anything the caller's parser has not accepted.
 */
export class FallbackGateway implements ModelGateway {
  constructor(private readonly chain: readonly ChainMember[], private readonly onAttempt?: (event: ModelAttemptEvent) => void) {
    if (chain.length === 0) throw new Error("A model chain needs at least one model");
  }

  async generate<T>(request: ModelRequest<T>): Promise<ModelResponse<T>> {
    const deadline = Date.now() + request.budget.timeoutMs * 2;
    let last: GatewayError | undefined;
    const unused = this.chain.filter((m) => !request.skipModels?.includes(m.modelId));
    const members = (unused.length > 0 ? unused : this.chain).slice(0, request.maxCalls ?? this.chain.length);
    const tried: string[] = [];
    for (const [index, member] of members.entries()) {
      const remaining = deadline - Date.now();
      if (index > 0 && remaining <= 0) break;
      const started = Date.now();
      const budget = { ...request.budget, timeoutMs: Math.max(1, Math.min(request.budget.timeoutMs, remaining)) };
      tried.push(member.modelId);
      try {
        const response = await member.gateway.generate({ ...request, budget });
        this.onAttempt?.({ model: member.modelId, outcome: "ok", latencyMs: Date.now() - started, attempt: index + 1 });
        return { ...response, tried };
      } catch (error) {
        const gatewayError = error instanceof GatewayError ? error : new GatewayError("provider_error", "Unexpected model gateway failure");
        this.onAttempt?.({ model: member.modelId, outcome: gatewayError.code, latencyMs: Date.now() - started, attempt: index + 1 });
        gatewayError.tried = [...tried];
        if (!FALLBACK_CODES.has(gatewayError.code)) throw gatewayError;
        last = gatewayError;
      }
    }
    throw last ?? new GatewayError("unavailable", "No model could be tried");
  }
}
