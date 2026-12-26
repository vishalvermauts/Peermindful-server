import type { FastifyInstance } from "fastify";
import { API_VERSION, operations, type ChapterId } from "@peermindful/contracts";
import { internalOperations } from "@peermindful/contracts/internal";
import type { Config } from "./config.js";
import type { EnvelopeCrypto } from "./crypto/envelope.js";
import type { CalculationQueue } from "./domain/calculation.js";
import { ChapterService } from "./domain/chapters.js";
import { createCheckIn, listCheckIns, removeAllCheckIns, removeCheckIn } from "./domain/check-ins.js";
import { createConversation, createUserMessage, deleteConversation, findMessage, getConversation, listConversations, listMessages, updateConversation } from "./domain/conversations.js";
import { compare, getLabState, isInternal, rate, setActiveProfile, type LabDeps } from "./domain/engine-lab.js";
import type { ProfilePolicy } from "./domain/engine-access.js";
import type { TimingEngine } from "./engine/timing-engine.js";
import { confirmMemory, createMemory, deleteMemory, editMemory, getMemory, listMemory, rejectMemory } from "./domain/memory.js";
import { latestDeletion, requestDeletion } from "./domain/account.js";
import { createExport, getExport } from "./domain/export.js";
import { createContactMessage } from "./domain/contact.js";
import { createContentReport } from "./domain/reports.js";
import { registerPublicPages } from "./http/public-pages.js";
import { registerPushToken, removePushRegistration } from "./domain/push.js";
import type { PushTokenType } from "@peermindful/contracts";
import { answerReview, listReviews, WeeklyReviewService } from "./domain/weekly-review.js";
import { answerTimeMachineDay, getTimeMachineDay, type TimeMachineDeps } from "./domain/time-machine.js";
import { grantConsent, listConsents, revokeConsent } from "./domain/consents.js";
import { createGoal, createStep, deleteGoal, deleteStep, getGoal, listGoals, listSteps, updateGoal, updateStep } from "./domain/goals.js";
import { getProfile, updateProfile } from "./domain/profile.js";
import { MIN_AGE } from "./domain/age.js";
import { expressTodayCard, inferPatterns } from "@peermindful/intelligence";
import { InsightModelRunner, type FlightTable } from "./domain/insight-model.js";
import { getTodayInsight, listInsights, postInsightFeedback, readInsight } from "./domain/insights.js";
import { setInsightFit } from "./domain/insight-fit.js";
import { getListenScript, listListen } from "./domain/listen.js";
import type { SpeechService } from "./speech/synthesizer.js";
import { getNature, getNatureDetail, getOutlook, setNatureFeedback, type PersonalDeps } from "./domain/personal.js";
import { createPerson, deletePerson, getPerson, getPersonDynamics, listPeople, updatePerson, type PeopleDeps } from "./domain/people.js";
import { PatternService } from "./domain/patterns.js";
import type { AgentDeps } from "./domain/agent.js";
import { registerAgentStream } from "./http/agent-stream.js";
import type { RateLimiter } from "./http/rate-limit.js";
import { applyMutations, getChanges } from "./domain/sync.js";
import { deleteTimingProfile, getTimingProfile, putTimingProfile } from "./domain/timing.js";
import { getCrisisResources } from "./safety/crisis-resources.js";
import { AppError, notFound } from "./errors.js";
import { authenticate, limit, register, registerOperation, type CoreOp, type RouteDeps } from "./http/route.js";
import { pseudonym } from "./logger.js";

/** Output budget for the model-written nature and season copy (the insight budget is sized for one short card). */
const PERSONAL_COPY_MAX_OUTPUT_TOKENS = 1200;

export interface Services {
  /** True when the server really sends pushes to this kind of token (otherwise the app keeps its local reminder). */
  pushDelivers: (type: PushTokenType) => boolean;
  config: Config;
  crypto: EnvelopeCrypto;
  queue: CalculationQueue;
  policy: ProfilePolicy;
  engine: TimingEngine;
  agent: AgentDeps;
  agentLimiter: RateLimiter;
  /** In-progress Today card calls, shared with the pre-generation job so one card is never written twice at once (KI-071). */
  todayCardFlights?: FlightTable<Awaited<ReturnType<typeof expressTodayCard>>>;
  /** Read-aloud voice. Absent: the audio route answers 503 and the device voice is used. */
  speech?: SpeechService | undefined;
}

/** Registers every operation the contract marks `implemented`. Nothing else is served (no stub routes). */
export function registerRoutes(app: FastifyInstance, deps: RouteDeps, s: Services): void {
  const timing = { crypto: s.crypto, queue: s.queue, policy: s.policy, now: s.agent.now };

  // Public: lets old clients learn the minimum version even when they are blocked elsewhere.
  app.get(operations.getClientConfig.path, async (req, reply) => {
    await limit(deps, reply, `ip:${req.ip}`, "getClientConfig");
    return operations.getClientConfig.response.parse({ api_version: API_VERSION, min_client_version: s.config.minClientVersions, feature_flags: {}, min_age: MIN_AGE, ...(s.config.legalUrls === null ? {} : { legal_urls: s.config.legalUrls }) });
  });

  app.get(operations.getCrisisResources.path, async (req, reply) => {
    await limit(deps, reply, `ip:${req.ip}`, "getCrisisResources");
    const q = operations.getCrisisResources.query.parse(req.query);
    return operations.getCrisisResources.response.parse(getCrisisResources(q.country));
  });

  register(app, deps, "getMe", async ({ tx }) => ({ body: await getProfile(tx) }));
  register(app, deps, "updateMe", async ({ tx, body }) => ({ body: await updateProfile(tx, body) }));

  register(app, deps, "listConsents", async ({ tx }) => ({ body: await listConsents(tx) }));
  register(app, deps, "grantConsent", async ({ tx, body }) => ({ body: await grantConsent(tx, body) }));
  register(app, deps, "revokeConsent", async ({ tx, params }) => ({ body: await revokeConsent(tx, params.type) }));

  register(app, deps, "listGoals", async ({ tx, query }) => ({ body: await listGoals(tx, query) }));
  register(app, deps, "createGoal", async ({ tx, body }) => {
    const g = await createGoal(tx, body);
    return { body: g, entity: { type: "goal", id: g.id } };
  });
  register(app, deps, "getGoal", async ({ tx, params }) => ({ body: await getGoal(tx, params.id) }));
  register(app, deps, "updateGoal", async ({ tx, params, body }) => ({ body: await updateGoal(tx, params.id, body), entity: { type: "goal", id: params.id } }));
  register(app, deps, "deleteGoal", async ({ tx, params, query }) => {
    await deleteGoal(tx, params.id, query.version);
    return { entity: { type: "goal", id: params.id } };
  });
  register(app, deps, "listGoalSteps", async ({ tx, params, query }) => ({ body: await listSteps(tx, params.id, query) }));
  register(app, deps, "createGoalStep", async ({ tx, params, body }) => {
    const st = await createStep(tx, params.id, body);
    return { body: st, entity: { type: "goal_step", id: st.id } };
  });
  register(app, deps, "updateGoalStep", async ({ tx, params, body }) => ({ body: await updateStep(tx, params.id, params.step_id, body), entity: { type: "goal_step", id: params.step_id } }));
  register(app, deps, "deleteGoalStep", async ({ tx, params, query }) => {
    await deleteStep(tx, params.id, params.step_id, query.version);
    return { entity: { type: "goal_step", id: params.step_id } };
  });

  register(app, deps, "getSyncChanges", async ({ tx, query }) => ({ body: await getChanges(tx, query) }));
  register(app, deps, "postSyncMutations", async ({ tx, body }) => ({ body: await applyMutations(tx, body) }), { ownIdempotency: true });

  register(app, deps, "getTimingProfile", async ({ tx }) => ({ body: await getTimingProfile(tx, timing) }));
  register(app, deps, "putTimingProfile", async ({ tx, body }) => ({ body: await putTimingProfile(tx, timing, body) }));
  register(app, deps, "deleteTimingProfile", async ({ tx }) => {
    await deleteTimingProfile(tx);
    return {};
  });

  /* ----------------------------------------------------------- memory */
  const memoryEntity = (id: string) => ({ type: "memory_item", id });
  register(app, deps, "listMemory", async ({ tx, query }) => ({ body: await listMemory(tx, query) }));
  register(app, deps, "proposeMemory", async ({ tx, body }) => {
    const m = await createMemory(tx, body);
    return { body: m, entity: memoryEntity(m.id) };
  });
  register(app, deps, "getMemory", async ({ tx, params }) => ({ body: await getMemory(tx, params.id) }));
  register(app, deps, "updateMemory", async ({ tx, params, body }) => ({ body: await editMemory(tx, params.id, body), entity: memoryEntity(params.id) }));
  register(app, deps, "confirmMemory", async ({ tx, params, body }) => ({ body: await confirmMemory(tx, params.id, body.version), entity: memoryEntity(params.id) }));
  register(app, deps, "rejectMemory", async ({ tx, params, body }) => ({ body: await rejectMemory(tx, params.id, body.version), entity: memoryEntity(params.id) }));
  register(app, deps, "deleteMemory", async ({ tx, params }) => {
    await deleteMemory(tx, params.id);
    return { entity: memoryEntity(params.id) };
  });

  /* -------------------------------------------------------------- push */
  register(app, deps, "registerPushToken", async ({ tx, body }) => ({ body: await registerPushToken(tx, body, s.pushDelivers, s.agent.now()) }));
  register(app, deps, "removePushToken", async ({ tx, params }) => {
    await removePushRegistration(tx, params.id);
    return {};
  });

  /* --------------------------------------------------------- check-ins */
  register(app, deps, "listCheckIns", async ({ tx, query }) => ({ body: await listCheckIns(tx, query) }));
  register(app, deps, "createCheckIn", async ({ tx, body }) => {
    const c = await createCheckIn(tx, body, s.config.checkInRetentionDays);
    return { body: c, entity: { type: "check_in", id: c.id } };
  });
  register(app, deps, "deleteCheckIn", async ({ tx, params }) => {
    await removeCheckIn(tx, params.id);
    return { entity: { type: "check_in", id: params.id } };
  });
  register(app, deps, "deleteAllCheckIns", async ({ tx }) => {
    await removeAllCheckIns(tx);
    return {};
  });

  /* ------------------------------------------------ conversations & messages */
  register(app, deps, "listConversations", async ({ tx, query }) => ({ body: await listConversations(tx, query) }));
  register(app, deps, "createConversation", async ({ tx, body }) => {
    const c = await createConversation(tx, body);
    return { body: c, entity: { type: "conversation", id: c.id } };
  });
  register(app, deps, "getConversation", async ({ tx, params }) => ({ body: await getConversation(tx, params.id) }));
  register(app, deps, "updateConversation", async ({ tx, params, body }) => ({ body: await updateConversation(tx, params.id, body) }));
  register(app, deps, "deleteConversation", async ({ tx, params }) => ({ body: await deleteConversation(tx, params.id), entity: { type: "conversation", id: params.id } }));
  register(app, deps, "listMessages", async ({ tx, params, query }) => ({ body: await listMessages(tx, s.crypto, params.id, query) }));
  register(
    app,
    deps,
    "createMessage",
    async ({ tx, params, body }) => {
      const accepted = await createUserMessage(tx, s.crypto, params.id, body);
      return { body: accepted, cacheBody: { conversation_id: params.id, message_id: accepted.message.id } };
    },
    {
      // The idempotency record keeps a reference, not the message text.
      sensitiveBody: {
        rehydrate: async (tx, cached) => {
          const ref = cached as { conversation_id: string; message_id: string };
          const message = await findMessage(tx, s.crypto, ref.conversation_id, ref.message_id);
          if (!message) throw new AppError("not_found", "The resource from the original request was deleted");
          return { message, job_id: message.id };
        },
      },
    },
  );

  /* ------------------------------------------------------------- insights */
  const layers = { crypto: s.crypto, engine: s.engine, policy: s.policy, now: s.agent.now };
  const insights = {
    policy: s.policy, now: s.agent.now, onRejected: (codes: string[]) => app.log.error({ codes }, "insight rejected by validator"), layers,
    card: { gateway: s.agent.gateway, governor: s.agent.governor, admission: s.agent.admission, budget: { ...s.agent.budget, maxOutputTokens: s.config.insight.maxOutputTokens }, pseudonymSalt: s.agent.pseudonymSalt, runner: new InsightModelRunner<Awaited<ReturnType<typeof expressTodayCard>>>(s.config.insight.maxInFlight, undefined, s.todayCardFlights) },
    onCardRejected: (codes: string[], detail: { repaired: string[]; served: "model" | "fallback" }) => app.log.warn({ codes, ...detail }, "today card rejected by validator"),
  };
  // The model call runs between two short transactions (KI-029), so this route manages its own transactions.
  register(app, deps, "getTodayInsight", async () => { throw new Error("getTodayInsight runs through `direct`"); }, {
    direct: async ({ db, userId, query }) => ({ body: await getTodayInsight(db, userId, insights, query) }),
  });
  register(app, deps, "listInsights", async ({ tx, query }) => ({ body: await listInsights(tx, query) }));
  register(app, deps, "getInsight", async ({ tx, params }) => ({ body: await readInsight(tx, params.id, s.agent.now()) }));
  register(app, deps, "postInsightFeedback", async ({ tx, params, body }) => ({ body: await postInsightFeedback(tx, params.id, body), entity: { type: "insight", id: params.id } }));
  register(app, deps, "postInsightFit", async ({ tx, params, body }) => ({ body: await setInsightFit(tx, params.id, body), entity: { type: "insight", id: params.id } }));

  /* ------------------------------------------------------------- time machine */
  const timeMachine: TimeMachineDeps = {
    ...layers, db: deps.db, gateway: s.agent.gateway, governor: s.agent.governor, admission: s.agent.admission, budget: insights.card.budget, pseudonymSalt: s.agent.pseudonymSalt,
    runner: new InsightModelRunner<Awaited<ReturnType<typeof expressTodayCard>>>(s.config.insight.maxInFlight),
    today: (userId) => getTodayInsight(deps.db, userId, insights, {}),
    onRejected: (codes) => app.log.warn({ codes }, "time machine reading rejected by validator"),
  };
  // Calls the model between short transactions, so it manages its own.
  register(app, deps, "getTimeMachineDay", async () => { throw new Error("getTimeMachineDay runs through `direct`"); }, {
    direct: async ({ userId, params }) => ({ body: await getTimeMachineDay(timeMachine, userId, (params as { date: string }).date) }),
  });
  register(app, deps, "answerTimeMachineDay", async ({ tx, params, body }) => ({ body: await answerTimeMachineDay(tx, timeMachine, params.date, body) }));

  /* ------------------------------------------------------------- weekly review */
  const weekly = new WeeklyReviewService({
    ...layers, db: deps.db, gateway: s.agent.gateway, governor: s.agent.governor, admission: s.agent.admission, budget: insights.card.budget, pseudonymSalt: s.agent.pseudonymSalt,
    onRejected: (codes) => app.log.warn({ codes }, "weekly review rejected by validator"),
    onDraft: (draft) => app.log.info(draft, "weekly review draft refused"),
    onKept: (kept) => app.log.info(kept, "weekly review kept"),
  });
  app.decorate("weeklyReview", weekly);
  register(app, deps, "listReviews", async ({ tx, query }) => ({ body: await listReviews(tx, query) }));
  // Writing calls the model between short transactions, so these manage their own.
  register(app, deps, "getWeeklyReview", async () => { throw new Error("getWeeklyReview runs through `direct`"); }, {
    direct: async ({ userId, query }) => {
      const q = query as { generate: "true" | "false"; refresh: "true" | "false" };
      return { body: await weekly.current(userId, { generate: q.generate === "true", refresh: q.refresh === "true" }) };
    },
  });
  register(app, deps, "getReview", async () => { throw new Error("getReview runs through `direct`"); }, {
    direct: async ({ userId, params }) => ({ body: await weekly.get(userId, (params as { id: string }).id) }),
  });
  register(app, deps, "answerReview", async ({ tx, params, body }) => ({ body: await answerReview(tx, s.agent, params.id, body) }));

  /* ------------------------------------------- personal layers (nature, outlook) */
  const personal: PersonalDeps = {
    ...layers, db: deps.db, gateway: s.agent.gateway, governor: s.agent.governor, admission: s.agent.admission, pseudonymSalt: s.agent.pseudonymSalt,
    // Copy is short; the budget keeps the shared step and cost limits but lets six themes or several seasons fit.
    budget: { ...s.agent.budget, maxOutputTokens: Math.max(s.agent.budget.maxOutputTokens, PERSONAL_COPY_MAX_OUTPUT_TOKENS) },
    onRejected: (scope, codes) => app.log.warn({ scope, codes }, "personal copy rejected by validator"),
  };
  register(app, deps, "getNature", async () => { throw new Error("getNature runs through `direct`"); }, {
    direct: async ({ userId }) => ({ body: await getNature(personal, userId) }),
  });
  register(app, deps, "setNatureFeedback", async ({ tx, params, body }) => ({ body: await setNatureFeedback(tx, personal, params.id, body.feedback) }));
  register(app, deps, "getNatureDetail", async () => { throw new Error("getNatureDetail runs through `direct`"); }, {
    direct: async ({ userId, params }) => ({ body: await getNatureDetail(personal, userId, (params as { id: string }).id) }),
  });
  const chapters = new ChapterService({ ...personal, onError: (name) => app.log.error({ errName: name }, "chapter writing failed") });
  app.decorate("chapters", chapters);
  app.addHook("onClose", async () => chapters.idle());
  register(app, deps, "listChapters", async () => { throw new Error("listChapters runs through `direct`"); }, {
    direct: async ({ userId }) => ({ body: await chapters.list(userId) }),
  });
  register(app, deps, "getChapter", async () => { throw new Error("getChapter runs through `direct`"); }, {
    direct: async ({ userId, params }) => ({ body: await chapters.get(userId, (params as { id: ChapterId }).id) }),
  });
  register(app, deps, "setChapterFeedback", async ({ tx, params, body }) => ({ body: await chapters.feedback(tx, params.id, body.feedback) }));
  register(app, deps, "getOutlook", async () => { throw new Error("getOutlook runs through `direct`"); }, {
    direct: async ({ userId, query }) => ({ body: await getOutlook(personal, userId, query.months) }),
  });

  /* ------------------------------------------------------------------ people (STEP 3b) */
  const people: PeopleDeps = {
    db: deps.db, crypto: s.crypto, engine: s.engine, policy: s.policy, now: s.agent.now, gateway: s.agent.gateway, governor: s.agent.governor, admission: s.agent.admission,
    budget: { ...s.agent.budget, maxOutputTokens: Math.max(s.agent.budget.maxOutputTokens, PERSONAL_COPY_MAX_OUTPUT_TOKENS) },
    pseudonymSalt: s.agent.pseudonymSalt,
    onRejected: (codes) => app.log.warn({ codes }, "people dynamics copy rejected by validator"),
  };
  register(app, deps, "listPeople", async ({ tx }) => ({ body: await listPeople(tx, people) }));
  register(app, deps, "createPerson", async ({ tx, body }) => ({ body: await createPerson(tx, people, body) }));
  register(app, deps, "getPerson", async ({ tx, params }) => ({ body: await getPerson(tx, people, params.id) }));
  register(app, deps, "updatePerson", async ({ tx, params, body }) => ({ body: await updatePerson(tx, people, params.id, body) }));
  register(app, deps, "deletePerson", async ({ tx, params }) => {
    await deletePerson(tx, params.id);
    return {};
  });
  // Reads and calls the model, so it manages its own short transactions (the personal layers pattern).
  register(app, deps, "getPersonDynamics", async () => { throw new Error("getPersonDynamics runs through `direct`"); }, {
    direct: async ({ userId, params }) => ({ body: await getPersonDynamics(people, userId, params.id) }),
  });

  /* ------------------------------------------------------------- patterns */
  const patterns = new PatternService({
    crypto: s.crypto, db: deps.db, gateway: s.agent.gateway, governor: s.agent.governor, admission: s.agent.admission,
    budget: { ...s.agent.budget, maxOutputTokens: s.config.patterns.maxOutputTokens, timeoutMs: s.config.patterns.timeoutMs },
    pseudonymSalt: s.agent.pseudonymSalt, now: s.agent.now,
    runner: new InsightModelRunner<Awaited<ReturnType<typeof inferPatterns>>>(s.config.patterns.maxInFlight),
    onRejected: (codes) => app.log.warn({ codes }, "pattern inference rejected by validator"),
    onError: (name) => app.log.error({ errName: name }, "pattern inference failed"),
  });
  app.decorate("patterns", patterns);
  app.addHook("onClose", async () => patterns.idle());
  // Reads and may start the day's background check, so it manages its own short transactions.
  register(app, deps, "listPatterns", async () => { throw new Error("listPatterns runs through `direct`"); }, {
    direct: async ({ userId, query }) => ({ body: await patterns.list(userId, query) }),
  });
  register(app, deps, "getPattern", async ({ tx, params }) => ({ body: await patterns.get(tx, params.id) }));
  register(app, deps, "patternFeedback", async ({ tx, params, body }) => ({ body: await patterns.feedback(tx, params.id, body) }));
  register(app, deps, "deletePattern", async ({ tx, params }) => {
    await patterns.remove(tx, params.id);
    return {};
  });

  /* --------------------------------------------------------------- listen */
  register(app, deps, "listListen", async ({ tx }) => ({ body: await listListen(tx, s.agent.now()) }));
  register(app, deps, "getListenScript", async ({ tx, params }) => ({ body: await getListenScript(tx, params.id, s.agent.now()) }));
  // Polly is slow next to a query: the script is read in a short transaction and none is held while it speaks.
  register(app, deps, "getListenAudio", async () => { throw new Error("getListenAudio runs through `direct`"); }, {
    direct: async ({ db, userId, params, query }) => {
      const speech = s.speech;
      if (!speech) throw new AppError("unavailable", "Spoken audio is not set up");
      const script = await db.withUser(userId, (tx) => getListenScript(tx, params.id, s.agent.now()));
      const segment = script.segments[query.segment];
      if (!segment) throw notFound("Listen segment");
      let bytes: Uint8Array | null;
      try {
        bytes = await speech.audio(userId, segment.text);
      } catch (e) {
        app.log.warn({ errName: (e as Error).name }, "speech synthesis failed");
        throw new AppError("unavailable", "Spoken audio is not available right now");
      }
      if (!bytes) throw new AppError("limit_reached", "Today's listening allowance is used up");
      return { body: { segment: query.segment, format: "mp3", voice: speech.voice, audio_base64: Buffer.from(bytes).toString("base64") } };
    },
  });

  /* --------------------------------------------------------- agent stream */
  registerAgentStream(app, deps, s.agent, s.agentLimiter);

  /* ------------------------------------------- Engine Lab (internal roles) */
  if (s.config.engineLabEnabled) {
    const lab: LabDeps = { crypto: s.crypto, engine: s.engine, policy: s.policy, queue: s.queue, defaultProfile: s.config.engineDefaultProfile };
    const gate = (tx: Parameters<typeof isInternal>[0]) => isInternal(tx, s.policy);
    const op = (k: keyof typeof internalOperations) => internalOperations[k] as unknown as CoreOp;
    registerOperation(app, deps, "engineLabGetProfile", op("engineLabGetProfile"), async ({ tx }) => ({ body: await getLabState(tx, lab) }), { gate });
    registerOperation(app, deps, "engineLabCompare", op("engineLabCompare"), async ({ tx, query }) => ({ body: await compare(tx, lab, (query as { date: string }).date) }), { gate });
    registerOperation(app, deps, "engineLabSetProfile", op("engineLabSetProfile"), async ({ tx, body }) => ({ body: await setActiveProfile(tx, lab, (body as { profile: "western_tropical_v0" | "vedic_sidereal_v0" | "hybrid_western_vedic_v0" }).profile) }), { gate });
    registerOperation(app, deps, "engineLabRate", op("engineLabRate"), async ({ tx, body }) => ({ body: await rate(tx, body) }), { gate });
  }

  /* ------------------------------------------------ contact us and public pages (A66) */
  // The idempotency record holds only the receipt, and the request hash is keyed, so no message text can be recovered.
  register(app, deps, "createContactMessage", async ({ tx, body }) => {
    const receipt = await createContactMessage(tx, s.crypto, body);
    return { body: receipt, cacheBody: receipt };
  }, { sensitiveBody: { rehydrate: async (_tx, cached) => cached } });
  registerPublicPages(app, deps.db);

  // "Report this" on AI-written text. The stored idempotent response is the receipt only; the request hash is keyed, so a
  // note cannot be recovered from it.
  register(app, deps, "createContentReport", async ({ tx, body }) => {
    const receipt = await createContentReport(tx, s.crypto, body);
    return { body: receipt, cacheBody: receipt };
  }, { sensitiveBody: { rehydrate: async (_tx, cached) => cached } });

  // Account export (the caller's own data only). The POST response carries no content, so nothing personal enters the
  // idempotency cache; the document is built on the GET.
  register(app, deps, "createExport", async ({ tx }) => ({ body: await createExport(tx) }));
  register(app, deps, "getExport", async ({ tx, params }) => ({ body: await getExport(tx, s.crypto, params.id) }));

  // Account deletion: handled outside the per-user transaction because it removes the user itself, and it must stay
  // reachable after erasure so the status can be read. Idempotent by nature (a repeat returns the existing request).
  app.post(operations.createDeletion.path, async (req, reply) => {
    await limit(deps, reply, `ip:${req.ip}`, "createDeletion");
    const { subject, resolved } = await authenticate(deps, req);
    if (!req.headers["idempotency-key"]) throw new AppError("idempotency_key_required", "Idempotency-Key header is required for writes");
    operations.createDeletion.body.parse(req.body);
    if (resolved.kind === "active") req.userLabel = pseudonym(resolved.userId, deps.pseudonymSalt);
    const out = resolved.kind === "active" ? await requestDeletion(deps.db, resolved.userId, subject, s.config.backupPurgeNote) : await latestDeletion(deps.db, null, subject, s.config.backupPurgeNote);
    return reply.code(201).send(operations.createDeletion.response.parse(out));
  });
  app.get(operations.getDeletion.path, async (req, reply) => {
    await limit(deps, reply, `ip:${req.ip}`, "getDeletion");
    const { subject, resolved } = await authenticate(deps, req);
    if (resolved.kind === "active") req.userLabel = pseudonym(resolved.userId, deps.pseudonymSalt);
    return operations.getDeletion.response.parse(await latestDeletion(deps.db, null, subject, s.config.backupPurgeNote));
  });
}
