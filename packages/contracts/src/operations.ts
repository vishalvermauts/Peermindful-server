/*
 * NOTE FOR WEB AND ANDROID (A35, Patterns and Listen are now served):
 *  - GET /v1/patterns returns PatternListResponse with a `state`; render each state (consent_required, not_enough_data with
 *    `progress`, analysing: poll after `retry_after_seconds`, unavailable, ready incl. empty). Grant/revoke the new consent
 *    type `pattern_inference` through the consent operations; revoking it deletes all patterns.
 *  - GET /v1/patterns/{id} returns PatternDetail (dated evidence). POST .../feedback: confirm = "Fits", reject = "Not me",
 *    correct = "Edit what you meant" (needs correction_text). DELETE removes. Pattern.status user_unconfirmed = "Emerging",
 *    rejected = "Dismissed".
 *  - GET /v1/listen lists guided reflections; GET /v1/listen/{id}/script returns text segments with pauses. Speak them with
 *    the platform's TTS or show them read-along; there is no audio file.
 */
import { z } from "zod";
import { IdParam, Page, PageQuery } from "./common.js";
import * as R from "./resources.js";

export type HttpMethod = "get" | "post" | "put" | "patch" | "delete";
/**
 * implemented: served by apps/api today.
 * contract_only: shape is frozen for client work but the server does not serve it yet (no stub routes exist).
 */
export type OperationStatus = "implemented" | "contract_only";

export interface OperationDef<
  P extends z.ZodType | undefined = z.ZodType | undefined,
  Q extends z.ZodType | undefined = z.ZodType | undefined,
  B extends z.ZodType | undefined = z.ZodType | undefined,
  S extends z.ZodType | undefined = z.ZodType | undefined,
> {
  method: HttpMethod;
  path: string;
  summary: string;
  tag: string;
  status: OperationStatus;
  /** false for public endpoints (health, client config). */
  auth: boolean;
  params?: P;
  query?: Q;
  body?: B;
  /** Success response schema; undefined means 204 No Content. */
  response?: S;
  successStatus: 200 | 201 | 202 | 204;
  /** Extra documented error statuses besides the standard ones. */
  errors?: number[];
  /** Requires `consent` of this type to be granted (403 consent_required otherwise). */
  requiresConsent?: R.ConsentType;
  /** Set for Server-Sent Events operations: the schema of one event frame. The response is `text/event-stream`, not JSON. */
  sse?: z.ZodType;
}

/** Operation with its schema slots typed precisely (undefined when absent). */
type Resolved<P, Q, B, S> = Omit<OperationDef, "params" | "query" | "body" | "response"> & { params: P; query: Q; body: B; response: S };

type Opts<P, Q, B, S> = {
  summary: string;
  tag: string;
  status?: OperationStatus;
  auth?: boolean;
  params?: P;
  query?: Q;
  body?: B;
  response?: S;
  successStatus?: 200 | 201 | 202 | 204;
  errors?: number[];
  requiresConsent?: R.ConsentType;
  sse?: z.ZodType;
};

function make(method: HttpMethod, path: string) {
  return <
    P extends z.ZodType | undefined = undefined,
    Q extends z.ZodType | undefined = undefined,
    B extends z.ZodType | undefined = undefined,
    S extends z.ZodType | undefined = undefined,
  >(
    o: Opts<P, Q, B, S>,
  ) =>
    ({
      method,
      path,
      status: "contract_only",
      auth: true,
      successStatus: o.response === undefined ? 204 : method === "post" ? 201 : 200,
      ...o,
    }) as unknown as Resolved<P, Q, B, S>;
}
const get = (p: string) => make("get", p);
const post = (p: string) => make("post", p);
const put = (p: string) => make("put", p);
const patch = (p: string) => make("patch", p);
const del = (p: string) => make("delete", p);

const impl = "implemented" as const;
const ListQ = PageQuery;
const Items = <T extends z.ZodType>(s: T) => z.object({ items: z.array(s) });

/** Single source of truth for routes: used by the API router, the typed client and OpenAPI generation. */
export const operations = {
  /* meta */
  getClientConfig: get("/v1/config/client")({ summary: "Server config incl. minimum supported client versions", tag: "meta", status: impl, auth: false, response: R.ClientConfig }),

  /* me */
  getMe: get("/v1/me")({ summary: "Get own profile", tag: "me", status: impl, response: R.UserProfile }),
  updateMe: patch("/v1/me")({ summary: "Update own profile (versioned; 409 on stale version)", tag: "me", status: impl, body: R.UserProfileUpdate, response: R.UserProfile, errors: [409] }),

  /* consents */
  listConsents: get("/v1/consents")({ summary: "Current state of every consent type", tag: "consents", status: impl, response: R.ConsentList }),
  grantConsent: post("/v1/consents")({ summary: "Grant a consent (idempotent per type+version)", tag: "consents", status: impl, body: R.ConsentGrantRequest, response: R.ConsentRecord }),
  revokeConsent: del("/v1/consents/{type}")({ summary: "Revoke a consent. Revoking personal_timing deletes birth data", tag: "consents", status: impl, params: R.ConsentTypeParam, response: R.ConsentRecord, successStatus: 200 }),

  /* devices */
  listDevices: get("/v1/devices")({ summary: "List registered devices", tag: "devices", response: Items(R.Device) }),
  registerDevice: post("/v1/devices")({ summary: "Register or update a device", tag: "devices", body: R.DeviceRegister, response: R.Device }),
  revokeDevice: del("/v1/devices/{id}")({ summary: "Revoke a device (remote sign-out)", tag: "devices", params: IdParam }),

  /* conversations & agent */
  listConversations: get("/v1/conversations")({ summary: "List conversations (newest first, cursor pagination)", tag: "conversations", status: impl, query: R.ConversationListQuery, response: Page(R.Conversation) }),
  createConversation: post("/v1/conversations")({ summary: "Create conversation", tag: "conversations", status: impl, body: R.ConversationCreate, response: R.Conversation }),
  getConversation: get("/v1/conversations/{id}")({ summary: "Get conversation", tag: "conversations", status: impl, params: IdParam, response: R.Conversation }),
  updateConversation: patch("/v1/conversations/{id}")({ summary: "Rename or archive a conversation (versioned)", tag: "conversations", status: impl, params: IdParam, body: R.ConversationUpdate, response: R.Conversation, errors: [409] }),
  deleteConversation: del("/v1/conversations/{id}")({ summary: "Delete a conversation and its messages. Memories derived from it are kept and listed for separate deletion", tag: "conversations", status: impl, params: IdParam, response: R.ConversationDeleted, successStatus: 200 }),
  listMessages: get("/v1/conversations/{id}/messages")({ summary: "List messages (cursor pagination)", tag: "conversations", status: impl, params: IdParam, query: R.MessageListQuery, response: Page(R.Message) }),
  createMessage: post("/v1/conversations/{id}/messages")({ summary: "Store a user turn; returns the handle for the agent stream", tag: "conversations", status: impl, params: IdParam, body: R.MessageCreate, response: R.MessageAccepted, successStatus: 202, errors: [409] }),
  agentStream: post("/v1/agent/stream")({ summary: "Stream the agent's answer to a stored user message (SSE: text/event-stream; events in AgentStreamEvent)", tag: "agent", status: impl, body: R.AgentStreamRequest, sse: R.AgentStreamEvent, successStatus: 200, errors: [403, 404, 422, 429, 503] }),

  /* memory & patterns & insights */
  listMemory: get("/v1/memory")({ summary: "List memories (filters: status, type, sensitivity, source_id)", tag: "memory", status: impl, query: R.MemoryListQuery, response: Page(R.MemoryItem) }),
  proposeMemory: post("/v1/memory")({ summary: "Create or propose a memory (sensitive content waits for confirmation)", tag: "memory", status: impl, body: R.MemoryProposal, response: R.MemoryItem, errors: [409] }),
  getMemory: get("/v1/memory/{id}")({ summary: "Get memory", tag: "memory", status: impl, params: IdParam, response: R.MemoryItem }),
  updateMemory: patch("/v1/memory/{id}")({ summary: "Edit a memory (versioned; sensitive edits return to pending_approval)", tag: "memory", status: impl, params: IdParam, body: R.MemoryEdit, response: R.MemoryItem, errors: [409] }),
  confirmMemory: post("/v1/memory/{id}/confirm")({ summary: "Confirm a pending or rejected memory", tag: "memory", status: impl, params: IdParam, body: R.MemoryDecision, response: R.MemoryItem, successStatus: 200, errors: [409] }),
  rejectMemory: post("/v1/memory/{id}/reject")({ summary: "Reject a memory (excluded from retrieval; embeddings removed)", tag: "memory", status: impl, params: IdParam, body: R.MemoryDecision, response: R.MemoryItem, successStatus: 200, errors: [409] }),
  deleteMemory: del("/v1/memory/{id}")({ summary: "Delete memory (tombstoned; wins over stale upserts; embeddings cascade)", tag: "memory", status: impl, params: IdParam }),
  listPatterns: get("/v1/patterns")({ summary: "Patterns found in the user's own check-ins, messages, goals and memories. Needs the pattern_inference consent; returns a state (consent_required, not_enough_data, analysing, unavailable, ready) instead of failing. At most one background check per user and local day", tag: "patterns", status: impl, query: R.PatternListQuery, response: R.PatternListResponse }),
  getPattern: get("/v1/patterns/{id}")({ summary: "Pattern detail with the dated records it rests on (resolved live; deleted sources drop out)", tag: "patterns", status: impl, params: IdParam, response: R.PatternDetail }),
  patternFeedback: post("/v1/patterns/{id}/feedback")({ summary: "Confirm (fits), reject (not me) or correct a pattern. A rejected pattern is not proposed again", tag: "patterns", status: impl, params: IdParam, body: R.PatternFeedbackRequest, response: R.Pattern, successStatus: 200 }),
  deletePattern: del("/v1/patterns/{id}")({ summary: "Remove a pattern and its feedback; it is not proposed again", tag: "patterns", status: impl, params: IdParam }),
  listListen: get("/v1/listen")({ summary: "Guided reflections the user can listen to or read along (curated scripts plus one built from today's insight)", tag: "listen", status: impl, response: R.ListenList }),
  getListenScript: get("/v1/listen/{id}/script")({ summary: "Script of a guided reflection: text segments with pauses, for on-device speech or read-along", tag: "listen", status: impl, params: R.ListenIdParam, response: R.ListenScript }),
  getListenAudio: get("/v1/listen/{id}/audio")({ summary: "Spoken audio (MP3) for one segment of a listen script; 503 when no voice service is set up, so the device voice is used", tag: "listen", status: impl, params: R.ListenIdParam, query: R.ListenAudioQuery, response: R.ListenAudio }),
  getTodayInsight: get("/v1/insights/today")({ summary: "Daily insight for the user-local date (same insight on refetch; insufficient_context when there is too little of the user's own context)", tag: "insights", status: impl, query: R.InsightTodayQuery, response: R.TodayInsight }),
  listInsights: get("/v1/insights")({ summary: "Past daily insights of the signed-in user, newest first (date, area, headline, teaser)", tag: "insights", status: impl, query: R.InsightListQuery, response: R.InsightList }),
  getInsight: get("/v1/insights/{id}")({ summary: "Insight detail with evidence views", tag: "insights", status: impl, params: IdParam, response: R.Insight }),
  postInsightFeedback: post("/v1/insights/{id}/feedback")({ summary: "Rate an insight: helpful, not_relevant, inaccurate or creepy (latest replaces earlier)", tag: "insights", status: impl, params: IdParam, body: R.InsightFeedbackRequest, response: R.InsightFeedback, successStatus: 200 }),
  postInsightFit: post("/v1/insights/{id}/fit")({ summary: "Did this insight fit: yes, partly or no, with an optional note (one per insight; a later answer replaces it)", tag: "insights", status: impl, params: IdParam, body: R.InsightFitRequest, response: R.InsightFit, successStatus: 200 }),
  getTimeMachineDay: get("/v1/time-machine/{date}")({ summary: "One day in the past or future: the stored page if one was shown, else a reading written now from what was known by then", tag: "time-machine", status: impl, params: R.TimeMachineDateParam, response: R.TimeMachineDay }),
  answerTimeMachineDay: post("/v1/time-machine/{date}/answer")({ summary: "Did the reading for a past day match what happened: yes, partly or no, with an optional note (a later answer replaces it)", tag: "time-machine", status: impl, params: R.TimeMachinePastParam, body: R.TimeMachineAnswerRequest, response: R.TimeMachineAnswerResult, successStatus: 200 }),
  listReviews: get("/v1/reviews")({ summary: "Past weekly reviews, newest first (monthly reviews are not written yet)", tag: "insights", status: impl, query: R.ReviewListQuery, response: Page(R.Review) }),
  getWeeklyReview: get("/v1/reviews/weekly")({ summary: "The review of the last closed week, written on first open and then kept", tag: "insights", status: impl, query: R.WeeklyReviewQuery, response: R.WeeklyReviewState }),
  getReview: get("/v1/reviews/{id}")({ summary: "One past weekly review", tag: "insights", status: impl, params: IdParam, response: R.WeeklyReview }),
  answerReview: post("/v1/reviews/{id}/answers")({ summary: "What moved, what got in the way and whether the goal still matters (a later answer replaces it)", tag: "insights", status: impl, params: IdParam, body: R.ReviewAnswersRequest, response: R.ReviewAnswers, successStatus: 200 }),

  /* goals */
  listGoals: get("/v1/goals")({ summary: "List goals", tag: "goals", status: impl, query: R.GoalListQuery, response: Page(R.Goal) }),
  createGoal: post("/v1/goals")({ summary: "Create goal", tag: "goals", status: impl, body: R.GoalCreate, response: R.Goal }),
  getGoal: get("/v1/goals/{id}")({ summary: "Get goal", tag: "goals", status: impl, params: IdParam, response: R.Goal }),
  updateGoal: patch("/v1/goals/{id}")({ summary: "Update, pause or complete a goal (versioned)", tag: "goals", status: impl, params: IdParam, body: R.GoalUpdate, response: R.Goal, errors: [409] }),
  deleteGoal: del("/v1/goals/{id}")({ summary: "Delete goal and its steps (tombstoned)", tag: "goals", status: impl, params: IdParam, query: R.VersionQuery }),
  listGoalSteps: get("/v1/goals/{id}/steps")({ summary: "List goal steps", tag: "goals", status: impl, params: IdParam, query: ListQ, response: Page(R.GoalStep) }),
  createGoalStep: post("/v1/goals/{id}/steps")({ summary: "Create goal step", tag: "goals", status: impl, params: IdParam, body: R.GoalStepCreate, response: R.GoalStep }),
  updateGoalStep: patch("/v1/goals/{id}/steps/{step_id}")({ summary: "Update, complete or skip a step (versioned)", tag: "goals", status: impl, params: R.GoalStepParams, body: R.GoalStepUpdate, response: R.GoalStep, errors: [409] }),
  deleteGoalStep: del("/v1/goals/{id}/steps/{step_id}")({ summary: "Delete a step (tombstoned)", tag: "goals", status: impl, params: R.GoalStepParams, query: R.VersionQuery }),

  /* check-ins */
  listCheckIns: get("/v1/check-ins")({ summary: "List check-ins (newest first; expired ones are never returned)", tag: "check-ins", status: impl, query: R.CheckInListQuery, response: Page(R.CheckIn) }),
  createCheckIn: post("/v1/check-ins")({ summary: "Create check-in (retained 90 days by default; nothing is inferred from it)", tag: "check-ins", status: impl, body: R.CheckInCreate, response: R.CheckIn }),
  deleteCheckIn: del("/v1/check-ins/{id}")({ summary: "Delete one check-in", tag: "check-ins", status: impl, params: IdParam }),
  deleteAllCheckIns: del("/v1/check-ins")({ summary: "Delete every check-in", tag: "check-ins", status: impl }),

  /* audio */
  createAudioSession: post("/v1/audio/sessions")({ summary: "Create audio session", tag: "audio", body: R.AudioSessionCreate, response: R.AudioSession, successStatus: 202 }),
  listAudioSessions: get("/v1/audio/sessions")({ summary: "Audio history", tag: "audio", query: ListQ, response: Page(R.AudioSession) }),
  getAudioSession: get("/v1/audio/sessions/{id}")({ summary: "Status, signed playback URL and offline licence", tag: "audio", params: IdParam, response: R.AudioPlayback }),
  deleteAudioSession: del("/v1/audio/sessions/{id}")({ summary: "Delete audio", tag: "audio", params: IdParam }),
  listVoices: get("/v1/audio/voices")({ summary: "Voices and device compatibility", tag: "audio", response: Items(R.AudioVoice) }),
  createLiveSession: post("/v1/audio/live-sessions")({ summary: "Short-lived live voice token", tag: "audio", response: R.LiveSessionToken }),
  getTranscript: get("/v1/audio/sessions/{id}/transcript")({ summary: "Voice transcript", tag: "audio", params: IdParam, response: R.VoiceTranscript }),

  /* library */
  listLibrary: get("/v1/library")({ summary: "Curated content and recommendations", tag: "library", query: ListQ, response: Page(R.LibraryItem) }),
  getLibraryItem: get("/v1/library/{id}")({ summary: "Library item detail", tag: "library", params: IdParam, response: R.LibraryItem }),
  getLibraryProgress: get("/v1/library/{id}/progress")({ summary: "Own progress on an item", tag: "library", params: IdParam, response: R.LibraryProgress }),
  putLibraryProgress: put("/v1/library/{id}/progress")({ summary: "Record progress", tag: "library", params: IdParam, body: R.LibraryProgressUpdate, response: R.LibraryProgress }),

  /* reminders & notifications */
  listReminders: get("/v1/reminders")({ summary: "List reminders", tag: "reminders", query: ListQ, response: Page(R.Reminder) }),
  createReminder: post("/v1/reminders")({ summary: "Create reminder", tag: "reminders", body: R.ReminderCreate, response: R.Reminder }),
  deleteReminder: del("/v1/reminders/{id}")({ summary: "Delete reminder", tag: "reminders", params: IdParam }),
  getNotificationPreferences: get("/v1/me/notification-preferences")({ summary: "Notification preferences", tag: "reminders", response: R.NotificationPreferences }),
  updateNotificationPreferences: patch("/v1/me/notification-preferences")({ summary: "Update notification preferences", tag: "reminders", body: R.NotificationPreferencesUpdate, response: R.NotificationPreferences, errors: [409] }),

  /* server push: one registration per device; the token is never returned */
  registerPushToken: put("/v1/me/push-registrations")({ summary: "Register or update this device's push token with its notification times. delivery_active is false when this server does not send, so the app keeps its local reminder", tag: "reminders", status: impl, body: R.PushRegistrationRequest, response: R.PushRegistration, successStatus: 200 }),
  removePushToken: del("/v1/me/push-registrations/{id}")({ summary: "Remove a device's push registration (idempotent)", tag: "reminders", status: impl, params: IdParam }),

  /* relationships */
  listRelationships: get("/v1/relationships")({ summary: "List private contact profiles", tag: "relationships", query: ListQ, response: Page(R.Relationship) }),
  createRelationship: post("/v1/relationships")({ summary: "Create private contact profile", tag: "relationships", body: R.RelationshipCreate, response: R.Relationship }),

  /* timing profile */
  getTimingProfile: get("/v1/me/timing-profile")({ summary: "Own birth inputs (plain fields only)", tag: "timing", status: impl, response: R.TimingProfile, requiresConsent: "personal_timing" }),
  putTimingProfile: put("/v1/me/timing-profile")({ summary: "Store or correct birth inputs (encrypted at rest; needs personal_timing consent)", tag: "timing", status: impl, body: R.TimingProfileInput, response: R.TimingProfile, successStatus: 200, errors: [409], requiresConsent: "personal_timing" }),
  deleteTimingProfile: del("/v1/me/timing-profile")({ summary: "Delete birth inputs and everything derived from them", tag: "timing", status: impl }),

  /* personal layers (A47): nature themes and the season outlook, from the birth profile (personal_timing consent) */
  getNature: get("/v1/nature")({ summary: "Nature themes from the birth profile: plain tendencies (consent and ready calculation needed; states say why not)", tag: "personal", status: impl, response: R.NatureResponse }),
  setNatureFeedback: post("/v1/nature/{id}/feedback")({ summary: "Mark a nature theme as fits or not me (stored per birth-input version; not_me themes are left out of card prompts)",tag: "personal", status: impl, params: R.NatureThemeParam, body: R.NatureFeedbackRequest, response: R.NatureFeedbackResult, successStatus: 200 }),
  getNatureDetail: get("/v1/nature/{id}/detail")({ summary: "Personalized multi-section essay for one nature theme", tag: "personal", status: impl, params: R.NatureThemeParam, response: R.NatureDetailResponse }),
  listChapters: get("/v1/chapters")({ summary: "Your nature, in depth: the chapter list with what is written (states say why not)", tag: "personal", status: impl, response: R.ChapterList }),
  getChapter: get("/v1/chapters/{id}")({ summary: "One chapter; written from the member's own traits when first opened, then stored", tag: "personal", status: impl, params: R.ChapterParam, response: R.Chapter }),
  setChapterFeedback: post("/v1/chapters/{id}/feedback")({ summary: "Mark a chapter as fits or not me", tag: "personal", status: impl, params: R.ChapterParam, body: R.NatureFeedbackRequest, response: R.ChapterFeedbackResult, successStatus: 200 }),
  getOutlook: get("/v1/outlook")({ summary: "Seasons for the next months, the current stretch and a 7-day week (consent and ready calculation needed)", tag: "personal", status: impl, query: R.OutlookQuery, response: R.OutlookResponse }),

  /* people (STEP 3b): other people the user creates from birth data; never notified */
  listPeople: get("/v1/people")({ summary: "The people the user has added (birth data is returned to the owner only)", tag: "people", status: impl, response: R.PersonList }),
  createPerson: post("/v1/people")({ summary: "Add someone: name, relationship and birth date (time and place optional). Limit 20 people; encrypted at rest", tag: "people", status: impl, body: R.PersonCreate, response: R.Person, errors: [409] }),
  getPerson: get("/v1/people/{id}")({ summary: "One person", tag: "people", status: impl, params: IdParam, response: R.Person }),
  updatePerson: patch("/v1/people/{id}")({ summary: "Correct a person (partial; base_version required)", tag: "people", status: impl, params: IdParam, body: R.PersonUpdate, response: R.Person, errors: [409] }),
  deletePerson: del("/v1/people/{id}")({ summary: "Delete a person and their derived dynamics", tag: "people", status: impl, params: IdParam }),
  getPersonDynamics: get("/v1/people/{id}/dynamics")({ summary: "How the user and this person tend to work together: dynamics, a summary and two conversation starters (needs personal_timing consent and a ready calculation)", tag: "people", status: impl, params: IdParam, response: R.PersonDynamicsResponse, requiresConsent: "personal_timing" }),

  /* sync */
  getSyncChanges: get("/v1/sync/changes")({ summary: "Incremental changes since cursor", tag: "sync", status: impl, query: R.SyncChangesQuery, response: R.SyncChangesResponse }),
  postSyncMutations: post("/v1/sync/mutations")({ summary: "Submit an idempotent offline mutation batch", tag: "sync", status: impl, body: R.SyncMutationsRequest, response: R.SyncMutationsResponse, successStatus: 200 }),

  /* billing */
  getEntitlements: get("/v1/billing/entitlements")({ summary: "Server-calculated entitlements and limits", tag: "billing", response: R.Entitlements }),
  createCheckoutSession: post("/v1/billing/checkout-session")({ summary: "Stripe checkout session (web)", tag: "billing", body: R.CheckoutSessionRequest, response: R.CheckoutSession }),
  createPortalSession: post("/v1/billing/portal-session")({ summary: "Stripe customer portal (web)", tag: "billing", response: R.CheckoutSession }),
  verifyPlayPurchase: post("/v1/billing/google-play/verify")({ summary: "Client-initiated Play purchase verification", tag: "billing", body: R.PlayPurchaseVerifyRequest, response: R.Entitlements, successStatus: 200 }),

  /* account */
  createExport: post("/v1/account/export")({ summary: "Create export job", tag: "account", status: impl, response: R.ExportJob, successStatus: 202 }),
  getExport: get("/v1/account/export/{id}")({ summary: "Export job status and signed download", tag: "account", status: impl, params: IdParam, response: R.ExportJob }),
  createDeletion: post("/v1/account/deletion")({ summary: "Start account deletion (explicit confirmation)", tag: "account", status: impl, body: R.DeletionRequestCreate, response: R.DeletionRequest }),
  createContactMessage: post("/v1/contact")({ summary: "Send a Contact us message", tag: "account", status: impl, body: R.ContactMessageCreate, response: R.ContactMessageReceipt, errors: [429] }),
  createContentReport: post("/v1/reports")({ summary: "Report AI-written text (a page or a Companion reply)", tag: "safety", status: impl, body: R.ContentReportCreate, response: R.ContentReportReceipt, errors: [404, 429] }),
  getDeletion: get("/v1/account/deletion")({ summary: "Status of the latest deletion request", tag: "account", status: impl, response: R.DeletionRequest }),

  /* safety, admin */
  getCrisisResources: get("/v1/safety/crisis-resources")({ summary: "Country-specific crisis resources from the curated, sourced dataset (never generated); generic fallback otherwise", tag: "safety", status: impl, auth: false, query: R.CrisisResourceQuery, response: R.CrisisResources }),
  getAdminUsage: get("/v1/admin/usage")({ summary: "Admin-only cost, usage and safety metrics", tag: "admin", response: R.AdminUsage }),
} as const;

export type OperationId = keyof typeof operations;
type Ops = typeof operations;
type In<T> = T extends z.ZodType ? z.input<T> : never;
type Out<T> = T extends z.ZodType ? z.output<T> : never;

/** Arguments a client passes for operation `K`. */
export type OperationArgs<K extends OperationId> = (Ops[K]["params"] extends z.ZodType ? { params: In<Ops[K]["params"]> } : unknown) &
  (Ops[K]["query"] extends z.ZodType ? { query?: In<Ops[K]["query"]> } : unknown) &
  (Ops[K]["body"] extends z.ZodType ? { body: In<Ops[K]["body"]> } : unknown) & { idempotencyKey?: string };
export type OperationResult<K extends OperationId> = Ops[K]["response"] extends z.ZodType ? Out<Ops[K]["response"]> : void;

export const implementedOperations = (Object.entries(operations) as [OperationId, OperationDef][]).filter(([, o]) => o.status === "implemented");
export const isWrite = (m: HttpMethod) => m !== "get";
