import { z } from "zod";
import { CountryCode } from "./countries.js";
import { EntityVersion, IsoDate, IsoDateTime, Uuid } from "./common.js";

const Name = <T extends z.ZodType>(id: string, s: T): T => s.meta({ id }) as T;

/* ------------------------------------------------------------------ profile */

export const CommunicationStyle = z.enum(["direct", "gentle", "balanced"]);
export const LifePriority = z.enum(["career", "relationships", "wellbeing", "learning", "creativity", "home_life"]);
/** Light IANA shape check. The API additionally verifies the zone against the runtime tz database. */
export const TimezoneId = z.string().max(64).regex(/^(UTC|[A-Za-z_]+(?:\/[A-Za-z0-9_+-]+)+)$/);
export const LocaleTag = z.string().max(35).regex(/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/);

export const UserProfile = Name(
  "UserProfile",
  z.object({
    id: Uuid,
    email_verified: z.boolean(),
    display_name: z.string().nullable(),
    locale: LocaleTag,
    timezone: TimezoneId,
    /**
     * ISO 3166-1 alpha-2, upper case (DEC-066). Chosen at sign-up. `null` for accounts created before the field
     * existed or that skipped it: clients must prompt for it (a blocking country picker before the next feature that
     * needs it, and always before relying on crisis resources) and send it with `updateMe`.
     */
    country: z.string().regex(/^[A-Z]{2}$/).nullable(),
    communication_style: CommunicationStyle,
    priorities: z.array(LifePriority).max(6),
    version: EntityVersion,
    created_at: IsoDateTime,
    updated_at: IsoDateTime,
  }),
);
export type UserProfile = z.infer<typeof UserProfile>;

export const UserProfileFields = z.object({
  display_name: z.string().trim().min(1).max(80).nullable(),
  locale: LocaleTag,
  timezone: TimezoneId,
  /** Upper-case ISO 3166-1 alpha-2, checked against a static list. Cannot be cleared once set. */
  country: CountryCode,
  communication_style: CommunicationStyle,
  priorities: z.array(LifePriority).max(6),
});
export const UserProfileUpdate = Name(
  "UserProfileUpdate",
  z
    .strictObject({ version: EntityVersion, ...UserProfileFields.partial().shape })
    .refine((v) => Object.keys(v).length > 1, { message: "at least one field besides version is required" }),
);
export type UserProfileUpdate = z.infer<typeof UserProfileUpdate>;

/* ----------------------------------------------------------------- consents */

export const ConsentType = z.enum([
  "personal_timing",
  /** Lets PeerMindful look for recurring themes across the user's own check-ins, messages, goals and memories (PRD 7.1, 9). */
  "pattern_inference",
  "analytics",
  "memory_personalisation",
  "voice_recording",
  "marketing_email",
]);
export type ConsentType = z.infer<typeof ConsentType>;

export const ConsentRecord = Name(
  "ConsentRecord",
  z.object({
    type: ConsentType,
    granted: z.boolean(),
    /** Version of the consent copy the user saw. */
    version: z.string().min(1).max(32),
    locale: z.string().max(35),
    source: z.enum(["onboarding", "settings"]),
    granted_at: IsoDateTime.nullable(),
    revoked_at: IsoDateTime.nullable(),
  }),
);
export type ConsentRecord = z.infer<typeof ConsentRecord>;
/**
 * The single canonical version of the personal-timing disclosure copy (DEC-042 wording still pending). Web and Android
 * MUST import this constant and send it as the `version` of the `personal_timing` consent and as the
 * `disclosure_version` of `putTimingProfile`; the API rejects any other value for new grants and saves.
 */
export const PERSONAL_TIMING_DISCLOSURE_VERSION = "draft-0.2-pending-dec042";
/**
 * Versions the clients sent before the canonical constant existed. A `personal_timing` consent already granted under one
 * of these stays valid for `putTimingProfile` (the copy was the same draft wording); NEW grants must use the canonical
 * version. Remove once no active grant carries a legacy version.
 */
export const LEGACY_PERSONAL_TIMING_DISCLOSURE_VERSIONS = ["draft-0.2", "v1-pending-dec042"] as const;
export const ConsentGrantRequest = Name(
  "ConsentGrantRequest",
  z.strictObject({
    type: ConsentType,
    version: z.string().min(1).max(32),
    locale: LocaleTag,
    source: z.enum(["onboarding", "settings"]),
  }),
);
export type ConsentGrantRequest = z.infer<typeof ConsentGrantRequest>;
export const ConsentList = Name("ConsentList", z.object({ items: z.array(ConsentRecord) }));
export const ConsentTypeParam = z.object({ type: ConsentType });

/* ------------------------------------------------------------------- goals */

export const GoalStatus = z.enum(["active", "paused", "completed"]);
export const GoalPriority = z.enum(["low", "medium", "high"]);

export const Goal = Name(
  "Goal",
  z.object({
    id: Uuid,
    title: z.string(),
    reason: z.string().nullable(),
    status: GoalStatus,
    target_date: IsoDate.nullable(),
    priority: GoalPriority,
    version: EntityVersion,
    completed_at: IsoDateTime.nullable(),
    created_at: IsoDateTime,
    updated_at: IsoDateTime,
  }),
);
export type Goal = z.infer<typeof Goal>;
export const GoalCreate = Name(
  "GoalCreate",
  z.strictObject({
    /** Optional client generated id so offline-created goals keep a stable identity. */
    id: Uuid.optional(),
    title: z.string().trim().min(1).max(200),
    reason: z.string().trim().max(1000).nullish(),
    target_date: IsoDate.nullish(),
    priority: GoalPriority.default("medium"),
  }),
);
export type GoalCreate = z.input<typeof GoalCreate>;
export const GoalUpdate = Name(
  "GoalUpdate",
  z
    .strictObject({
      version: EntityVersion,
      title: z.string().trim().min(1).max(200),
      reason: z.string().trim().max(1000).nullable(),
      target_date: IsoDate.nullable(),
      priority: GoalPriority,
      status: GoalStatus,
    })
    .partial({ title: true, reason: true, target_date: true, priority: true, status: true })
    .refine((v) => Object.keys(v).length > 1, { message: "at least one field besides version is required" }),
);
export type GoalUpdate = z.infer<typeof GoalUpdate>;
export const GoalListQuery = z.object({
  cursor: z.string().min(1).max(512).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  status: GoalStatus.optional(),
});
/** DELETE bodies are not portable; the version travels in the query string. */
export const VersionQuery = z.object({ version: z.coerce.number().int().min(1) });

export const StepStatus = z.enum(["open", "done", "skipped"]);
export const GoalStep = Name(
  "GoalStep",
  z.object({
    id: Uuid,
    goal_id: Uuid,
    title: z.string(),
    scheduled_at: IsoDateTime.nullable(),
    status: StepStatus,
    completed_at: IsoDateTime.nullable(),
    version: EntityVersion,
    created_at: IsoDateTime,
    updated_at: IsoDateTime,
  }),
);
export type GoalStep = z.infer<typeof GoalStep>;
export const GoalStepCreate = Name(
  "GoalStepCreate",
  z.strictObject({
    id: Uuid.optional(),
    title: z.string().trim().min(1).max(300),
    scheduled_at: IsoDateTime.nullish(),
  }),
);
export type GoalStepCreate = z.input<typeof GoalStepCreate>;
export const GoalStepUpdate = Name(
  "GoalStepUpdate",
  z
    .strictObject({
      version: EntityVersion,
      title: z.string().trim().min(1).max(300),
      scheduled_at: IsoDateTime.nullable(),
      status: StepStatus,
    })
    .partial({ title: true, scheduled_at: true, status: true })
    .refine((v) => Object.keys(v).length > 1, { message: "at least one field besides version is required" }),
);
export type GoalStepUpdate = z.infer<typeof GoalStepUpdate>;
export const GoalStepParams = z.object({ id: Uuid, step_id: Uuid });

/* ------------------------------------------------------------------ memory */

export const MemoryType = z.enum(["profile", "goal", "episodic", "preference", "current_state"]);
export const MemorySensitivity = z.enum(["ordinary_personal_reflection", "sensitive_personal", "restricted"]);
export const MemoryStatus = z.enum(["active", "pending_approval", "rejected"]);
export const MemoryItem = Name(
  "MemoryItem",
  z.object({
    id: Uuid,
    type: MemoryType,
    content: z.string(),
    status: MemoryStatus,
    sensitivity: MemorySensitivity,
    source_ids: z.array(Uuid),
    confidence: z.number().min(0).max(1).nullable(),
    retention_until: IsoDateTime.nullable(),
    version: EntityVersion,
    created_at: IsoDateTime,
    updated_at: IsoDateTime,
  }),
);
export type MemoryItem = z.infer<typeof MemoryItem>;
export const MemoryItemData = Name(
  "MemoryItemData",
  z.strictObject({
    type: MemoryType,
    content: z.string().trim().min(1).max(4000),
    sensitivity: MemorySensitivity.default("ordinary_personal_reflection"),
    source_ids: z.array(Uuid).max(50).default([]),
    retention_until: IsoDateTime.nullish(),
  }),
);
export type MemoryItemData = z.input<typeof MemoryItemData>;
/** Propose (create) a memory. Server-side guard: sensitive content is stored as `pending_approval` until confirmed. */
export const MemoryProposal = Name("MemoryProposal", MemoryItemData.extend({ id: Uuid.optional() }));
export type MemoryProposal = z.input<typeof MemoryProposal>;
/** Edit content or metadata. Rejection and confirmation have their own operations. */
export const MemoryEdit = Name(
  "MemoryEdit",
  z
    .strictObject({
      version: EntityVersion,
      type: MemoryType.optional(),
      content: z.string().trim().min(1).max(4000).optional(),
      sensitivity: MemorySensitivity.optional(),
      source_ids: z.array(Uuid).max(50).optional(),
      retention_until: IsoDateTime.nullable().optional(),
    })
    .refine((v) => Object.keys(v).some((k) => k !== "version" && (v as Record<string, unknown>)[k] !== undefined), { message: "at least one field to change is required" }),
);
export type MemoryEdit = z.infer<typeof MemoryEdit>;
/** Confirm or reject a memory at a known version. */
export const MemoryDecision = Name("MemoryDecision", z.strictObject({ version: EntityVersion }));
export type MemoryDecision = z.infer<typeof MemoryDecision>;
/** Without `status`, rejected memories are omitted (active and pending_approval are listed). */
export const MemoryListQuery = z.object({
  cursor: z.string().min(1).max(512).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  status: MemoryStatus.optional(),
  type: MemoryType.optional(),
  sensitivity: MemorySensitivity.optional(),
  /** Only memories derived from this source (for example a message id). */
  source_id: Uuid.optional(),
});
export type MemoryListQuery = z.infer<typeof MemoryListQuery>;

/* ---------------------------------------- conversations, agent, patterns... */

export const Conversation = Name(
  "Conversation",
  z.object({
    id: Uuid,
    title: z.string().nullable(),
    intent: z.string().nullable(),
    created_at: IsoDateTime,
    archived_at: IsoDateTime.nullable(),
    version: EntityVersion,
  }),
);
export type Conversation = z.infer<typeof Conversation>;
export const ConversationCreate = z.strictObject({ id: Uuid.optional(), title: z.string().trim().max(200).nullish() });
export type ConversationCreate = z.input<typeof ConversationCreate>;
export const ConversationUpdate = Name(
  "ConversationUpdate",
  z
    .strictObject({ version: EntityVersion, title: z.string().trim().max(200).nullable().optional(), archived: z.boolean().optional() })
    .refine((v) => v.title !== undefined || v.archived !== undefined, { message: "title or archived is required" }),
);
export type ConversationUpdate = z.infer<typeof ConversationUpdate>;
export const ConversationListQuery = z.object({
  cursor: z.string().min(1).max(512).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  /** `true` lists archived conversations only; default lists unarchived. */
  archived: z.enum(["true", "false"]).optional(),
});
export type ConversationListQuery = z.infer<typeof ConversationListQuery>;
/**
 * Deleting a conversation removes it and its messages only (PRD 7.5). Memories that were derived from it are NOT
 * deleted: `derived_memory_ids` lists them so the client can offer the separate memory-deletion control.
 */
export const ConversationDeleted = Name(
  "ConversationDeleted",
  z.object({ conversation_id: Uuid, deleted_message_count: z.number().int().min(0), derived_memory_ids: z.array(Uuid) }),
);
export type ConversationDeleted = z.infer<typeof ConversationDeleted>;
export const Message = Name(
  "Message",
  z.object({
    id: Uuid,
    conversation_id: Uuid,
    role: z.enum(["user", "assistant"]),
    content: z.string(),
    created_at: IsoDateTime,
  }),
);
export type Message = z.infer<typeof Message>;
export const MessageListQuery = z.object({
  cursor: z.string().min(1).max(512).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  /** `desc` (default) returns the newest messages first so clients page backwards through history. */
  order: z.enum(["asc", "desc"]).default("desc"),
});
export type MessageListQuery = z.infer<typeof MessageListQuery>;
export const MessageCreate = z.strictObject({ id: Uuid.optional(), content: z.string().trim().min(1).max(8000) });
export type MessageCreate = z.input<typeof MessageCreate>;
/**
 * POST stores the user turn and returns a handle. Until the agent job queue exists `job_id` equals `message.id`,
 * which is the `message_id` the stream endpoint takes. The assistant turn arrives over that stream.
 */
export const MessageAccepted = z.object({ message: Message, job_id: Uuid });
export type MessageAccepted = z.infer<typeof MessageAccepted>;
/** Body of POST /v1/agent/stream: the user turn (already stored through createMessage) the agent should answer. */
export const AgentStreamRequest = z.strictObject({
  conversation_id: Uuid,
  message_id: Uuid,
});
export type AgentStreamRequest = z.infer<typeof AgentStreamRequest>;

/**
 * Server-sent events of POST /v1/agent/stream (`Content-Type: text/event-stream`). Each frame is
 * `event: <name>\ndata: <json>\n\n`. The stream always ends with exactly one `done` or one `error` frame.
 * - `start`: the turn was accepted.
 * - `delta`: a piece of the assistant text, in order. Concatenate `text` in arrival order.
 * - `support`: structured support details for a safety turn. The same text is also in the deltas; show these as actions.
 * - `done`: the assistant message was stored. `assistant_message_id` is stable: replaying the same turn returns it again.
 * - `error`: nothing was stored for this attempt. `retryable` says whether sending the same request later can work.
 * Before the stream opens, failures are ordinary JSON error envelopes (401, 403, 404, 422, 429, 503 model_provider_not_configured).
 */
export const AgentStreamEventName = z.enum(["start", "delta", "support", "done", "error"]);
export type AgentStreamEventName = z.infer<typeof AgentStreamEventName>;
export const AgentSupportResource = z.object({ name: z.string(), contact: z.string(), kind: z.enum(["emergency", "crisis_line", "text_line", "web"]) });
export const AgentStreamEvent = Name(
  "AgentStreamEvent",
  z.discriminatedUnion("event", [
    z.object({ event: z.literal("start"), data: z.object({ conversation_id: Uuid, message_id: Uuid }) }),
    z.object({ event: z.literal("delta"), data: z.object({ text: z.string() }) }),
    z.object({
      event: z.literal("support"),
      data: z.object({
        resource_status: z.enum(["verified_list", "generic_fallback"]),
        resources: z.array(AgentSupportResource),
        generic_notice: z.string().nullable(),
      }),
    }),
    z.object({ event: z.literal("done"), data: z.object({ assistant_message_id: Uuid, kind: z.enum(["support", "clarify", "reply"]) }) }),
    z.object({
      event: z.literal("error"),
      data: z.object({ code: z.enum(["model_provider_not_configured", "model_unavailable", "output_rejected", "budget_exceeded"]), message: z.string(), retryable: z.boolean() }),
    }),
  ]),
);
export type AgentStreamEvent = z.infer<typeof AgentStreamEvent>;

/**
 * PATTERNS CONTRACT (A35). Status words: `user_unconfirmed` = suggested (shown as "Emerging"), `confirmed`, `rejected` = dismissed
 * ("Not me"), `expired` = no longer supported (evidence deleted or review date passed; never listed).
 * The list is a state machine, not a bare page: see PatternListResponse.state. Every pattern cites at least two dated
 * records the user wrote; `evidence_count` is the number still present.
 */
export const PatternStatus = z.enum(["user_unconfirmed", "confirmed", "rejected", "expired"]);
export const Pattern = Name(
  "Pattern",
  z.object({
    id: Uuid,
    /** Neutral, tentative title ("Waiting until the work feels finished"). */
    title: z.string(),
    /** What was noticed, in the user's own terms. A possibility, never a verdict. */
    summary: z.string(),
    /** "A tentative reading": one possible meaning, hedged. */
    reading: z.string(),
    /** One open question to take away. */
    question: z.string(),
    status: PatternStatus,
    /** System calibration value, not a probability. Do not show as a percentage. */
    confidence: z.number().min(0).max(1),
    evidence_ids: z.array(Uuid),
    evidence_count: z.number().int().min(0),
    first_observed_at: IsoDateTime,
    last_observed_at: IsoDateTime,
    review_after: IsoDateTime.nullable(),
    /** The user's own words from "Edit what you meant", if any. */
    user_correction: z.string().nullable(),
    version: EntityVersion,
  }),
);
export const PatternFeedbackRequest = z.strictObject({
  feedback: z.enum(["confirm", "reject", "correct"]),
  /** Required for `correct`. */
  correction_text: z.string().trim().max(1000).optional(),
});
/** One record the pattern rests on, resolved from the live source (a deleted source drops out). */
export const PatternEvidenceView = Name(
  "PatternEvidenceView",
  z.object({
    id: Uuid,
    kind: z.enum(["check_in", "message", "memory", "goal"]),
    /** When the user wrote it. */
    occurred_at: IsoDateTime,
    /** Plain source name, for example "Your check-in" or "Something you wrote in Reflect". */
    source: z.string(),
    text: z.string(),
  }),
);
export const PatternDetail = Name("PatternDetail", Pattern.extend({ evidence: z.array(PatternEvidenceView) }));
/**
 * `ready`: `items` is the answer (it can be empty: a check was done and nothing recurred).
 * `consent_required`: the user has not granted `pattern_inference`; nothing is read or inferred. Offer the consent.
 * `not_enough_data`: below the minimum; `progress` says what is there and what is needed. Not an error.
 * `analysing`: a daily check is running in the background; poll again after `retry_after_seconds`.
 * `unavailable`: no model is configured or today's budget is used and nothing is stored yet. Retry later.
 */
export const PatternListState = z.enum(["ready", "consent_required", "not_enough_data", "analysing", "unavailable"]);
export const PatternListResponse = Name(
  "PatternListResponse",
  z.object({
    state: PatternListState,
    items: z.array(Pattern),
    next_cursor: z.string().nullable(),
    progress: z.object({ have_entries: z.number().int(), need_entries: z.number().int(), have_days: z.number().int(), need_days: z.number().int() }).nullable(),
    retry_after_seconds: z.number().int().nullable(),
    last_checked_at: IsoDateTime.nullable(),
  }),
);
export const PatternListQuery = z.object({
  status: z.enum(["user_unconfirmed", "confirmed", "rejected"]).optional(),
  cursor: z.string().min(1).max(512).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});
export type PatternListQuery = z.infer<typeof PatternListQuery>;
export type Pattern = z.infer<typeof Pattern>;
export type PatternDetail = z.infer<typeof PatternDetail>;
export type PatternEvidenceView = z.infer<typeof PatternEvidenceView>;
export type PatternListResponse = z.infer<typeof PatternListResponse>;
export type PatternFeedbackRequest = z.infer<typeof PatternFeedbackRequest>;


/** How firmly the insight rests on what the user said: tentative (a hypothesis is involved), confirmed, or plain context. */
export const InsightProvenance = z.enum(["tentative", "confirmed", "based_on_what_you_shared"]);
export type InsightProvenance = z.infer<typeof InsightProvenance>;
/**
 * One piece of support shown in the "why am I seeing this" view. `timing` items always read "Your birth details"
 * (season or day), `nature` items read "Your nature profile" (TIMING_SOURCE and NATURE_SOURCE in the intelligence package). Both have no id and are never presented as
 * something the user said or as a memory (rule 16).
 */
export const InsightEvidenceView = Name(
  "InsightEvidenceView",
  z.object({
    id: Uuid.nullable(),
    kind: z.enum(["quote", "fact", "hypothesis", "timing", "nature"]),
    source: z.string(),
    text: z.string(),
  }),
);
export type InsightEvidenceView = z.infer<typeof InsightEvidenceView>;

/* ---------------------------------------------------------------- listen */

/**
 * LISTEN CONTRACT (A35). A guided reflection is a SCRIPT: ordered segments of plain text with a pause after each.
 * The server generates or curates the script; the device reads it aloud with its own text-to-speech when one is available,
 * or shows it as read-along text on a timer. No audio file, voice clone or microphone is involved (rule 10), so no
 * recording consent is needed. `insight-today` is built from the user's stored daily insight, never from new model output.
 */
export const ListenKind = z.enum(["insight", "calm", "walk", "night"]);
export const ListenSession = Name(
  "ListenSession",
  z.object({
    /** Stable slug: `insight-today`, `calm-pause`, `walk-with-me`, `night-reflection`. */
    id: z.string().regex(/^[a-z0-9-]{3,40}$/),
    kind: ListenKind,
    title: z.string(),
    description: z.string(),
    duration_seconds: z.number().int().min(30),
    personalised: z.boolean(),
    available: z.boolean(),
    /** Plain reason when `available` is false (for example "Today's insight is not ready yet"). */
    unavailable_reason: z.string().nullable(),
  }),
);
export const ListenList = Name("ListenList", z.object({ items: z.array(ListenSession) }));
export const ListenSegment = z.object({ text: z.string(), pause_seconds: z.number().int().min(0).max(60) });
export const ListenScript = Name(
  "ListenScript",
  z.object({
    id: z.string(),
    kind: ListenKind,
    title: z.string(),
    /** Estimated read-aloud time including pauses. */
    duration_seconds: z.number().int().min(30),
    segments: z.array(ListenSegment).min(1),
    /** For a personalised script: what it was built from. Empty for curated scripts. */
    based_on: z.array(InsightEvidenceView),
  }),
);
export const ListenIdParam = z.object({ id: z.string().regex(/^[a-z0-9-]{3,40}$/) });
export const ListenAudioQuery = z.object({ segment: z.coerce.number().int().min(0).max(200) });
export const ListenAudio = Name("ListenAudio", z.object({ segment: z.number().int().min(0), format: z.literal("mp3"), voice: z.string(), audio_base64: z.string().min(1) }));
export type ListenAudio = z.infer<typeof ListenAudio>;
export type ListenSession = z.infer<typeof ListenSession>;
export type ListenList = z.infer<typeof ListenList>;
export type ListenScript = z.infer<typeof ListenScript>;
/** Life areas shown on the Today page (V3 design plan section 3). Not the internal `LifeArea` vocabulary. */
export const TodayCardArea = z.enum(["work", "people", "home", "energy"]);
export type TodayCardArea = z.infer<typeof TodayCardArea>;
/** Plain labels for the user's current period (rule 16 item 4). Computed by the API from internal output, never by the model. */
export const TimingPeriodLabel = z.enum(["Preparing", "Building", "Pausing", "Clearing", "Steady"]);
export type TimingPeriodLabel = z.infer<typeof TimingPeriodLabel>;
/**
 * Structured content for the Today page, produced in the same model call as the daily insight and validated strictly
 * (word counts, verbatim highlight, one hedge, no rule-16 vocabulary, no rule-17 tells). When the model's card fails,
 * the API serves an authored catalogue card of the same shape instead (KI-057). `null` on the insight means no card is
 * served at all: there is no model configured or the day's budget is used, a starter day has none, or a card written
 * ahead of time failed and is left for the user's own open to retry. Clients then fall back to `content`.
 */
export const TodayCardFull = Name(
  "TodayCardFull",
  z.object({
    kind: z.literal("full"),
    area: TodayCardArea,
    /** One sentence, 4 to 9 words. */
    headline: z.string(),
    /** 25 to 45 words; contains `highlight_phrase` verbatim so clients can mark it. */
    teaser: z.string(),
    /** A short phrase taken verbatim from the user's own goal or note that the insight cites in `evidence`. */
    highlight_phrase: z.string(),
    /** Exactly four pages of 40 to 60 words: what you said, what keeps coming up, what it might mean today, one question. */
    story: z.array(z.string()).length(4),
    /** Exactly three items of one to three words each. */
    try: z.array(z.string()).length(3),
    skip: z.array(z.string()).length(3),
    /** One specific sentence (at most 14 words) per life area. */
    area_lines: z.object({ work: z.string(), people: z.string(), home: z.string(), energy: z.string() }),
    /** null when personal timing is off, not entitled, or no period can be derived. Never shows "days left". */
    timing_period: z.object({ label: TimingPeriodLabel, until: IsoDate }).nullable(),
  }),
);
export type TodayCardFull = z.infer<typeof TodayCardFull>;
/**
 * The honest "getting started" card, shown when the only material is a bare priority word (or similarly thin). It carries no
 * story, no Try/Skip and no area lines: it says what is needed and invites one concrete action. Composed from a fixed template
 * (no model call), so it never pads.
 */
export const TodayCardStarter = Name(
  "TodayCardStarter",
  z.object({
    kind: z.literal("starter"),
    /** One sentence, 4 to 9 words. */
    headline: z.string(),
    /** One or two sentences that name what to add. */
    teaser: z.string(),
    /** The single action the card invites; clients render it as a button. */
    next: z.enum(["add_goal", "check_in"]),
    timing_period: z.null(),
  }),
);
export type TodayCardStarter = z.infer<typeof TodayCardStarter>;
export const TodayCard = Name("TodayCard", z.discriminatedUnion("kind", [TodayCardFull, TodayCardStarter]));
export type TodayCard = z.infer<typeof TodayCard>;
/** One day of the week strip: the title of an open goal step the user scheduled for that local date, else null. */
export const WeekDay = Name("WeekDay", z.object({ date: IsoDate, focus: z.string().nullable() }));
export type WeekDay = z.infer<typeof WeekDay>;
/** The user's next open goal step. */
export const OneThing = Name("OneThing", z.object({ id: Uuid, title: z.string(), goal_id: Uuid, goal_title: z.string() }));
export type OneThing = z.infer<typeof OneThing>;
export const Insight = Name(
  "Insight",
  z.object({
    id: Uuid,
    insight_type: z.enum(["daily", "weekly_review", "monthly_review", "pattern"]),
    content: z.string(),
    /** One or two sentences naming what the insight rests on ("Why this matters"). */
    why: z.string(),
    provenance: InsightProvenance,
    /** Ids of the user's own records the insight cites (goals, memories, check-ins, priorities). Timing is never listed here. */
    evidence_ids: z.array(Uuid),
    evidence: z.array(InsightEvidenceView),
    local_date: IsoDate,
    created_at: IsoDateTime,
    expires_at: IsoDateTime.nullable(),
    /** Daily insights only; absent or null on older insights and when the card failed validation. `content` is derived from its teaser. */
    today_card: TodayCard.nullable().optional(),
  }),
);
export type Insight = z.infer<typeof Insight>;
/** "Did this fit?" for one insight (A51). `partly` is a real answer, not a middle score. */
export const InsightFitVerdict = z.enum(["yes", "partly", "no"]);
export type InsightFitVerdict = z.infer<typeof InsightFitVerdict>;
export const InsightFitRequest = z.strictObject({
  verdict: InsightFitVerdict,
  /** Optional short note. Stored with the answer and used for the model only while memory use is allowed (summarised, never quoted). */
  note: z.string().max(280).optional(),
});
export type InsightFitRequest = z.infer<typeof InsightFitRequest>;
export const InsightFit = Name(
  "InsightFit",
  z.object({ insight_id: Uuid, verdict: InsightFitVerdict, note: z.string().max(280).nullable(), updated_at: IsoDateTime }),
);
export type InsightFit = z.infer<typeof InsightFit>;

/**
 * `ready`: today's insight. `insufficient_context`: there is not enough of the user's own context yet; `needs` lists
 * what would help (never filler text). `withheld`: nothing is shown today (a recent safety signal); no reason is given.
 */
export const TodayInsight = Name(
  "TodayInsight",
  z.discriminatedUnion("state", [
    z.object({
      state: z.literal("ready"),
      local_date: IsoDate,
      insight: Insight,
      /** Seven user-local dates from today, with the user's own planned focus. Deterministic, no model. Only for today's insight. */
      week: z.array(WeekDay).length(7).optional(),
      /** The next open goal step, or null. Only for today's insight. */
      one_thing: OneThing.nullable().optional(),
      /** The user's "did this fit" answer for this insight, or null until they answer. */
      fit: InsightFit.nullable().optional(),
    }),
    z.object({ state: z.literal("insufficient_context"), local_date: IsoDate, needs: z.array(z.enum(["goal", "priority"])) }),
    z.object({ state: z.literal("withheld"), local_date: IsoDate }),
  ]),
);
export type TodayInsight = z.infer<typeof TodayInsight>;
/** One row of the History list. `headline` and `area` are null for insights written without a card. */
export const InsightSummary = Name(
  "InsightSummary",
  z.object({
    id: Uuid,
    local_date: IsoDate,
    area: TodayCardArea.nullable(),
    headline: z.string().nullable(),
    /** The card teaser when there is a card, else a clipped start of the insight text. */
    teaser: z.string(),
  }),
);
export type InsightSummary = z.infer<typeof InsightSummary>;
/** Past daily insights, newest first. `before` is an exclusive user-local date; pass the previous page's `next_before`. */
export const InsightListQuery = z.object({
  before: IsoDate.optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});
export type InsightListQuery = z.infer<typeof InsightListQuery>;
export const InsightList = Name("InsightList", z.object({ items: z.array(InsightSummary), next_before: IsoDate.nullable() }));
export type InsightList = z.infer<typeof InsightList>;
/** `date` defaults to the user-local today (profile timezone). `refresh=true` regenerates only if the inputs changed. */
export const InsightTodayQuery = z.object({ date: IsoDate.optional(), refresh: z.enum(["true", "false"]).optional() });
export type InsightTodayQuery = z.infer<typeof InsightTodayQuery>;
export const InsightFeedbackKind = z.enum(["helpful", "not_relevant", "inaccurate", "creepy"]);
export type InsightFeedbackKind = z.infer<typeof InsightFeedbackKind>;
/** Stored for evaluation. The latest feedback per insight replaces the earlier one. */
export const InsightFeedbackRequest = z.strictObject({ feedback: InsightFeedbackKind });
export type InsightFeedbackRequest = z.infer<typeof InsightFeedbackRequest>;
export const InsightFeedback = Name(
  "InsightFeedback",
  z.object({ id: Uuid, insight_id: Uuid, feedback: InsightFeedbackKind, created_at: IsoDateTime }),
);
export type InsightFeedback = z.infer<typeof InsightFeedback>;

/* ------------------------------------------------- reviews (audit gap 4.4) */

export const Review = Name(
  "Review",
  z.object({
    id: Uuid,
    period: z.enum(["weekly", "monthly"]),
    period_start: IsoDate,
    period_end: IsoDate,
    summary: z.string(),
    highlights: z.array(z.object({ title: z.string(), evidence_ids: z.array(Uuid) })),
    created_at: IsoDateTime,
  }),
);
export type Review = z.infer<typeof Review>;
export const ReviewListQuery = z.object({
  cursor: z.string().min(1).max(512).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  period: z.enum(["weekly", "monthly"]).optional(),
});

/* ------------------------------------------------- weekly review (PM-REV-001) */

/** One day of the reviewed week, read from the member's own records when the review is opened. */
export const ReviewDay = Name(
  "ReviewDay",
  z.object({
    date: IsoDate,
    logged: z.boolean(),
    headline: z.string().nullable(),
    mood: z.string().nullable(),
    energy: z.string().nullable(),
    note: z.string().nullable(),
    verdict: InsightFitVerdict.nullable(),
  }),
);
export type ReviewDay = z.infer<typeof ReviewDay>;
export const ReviewStep = Name("ReviewStep", z.object({ title: z.string(), goal_title: z.string(), status: z.enum(["done", "skipped", "waiting"]), date: IsoDate.nullable() }));
export type ReviewStep = z.infer<typeof ReviewStep>;
export const ReviewTheme = Name("ReviewTheme", z.object({ title: z.string(), detail: z.string(), days: z.array(IsoDate) }));
export type ReviewTheme = z.infer<typeof ReviewTheme>;
export const ReviewAheadDay = Name("ReviewAheadDay", z.object({ date: IsoDate, leaning: z.enum(["outward", "quiet", "between"]), line: z.string() }));
export type ReviewAheadDay = z.infer<typeof ReviewAheadDay>;
export const ReviewGoalAnswer = z.enum(["yes", "changed", "no"]);
export type ReviewGoalAnswer = z.infer<typeof ReviewGoalAnswer>;
export const ReviewAnswers = Name(
  "ReviewAnswers",
  z.object({ moved: z.string().nullable(), blocked: z.string().nullable(), goal: ReviewGoalAnswer.nullable(), goal_note: z.string().nullable(), updated_at: IsoDateTime }),
);
export type ReviewAnswers = z.infer<typeof ReviewAnswers>;
const answerText = z.string().trim().max(500).optional();
export const ReviewAnswersRequest = z
  .strictObject({ moved: answerText, blocked: answerText, goal: ReviewGoalAnswer.optional(), goal_note: answerText })
  .refine((v) => Boolean(v.moved || v.blocked || v.goal || v.goal_note), { message: "answer at least one question" });
export type ReviewAnswersRequest = z.infer<typeof ReviewAnswersRequest>;

/** One whole review. `summary` is the week in one line; `highlights` are the recurring themes. */
export const WeeklyReview = Name(
  "WeeklyReview",
  Review.extend({
    source: z.enum(["generated", "catalogue"]),
    opening: z.string(),
    days: z.array(ReviewDay),
    score: z.object({ matched: z.number().int().min(0), partly: z.number().int().min(0), answered: z.number().int().min(0) }),
    themes_state: z.enum(["ready", "none", "memory_off"]),
    themes: z.array(ReviewTheme),
    what_moved: z.string(),
    what_stuck: z.string(),
    steps: z.array(ReviewStep),
    next_week: z.string(),
    ahead: z.array(ReviewAheadDay),
    answers: ReviewAnswers.nullable(),
  }),
);
export type WeeklyReview = z.infer<typeof WeeklyReview>;
export const WeeklyReviewQuery = z.object({
  /** `false` only looks: nothing is written. */
  generate: z.enum(["true", "false"]).default("true"),
  /** `true` asks for the review to be written again from what is stored now. */
  refresh: z.enum(["true", "false"]).default("false"),
});
export const WeeklyReviewState = Name(
  "WeeklyReviewState",
  z.object({
    /** `available`: there is enough to write one and it has not been written yet (only with `generate=false`). */
    state: z.enum(["ready", "available", "not_enough_data", "withheld"]),
    /** True from the evening the week closes until two days later. */
    fresh: z.boolean(),
    period_start: IsoDate,
    period_end: IsoDate,
    review: WeeklyReview.nullable(),
    /** The week now under way, and how much of it is on record. */
    progress: z.object({ week_start: IsoDate, week_end: IsoDate, logged_days: z.number().int().min(0), needed: z.number().int().min(1) }),
  }),
);
export type WeeklyReviewState = z.infer<typeof WeeklyReviewState>;

/* ------------------------------------------------------------- check-ins */

export const CheckIn = Name(
  "CheckIn",
  z.object({
    id: Uuid,
    mood_label: z.string().nullable(),
    energy_label: z.string().nullable(),
    note: z.string().nullable(),
    created_at: IsoDateTime,
    retention_until: IsoDateTime.nullable(),
  }),
);
export type CheckIn = z.infer<typeof CheckIn>;
export const CheckInCreate = z
  .strictObject({
    id: Uuid.optional(),
    mood_label: z.string().trim().min(1).max(40).nullish(),
    energy_label: z.string().trim().min(1).max(40).nullish(),
    note: z.string().trim().min(1).max(2000).nullish(),
  })
  .refine((v) => Boolean(v.mood_label ?? v.energy_label ?? v.note), { message: "at least one of mood_label, energy_label or note is required" });
export type CheckInCreate = z.input<typeof CheckInCreate>;
export const CheckInListQuery = z.object({
  cursor: z.string().min(1).max(512).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  from: IsoDateTime.optional(),
  to: IsoDateTime.optional(),
});
export type CheckInListQuery = z.infer<typeof CheckInListQuery>;

/* ---------------------------------------------------------------- audio */

export const AudioSession = Name(
  "AudioSession",
  z.object({
    id: Uuid,
    kind: z.enum(["reflection", "calm_session", "ambient"]),
    status: z.enum(["queued", "generating", "ready", "failed", "deleted"]),
    duration_seconds: z.number().int().nullable(),
    voice_id: z.string().nullable(),
    ambience_id: z.string().nullable(),
    retention_until: IsoDateTime.nullable(),
    created_at: IsoDateTime,
  }),
);
export const AudioSessionCreate = z.strictObject({
  id: Uuid.optional(),
  kind: z.enum(["reflection", "calm_session", "ambient"]),
  duration_seconds: z.number().int().min(30).max(1800),
  voice_id: z.string().max(64).optional(),
  ambience_id: z.string().max(64).optional(),
});
/** Short-lived signed playback URL; never persisted by clients beyond expiry. */
export const AudioPlayback = z.object({
  session: AudioSession,
  playback_url: z.url().nullable(),
  expires_at: IsoDateTime.nullable(),
  /** Offline licence (audit 4.4): present only for entitlements that allow downloads. */
  offline_licence: z.object({ token: z.string(), valid_until: IsoDateTime }).nullable(),
});
export const AudioVoice = z.object({ id: z.string(), label: z.string(), locale: LocaleTag, platforms: z.array(z.string()) });
export const LiveSessionToken = z.object({ token: z.string(), expires_at: IsoDateTime });
export const VoiceTranscript = z.object({
  id: Uuid,
  session_id: Uuid,
  segments: z.array(z.object({ role: z.enum(["user", "assistant"]), text: z.string(), at_ms: z.number().int() })),
  created_at: IsoDateTime,
});

/* --------------------------------------------------------------- library */

export const LibraryItem = Name(
  "LibraryItem",
  z.object({
    id: Uuid,
    kind: z.enum(["practice", "audio", "article"]),
    title: z.string(),
    summary: z.string(),
    duration_minutes: z.number().int().nullable(),
    recommended: z.boolean(),
  }),
);
export const LibraryProgress = Name(
  "LibraryProgress",
  z.object({
    item_id: Uuid,
    state: z.enum(["not_started", "in_progress", "completed"]),
    percent: z.number().int().min(0).max(100),
    updated_at: IsoDateTime,
    version: EntityVersion,
  }),
);
export const LibraryProgressUpdate = z.strictObject({
  state: z.enum(["in_progress", "completed"]),
  percent: z.number().int().min(0).max(100),
  version: EntityVersion.optional(),
});

/* ------------------------------------------- reminders, notifications */

export const Reminder = Name(
  "Reminder",
  z.object({
    id: Uuid,
    kind: z.enum(["check_in", "goal_step", "practice", "review"]),
    /** Local wall-clock time in the user's timezone, `HH:mm`; `rrule`-free v1 recurrence. */
    local_time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
    days_of_week: z.array(z.number().int().min(0).max(6)).max(7),
    timezone: TimezoneId,
    target_id: Uuid.nullable(),
    enabled: z.boolean(),
    version: EntityVersion,
  }),
);
export const ReminderCreate = z.strictObject({
  id: Uuid.optional(),
  kind: z.enum(["check_in", "goal_step", "practice", "review"]),
  local_time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  days_of_week: z.array(z.number().int().min(0).max(6)).max(7),
  timezone: TimezoneId,
  target_id: Uuid.nullish(),
});
export const NotificationPreferences = Name(
  "NotificationPreferences",
  z.object({
    push_enabled: z.boolean(),
    quiet_hours: z.object({ start: z.string().regex(/^\d\d:\d\d$/), end: z.string().regex(/^\d\d:\d\d$/) }).nullable(),
    daily_insight: z.boolean(),
    reminders: z.boolean(),
    version: EntityVersion,
  }),
);
export const NotificationPreferencesUpdate = z.strictObject({
  version: EntityVersion,
  push_enabled: z.boolean().optional(),
  quiet_hours: z.object({ start: z.string().regex(/^\d\d:\d\d$/), end: z.string().regex(/^\d\d:\d\d$/) }).nullable().optional(),
  daily_insight: z.boolean().optional(),
  reminders: z.boolean().optional(),
});

/* ------------------------------------------------------------ devices */

export const Device = Name(
  "Device",
  z.object({
    id: Uuid,
    platform: z.enum(["web", "android", "ios"]),
    push_token_ref: z.string().nullable(),
    last_seen_at: IsoDateTime,
    created_at: IsoDateTime,
  }),
);
export const DeviceRegister = z.strictObject({
  id: Uuid.optional(),
  platform: z.enum(["web", "android", "ios"]),
  push_token_ref: z.string().max(512).nullish(),
});

/* -------------------------------------------------------- relationships */

export const Relationship = Name(
  "Relationship",
  z.object({
    id: Uuid,
    label: z.string(),
    consent_state: z.enum(["private", "invited", "shared"]),
    created_at: IsoDateTime,
  }),
);
export const RelationshipCreate = z.strictObject({ id: Uuid.optional(), label: z.string().trim().min(1).max(80) });

/* ---------------------------------------------------------- entitlements */

export const Entitlements = Name(
  "Entitlements",
  z.object({
    tier: z.enum(["free", "plus", "pro"]),
    source: z.enum(["none", "stripe", "google_play"]),
    renews_at: IsoDateTime.nullable(),
    features: z.record(z.string(), z.boolean()),
    quotas: z.array(
      z.object({
        key: z.string(),
        period: z.enum(["day", "month"]),
        limit: z.number().int(),
        used: z.number().int(),
        resets_at: IsoDateTime,
      }),
    ),
    /** Privacy, export, deletion and basic safety are never gated (rule 18). */
    computed_at: IsoDateTime,
  }),
);
export const CheckoutSessionRequest = z.strictObject({ plan: z.enum(["plus", "pro"]), return_url: z.url() });
export const CheckoutSession = z.object({ url: z.url(), expires_at: IsoDateTime });
export const PlayPurchaseVerifyRequest = z.strictObject({ product_id: z.string().max(128), purchase_token: z.string().max(4096) });

/* --------------------------------------------- account export / deletion */

export const ExportJob = Name(
  "ExportJob",
  z.object({
    id: Uuid,
    status: z.enum(["queued", "building", "ready", "failed", "expired"]),
    format: z.literal("json"),
    download_url: z.url().nullable(),
    expires_at: IsoDateTime.nullable(),
    created_at: IsoDateTime,
  }),
);
export type ExportJob = z.infer<typeof ExportJob>;
/* ------------------------------------------------------------- contact us */
export const ContactTopic = z.enum(["help", "problem", "privacy", "account", "feedback", "other"]);
export type ContactTopic = z.infer<typeof ContactTopic>;
export const CONTACT_MESSAGE_MAX = 4000;
export const ContactMessageCreate = z.strictObject({
  topic: ContactTopic,
  message: z.string().trim().min(1).max(CONTACT_MESSAGE_MAX),
  /** Only if the person wants an answer. */
  reply_email: z.string().trim().email().max(254).nullable().optional(),
  app_version: z.string().trim().min(1).max(40),
});
export type ContactMessageCreate = z.infer<typeof ContactMessageCreate>;
export const ContactMessageReceipt = z.object({ id: Uuid, received_at: IsoDateTime });
export type ContactMessageReceipt = z.infer<typeof ContactMessageReceipt>;

/**
 * "Report this" on AI-written text (Google Play AI-generated content policy). The report names what was on screen by
 * type and id; the text itself is not copied. `hide` removes a reported Companion reply from the conversation.
 */
export const ReportContentType = z.enum(["daily_page", "chapter", "time_travel", "weekly_review", "person_dynamics", "nature_essay", "echo", "outlook", "companion_reply"]);
export type ReportContentType = z.infer<typeof ReportContentType>;
export const ReportReason = z.enum(["offensive_or_harmful", "wrong_or_misleading", "not_about_me", "other"]);
export type ReportReason = z.infer<typeof ReportReason>;
export const REPORT_NOTE_MAX = 1000;
export const ContentReportCreate = z.strictObject({
  content_type: ReportContentType,
  /** An id, a date or a chapter name, never words. */
  content_id: z.string().regex(/^[A-Za-z0-9_:.-]{1,128}$/),
  reason: ReportReason,
  note: z.string().trim().min(1).max(REPORT_NOTE_MAX).nullish(),
  hide: z.boolean().optional(),
});
export type ContentReportCreate = z.infer<typeof ContentReportCreate>;
export const ContentReportReceipt = z.object({ id: Uuid, received_at: IsoDateTime, hidden: z.boolean() });
export type ContentReportReceipt = z.infer<typeof ContentReportReceipt>;

export const DeletionRequestCreate = z.strictObject({ confirm: z.literal("DELETE_MY_ACCOUNT") });
export const DeletionStep = z.object({
  store: z.string(),
  status: z.enum(["completed", "pending", "not_applicable"]),
  completed_at: IsoDateTime.nullable(),
});
export const DeletionRequest = Name(
  "DeletionRequest",
  z.object({
    id: Uuid,
    status: z.enum(["completed", "in_progress"]),
    requested_at: IsoDateTime,
    completed_at: IsoDateTime.nullable(),
    steps: z.array(DeletionStep),
    /** Honest statement of backup purge lag, supplied by the server configuration. */
    backup_purge_note: z.string(),
  }),
);
export type DeletionRequest = z.infer<typeof DeletionRequest>;

/* ------------------------------------------- client config / crisis / admin */

export const ClientConfig = Name(
  "ClientConfig",
  z.object({
    api_version: z.string(),
    min_client_version: z.record(z.string(), z.string()),
    feature_flags: z.record(z.string(), z.boolean()),
    /**
     * The youngest age the server accepts at sign-up and on a birth date. Clients use it only to shape their inputs
     * (the birth-year list); the server's check stays the rule. Optional so a client works with an older server.
     */
    min_age: z.number().int().positive().optional(),
    /** The published Terms of use and Privacy notice. Absent until both are set on the server: clients show no links then. */
    legal_urls: z.object({
      terms: z.string().url(), privacy: z.string().url(),
      /** The other public pages (A66). */
      data: z.string().url().optional(), ai: z.string().url().optional(), account_deletion: z.string().url().optional(),
    }).optional(),
  }),
);
/** Lenient on purpose: an unknown or unreviewed code is answered with the generic fallback, not an error. */
export const CrisisResourceQuery = z.object({ country: z.string().trim().length(2) });
export const CrisisContactMethod = z.enum(["phone", "text", "url"]);
export const CrisisResourceType = z.enum(["emergency", "crisis_line", "text_line", "web"]);
export const CrisisResourceEntry = z.object({
  name: z.string(),
  type: CrisisResourceType,
  contact_method: CrisisContactMethod,
  /** Exactly as verified, for example `13 11 14` or `text 1737`. */
  contact: z.string(),
  /** Opening hours as stated by the source; null when the source page did not state them. */
  hours: z.string().nullable(),
  languages: z.array(z.string()),
  source_url: z.string().url(),
  verified_on: IsoDate,
  verified_by: z.string(),
  /** `pending_review` until the DEC-023 safety owner signs the entry off. */
  review_status: z.enum(["pending_review", "reviewed"]),
});
/**
 * Never invented: entries come from the curated dataset only. `fallback` is present exactly when there are no entries
 * for the country, and always carries the local-emergency-number wording plus the Find A Helpline link.
 */
export const CrisisResources = Name(
  "CrisisResources",
  z.object({
    country: z.string(),
    status: z.enum(["curated_list", "generic_fallback"]),
    resources: z.array(CrisisResourceEntry),
    fallback: z.object({ text: z.string(), helpline_url: z.string().url() }).nullable(),
  }),
);
export type CrisisResources = z.infer<typeof CrisisResources>;
export const AdminUsage = z.object({
  period_start: IsoDateTime,
  period_end: IsoDateTime,
  totals: z.record(z.string(), z.number()),
});

/* --------------------------------------------------------- timing profile */

export const TimePrecision = z.enum(["exact", "approximate", "unknown"]);
/** Which of the two times is meant when the clocks went back and `birth_time` happened twice. */
export const TimeFold = z.enum(["earlier", "later"]);
export const BirthPlace = z.strictObject({
  text: z.string().trim().min(1).max(200),
  /** Only stored if the client already resolved them; the API never guesses a location. */
  latitude: z.number().min(-90).max(90).nullish(),
  longitude: z.number().min(-180).max(180).nullish(),
  timezone: TimezoneId.nullish(),
});
export const TimingProfileInput = Name(
  "TimingProfileInput",
  z
    .strictObject({
      /** null when creating; the current version when correcting. */
      base_version: EntityVersion.nullable(),
      /** REQUIRED (DEC-065). The API also enforces the minimum age (PROPOSED 18, DEC-065c) with `age_requirement_not_met`. */
      birth_date: IsoDate,
      /** OPTIONAL. `HH:mm` local wall-clock time; omit or null when unknown. Improves accuracy only. */
      birth_time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).nullish().default(null),
      /** Optional. Defaults to `unknown` without a time and `exact` with one. With no time it must be `unknown`. */
      time_precision: TimePrecision.optional(),
      /**
       * OPTIONAL. Needed only when `birth_time` happened twice that night in the birth place's zone; without it such a
       * time is refused (`validation_failed`, issue `birth_time` / `birth_time_repeated`). A time that never happened
       * is refused with `birth_time_skipped`. Ignored for any other time.
       */
      time_fold: TimeFold.optional(),
      /** OPTIONAL and only meaningful with a birth time (it is used only to resolve the time zone). */
      birth_place: BirthPlace.nullish().default(null),
      /**
       * The version of the truthful disclosure the user saw. Must equal `PERSONAL_TIMING_DISCLOSURE_VERSION` and the
       * version of the user's current `personal_timing` consent (granted via `grantConsent` with that same `version`);
       * grants made under a legacy draft version are still honoured (see `LEGACY_PERSONAL_TIMING_DISCLOSURE_VERSIONS`).
       * Otherwise `consent_required`.
       */
      disclosure_version: z.string().min(1).max(32),
    })
    .superRefine((v, ctx) => {
      const hasTime = v.birth_time !== null;
      if (!hasTime && v.time_precision !== undefined && v.time_precision !== "unknown") {
        ctx.addIssue({ code: "custom", path: ["time_precision"], message: "time_precision must be 'unknown' when there is no birth_time" });
      }
      if (hasTime && v.time_precision === "unknown") {
        ctx.addIssue({ code: "custom", path: ["birth_time"], message: "birth_time must be omitted when time_precision is 'unknown'" });
      }
      if (!hasTime && v.birth_place !== null) {
        ctx.addIssue({ code: "custom", path: ["birth_place"], message: "birth_place is only accepted together with birth_time" });
      }
      if (!hasTime && v.time_fold !== undefined) {
        ctx.addIssue({ code: "custom", path: ["time_fold"], message: "time_fold is only accepted together with birth_time" });
      }
    }),
);
export type TimingProfileInput = z.infer<typeof TimingProfileInput>;
/** Plain fields only: never positions, signs, charts or tradition names. */
export const TimingProfile = Name(
  "TimingProfile",
  z.object({
    birth_date: IsoDate,
    birth_time: z.string().nullable(),
    time_precision: TimePrecision,
    /** Present only when the birth time happened twice and the user said which. */
    time_fold: TimeFold.optional(),
    /** null when the user gave no place (it is optional). */
    birth_place: z
      .object({
        text: z.string(),
        latitude: z.number().nullable(),
        longitude: z.number().nullable(),
        timezone: z.string().nullable(),
      })
      .nullable(),
    /** Whether personalised timing is currently being prepared or available. */
    readiness: z.enum(["preparing", "ready", "unavailable"]),
    /**
     * Why personalised timing is `unavailable`, in plain terms (null otherwise). The user can act on the
     * `birth_*` reasons by correcting their details; `not_enabled` means the layer is not switched on for this account.
     */
    readiness_reason: z
      .enum(["not_enabled", "birth_timezone_required", "birth_location_required", "birth_time_not_usable", "date_out_of_range", "calculation_failed"])
      .nullable(),
    version: EntityVersion,
    updated_at: IsoDateTime,
  }),
);
export type TimingProfile = z.infer<typeof TimingProfile>;

/* ------------------------------------------------------------------- sync */

export const SyncEntity = z.enum(["profile", "goal", "goal_step", "memory_item"]);
export type SyncEntity = z.infer<typeof SyncEntity>;

export const SyncChange = Name(
  "SyncChange",
  z.discriminatedUnion("op", [
    z.object({
      op: z.literal("upsert"),
      entity: SyncEntity,
      id: Uuid,
      version: EntityVersion,
      changed_at: IsoDateTime,
      data: z.union([UserProfile, Goal, GoalStep, MemoryItem]),
    }),
    z.object({
      op: z.literal("delete"),
      entity: SyncEntity,
      id: Uuid,
      version: EntityVersion,
      changed_at: IsoDateTime,
    }),
  ]),
);
export type SyncChange = z.infer<typeof SyncChange>;
export const SyncChangesQuery = z.object({
  /** Opaque cursor from the previous response; omit for a full initial sync. */
  cursor: z.string().min(1).max(128).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(200),
});
export const SyncChangesResponse = Name(
  "SyncChangesResponse",
  z.object({
    changes: z.array(SyncChange),
    /** Persist after applying `changes`; resend it to resume. */
    next_cursor: z.string(),
    has_more: z.boolean(),
  }),
);

const MutationBase = { mutation_id: Uuid };
export const SyncMutation = Name(
  "SyncMutation",
  z.discriminatedUnion("kind", [
    z.strictObject({ ...MutationBase, kind: z.literal("profile.update"), fields: UserProfileUpdate }),
    z.strictObject({ ...MutationBase, kind: z.literal("goal.create"), data: GoalCreate.extend({ id: Uuid }) }),
    z.strictObject({ ...MutationBase, kind: z.literal("goal.update"), id: Uuid, fields: GoalUpdate }),
    z.strictObject({ ...MutationBase, kind: z.literal("goal.delete"), id: Uuid }),
    z.strictObject({ ...MutationBase, kind: z.literal("goal_step.create"), goal_id: Uuid, data: GoalStepCreate.extend({ id: Uuid }) }),
    z.strictObject({ ...MutationBase, kind: z.literal("goal_step.update"), id: Uuid, fields: GoalStepUpdate }),
    z.strictObject({ ...MutationBase, kind: z.literal("goal_step.delete"), id: Uuid }),
    z.strictObject({ ...MutationBase, kind: z.literal("memory_item.upsert"), id: Uuid, base_version: EntityVersion.nullable(), data: MemoryItemData }),
    z.strictObject({ ...MutationBase, kind: z.literal("memory_item.delete"), id: Uuid }),
  ]),
);
export type SyncMutation = z.infer<typeof SyncMutation>;
export const SyncMutationsRequest = Name(
  "SyncMutationsRequest",
  z.strictObject({ mutations: z.array(SyncMutation).min(1).max(100) }),
);
export type SyncMutationsRequest = z.infer<typeof SyncMutationsRequest>;

export const SyncMutationResult = Name(
  "SyncMutationResult",
  z.object({
    mutation_id: Uuid,
    /**
     * applied: change persisted. noop: idempotent repeat of an already-applied delete.
     * conflict: stale `version`; `server` holds the authoritative copy and nothing was changed.
     * superseded: a newer delete wins over this stale upsert (memory items).
     * rejected: invalid or not permitted; see `error`.
     */
    status: z.enum(["applied", "noop", "conflict", "superseded", "rejected"]),
    entity: SyncEntity,
    id: Uuid,
    version: EntityVersion.nullable(),
    server: z.union([UserProfile, Goal, GoalStep, MemoryItem]).nullable(),
    error: z.object({ code: z.string(), message: z.string() }).nullable(),
  }),
);
export type SyncMutationResult = z.infer<typeof SyncMutationResult>;
export const SyncMutationsResponse = Name("SyncMutationsResponse", z.object({ results: z.array(SyncMutationResult) }));
export type SyncMutationsResponse = z.infer<typeof SyncMutationsResponse>;

/* -------------------------------------------------- personal layers (A47) */

/**
 * Nature and outlook (A47). Both need personal_timing consent and a ready calculation; without them the state says why.
 * Titles and bodies are model-written from editorial seeds when the output passes validation; `copy: "catalogue"` means
 * the seeds were shown instead (no model, or the output was refused). Never astrology terms, clinical labels or outcomes.
 */
export const PersonalReason = z.enum([
  "not_enabled", "no_birth_profile", "preparing", "birth_timezone_required", "birth_location_required", "birth_time_not_usable", "date_out_of_range", "calculation_failed",
]);
export type PersonalReason = z.infer<typeof PersonalReason>;
export const PersonalCopySource = z.enum(["generated", "catalogue"]);
export const NatureFeedback = z.enum(["fits", "not_me"]);
export type NatureFeedback = z.infer<typeof NatureFeedback>;
/** Opaque theme id (`nt_` + 10 hex). Engine factor ids never leave the API. */
export const NatureThemeParam = z.object({ id: z.string().regex(/^nt_[0-9a-f]{10}$/) });
export const NatureTheme = Name(
  "NatureTheme",
  z.object({
    id: z.string(),
    title: z.string(),
    body: z.string(),
    life_areas: z.array(z.enum(["career", "relationships", "wellbeing", "growth", "creativity", "finance_reflection"])),
    /** The user's own answer for this theme; null until they answer. */
    feedback: NatureFeedback.nullable(),
  }),
);
export type NatureTheme = z.infer<typeof NatureTheme>;
export const NatureResponse = Name(
  "NatureResponse",
  z.discriminatedUnion("state", [
    z.object({ state: z.literal("consent_required") }),
    z.object({ state: z.literal("timing_unavailable"), reason: PersonalReason }),
    z.object({ state: z.literal("ready"), copy: PersonalCopySource, themes: z.array(NatureTheme) }),
  ]),
);
export type NatureResponse = z.infer<typeof NatureResponse>;
export const NatureFeedbackRequest = Name("NatureFeedbackRequest", z.strictObject({ feedback: NatureFeedback }));
export type NatureFeedbackRequest = z.infer<typeof NatureFeedbackRequest>;
export const NatureFeedbackResult = Name("NatureFeedbackResult", z.object({ id: z.string(), feedback: NatureFeedback }));
export type NatureFeedbackResult = z.infer<typeof NatureFeedbackResult>;
export const NatureEssay = Name(
  "NatureEssay",
  z.object({
    overview: z.string(),
    work: z.string(),
    relationships: z.string(),
    lowEnergy: z.string(),
    leanInto: z.string(),
    watchFor: z.string(),
    questions: z.array(z.string()).length(2),
  }),
);
export type NatureEssay = z.infer<typeof NatureEssay>;
export const NatureDetailResponse = Name(
  "NatureDetailResponse",
  z.object({
    id: z.string(),
    title: z.string(),
    copy: PersonalCopySource,
    essay: NatureEssay,
  }),
);
export type NatureDetailResponse = z.infer<typeof NatureDetailResponse>;

/**
 * "Your nature, in depth": long chapters about the member, written from their own nature traits and Fits or Not me answers.
 * Same gating and copy rules as the nature page. `copy: "catalogue"` means the authored chapter was shown.
 */
export const ChapterId = z.enum(["heart", "thinking", "feelings", "love", "friendship", "family", "work", "communication", "conflict", "pressure", "growth", "play"]);
export type ChapterId = z.infer<typeof ChapterId>;
export const ChapterParam = z.object({ id: ChapterId });
export const ChapterSummary = Name(
  "ChapterSummary",
  z.object({
    id: ChapterId,
    title: z.string(),
    line: z.string(),
    reading_minutes: z.number().int().min(1),
    /** ready: stored and current. not_written: written when first opened. updating: the member's answers changed since. */
    status: z.enum(["ready", "not_written", "updating"]),
    feedback: NatureFeedback.nullable(),
  }),
);
export type ChapterSummary = z.infer<typeof ChapterSummary>;
export const ChapterList = Name(
  "ChapterList",
  z.discriminatedUnion("state", [
    z.object({ state: z.literal("consent_required") }),
    z.object({ state: z.literal("timing_unavailable"), reason: PersonalReason }),
    z.object({ state: z.literal("ready"), chapters: z.array(ChapterSummary) }),
  ]),
);
export type ChapterList = z.infer<typeof ChapterList>;
export const Chapter = Name(
  "Chapter",
  z.object({
    id: ChapterId,
    title: z.string(),
    copy: PersonalCopySource,
    reading_minutes: z.number().int().min(1),
    word_count: z.number().int().min(0),
    highlight: z.string(),
    sections: z.array(z.object({ heading: z.string(), paragraphs: z.array(z.string()).min(1) })).min(1),
    question: z.string(),
    feedback: NatureFeedback.nullable(),
  }),
);
export type Chapter = z.infer<typeof Chapter>;
export const ChapterFeedbackResult = Name("ChapterFeedbackResult", z.object({ id: ChapterId, feedback: NatureFeedback }));
export type ChapterFeedbackResult = z.infer<typeof ChapterFeedbackResult>;

export const OutlookQuery = z.object({ months: z.coerce.number().int().min(1).max(12).default(6) });
export type OutlookQuery = z.infer<typeof OutlookQuery>;
/**
 * Another longer cycle in play during a season (KI-068), with its own dates. Plain language only (rule 16). Optional on
 * the wire so older servers stay valid; at most five (three before ruleset 0.5.0), the most significant first.
 */
export const OutlookAlso = Name("OutlookAlso", z.object({ label: TimingPeriodLabel, title: z.string(), start: IsoDate, end: IsoDate }));
export type OutlookAlso = z.infer<typeof OutlookAlso>;
export const OutlookSeason = Name(
  "OutlookSeason",
  z.object({
    label: TimingPeriodLabel,
    start: IsoDate,
    end: IsoDate,
    days: z.number().int().min(1),
    kind: z.enum(["contact", "quiet"]),
    title: z.string(),
    body: z.string(),
    also: z.array(OutlookAlso).max(5).optional(),
    /** First day of the longer cycle behind this stretch, when it began well before the stretch (debate, A61). Optional on the wire. */
    since: IsoDate.optional(),
    /** Days that cycle was or will be at its strongest, in order. Shown as "felt most around", never as a forecast (rule 16). */
    strongest: z.array(IsoDate).max(24).optional(),
  }),
);
export type OutlookSeason = z.infer<typeof OutlookSeason>;
export const OutlookCurrent = Name(
  "OutlookCurrent",
  z.object({
    label: TimingPeriodLabel,
    start: IsoDate,
    end: IsoDate,
    days_left: z.number().int().min(0),
    title: z.string(),
    body: z.string(),
    also: z.array(OutlookAlso).max(5).optional(),
    /** First day of the longer cycle behind this stretch, when it began well before the stretch (debate, A61). Optional on the wire. */
    since: IsoDate.optional(),
    /** Days that cycle was or will be at its strongest, in order. Shown as "felt most around", never as a forecast (rule 16). */
    strongest: z.array(IsoDate).max(24).optional(),
  }),
);
export const OutlookDay = Name(
  "OutlookDay",
  z.object({
    date: IsoDate,
    flavour: z.string(),
    /** One short sentence for this day, different from the other six (A65). Optional on the wire. */
    note: z.string().optional(),
  }),
);
export const OutlookResponse = Name(
  "OutlookResponse",
  z.discriminatedUnion("state", [
    z.object({ state: z.literal("consent_required") }),
    z.object({ state: z.literal("timing_unavailable"), reason: PersonalReason }),
    z.object({
      state: z.literal("ready"),
      copy: PersonalCopySource,
      current: OutlookCurrent,
      seasons: z.array(OutlookSeason),
      /** Seven days from today (user-local). `flavour` is plain text about the day's own stretch. */
      week: z.array(OutlookDay).length(7),
    }),
  ]),
);
export type OutlookResponse = z.infer<typeof OutlookResponse>;

/* ------------------------------------------------------------------ people */

/** Most people one user can add (STEP 3b). */
export const PEOPLE_LIMIT = 20;
export const PersonRelationship = z.enum(["partner", "friend", "family", "colleague", "other"]);
export type PersonRelationship = z.infer<typeof PersonRelationship>;
const TimeOfDay = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
/** A resolved place: the client sends coordinates and the zone from its place search. The API never geocodes. */
export const PersonPlace = z.strictObject({
  text: z.string().trim().min(1).max(200),
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  timezone: TimezoneId,
});
export type PersonPlace = z.infer<typeof PersonPlace>;

/**
 * A person the user adds. Birth date is required. Birth time and place go together: a time needs a place to resolve
 * houses, and a place is only kept with a time (the same rule as the user's own birth inputs).
 */
export const PersonInput = z
  .strictObject({
    display_name: z.string().trim().min(1).max(60),
    relationship: PersonRelationship,
    birth_date: IsoDate,
    birth_time: TimeOfDay.nullable(),
    /** As on the timing profile: needed only when `birth_time` happened twice that night. */
    time_fold: TimeFold.optional(),
    birth_place: PersonPlace.nullable(),
  })
  .superRefine((v, ctx) => {
    if (v.birth_time === null && v.time_fold !== undefined) {
      ctx.addIssue({ code: "custom", path: ["time_fold"], message: "time_fold is only accepted together with birth_time" });
    }
    if (v.birth_time !== null && v.birth_place === null) {
      ctx.addIssue({ code: "custom", path: ["birth_place"], message: "birth_place is required with birth_time" });
    }
    if (v.birth_time === null && v.birth_place !== null) {
      ctx.addIssue({ code: "custom", path: ["birth_place"], message: "birth_place is only accepted together with birth_time" });
    }
  });
export type PersonInput = z.infer<typeof PersonInput>;
export const PersonCreate = Name("PersonCreate", PersonInput);
export type PersonCreate = z.infer<typeof PersonCreate>;

/** Partial update. The server merges it with the stored person and validates the result with PersonInput. */
export const PersonUpdate = Name(
  "PersonUpdate",
  z
    .strictObject({
      base_version: EntityVersion,
      display_name: z.string().trim().min(1).max(60).optional(),
      relationship: PersonRelationship.optional(),
      birth_date: IsoDate.optional(),
      birth_time: TimeOfDay.nullable().optional(),
      time_fold: TimeFold.optional(),
      birth_place: PersonPlace.nullable().optional(),
    })
    .refine((v) => Object.keys(v).some((k) => k !== "base_version"), { message: "Nothing to update" }),
);
export type PersonUpdate = z.infer<typeof PersonUpdate>;

export const Person = Name(
  "Person",
  z.object({
    id: Uuid,
    display_name: z.string(),
    relationship: PersonRelationship,
    birth_date: IsoDate,
    birth_time: TimeOfDay.nullable(),
    time_fold: TimeFold.optional(),
    birth_place: PersonPlace.nullable(),
    version: EntityVersion,
    updated_at: IsoDateTime,
  }),
);
export type Person = z.infer<typeof Person>;
export const PersonList = Name("PersonList", z.object({ items: z.array(Person).max(PEOPLE_LIMIT) }));
export type PersonList = z.infer<typeof PersonList>;

export const PersonDynamicKind = z.enum(["ease", "friction", "growth"]);
export const PersonDynamic = Name(
  "PersonDynamic",
  z.object({
    /** Opaque id (`dy_` + 10 hex). Engine factor ids never leave the API. */
    id: z.string().regex(/^dy_[0-9a-f]{10}$/),
    title: z.string(),
    body: z.string(),
    kind: PersonDynamicKind,
  }),
);
export type PersonDynamic = z.infer<typeof PersonDynamic>;
/**
 * How two people tend to work together. `copy` says whether the text was written by the model (generated, validated)
 * or is the editorial catalogue. The starters are two open questions the user can take into Companion.
 */
export const PersonDynamicsResponse = Name(
  "PersonDynamicsResponse",
  z.discriminatedUnion("state", [
    z.object({ state: z.literal("consent_required") }),
    z.object({ state: z.literal("timing_unavailable"), reason: PersonalReason }),
    z.object({
      state: z.literal("ready"),
      copy: PersonalCopySource,
      summary: z.string().min(1),
      dynamics: z.array(PersonDynamic).min(1).max(5),
      conversation_starters: z.array(z.string().min(1)).length(2),
    }),
  ]),
);
export type PersonDynamicsResponse = z.infer<typeof PersonDynamicsResponse>;

/* ------------------------------------------------------------- time machine */

/** Days answered on the Time machine screen; `matched` counts "yes", `partly` is counted on its own. */
export const TimeMachineTally = Name("TimeMachineTally", z.object({ checked: z.number().int().min(0), matched: z.number().int().min(0), partly: z.number().int().min(0) }));
export type TimeMachineTally = z.infer<typeof TimeMachineTally>;
export const TimeMachineAnswer = Name("TimeMachineAnswer", z.object({ verdict: InsightFitVerdict, note: z.string().max(280).nullable(), updated_at: IsoDateTime }));
export type TimeMachineAnswer = z.infer<typeof TimeMachineAnswer>;
export const TimeMachineReading = Name(
  "TimeMachineReading",
  z.object({
    /** `shown_then`: the page PeerMindful showed on that day. `written_now`: written on `written_on` for that date, never shown at the time. */
    source: z.enum(["shown_then", "written_now"]),
    written_on: IsoDate,
    copy: PersonalCopySource,
    headline: z.string(),
    paragraphs: z.array(z.string()).min(1),
    try: z.array(z.string()),
    skip: z.array(z.string()),
  }),
);
export type TimeMachineReading = z.infer<typeof TimeMachineReading>;
export const TimeMachineStretch = Name(
  "TimeMachineStretch",
  z.object({
    label: TimingPeriodLabel,
    title: z.string(),
    start: IsoDate,
    end: IsoDate,
    /** Other longer themes running on that date. */
    also: z.array(OutlookAlso).max(5),
    /** Days inside the stretch when it may be felt most, in order. */
    peaks: z.array(IsoDate).max(24),
  }),
);
export type TimeMachineStretch = z.infer<typeof TimeMachineStretch>;
export const TimeMachineDay = Name(
  "TimeMachineDay",
  z.object({
    date: IsoDate,
    /** The user-local today, and the first and last date that can be opened. */
    today: IsoDate,
    earliest: IsoDate,
    latest: IsoDate,
    state: z.enum(["ready", "consent_required", "timing_unavailable", "withheld"]),
    /** Only with `timing_unavailable`. */
    reason: PersonalReason.nullable(),
    reading: TimeMachineReading.nullable(),
    day_type: TimingPeriodLabel.nullable(),
    stretch: TimeMachineStretch.nullable(),
    /** The "did this fit" answer given to the stored page on the day, if any. */
    fit: InsightFit.nullable(),
    /** The answer given on the Time machine screen (past dates only). */
    answer: TimeMachineAnswer.nullable(),
    tally: TimeMachineTally,
  }),
);
export type TimeMachineDay = z.infer<typeof TimeMachineDay>;
export const TimeMachineDateParam = z.object({ date: z.union([z.literal("today"), IsoDate]) });
export const TimeMachinePastParam = z.object({ date: IsoDate });
export const TimeMachineAnswerRequest = z.strictObject({ verdict: InsightFitVerdict, note: z.string().max(280).optional() });
export type TimeMachineAnswerRequest = z.infer<typeof TimeMachineAnswerRequest>;
export const TimeMachineAnswerResult = Name("TimeMachineAnswerResult", z.object({ date: IsoDate, answer: TimeMachineAnswer, tally: TimeMachineTally }));
export type TimeMachineAnswerResult = z.infer<typeof TimeMachineAnswerResult>;

/* --------------------------------------------------------------- server push */

export const PushTokenType = z.enum(["expo", "fcm"]);
export type PushTokenType = z.infer<typeof PushTokenType>;
const LocalTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const pushSettings = {
  token_type: PushTokenType,
  platform: z.enum(["android", "ios"]),
  app_version: z.string().regex(/^\d+\.\d+\.\d+$/),
  timezone: TimezoneId,
  morning_enabled: z.boolean(),
  morning_time: LocalTime,
  evening_enabled: z.boolean(),
  evening_time: LocalTime,
};
export const PushRegistrationRequest = Name(
  "PushRegistrationRequest",
  z
    .strictObject({ token: z.string().min(20).max(4096).regex(/^[\x21-\x7e]+$/), ...pushSettings, show_line_on_lock_screen: z.boolean().optional() })
    .refine((v) => v.token_type !== "expo" || /^Expo(nent)?PushToken\[[^\]]+\]$/.test(v.token), { path: ["token"], message: "not an Expo push token" }),
);
export type PushRegistrationRequest = z.infer<typeof PushRegistrationRequest>;
export const PushRegistration = Name(
  "PushRegistration",
  z.object({ id: Uuid, ...pushSettings, show_line_on_lock_screen: z.boolean(), delivery_active: z.boolean(), updated_at: IsoDateTime }),
);
export type PushRegistration = z.infer<typeof PushRegistration>;
