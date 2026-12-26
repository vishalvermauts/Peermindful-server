import { Readable } from "node:stream";
import type { FastifyInstance } from "fastify";
import { AgentStreamEvent, HEADER, operations } from "@peermindful/contracts";
import { errorEvents, eventsFor, finishModelTurn, recordFailedUsage, requestHash, runModel, startTurn, type AgentDeps } from "../domain/agent.js";
import { AppError } from "../errors.js";
import { pseudonym } from "../logger.js";
import type { RateLimiter } from "./rate-limit.js";
import { authenticate, idempotencyKey, limit, type RouteDeps } from "./route.js";

/** One SSE frame. `data` is a single JSON line, so no payload text can ever break the framing. */
export function sseFrame(ev: AgentStreamEvent): string {
  const checked = AgentStreamEvent.parse(ev); // never emit a frame the contract does not describe
  return `event: ${checked.event}\ndata: ${JSON.stringify(checked.data)}\n\n`;
}

/**
 * POST /v1/agent/stream. Authenticates, rate-limits (general and agent-specific), requires an Idempotency-Key and
 * answers with `text/event-stream`. Everything that can fail before any text exists (auth, validation, ownership,
 * budget, `model_provider_not_configured`) is an ordinary JSON error with the right status. The stream itself carries
 * `start`, optional `support`, `delta`s and exactly one `done` or `error`. Nothing is written for a failed attempt.
 */
export function registerAgentStream(app: FastifyInstance, deps: RouteDeps, agent: AgentDeps, agentLimiter: RateLimiter): void {
  const op = operations.agentStream;
  app.route({
    method: "POST",
    url: op.path,
    config: { operationId: "agentStream" },
    handler: async (req, reply) => {
      await limit(deps, reply, `ip:${req.ip}`, "agentStream");
      const { resolved } = await authenticate(deps, req);
      if (resolved.kind === "deleted") throw new AppError("account_deleted", "This account has been deleted");
      const userId = resolved.userId;
      req.userLabel = pseudonym(userId, deps.pseudonymSalt);
      await limit(deps, reply, `user:${userId}`, "agentStream");
      await limit({ ...deps, limiter: agentLimiter }, reply, `agent:${userId}`, "agentStream");

      const parsed = op.body.safeParse(req.body);
      if (!parsed.success) throw new AppError("validation_failed", "Invalid body", { issues: parsed.error.issues.map((i) => ({ path: i.path.join("."), code: i.code })) });
      const body = parsed.data;
      const key = idempotencyKey(req);
      const hash = requestHash(body);

      const start = await deps.db.withUser(userId, (tx) => startTurn(tx, agent, body, key, hash), { write: true });
      let events: AgentStreamEvent[];
      let replayed = false;
      if (start.type === "stored") {
        events = eventsFor(start.record, start.text);
        replayed = start.replay;
      } else {
        const ac = new AbortController();
        // The response object closes early only when the client goes away (the request object also closes once its body is read).
        reply.raw.once("close", () => { if (!reply.raw.writableFinished) ac.abort(); });
        // Refused here (busy or budget), the answer is an ordinary JSON error: no stream has started.
        const release = await agent.admission.acquire(userId, "companion", agent.budget);
        try {
          const out = await runModel({ ...agent, onRejection: (ev) => req.log.warn(ev, "model reply rejected") }, userId, req.id, start, ac.signal);
          if (!out.ok) {
            await deps.db.withUser(userId, (tx) => recordFailedUsage(tx, agent, out), { write: true });
            events = errorEvents(body, out.code, out.retryable);
          } else {
            const done = await deps.db.withUser(userId, (tx) => finishModelTurn(tx, agent, start, out, key, hash), { write: true });
            events = eventsFor(done.record, done.text);
          }
        } finally {
          release();
        }
      }
      if (replayed) void reply.header(HEADER.idempotentReplay, "true");
      void reply
        .header("content-type", "text/event-stream; charset=utf-8")
        .header("cache-control", "no-store")
        .header("x-accel-buffering", "no")
        .code(200);
      return reply.send(Readable.from(events.map(sseFrame), { objectMode: false }));
    },
  });
}
