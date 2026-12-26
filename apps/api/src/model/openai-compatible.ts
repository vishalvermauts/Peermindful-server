import { GatewayError, type ModelGateway, type ModelRequest, type ModelResponse } from "@peermindful/intelligence";

/**
 * Adapter for any OpenAI-style `POST {baseUrl}/chat/completions` router. Added for LOCAL TESTING (DEC-006, the production
 * provider, is still open). Never put prompt text, user content or the API key into an error message or a log line.
 */
export interface OpenAiCompatibleOptions {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly model: string;
  /** Injectable for tests. Defaults to the global fetch. */
  readonly fetch?: typeof fetch;
}

type JsonMode = "json_schema" | "json_object";

/**
 * These reason before they answer and the reasoning is spent from the same token limit, so a page came back empty
 * (model bench, 2026-12-24). The router maps `reasoning_effort` for them; reasoning is kept low and the limit doubled.
 */
const REASONING_HEAVY_RE = /gemini-(?:[3-9]|\d\d)|\bergo\b/i;
const reasoningLimits = (model: string, maxOutputTokens: number): Record<string, unknown> =>
  (REASONING_HEAVY_RE.test(model) ? { max_tokens: maxOutputTokens * 2, reasoning_effort: "low" } : { max_tokens: maxOutputTokens });

/** Cap on how much of a model's parse error is kept (it describes structure, never user content). */
const MAX_DETAIL = 120;

export class OpenAiCompatibleModel implements ModelGateway {
  readonly modelId: string;
  private readonly url: string;
  private readonly apiKey: string;
  private readonly fetchFn: typeof fetch;
  /** Set once the router rejected json_schema for this model, so later calls skip the doomed first request. */
  private jsonSchemaRejected = false;

  constructor(options: OpenAiCompatibleOptions) {
    this.modelId = options.model;
    this.url = `${options.baseUrl.replace(/\/+$/, "")}/chat/completions`;
    this.apiKey = options.apiKey;
    this.fetchFn = options.fetch ?? fetch;
  }

  /** True once this model's router rejected `json_schema` and calls use `json_object` instead (reported by the live smoke test). */
  get usesJsonObjectFallback(): boolean {
    return this.jsonSchemaRejected;
  }

  async generate<T>(request: ModelRequest<T>): Promise<ModelResponse<T>> {
    if (request.signal?.aborted) throw new GatewayError("aborted", "Request was aborted");
    const timeout = AbortSignal.timeout(request.budget.timeoutMs);
    const signal = request.signal ? AbortSignal.any([timeout, request.signal]) : timeout;

    let mode: JsonMode = this.jsonSchemaRejected ? "json_object" : "json_schema";
    let response = await this.post(request, mode, signal, timeout);
    if (response.status === 400 && mode === "json_schema") {
      this.jsonSchemaRejected = true;
      mode = "json_object";
      response = await this.post(request, mode, signal, timeout);
    }
    if (response.status < 200 || response.status >= 300) {
      throw new GatewayError("provider_error", `Model provider returned HTTP ${response.status}`);
    }
    return this.readResponse(request, response.text);
  }

  private async post(request: ModelRequest<unknown>, mode: JsonMode, signal: AbortSignal, timeout: AbortSignal): Promise<{ status: number; text: string }> {
    const system = mode === "json_object"
      ? `${request.system}\n\nReply with one JSON object that matches this JSON schema, and nothing else:\n${JSON.stringify(request.output.jsonSchema)}`
      : request.system;
    const body = {
      model: this.modelId,
      messages: [{ role: "system", content: system }, { role: "user", content: request.user }],
      ...reasoningLimits(this.modelId, request.budget.maxOutputTokens),
      response_format: mode === "json_schema"
        ? { type: "json_schema", json_schema: { name: request.output.name, schema: request.output.jsonSchema, strict: true } }
        : { type: "json_object" },
    };
    try {
      const res = await this.fetchFn(this.url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${this.apiKey}` },
        body: JSON.stringify(body),
        signal,
      });
      return { status: res.status, text: await res.text() };
    } catch (error) {
      // Only the error class is kept: fetch errors can carry the URL and, in some runtimes, request details.
      if (request.signal?.aborted) throw new GatewayError("aborted", "Request was aborted");
      if (timeout.aborted) throw new GatewayError("timeout", `Model call exceeded ${request.budget.timeoutMs} ms`);
      throw new GatewayError("unavailable", `Model provider unreachable (${error instanceof Error ? error.name : "error"})`);
    }
  }

  private readResponse<T>(request: ModelRequest<T>, text: string): ModelResponse<T> {
    const invalid = (detail: string): GatewayError => new GatewayError("invalid_output", `Model output rejected: ${detail.slice(0, MAX_DETAIL)}`);
    let envelope: unknown;
    try {
      envelope = JSON.parse(text);
    } catch {
      throw invalid("response was not JSON");
    }
    const choice = (envelope as { choices?: Array<{ message?: { content?: unknown }; finish_reason?: unknown }> }).choices?.[0];
    const content = choice?.message?.content;
    if (typeof content !== "string" || content.trim().length === 0) throw invalid(`no message content (finish_reason ${typeof choice?.finish_reason === "string" ? choice.finish_reason : "none"})`);
    if (choice?.finish_reason === "length") throw invalid("output was cut off at the token limit");

    let raw: unknown;
    try {
      raw = JSON.parse(stripFences(content));
    } catch {
      throw invalid("content was not valid JSON");
    }
    const parsed = request.output.parse(raw);
    if (!parsed.ok) throw invalid(parsed.error);

    const usage = (envelope as { usage?: { prompt_tokens?: unknown; completion_tokens?: unknown } }).usage;
    const inputTokens = typeof usage?.prompt_tokens === "number" ? usage.prompt_tokens : Math.ceil((request.system.length + request.user.length) / 4);
    const outputTokens = typeof usage?.completion_tokens === "number" ? usage.completion_tokens : Math.ceil(content.length / 4);
    return { output: parsed.value, usage: { inputTokens, outputTokens }, modelId: this.modelId, provider: "openai_compatible" };
  }
}

/** Removes one surrounding ```json fence. Anything else is left for JSON.parse to reject. */
export function stripFences(content: string): string {
  const m = /^\s*```(?:json)?\s*\n?([\s\S]*?)\n?\s*```\s*$/i.exec(content);
  return (m ? (m[1] as string) : content).trim();
}
