import { z } from "zod";
import { API_VERSION, ErrorEnvelope, HEADER, type ClientPlatform, type ErrorCode } from "./common.js";
import { operations, type OperationArgs, type OperationId, type OperationResult } from "./operations.js";
import { AgentStreamEvent, AgentStreamEventName } from "./resources.js";
import { parseTolerantly } from "./tolerance.js";

/** Minimal operation shape the transport needs; both `operations` and `internalOperations` satisfy it. */
export interface TransportOp {
  method: string;
  path: string;
  auth?: boolean;
  response?: z.ZodType | undefined;
}
export interface CallArgs {
  params?: Record<string, unknown>;
  query?: Record<string, unknown>;
  body?: unknown;
  idempotencyKey?: string;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: ErrorCode | "network_error" | "invalid_response",
    message: string,
    readonly requestId: string | null,
    readonly details: Record<string, unknown> | undefined,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export interface ClientOptions {
  baseUrl: string;
  /** Return the current bearer token (refresh it first if needed). Null sends no Authorization header. */
  getToken: () => Promise<string | null> | string | null;
  platform: ClientPlatform;
  appVersion: string;
  /** Defaults to the global `fetch` (browsers, React Native, Node 18+). */
  fetch?: typeof fetch;
  /** Supply where `crypto.randomUUID` is unavailable (older React Native). */
  generateKey?: () => string;
  /** Validate every success body against its schema (default true). */
  validateResponses?: boolean;
  /**
   * For an installed app (KI-131): an enum value added by a newer server is replaced by a neutral one, or the item that
   * holds it is left out, where the contract allows. Never applied to sync results or an account export.
   */
  tolerateUnknownValues?: boolean;
}

/** A left-out sync result would leave its change queued for ever, and an export must be complete. */
const STRICT_PATHS = /\/sync\/mutations|\/account\/export/;

const KNOWN_STREAM_EVENTS: ReadonlySet<string> = new Set(AgentStreamEventName.options);

/** What an unknown error code means is read from the HTTP status, so an app already installed still reacts properly. */
const CODE_FOR_STATUS: Readonly<Record<number, ErrorCode>> = { 401: "unauthenticated", 403: "forbidden", 404: "not_found", 426: "client_upgrade_required", 429: "rate_limited", 503: "unavailable" };

/**
 * A newer server may send an error code this app has never heard of. The message, request id and details are still kept,
 * and the code falls back to the one the status stands for. 426 always means "update the app", whatever the body says.
 */
export function errorFromBody(status: number, json: unknown, requestId: string | null): ApiError {
  const env = ErrorEnvelope.safeParse(json);
  if (env.success) {
    const e = env.data.error;
    return new ApiError(status, status === 426 ? "client_upgrade_required" : e.code, e.message, e.request_id, e.details);
  }
  const e = (json as { error?: { message?: unknown; request_id?: unknown; details?: unknown } } | null | undefined)?.error;
  const code = CODE_FOR_STATUS[status] ?? "invalid_response";
  const details = typeof e?.details === "object" && e.details !== null ? (e.details as Record<string, unknown>) : undefined;
  return new ApiError(status, code, typeof e?.message === "string" ? e.message : "unrecognised error body", typeof e?.request_id === "string" ? e.request_id : requestId, details);
}

/** No Node-only APIs: only fetch, URL, URLSearchParams and (optionally) crypto.randomUUID. */
export function createTransport(opts: ClientOptions) {
  const doFetch = opts.fetch ?? ((input: string | URL, init?: RequestInit) => fetch(input, init));
  const base = opts.baseUrl.replace(/\/+$/, "");
  const newKey = (): string => {
    if (opts.generateKey) return opts.generateKey();
    const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
    if (c?.randomUUID) return c.randomUUID();
    throw new Error("No idempotency key generator: pass generateKey or polyfill crypto.randomUUID");
  };

  return async function send(op: TransportOp, a: CallArgs): Promise<unknown> {
    let path: string = op.path;
    for (const [k, v] of Object.entries(a.params ?? {})) path = path.replace(`{${k}}`, encodeURIComponent(String(v)));
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(a.query ?? {})) if (v !== undefined && v !== null) qs.set(k, String(v));
    const url = `${base}${path}${qs.size > 0 ? `?${qs.toString()}` : ""}`;

    const headers: Record<string, string> = {
      accept: "application/json",
      [HEADER.apiVersion]: API_VERSION,
      [HEADER.clientPlatform]: opts.platform,
      [HEADER.clientVersion]: opts.appVersion,
    };
    if (op.auth !== false) {
      const t = await opts.getToken();
      if (t) headers["authorization"] = `Bearer ${t}`;
    }
    if (op.method !== "get") headers[HEADER.idempotencyKey] = a.idempotencyKey ?? newKey();
    let body: string | undefined;
    if (a.body !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(a.body);
    }

    let res: Response;
    try {
      res = await doFetch(url, { method: op.method.toUpperCase(), headers, ...(body !== undefined ? { body } : {}) });
    } catch (e) {
      throw new ApiError(0, "network_error", e instanceof Error ? e.message : "network error", null, undefined);
    }
    const requestId = res.headers.get(HEADER.requestId);
    if (res.status === 204) return undefined;
    const text = await res.text();
    let json: unknown;
    try {
      json = text.length > 0 ? JSON.parse(text) : undefined;
    } catch {
      throw res.status === 426 ? errorFromBody(426, undefined, requestId) : new ApiError(res.status, "invalid_response", "response was not JSON", requestId, undefined);
    }
    if (!res.ok) {
      throw errorFromBody(res.status, json, requestId);
    }
    if (op.response && opts.validateResponses !== false) {
      const tolerate = opts.tolerateUnknownValues === true && !STRICT_PATHS.test(op.path);
      const parsed = tolerate ? parseTolerantly(op.response, json) : op.response.safeParse(json);
      if (!parsed.success) throw new ApiError(res.status, "invalid_response", "response did not match contract", requestId, { issues: parsed.error.issues.length });
      return parsed.data;
    }
    return json;
  };
}

export function createClient(opts: ClientOptions) {
  const send = createTransport(opts);
  async function call<K extends OperationId>(id: K, args?: OperationArgs<K>): Promise<OperationResult<K>> {
    return (await send(operations[id] as TransportOp, (args ?? {}) as CallArgs)) as OperationResult<K>;
  }
  return { call };
}
export type PeerMindfulClient = ReturnType<typeof createClient>;

/* ------------------------------------------------------------------ server-sent events (agent stream) */

export interface SseFrame {
  event: string;
  data: string;
}

/**
 * Incremental parser for `text/event-stream`. Feed it decoded text in any chunking; it returns the frames completed
 * so far. Handles LF and CRLF, comments (lines starting with `:`) and multi-line `data`.
 */
export function createSseParser(): { push(chunk: string): SseFrame[] } {
  let buffer = "";
  let heldCr = false; // a chunk may end between the CR and LF of a CRLF pair
  return {
    push(chunk: string): SseFrame[] {
      let text = (heldCr ? "\r" : "") + chunk;
      heldCr = text.endsWith("\r");
      if (heldCr) text = text.slice(0, -1);
      buffer += text.replace(/\r\n?/g, "\n");
      const frames: SseFrame[] = [];
      let at = buffer.indexOf("\n\n");
      while (at !== -1) {
        const block = buffer.slice(0, at);
        buffer = buffer.slice(at + 2);
        let event = "message";
        const data: string[] = [];
        for (const line of block.split("\n")) {
          if (line.startsWith(":") || line.length === 0) continue;
          const colon = line.indexOf(":");
          const field = colon === -1 ? line : line.slice(0, colon);
          const value = colon === -1 ? "" : line.slice(colon + 1).replace(/^ /, "");
          if (field === "event") event = value;
          else if (field === "data") data.push(value);
        }
        if (data.length > 0) frames.push({ event, data: data.join("\n") });
        at = buffer.indexOf("\n\n");
      }
      return frames;
    },
  };
}

/**
 * Calls POST /v1/agent/stream and yields validated events. Failures before the stream opens (401, 403, 404, 429,
 * 503 model_provider_not_configured ...) throw `ApiError` exactly like `client.call`. Needs a fetch whose response
 * body is a readable stream (browsers, Node, Android WebView); native Android uses OkHttp's SSE instead.
 */
export async function* streamAgent(
  opts: ClientOptions,
  request: z.input<typeof operations.agentStream.body>,
  extra: { idempotencyKey?: string; signal?: AbortSignal } = {},
): AsyncGenerator<AgentStreamEvent> {
  const doFetch = opts.fetch ?? ((input: string | URL, init?: RequestInit) => fetch(input, init));
  const token = await opts.getToken();
  const key = extra.idempotencyKey ?? opts.generateKey?.() ?? (globalThis as { crypto?: { randomUUID?: () => string } }).crypto?.randomUUID?.();
  if (!key) throw new Error("No idempotency key generator: pass idempotencyKey, generateKey or polyfill crypto.randomUUID");
  const body = operations.agentStream.body.parse(request);
  let res: Response;
  try {
    res = await doFetch(`${opts.baseUrl.replace(/\/+$/, "")}${operations.agentStream.path}`, {
      method: "POST",
      headers: {
        accept: "text/event-stream",
        "content-type": "application/json",
        [HEADER.apiVersion]: API_VERSION,
        [HEADER.clientPlatform]: opts.platform,
        [HEADER.clientVersion]: opts.appVersion,
        [HEADER.idempotencyKey]: key,
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(body),
      ...(extra.signal ? { signal: extra.signal } : {}),
    });
  } catch (e) {
    throw new ApiError(0, "network_error", e instanceof Error ? e.message : "network error", null, undefined);
  }
  const requestId = res.headers.get(HEADER.requestId);
  if (!res.ok) {
    let json: unknown;
    try {
      json = await res.json();
    } catch {
      throw res.status === 426 ? errorFromBody(426, undefined, requestId) : new ApiError(res.status, "invalid_response", "response was not JSON", requestId, undefined);
    }
    throw errorFromBody(res.status, json, requestId);
  }
  if (!(res.headers.get("content-type") ?? "").startsWith("text/event-stream") || !res.body) {
    throw new ApiError(res.status, "invalid_response", "expected an event stream", requestId, undefined);
  }
  const parser = createSseParser();
  const decoder = new TextDecoder();
  const reader = res.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      const text = done ? decoder.decode() : decoder.decode(value, { stream: true });
      for (const frame of parser.push(done ? `${text}\n\n` : text)) {
        let data: unknown;
        try {
          data = JSON.parse(frame.data);
        } catch {
          throw new ApiError(res.status, "invalid_response", "event data was not JSON", requestId, undefined);
        }
        // An event name added by a newer server is skipped, so it cannot break a reply on an app already installed.
        if (!KNOWN_STREAM_EVENTS.has(frame.event)) continue;
        const event = { event: frame.event, data };
        const parsed = opts.tolerateUnknownValues ? parseTolerantly(AgentStreamEvent, event) : AgentStreamEvent.safeParse(event);
        if (!parsed.success) throw new ApiError(res.status, "invalid_response", "event did not match contract", requestId, undefined);
        yield parsed.data;
      }
      if (done) return;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}
