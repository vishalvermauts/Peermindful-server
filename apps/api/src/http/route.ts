import { createHash, createHmac } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { z } from "zod";
import { HEADER, isWrite, operations, type HttpMethod, type OperationId } from "@peermindful/contracts";
import type { Database, UserTx } from "../db/database.js";
import { AppError } from "../errors.js";
import { resolveIdentity } from "../domain/users.js";
import { pseudonym } from "../logger.js";
import type { AuthVerifier } from "../auth/verifier.js";
import { AuthError } from "../auth/verifier.js";
import type { RateLimiter } from "./rate-limit.js";

type Ops = typeof operations;
type Out<T> = T extends z.ZodType ? z.output<T> : undefined;

export interface HandlerCtx<K extends OperationId> {
  tx: UserTx;
  userId: string;
  params: Out<Ops[K]["params"]>;
  query: Out<Ops[K]["query"]>;
  body: Out<Ops[K]["body"]>;
}
/** What the transport needs from an operation definition (consumer `operations` and `internalOperations` both fit). */
export interface CoreOp {
  method: string;
  path: string;
  params?: z.ZodType | undefined;
  query?: z.ZodType | undefined;
  body?: z.ZodType | undefined;
  response?: z.ZodType | undefined;
  successStatus?: number | undefined;
}
export interface CoreCtx {
  tx: UserTx;
  userId: string;
  params: any; // eslint-disable-line @typescript-eslint/no-explicit-any -- validated by the operation schemas; typed per call site
  query: any; // eslint-disable-line @typescript-eslint/no-explicit-any
  body: any; // eslint-disable-line @typescript-eslint/no-explicit-any
}
export interface RouteOptions {
  ownIdempotency?: boolean;
  /**
   * Hides the route: when set, every authentication failure and every account for which the gate returns false gets the
   * exact 404 an unknown path gets (before input is parsed), so the surface is not revealed. Used for the Engine Lab.
   */
  gate?: (tx: UserTx) => Promise<boolean>;
  /**
   * Message bodies are sensitive. The idempotency record stores a reference (`cacheBody`) instead of the response, the
   * replay rebuilds the response with `rehydrate`, and the request hash is a keyed HMAC so short messages cannot be
   * recovered from the stored hash.
   */
  sensitiveBody?: { rehydrate: (tx: UserTx, cached: unknown) => Promise<unknown> };
  /**
   * For reads that call a slow dependency (a model): the handler gets the database and manages its own short
   * transactions instead of one request-long transaction, so no connection is held while it waits. GET only.
   */
  direct?: (ctx: { db: Database; userId: string; query: any; params: any }) => Promise<HandlerResult>; // eslint-disable-line @typescript-eslint/no-explicit-any
}
export interface HandlerResult {
  status?: number;
  body?: unknown;
  /** Tags the stored idempotent response so deleting the entity scrubs the cached copy. */
  entity?: { type: string; id: string };
  /** With `sensitiveBody`: the reference stored in the idempotency record instead of the response body. */
  cacheBody?: unknown;
}
export type Handler<K extends OperationId> = (ctx: HandlerCtx<K>) => Promise<HandlerResult>;

export interface RouteDeps {
  db: Database;
  auth: AuthVerifier;
  limiter: RateLimiter;
  pseudonymSalt: string;
  isProd: boolean;
  /** Notes that an account made a request (at most one write a minute). Never fails the request. */
  seen?: (userId: string, req: FastifyRequest) => Promise<void>;
  /** Counters since the process started, shown on the admin health page. */
  stats?: { rateLimited: number; serverErrors: number };
}

declare module "fastify" {
  interface FastifyRequest {
    /** Safe per-user log label; set after authentication. */
    userLabel?: string;
  }
}

function parse<T extends z.ZodType | undefined>(schema: T, value: unknown, where: string): Out<T> {
  if (!schema) return undefined as Out<T>;
  const r = (schema as z.ZodType).safeParse(value);
  if (!r.success) {
    // Paths and codes only. Never echo submitted values (they may be personal).
    throw new AppError("validation_failed", `Invalid ${where}`, { issues: r.error.issues.map((i) => ({ path: i.path.join("."), code: i.code })) });
  }
  return r.data as Out<T>;
}

export function bearer(req: FastifyRequest): string {
  const h = req.headers.authorization;
  const m = h ? /^Bearer ([^\s]+)$/.exec(h) : null;
  if (!m?.[1]) throw new AppError("unauthenticated", "Missing or malformed bearer token");
  return m[1];
}

export async function authenticate(deps: RouteDeps, req: FastifyRequest) {
  try {
    const id = await deps.auth.verify(bearer(req));
    const resolved = await resolveIdentity(deps.db, id.subject, id.emailVerified);
    if (resolved.kind === "active") await deps.seen?.(resolved.userId, req);
    return { subject: id.subject, resolved };
  } catch (e) {
    if (e instanceof AuthError) throw new AppError("unauthenticated", "Invalid or expired token");
    throw e;
  }
}

export async function limit(deps: RouteDeps, reply: FastifyReply, key: string, route: string): Promise<void> {
  const d = await deps.limiter.consume(key, route);
  void reply.header("ratelimit-limit", String(d.limit)).header("ratelimit-remaining", String(d.remaining)).header("ratelimit-reset", String(d.resetSeconds));
  if (!d.allowed) {
    if (deps.stats) deps.stats.rateLimited += 1;
    void reply.header("retry-after", String(d.resetSeconds));
    throw new AppError("rate_limited", "Too many requests");
  }
}

export function idempotencyKey(req: FastifyRequest): string {
  const raw = req.headers[HEADER.idempotencyKey];
  const key = Array.isArray(raw) ? raw[0] : raw;
  if (!key) throw new AppError("idempotency_key_required", "Idempotency-Key header is required for writes");
  if (!/^[A-Za-z0-9_:.-]{8,128}$/.test(key)) throw new AppError("validation_failed", "Idempotency-Key must be 8-128 URL-safe characters");
  return key;
}

const toExpressPath = (p: string) => p.replace(/\{(\w+)\}/g, ":$1");

const hideRoute = () => new AppError("not_found", "Route not found");

/**
 * Registers an operation. The wrapper authenticates, rate-limits, validates input and output against the contract
 * schemas, scopes the database transaction to the authenticated user and implements idempotent writes.
 * `ownIdempotency` operations (sync batches) skip the response cache: each mutation is recorded by its own id, so a
 * redelivered batch re-resolves from that ledger (and deleted entities never linger in a cached body).
 */
export function registerOperation(app: FastifyInstance, deps: RouteDeps, id: string, op: CoreOp, handler: (ctx: CoreCtx) => Promise<HandlerResult>, opts: RouteOptions = {}): void {
  app.route({
    method: op.method.toUpperCase() as "GET",
    url: toExpressPath(op.path),
    config: { operationId: id },
    handler: async (req, reply) => {
      await limit(deps, reply, `ip:${req.ip}`, id);
      let userId: string;
      try {
        const { resolved } = await authenticate(deps, req);
        if (resolved.kind === "deleted") throw new AppError("account_deleted", "This account has been deleted");
        userId = resolved.userId;
      } catch (e) {
        if (opts.gate) throw hideRoute();
        throw e;
      }
      req.userLabel = pseudonym(userId, deps.pseudonymSalt);
      await limit(deps, reply, `user:${userId}`, id);
      if (opts.gate && !(await deps.db.withUser(userId, opts.gate))) throw hideRoute();

      const params = parse(op.params, req.params, "path parameters");
      const query = parse(op.query, req.query, "query");
      const body = parse(op.body, req.body, "body");
      const write = isWrite(op.method as HttpMethod);
      const headerKey = write ? idempotencyKey(req) : null; // required for every write
      const key = opts.ownIdempotency ? null : headerKey;
      const material = `${op.method} ${req.url} ${JSON.stringify(req.body ?? null)}`;
      const hash = opts.sensitiveBody
        ? createHmac("sha256", `${deps.pseudonymSalt}|${userId}`).update(material).digest("hex")
        : createHash("sha256").update(material).digest("hex");

      if (opts.direct) {
        if (write) throw new Error("direct operations must be reads");
        const result = await opts.direct({ db: deps.db, userId, query, params });
        const out = op.response && result.body !== undefined ? op.response.parse(result.body) : undefined;
        reply.code(result.status ?? op.successStatus ?? 200);
        return out === undefined ? reply.send() : reply.send(out);
      }

      const outcome = await deps.db.withUser(
        userId,
        async (tx) => {
          if (key) {
            const prior = await tx.query<{ request_hash: string; status_code: number; response_body: unknown }>(
              "SELECT request_hash, status_code, response_body FROM idempotency_keys WHERE user_id=$1 AND key=$2 AND expires_at > now()",
              [userId, key],
            );
            const p = prior[0];
            if (p) {
              if (p.request_hash !== hash) throw new AppError("idempotency_key_reused", "Idempotency-Key was already used with a different request");
              if (p.response_body === null && p.status_code !== 204) throw new AppError("not_found", "The resource from the original request was deleted");
              if (opts.sensitiveBody && p.response_body !== null) {
                const rebuilt = op.response ? op.response.parse(await opts.sensitiveBody.rehydrate(tx, p.response_body)) : undefined;
                return { replay: true as const, status: p.status_code, body: rebuilt };
              }
              return { replay: true as const, status: p.status_code, body: p.response_body };
            }
          }
          const result = await handler({ tx, userId, params, query, body });
          const status = result.status ?? op.successStatus ?? 200;
          const out = op.response && result.body !== undefined ? op.response.parse(result.body) : undefined;
          if (key) {
            const stored = opts.sensitiveBody ? (result.cacheBody ?? null) : out;
            await tx.query("DELETE FROM idempotency_keys WHERE user_id=$1 AND expires_at <= now()", [userId]);
            await tx.query(
              `INSERT INTO idempotency_keys (user_id, key, request_hash, status_code, response_body, entity_type, entity_id, expires_at)
               VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7, now() + interval '24 hours')`,
              [userId, key, hash, status, stored === undefined || stored === null ? null : JSON.stringify(stored), result.entity?.type ?? null, result.entity?.id ?? null],
            );
          }
          return { replay: false as const, status, body: out };
        },
        { write },
      );
      if (outcome.replay) void reply.header(HEADER.idempotentReplay, "true");
      reply.code(outcome.status);
      if (outcome.status === 204 || outcome.body === undefined || outcome.body === null) return reply.send();
      return reply.send(outcome.body);
    },
  });
}

/** Registers a consumer contract operation by id. */
export function register<K extends OperationId>(app: FastifyInstance, deps: RouteDeps, id: K, handler: Handler<K>, opts: RouteOptions = {}): void {
  registerOperation(app, deps, id, operations[id] as unknown as CoreOp, (ctx) => handler(ctx as unknown as HandlerCtx<K>), opts);
}
