import { createPollySynthesizer, SpeechService, type Synthesizer } from "./speech/synthesizer.js";
import { randomUUID } from "node:crypto";
import cors from "@fastify/cors";
import Fastify, { LogController, type FastifyBaseLogger, type FastifyInstance } from "fastify";
import type { DestinationStream } from "pino";
import { ZodError } from "zod";
import { API_VERSION, HEADER } from "@peermindful/contracts";
import { createAuthVerifier, type AuthVerifier } from "./auth/verifier.js";
import type { Config } from "./config.js";
import { EnvelopeCrypto, type KeyProvider } from "./crypto/envelope.js";
import { createKeyProvider } from "./crypto/key-provider.js";
import type { Database } from "./db/database.js";
import { DbCalculationQueue, type CalculationQueue } from "./domain/calculation.js";
import { createProfilePolicy } from "./domain/engine-access.js";
import { InsightModelRunner, type FlightTable } from "./domain/insight-model.js";
import { ModelAdmission } from "./domain/model-admission.js";
import { curatedCrisisProvider } from "./safety/crisis-resources.js";
import { DbUsageGovernor, type AgentDeps, type UsageGovernor } from "./domain/agent.js";
import { expressTodayCard, type CrisisResourceProvider, type ModelGateway } from "@peermindful/intelligence";
import { AstroTimingEngine, type TimingEngine } from "./engine/timing-engine.js";
import { CalculationWorker } from "./worker/calculation-worker.js";
import { TodayPregenWorker } from "./worker/today-pregen.js";
import { WeeklyPregenWorker } from "./worker/weekly-pregen.js";
import { PushScheduler } from "./worker/push-scheduler.js";
import { ReportAlertWorker } from "./worker/report-alert.js";
import type { PushSender } from "./push/sender.js";
import { createPushSender } from "./push/transports.js";
import { AppError } from "./errors.js";
import { InMemoryRateLimiter, type RateLimiter } from "./http/rate-limit.js";
import { authenticate, type RouteDeps } from "./http/route.js";
import { compareSemver, isSemver } from "./http/semver.js";
import { createLogger } from "./logger.js";
import { PUBLIC_PATHS } from "./http/public-pages.js";
import { isAdminPath, registerAdmin } from "./http/admin-routes.js";
import { isWebAppRequest, registerWebApp } from "./http/web-app.js";
import { createActivityRecorder } from "./domain/activity.js";
import { registerRoutes } from "./routes.js";

export interface AppOptions {
  config: Config;
  db: Database;
  /** Defaults to the verifier selected by config (JWKS, or dev when explicitly enabled outside production). */
  authVerifier?: AuthVerifier;
  keyProvider?: KeyProvider | undefined;
  rateLimiter?: RateLimiter;
  calculationQueue?: CalculationQueue;
  /** Defaults to the real engine (`@peermindful/astro-engine`, loaded lazily). Tests inject fakes. */
  engine?: TimingEngine;
  /**
   * Model provider for the agent. None exists yet (DEC-006): without one the agent answers crisis and clarify turns
   * locally and returns 503 `model_provider_not_configured` for everything else. Tests inject fakes.
   */
  modelGateway?: ModelGateway;
  /** Crisis resources provider. Default: the curated in-repo dataset (DEC-066, entries pending DEC-023 review); unknown countries get the generic fallback. */
  crisisResources?: CrisisResourceProvider;
  /** Budget and cost attribution hook for model calls. Default: daily token cap from config, summed from usage_events. */
  usageGovernor?: UsageGovernor;
  /** Clock for the agent and insights (tests). */
  now?: () => Date;
  /** Push transport. Default: from config (the dev log transport unless push is enabled and set to live). Tests inject fakes. */
  pushSender?: PushSender;
  /** Read-aloud voice (tests pass a stand-in; production builds Polly from the config). */
  synthesizer?: Synthesizer;
  /** Log destination (tests capture it). */
  logStream?: DestinationStream;
}

declare module "fastify" {
  interface FastifyInstance {
    /** In-process calculation worker. Started on ready only when CALC_WORKER_ENABLED; tests drive it with `drain()`. */
    calcWorker: CalculationWorker;
    /** Long chapters; tests await `chapters.idle()` for the ahead-of-time writes. */
    chapters: import("./domain/chapters.js").ChapterService;
    /** Weekly reviews (the Sunday push asks it for the week's line). */
    weeklyReview: import("./domain/weekly-review.js").WeeklyReviewService;
    /** Writes the weekly review when the week closes. Present only with WEEKLY_PREGEN_ENABLED and a model provider. */
    weeklyPregen: WeeklyPregenWorker | undefined;
    /** Pattern service; tests await `patterns.idle()` for the background check. */
    patterns: import("./domain/patterns.js").PatternService;
    /** Ahead-of-time Today cards. Present only with TODAY_PREGEN_ENABLED and a model provider; tests call `tick()`. */
    todayPregen: TodayPregenWorker | undefined;
    /** Present only with PUSH_ENABLED; tests call `tick()`. */
    pushScheduler: PushScheduler | undefined;
  }
}

const OPEN_PATHS = new Set(["/healthz", "/readyz", "/v1/config/client", "/v1/safety/crisis-resources"]);

export async function buildApp(o: AppOptions): Promise<FastifyInstance> {
  const { config, db } = o;
  const app = Fastify({
    loggerInstance: createLogger(config.logLevel, o.logStream) as FastifyBaseLogger,
    // Fastify's own per-request lines are off; the onResponse hook below writes the single redacted request line.
    logController: new LogController({ disableRequestLogging: true }),
    // One hop: the address the nearest proxy saw. Trusting the whole X-Forwarded-For chain would let a caller pick its own
    // address and step round every per-address rate limit.
    trustProxy: config.trustProxy ? (_address: string, hop: number) => hop === 0 : false,
    bodyLimit: 256 * 1024,
    genReqId: (req) => {
      const h = req.headers[HEADER.requestId];
      return typeof h === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(h) ? h : randomUUID();
    },
  });

  const keyProvider = o.keyProvider ?? createKeyProvider(config);
  const deps: RouteDeps = {
    db,
    auth: o.authVerifier ?? createAuthVerifier(config),
    limiter: o.rateLimiter ?? new InMemoryRateLimiter(config.rateLimitPerMinute),
    pseudonymSalt: config.logPseudonymSalt,
    isProd: config.nodeEnv === "production",
    stats: { rateLimited: 0, serverErrors: 0 },
  };

  const record = createActivityRecorder({ db, now: o.now ?? (() => new Date()) });
  deps.seen = async (userId, req) => {
    // Looking at the admin panel is not use of the app.
    if (isAdminPath(req.url.split("?")[0] ?? "")) return;
    try {
      await record(userId, req.headers[HEADER.clientPlatform], req.headers[HEADER.clientVersion]);
    } catch (e) {
      req.log.warn({ errName: (e as Error).name }, "activity not recorded");
    }
  };

  if (config.corsOrigins.length > 0) {
    await app.register(cors, {
      origin: config.corsOrigins,
      allowedHeaders: ["authorization", "content-type", HEADER.idempotencyKey, HEADER.apiVersion, HEADER.clientPlatform, HEADER.clientVersion, HEADER.requestId],
      exposedHeaders: [HEADER.requestId, HEADER.idempotentReplay, "ratelimit-limit", "ratelimit-remaining", "ratelimit-reset", "retry-after"],
      methods: ["GET", "POST", "PUT", "PATCH", "DELETE"],
      maxAge: 600,
    });
  }

  app.addHook("onRequest", async (req, reply) => {
    void reply.header(HEADER.requestId, req.id).header(HEADER.apiVersion, API_VERSION);
    // Responses are personal: no cache may keep them, and no browser may guess another content type.
    void reply.header("cache-control", "no-store").header("x-content-type-options", "nosniff");
    const path = req.url.split("?")[0] ?? "";
    if (OPEN_PATHS.has(path) || PUBLIC_PATHS.has(path) || req.method === "OPTIONS") return;
    // Browser pages and the admin panel are not app clients: no version headers or minimum version apply.
    if (isAdminPath(path) || isWebAppRequest(req)) return;
    const v = req.headers[HEADER.apiVersion];
    if (typeof v === "string" && v !== API_VERSION) throw new AppError("unsupported_api_version", `Supported API version: ${API_VERSION}`);
    const platform = req.headers[HEADER.clientPlatform];
    const version = req.headers[HEADER.clientVersion];
    if (typeof platform !== "string" || typeof version !== "string") {
      if (config.nodeEnv === "production") throw new AppError("validation_failed", "X-Client-Platform and X-Client-Version headers are required");
      return;
    }
    if (!isSemver(version)) throw new AppError("validation_failed", "X-Client-Version must be semantic (x.y.z)");
    const min = config.minClientVersions[platform];
    if (min && compareSemver(version, min) < 0) {
      throw new AppError("client_upgrade_required", "Please update the app to continue", { min_version: min, platform });
    }
  });

  // Request logging: method, route pattern (no ids, no query string), status, duration, pseudonymous user. No bodies.
  app.addHook("onResponse", async (req, reply) => {
    if (reply.statusCode >= 500 && deps.stats) deps.stats.serverErrors += 1;
    req.log.info(
      { requestId: req.id, method: req.method, route: req.routeOptions.url ?? "unmatched", status: reply.statusCode, ms: Math.round(reply.elapsedTime), user: req.userLabel },
      "request",
    );
  });

  app.setNotFoundHandler((req, reply) => {
    void reply.code(404).send({ error: { code: "not_found", message: "Route not found", request_id: req.id } });
  });

  app.setErrorHandler((err, req, reply) => {
    const send = (status: number, code: string, message: string, details?: Record<string, unknown>) =>
      reply.code(status).send({ error: { code, message, request_id: req.id, ...(details ? { details } : {}) } });
    if (err instanceof AppError) return send(err.status, err.code, err.message, err.details);
    if (err instanceof ZodError) {
      return send(400, "validation_failed", "Invalid request", { issues: err.issues.map((i) => ({ path: i.path.join("."), code: i.code })) });
    }
    const fe = err as { code?: string; statusCode?: number };
    if (fe.code === "FST_ERR_CTP_BODY_TOO_LARGE") return send(413, "payload_too_large", "Request body is too large");
    if (fe.statusCode && fe.statusCode >= 400 && fe.statusCode < 500) return send(400, "validation_failed", "Malformed request");
    // Unknown failure: log type/code only. Driver messages can echo row values, so the message is withheld.
    req.log.error({ errName: (err as Error).name, errCode: fe.code }, "unhandled error");
    return send(500, "internal_error", "Something went wrong");
  });

  app.get("/healthz", async () => ({ status: "ok" }));
  app.get("/readyz", async (_req, reply) => {
    try {
      await db.ping();
      return { status: "ready", encryption: keyProvider ? "configured" : "unconfigured", calculation_worker: config.calcWorker.enabled ? "enabled" : "disabled" };
    } catch {
      return reply.code(503).send({ error: { code: "unavailable", message: "Database not ready", request_id: _req.id } });
    }
  });

  const crypto = new EnvelopeCrypto(keyProvider);
  const queue = o.calculationQueue ?? new DbCalculationQueue();
  const policy = createProfilePolicy(config);
  const engine = o.engine ?? new AstroTimingEngine();
  const worker = new CalculationWorker({
    db, crypto, engine, policy, queue, settings: config.calcWorker, consumersExcluded: config.consumerTimingProfile === null,
    log: app.log, pseudonymSalt: config.logPseudonymSalt,
  });
  app.decorate("calcWorker", worker);
  if (config.calcWorker.enabled) app.addHook("onReady", async () => worker.start());
  app.addHook("onClose", async () => worker.stop());

  if (config.reportAlert.enabled) {
    const alerts = new ReportAlertWorker({ db, settings: config.reportAlert, log: app.log, ...(o.now ? { now: o.now } : {}) });
    app.addHook("onReady", async () => alerts.start());
    app.addHook("onClose", async () => alerts.stop());
  }

  const governor = o.usageGovernor ?? new DbUsageGovernor(config.agent.dailyTokenCap);
  const agent: AgentDeps = {
    admission: new ModelAdmission(config.modelAdmission, db, governor),
    crypto, policy, crisis: o.crisisResources ?? curatedCrisisProvider, gateway: o.modelGateway,
    governor,
    budget: { maxInputTokens: config.agent.maxInputTokens, maxOutputTokens: config.agent.maxOutputTokens, timeoutMs: config.agent.timeoutMs, maxSteps: config.agent.maxSteps },
    now: o.now ?? (() => new Date()), pseudonymSalt: config.logPseudonymSalt,
    layers: { crypto, engine, policy, now: o.now ?? (() => new Date()) },
  };
  // One table of in-progress Today card calls for the user's own open and the pre-generation job (KI-071).
  const todayCardFlights: FlightTable<Awaited<ReturnType<typeof expressTodayCard>>> = new Map();
  const pushSender = o.pushSender ?? createPushSender(config.push, app.log);
  const synthesizer = o.synthesizer ?? (config.tts.provider === "polly" ? createPollySynthesizer(config.tts) : undefined);
  const speech = synthesizer ? new SpeechService(synthesizer, { dailyChars: config.tts.dailyCharsPerUser, now: agent.now }) : undefined;
  registerRoutes(app, deps, { speech, pushDelivers: (type) => config.push.enabled && pushSender.delivers(type), config, crypto, queue, policy, engine, agent, agentLimiter: new InMemoryRateLimiter(config.agent.ratePerMinute), todayCardFlights });

  registerAdmin(app, deps, { config, admission: agent.admission, now: agent.now });
  if (config.webAppDir !== undefined) registerWebApp(app, { dir: config.webAppDir, authDomain: config.firebaseWeb.authDomain });

  /** The morning push uses the same job for one member at a time, whether or not the early run is on. */
  const createPregen = () =>
    new TodayPregenWorker({
      db, policy, governor: agent.governor, settings: config.todayPregen, log: app.log, pseudonymSalt: config.logPseudonymSalt, now: agent.now,
      insights: {
        policy, now: agent.now, layers: { crypto, engine, policy, now: agent.now },
        card: {
          gateway: agent.gateway, governor: agent.governor, admission: agent.admission, budget: { ...agent.budget, maxOutputTokens: config.insight.maxOutputTokens },
          pseudonymSalt: config.logPseudonymSalt, runner: new InsightModelRunner<Awaited<ReturnType<typeof expressTodayCard>>>(config.todayPregen.concurrency, undefined, todayCardFlights),
        },
        onRejected: (codes) => app.log.error({ codes }, "insight rejected by validator"),
        onCardRejected: (codes, detail) => app.log.warn({ codes, ...detail }, "today card rejected by validator"),
      },
    });

  let pregen: TodayPregenWorker | undefined;
  if (config.todayPregen.enabled && agent.gateway !== undefined) {
    pregen = createPregen();
    const job = pregen;
    app.addHook("onResponse", async (req, reply) => {
      if (req.routeOptions.url !== "/v1/insights/today" || req.method !== "GET" || reply.statusCode !== 200) return;
      await job.recordOpen(async () => {
        const { resolved } = await authenticate(deps, req);
        return resolved.kind === "deleted" ? null : resolved.userId;
      });
    });
    app.addHook("onReady", async () => job.start());
    app.addHook("onClose", async () => job.stop());
  }
  app.decorate("todayPregen", pregen);
  let weekly: WeeklyPregenWorker | undefined;
  if (config.weeklyPregen.enabled && agent.gateway !== undefined) {
    weekly = new WeeklyPregenWorker({ db, reviews: app.weeklyReview, settings: config.weeklyPregen, log: app.log, pseudonymSalt: config.logPseudonymSalt, now: agent.now });
    const job = weekly;
    app.addHook("onReady", async () => job.start());
    app.addHook("onClose", async () => job.stop());
  }
  app.decorate("weeklyPregen", weekly);
  let push: PushScheduler | undefined;
  if (config.push.enabled) {
    const writer = agent.gateway === undefined ? undefined : (pregen ?? createPregen());
    push = new PushScheduler({
      db, sender: pushSender, settings: config.push, log: app.log, pseudonymSalt: config.logPseudonymSalt, now: agent.now,
      review: (userId) => app.weeklyReview.forPush(userId),
      ...(writer ? { prepare: (userId, timezone) => writer.prepare(userId, timezone) } : {}),
    });
    const scheduler = push;
    app.addHook("onReady", async () => scheduler.start());
    app.addHook("onClose", async () => scheduler.stop());
  }
  app.decorate("pushScheduler", push);
  return app;
}
