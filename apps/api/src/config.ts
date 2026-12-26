import { BACKUP_PURGE_STATEMENT } from "@peermindful/contracts";
import { isAbsolute } from "node:path";
import { z } from "zod";

const bool = z.enum(["true", "false"]).transform((v) => v === "true");
const empty = (v: unknown) => (v === "" ? undefined : v);

/** An absolute path outside the temporary folders: URLs such as memory:// and /tmp lose data. */
const isPersistentDir = (dir: string): boolean => isAbsolute(dir) && !/^\/(tmp|var\/tmp|run|dev\/shm)(\/|$)/.test(dir);

const EnvSchema = z
  .object({
    NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
    HOST: z.string().default("127.0.0.1"),
    PORT: z.coerce.number().int().min(0).max(65535).default(8080),
    LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
    DATABASE_DIR: z.preprocess(empty, z.string().optional()),
    AUTH_MODE: z.enum(["jwks", "firebase", "dev"]).default("jwks"),
    /** Firebase project ID for AUTH_MODE=firebase (issuer and audience are derived from it). */
    AUTH_FIREBASE_PROJECT_ID: z.preprocess(empty, z.string().regex(/^[a-z0-9-]{4,64}$/).optional()),
    AUTH_DEV_ENABLED: bool.default(false),
    /** Local end-to-end sign-in against the Firebase Auth emulator: needs AUTH_MODE=firebase and a demo- project id. Never in production. */
    AUTH_FIREBASE_EMULATOR: bool.default(false),
    AUTH_JWKS_URL: z.preprocess(empty, z.url().optional()),
    AUTH_ISSUER: z.preprocess(empty, z.string().optional()),
    AUTH_AUDIENCE: z.preprocess(empty, z.string().optional()),
    /** `aws_kms`: envelope encryption under a KMS key using the instance role. `dev`: a local key, never in production. */
    KEY_PROVIDER: z.enum(["dev", "aws_kms", "none"]).default("none"),
    /** Key ARN of the customer managed KMS key (KEY_PROVIDER=aws_kms). The region is read from the ARN. */
    AWS_KMS_KEY_ID: z.preprocess(empty, z.string().regex(/^arn:aws:kms:[a-z0-9-]+:\d{12}:key\/[A-Za-z0-9-]+$/, "must be a KMS key ARN").optional()),
    /**
     * Allows NODE_ENV=production on the embedded PGlite database in a persistent DATABASE_DIR: one instance, daily
     * backups. For the first small group of members only; managed Postgres comes before public launch (KI-137).
     */
    PGLITE_PRODUCTION_ACKNOWLEDGED: bool.default(false),
    DEV_KEK_BASE64: z.preprocess(empty, z.string().optional()),
    MIN_CLIENT_VERSIONS: z.string().default('{"web":"0.0.0","android":"0.0.0"}'),
    /** Published Terms of use and Privacy notice (https), sent to clients in /v1/config/client. Set both or neither. */
    LEGAL_TERMS_URL: z.preprocess(empty, z.url().optional()),
    LEGAL_PRIVACY_URL: z.preprocess(empty, z.url().optional()),
    /**
     * The https origin the public pages are reached at, for example https://api.example.com. When set, clients are given the
     * addresses of /legal/* and /account/delete. LEGAL_TERMS_URL and LEGAL_PRIVACY_URL override those two.
     */
    PUBLIC_BASE_URL: z.preprocess(empty, z.url().optional()),
    /**
     * Folder holding the web app's static export (index.html and assets). When set, the API serves it at / with a fallback
     * to index.html for client routes. Unset: nothing is served there.
     */
    WEB_APP_DIR: z.preprocess(empty, z.string().optional()),
    /** Firebase web app values for sign-in at /admin (public by design, config/firebase/web.json). */
    FIREBASE_WEB_API_KEY: z.preprocess(empty, z.string().regex(/^[A-Za-z0-9_-]{20,80}$/).optional()),
    /** Default: <AUTH_FIREBASE_PROJECT_ID>.firebaseapp.com. Allowed to be framed by the web app and /admin (CSP). */
    FIREBASE_WEB_AUTH_DOMAIN: z.preprocess(empty, z.string().regex(/^[a-z0-9.-]{4,128}$/).optional()),
    RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(1).default(120),
    TRUST_PROXY: bool.default(false),
    CORS_ORIGINS: z.string().default(""),
    LOG_PSEUDONYM_SALT: z.preprocess(empty, z.string().min(8).optional()),
    /** Profile used for an internal account that has not chosen one in the Engine Lab. */
    ENGINE_DEFAULT_PROFILE: z.enum(["western_tropical_v0", "vedic_sidereal_v0", "hybrid_western_vedic_v0"]).default("western_tropical_v0"),
    /**
     * Profile computed for consumer accounts. `none` until the founder decides the production tradition (DEC-044) and
     * the licence route is cleared (DEC-041): consumer accounts then get no timing contexts at all.
     */
    CONSUMER_TIMING_PROFILE: z.enum(["none", "western_tropical_v0", "vedic_sidereal_v0", "hybrid_western_vedic_v0"]).default("none"),
    /**
     * Development only: gives every account this timing profile regardless of CONSUMER_TIMING_PROFILE, so a local test user
     * gets timing contexts before DEC-044 / DEC-041. Rejected when NODE_ENV=production.
     */
    DEV_CONSUMER_TIMING_PROFILE: z.enum(["none", "western_tropical_v0", "vedic_sidereal_v0", "hybrid_western_vedic_v0"]).default("none"),
    /**
     * Model provider. `none`: the agent answers 503 and Today has no card. `openai_compatible`: any OpenAI-style
     * /chat/completions router (local testing only until DEC-006). `dev_fake`: deterministic sample text, development only.
     */
    MODEL_PROVIDER: z.enum(["none", "openai_compatible", "dev_fake"]).default("none"),
    MODEL_BASE_URL: z.preprocess(empty, z.url().optional()),
    MODEL_API_KEY: z.preprocess(empty, z.string().min(8).optional()),
    /** Comma-separated model ids, tried in order. */
    MODEL_CHAIN: z.preprocess(empty, z.string().optional()),
    /** Optional per-feature chains, same format as MODEL_CHAIN. */
    MODEL_CHAIN_DAILY_INSIGHT: z.preprocess(empty, z.string().optional()),
    MODEL_CHAIN_CONVERSATION: z.preprocess(empty, z.string().optional()),
    MODEL_CHAIN_AUDIO_SCRIPT: z.preprocess(empty, z.string().optional()),
    MODEL_CHAIN_INTENT: z.preprocess(empty, z.string().optional()),
    MODEL_CHAIN_PATTERN_INFERENCE: z.preprocess(empty, z.string().optional()),
    /** Fallback names for the same settings (the founder's existing variables). */
    OPENAI_BASE_URL: z.preprocess(empty, z.url().optional()),
    OPENAI_API_KEY: z.preprocess(empty, z.string().min(8).optional()),
    LITELLM_BASE_URL: z.preprocess(empty, z.url().optional()),
    LITELLM_API_KEY: z.preprocess(empty, z.string().min(8).optional()),
    /** In-process calculation worker. Default: on in development, off in test and production (explicit opt-in). */
    CALC_WORKER_ENABLED: bool.optional(),
    CALC_WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(16).default(2),
    CALC_WORKER_POLL_MS: z.coerce.number().int().min(100).default(2000),
    CALC_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(10).default(4),
    CALC_RETRY_BASE_MS: z.coerce.number().int().min(0).default(5000),
    CALC_LEASE_MS: z.coerce.number().int().min(1000).default(300000),
    CALC_HORIZON_DAYS: z.coerce.number().int().min(1).max(31).default(7),
    CALC_REFRESH_INTERVAL_MS: z.coerce.number().int().min(1000).default(900000),
    /**
     * Writes today's card for recently active users before they first open the app (KI-061). Off by default: it spends
     * model tokens on days a user may not open. Needs a model provider.
     */
    TODAY_PREGEN_ENABLED: bool.default(false),
    /** Earliest hour, in each user's timezone, at which their card may be written. */
    TODAY_PREGEN_LOCAL_HOUR: z.coerce.number().int().min(0).max(19).default(4),
    TODAY_PREGEN_INTERVAL_MS: z.coerce.number().int().min(1000).default(900000),
    TODAY_PREGEN_MAX_PER_RUN: z.coerce.number().int().min(1).max(1000).default(50),
    /** Model calls at once for this job, separate from INSIGHT_MAX_IN_FLIGHT so it never takes users' slots. */
    TODAY_PREGEN_CONCURRENCY: z.coerce.number().int().min(1).max(16).default(2),
    /**
     * Writes the weekly review when a member's week closes (Sunday 17:00 their time). Off by default: it spends model
     * tokens on reviews a member may not open. Needs a model provider. Uses the Today job's run size.
     */
    WEEKLY_PREGEN_ENABLED: bool.default(false),
    WEEKLY_PREGEN_INTERVAL_MS: z.coerce.number().int().min(1000).default(900000),
    /**
     * Once a day the API logs how many "Report this" reports arrived the day before (default: on except in test).
     * REPORTS_ALERT_WEBHOOK_URL (https, off when empty) also receives the date and the count, nothing else. The address
     * may hold a secret.
     */
    REPORTS_ALERT_ENABLED: bool.optional(),
    REPORTS_ALERT_WEBHOOK_URL: z.preprocess(empty, z.url().optional()),
    REPORTS_ALERT_INTERVAL_MS: z.coerce.number().int().min(1000).default(3600000),
    /** Server push (docs/setup/PUSH_NOTIFICATIONS.md). Off by default. */
    PUSH_ENABLED: bool.default(false),
    /** `log` sends nothing and is the default; `live` uses the Expo push API and, with a service account, FCM HTTP v1. */
    PUSH_TRANSPORT: z.enum(["log", "live"]).default("log"),
    /** Optional secret, needed only if enhanced push security is on for the Expo project. */
    PUSH_EXPO_ACCESS_TOKEN: z.preprocess(empty, z.string().min(8).optional()),
    /** Path to the Firebase service account key file (a secret; never in the repository). */
    PUSH_FCM_SERVICE_ACCOUNT_FILE: z.preprocess(empty, z.string().optional()),
    /** No push from this local time (inclusive) until PUSH_QUIET_END (exclusive), in each member's timezone. */
    PUSH_QUIET_START: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).default("22:00"),
    PUSH_QUIET_END: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).default("07:00"),
    PUSH_INTERVAL_MS: z.coerce.number().int().min(1000).default(60000),
    PUSH_MAX_PER_RUN: z.coerce.number().int().min(1).max(10000).default(500),
    /** Engine Lab routes exist only when enabled (default: every environment except production). */
    ENGINE_LAB_ENABLED: bool.optional(),
    /** Agent turns per minute per user (separate from the general per-route limit; model calls are the costly path). */
    AGENT_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(1).default(20),
    /** Model tokens (input + output) one user may consume per UTC day through the agent. */
    /** Read-aloud voice (DEC-086). "none" leaves the device voice in charge. */
    TTS_PROVIDER: z.enum(["none", "polly"]).default("none"),
    TTS_VOICE: z.string().regex(/^[A-Za-z]{2,20}$/).default("Joanna"),
    TTS_ENGINE: z.enum(["neural", "generative"]).default("neural"),
    TTS_REGION: z.string().regex(/^[a-z]{2}-[a-z]+-\d$/).default("ap-southeast-2"),
    TTS_DAILY_CHARS_PER_USER: z.coerce.number().int().min(0).default(20000),
    AGENT_DAILY_TOKEN_CAP: z.coerce.number().int().min(0).default(200000),
    AGENT_MAX_INPUT_TOKENS: z.coerce.number().int().min(100).default(6000),
    AGENT_MAX_OUTPUT_TOKENS: z.coerce.number().int().min(50).default(700),
    AGENT_TIMEOUT_MS: z.coerce.number().int().min(1000).default(30000),
    AGENT_MAX_STEPS: z.coerce.number().int().min(1).max(4).default(2),
    /**
     * Model generations at once for the whole process, all features together. More wait in a queue of MODEL_MAX_QUEUE
     * for at most MODEL_QUEUE_TIMEOUT_MS; beyond that a request gets 503 `unavailable` (reason `model_busy`).
     */
    MODEL_MAX_IN_FLIGHT: z.coerce.number().int().min(1).max(1000).default(16),
    MODEL_MAX_QUEUE: z.coerce.number().int().min(0).max(1000).default(32),
    MODEL_QUEUE_TIMEOUT_MS: z.coerce.number().int().min(1).max(60000).default(10000),
    /** Generations one member may have running or waiting at once (also one per kind of page; two for chapters). */
    MODEL_MAX_PER_MEMBER: z.coerce.number().int().min(1).max(32).default(4),
    /** Concurrent model calls for the daily insight (per process). Beyond it, requests get 503 `unavailable` at once. */
    INSIGHT_MAX_IN_FLIGHT: z.coerce.number().int().min(1).max(1000).default(32),
    /** Output-token cap for the Today card call (a four-page card needs more than a chat reply; reasoning models also spend it on thinking). */
    INSIGHT_MAX_OUTPUT_TOKENS: z.coerce.number().int().min(200).max(8000).default(2500),
    /** Pattern inference (one background model call per user and local day). Concurrent calls per process; beyond it the day's run is marked failed and retried later. */
    PATTERN_MAX_IN_FLIGHT: z.coerce.number().int().min(1).max(1000).default(8),
    PATTERN_MAX_OUTPUT_TOKENS: z.coerce.number().int().min(300).max(12000).default(3500),
    PATTERN_TIMEOUT_MS: z.coerce.number().int().min(1000).default(90000),
    CHECKIN_RETENTION_DAYS: z.coerce.number().int().min(1).max(3650).default(90),
    BACKUP_PURGE_NOTE: z.string().default(BACKUP_PURGE_STATEMENT),
  })
  .superRefine((e, ctx) => {
    const prod = e.NODE_ENV === "production";
    if ((e.LEGAL_TERMS_URL === undefined) !== (e.LEGAL_PRIVACY_URL === undefined)) {
      ctx.addIssue({ code: "custom", path: ["LEGAL_PRIVACY_URL"], message: "LEGAL_TERMS_URL and LEGAL_PRIVACY_URL must be set together" });
    }
    for (const k of ["LEGAL_TERMS_URL", "LEGAL_PRIVACY_URL"] as const) {
      const v = e[k];
      if (v !== undefined && !v.startsWith("https://")) ctx.addIssue({ code: "custom", path: [k], message: "must be an https address" });
    }
    if (e.PUBLIC_BASE_URL !== undefined && !e.PUBLIC_BASE_URL.startsWith("https://")) {
      ctx.addIssue({ code: "custom", path: ["PUBLIC_BASE_URL"], message: "must be an https address" });
    }
    if (e.REPORTS_ALERT_WEBHOOK_URL !== undefined && !e.REPORTS_ALERT_WEBHOOK_URL.startsWith("https://")) {
      ctx.addIssue({ code: "custom", path: ["REPORTS_ALERT_WEBHOOK_URL"], message: "must be an https address" });
    }
    if (e.DEV_CONSUMER_TIMING_PROFILE !== "none" && prod) {
      ctx.addIssue({ code: "custom", path: ["DEV_CONSUMER_TIMING_PROFILE"], message: "the development timing override is forbidden when NODE_ENV=production" });
    }
    if (e.MODEL_PROVIDER === "dev_fake" && prod) ctx.addIssue({ code: "custom", path: ["MODEL_PROVIDER"], message: "dev_fake is forbidden when NODE_ENV=production" });
    if (e.MODEL_PROVIDER === "openai_compatible") {
      const baseUrl = e.MODEL_BASE_URL ?? e.OPENAI_BASE_URL ?? e.LITELLM_BASE_URL;
      if (!baseUrl) ctx.addIssue({ code: "custom", path: ["MODEL_BASE_URL"], message: "required with MODEL_PROVIDER=openai_compatible (or OPENAI_BASE_URL / LITELLM_BASE_URL)" });
      else if (prod && !baseUrl.startsWith("https://")) ctx.addIssue({ code: "custom", path: ["MODEL_BASE_URL"], message: "must be https when NODE_ENV=production" });
      if (!(e.MODEL_API_KEY ?? e.OPENAI_API_KEY ?? e.LITELLM_API_KEY)) {
        ctx.addIssue({ code: "custom", path: ["MODEL_API_KEY"], message: "required with MODEL_PROVIDER=openai_compatible (or OPENAI_API_KEY / LITELLM_API_KEY)" });
      }
    }
    if (e.AUTH_FIREBASE_EMULATOR && e.AUTH_MODE !== "firebase") ctx.addIssue({ code: "custom", path: ["AUTH_FIREBASE_EMULATOR"], message: "AUTH_FIREBASE_EMULATOR needs AUTH_MODE=firebase" });
    if (e.AUTH_MODE === "dev") {
      if (prod) ctx.addIssue({ code: "custom", path: ["AUTH_MODE"], message: "dev auth is forbidden when NODE_ENV=production" });
      if (!e.AUTH_DEV_ENABLED) ctx.addIssue({ code: "custom", path: ["AUTH_DEV_ENABLED"], message: "dev auth requires AUTH_DEV_ENABLED=true" });
    } else if (e.AUTH_MODE === "firebase") {
      if (e.AUTH_DEV_ENABLED) ctx.addIssue({ code: "custom", path: ["AUTH_DEV_ENABLED"], message: "AUTH_DEV_ENABLED must not be set with AUTH_MODE=firebase" });
      if (!e.AUTH_FIREBASE_PROJECT_ID) ctx.addIssue({ code: "custom", path: ["AUTH_FIREBASE_PROJECT_ID"], message: "AUTH_FIREBASE_PROJECT_ID is required with AUTH_MODE=firebase" });
      if (e.AUTH_FIREBASE_EMULATOR && prod) ctx.addIssue({ code: "custom", path: ["AUTH_FIREBASE_EMULATOR"], message: "the Firebase Auth emulator is forbidden when NODE_ENV=production" });
      if (e.AUTH_FIREBASE_EMULATOR && !e.AUTH_FIREBASE_PROJECT_ID?.startsWith("demo-")) {
        ctx.addIssue({ code: "custom", path: ["AUTH_FIREBASE_PROJECT_ID"], message: "AUTH_FIREBASE_EMULATOR needs a demo- project id" });
      }
    } else {
      if (e.AUTH_DEV_ENABLED) ctx.addIssue({ code: "custom", path: ["AUTH_DEV_ENABLED"], message: "AUTH_DEV_ENABLED must not be set with AUTH_MODE=jwks" });
      for (const k of ["AUTH_JWKS_URL", "AUTH_ISSUER", "AUTH_AUDIENCE"] as const) {
        if (!e[k]) ctx.addIssue({ code: "custom", path: [k], message: `${k} is required with AUTH_MODE=jwks` });
      }
    }
    if (e.KEY_PROVIDER === "dev" && prod) ctx.addIssue({ code: "custom", path: ["KEY_PROVIDER"], message: "the dev key provider is forbidden when NODE_ENV=production" });
    if (e.KEY_PROVIDER === "dev" && e.DATABASE_DIR && !e.DEV_KEK_BASE64) {
      ctx.addIssue({ code: "custom", path: ["DEV_KEK_BASE64"], message: "required with a persistent DATABASE_DIR so sealed data survives restarts" });
    }
    if (prod && !e.LOG_PSEUDONYM_SALT) ctx.addIssue({ code: "custom", path: ["LOG_PSEUDONYM_SALT"], message: "required in production" });
    if (e.KEY_PROVIDER === "aws_kms" && !e.AWS_KMS_KEY_ID) ctx.addIssue({ code: "custom", path: ["AWS_KMS_KEY_ID"], message: "required with KEY_PROVIDER=aws_kms" });
    if (prod && e.KEY_PROVIDER === "none") ctx.addIssue({ code: "custom", path: ["KEY_PROVIDER"], message: "production needs KEY_PROVIDER=aws_kms" });
    if (prod && !e.PGLITE_PRODUCTION_ACKNOWLEDGED) {
      ctx.addIssue({ code: "custom", path: ["DATABASE_DIR"], message: "PGlite is a dev/test engine and there is no managed Postgres adapter yet; a small single-instance deployment may set PGLITE_PRODUCTION_ACKNOWLEDGED=true" });
    }
    if (prod && (!e.DATABASE_DIR || !isPersistentDir(e.DATABASE_DIR))) {
      ctx.addIssue({ code: "custom", path: ["DATABASE_DIR"], message: "production needs an absolute path on a persistent disk (not memory:// or a temporary folder)" });
    }
  });

export const DEFAULT_MODEL_CHAIN = ["global.anthropic.claude-sonnet-4-6", "global.anthropic.claude-haiku-4-5-20251001-v1:0", "global.amazon.nova-2-lite-v1:0"] as const;
/** Features that may have their own chain (`MODEL_CHAIN_<FEATURE>`); the rest use MODEL_CHAIN. */
export const MODEL_FEATURES = ["daily_insight", "conversation", "audio_script", "intent_classification", "pattern_inference", "personal_layers", "people_dynamics", "weekly_review"] as const;
export type ModelFeature = (typeof MODEL_FEATURES)[number];
const DEFAULT_FEATURE_CHAINS: Partial<Record<ModelFeature, readonly string[]>> = {
  intent_classification: ["global.anthropic.claude-haiku-4-5-20251001-v1:0", "global.amazon.nova-2-lite-v1:0"],
};

const SemverMap = z.record(z.string(), z.string().regex(/^\d+\.\d+\.\d+$/));

export interface Config {
  tts: { provider: "none" | "polly"; voice: string; engine: "neural" | "generative"; region: string; dailyCharsPerUser: number };
  nodeEnv: "development" | "test" | "production";
  host: string;
  port: number;
  logLevel: string;
  databaseDir: string | undefined;
  authMode: "jwks" | "firebase" | "dev";
  authDevEnabled: boolean;
  jwks: { url: string; issuer: string; audience: string } | undefined;
  /** Set with AUTH_MODE=firebase. */
  firebaseProjectId: string | undefined;
  /** Local testing against the Firebase Auth emulator (unsigned tokens, demo- project only; never in production). */
  firebaseEmulator: boolean;
  keyProvider: "dev" | "aws_kms" | "none";
  /** Set with KEY_PROVIDER=aws_kms. */
  awsKmsKeyArn: string | undefined;
  devKekBase64: string | undefined;
  minClientVersions: Record<string, string>;
  /** Public addresses of the legal pages, or null while neither PUBLIC_BASE_URL nor LEGAL_*_URL is set (KI-097). */
  legalUrls: { terms: string; privacy: string; data?: string; ai?: string; account_deletion?: string } | null;
  /** Static web export to serve at /, or undefined. */
  webAppDir: string | undefined;
  /** Sign-in values the admin page and the content security policy need. */
  firebaseWeb: { apiKey: string | undefined; authDomain: string | undefined };
  rateLimitPerMinute: number;
  trustProxy: boolean;
  corsOrigins: string[];
  logPseudonymSalt: string;
  engineDefaultProfile: "western_tropical_v0" | "vedic_sidereal_v0" | "hybrid_western_vedic_v0";
  consumerTimingProfile: "western_tropical_v0" | "vedic_sidereal_v0" | "hybrid_western_vedic_v0" | null;
  calcWorker: {
    enabled: boolean;
    concurrency: number;
    pollMs: number;
    maxAttempts: number;
    retryBaseMs: number;
    leaseMs: number;
    horizonDays: number;
    refreshIntervalMs: number;
  };
  engineLabEnabled: boolean;
  todayPregen: { enabled: boolean; localHour: number; intervalMs: number; maxPerRun: number; concurrency: number };
  weeklyPregen: { enabled: boolean; intervalMs: number; maxPerRun: number };
  /** Quiet times are minutes after local midnight. `expoAccessToken` is a secret. */
  push: { enabled: boolean; transport: "log" | "live"; expoAccessToken: string | undefined; fcmServiceAccountFile: string | undefined; quietStart: number; quietEnd: number; intervalMs: number; maxPerRun: number };
  /** Model gateway settings. `apiKey` is a secret: never log or serialise this object. */
  model: { provider: "none" } | { provider: "dev_fake" } | { provider: "openai_compatible"; baseUrl: string; apiKey: string; chain: string[]; featureChains: Record<ModelFeature, string[]> };
  agent: { ratePerMinute: number; dailyTokenCap: number; maxInputTokens: number; maxOutputTokens: number; timeoutMs: number; maxSteps: number };
  /** `webhookUrl` may hold a secret: never log it. */
  reportAlert: { enabled: boolean; webhookUrl: string | undefined; intervalMs: number };
  modelAdmission: { maxInFlight: number; maxQueue: number; queueTimeoutMs: number; maxPerMember: number };
  insight: { maxInFlight: number; maxOutputTokens: number };
  patterns: { maxInFlight: number; maxOutputTokens: number; timeoutMs: number };
  checkInRetentionDays: number;
  backupPurgeNote: string;
}

export class ConfigError extends Error {}

/** Validates the environment once at startup. Throws ConfigError listing every problem (no values echoed). */
export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    throw new ConfigError(`Invalid configuration: ${parsed.error.issues.map((i) => `${i.path.join(".") || "env"}: ${i.message}`).join("; ")}`);
  }
  const e = parsed.data;
  let min: Record<string, string>;
  try {
    min = SemverMap.parse(JSON.parse(e.MIN_CLIENT_VERSIONS));
  } catch {
    throw new ConfigError("Invalid configuration: MIN_CLIENT_VERSIONS must be a JSON object of platform to x.y.z");
  }
  const timingProfile = e.DEV_CONSUMER_TIMING_PROFILE !== "none" ? e.DEV_CONSUMER_TIMING_PROFILE : e.CONSUMER_TIMING_PROFILE;
  return {
    nodeEnv: e.NODE_ENV,
    host: e.HOST,
    port: e.PORT,
    logLevel: e.LOG_LEVEL,
    databaseDir: e.DATABASE_DIR,
    authMode: e.AUTH_MODE,
    authDevEnabled: e.AUTH_DEV_ENABLED,
    jwks: e.AUTH_JWKS_URL && e.AUTH_ISSUER && e.AUTH_AUDIENCE ? { url: e.AUTH_JWKS_URL, issuer: e.AUTH_ISSUER, audience: e.AUTH_AUDIENCE } : undefined,
    firebaseProjectId: e.AUTH_FIREBASE_PROJECT_ID,
    firebaseEmulator: e.AUTH_FIREBASE_EMULATOR,
    tts: { provider: e.TTS_PROVIDER, voice: e.TTS_VOICE, engine: e.TTS_ENGINE, region: e.TTS_REGION, dailyCharsPerUser: e.TTS_DAILY_CHARS_PER_USER },
    keyProvider: e.KEY_PROVIDER,
    awsKmsKeyArn: e.AWS_KMS_KEY_ID,
    devKekBase64: e.DEV_KEK_BASE64,
    minClientVersions: min,
    legalUrls: legalUrls(e),
    webAppDir: e.WEB_APP_DIR,
    firebaseWeb: {
      apiKey: e.FIREBASE_WEB_API_KEY,
      authDomain: e.FIREBASE_WEB_AUTH_DOMAIN ?? (e.AUTH_FIREBASE_PROJECT_ID ? `${e.AUTH_FIREBASE_PROJECT_ID}.firebaseapp.com` : undefined),
    },
    rateLimitPerMinute: e.RATE_LIMIT_PER_MINUTE,
    trustProxy: e.TRUST_PROXY,
    corsOrigins: e.CORS_ORIGINS.split(",").map((s) => s.trim()).filter(Boolean),
    logPseudonymSalt: e.LOG_PSEUDONYM_SALT ?? "dev-only-pseudonym-salt",
    engineDefaultProfile: e.ENGINE_DEFAULT_PROFILE,
    consumerTimingProfile: timingProfile === "none" ? null : timingProfile,
    calcWorker: {
      // On unless switched off: the 90-day check-in expiry runs here (KI-115). Tests drive it with `drain()`.
      enabled: e.CALC_WORKER_ENABLED ?? e.NODE_ENV !== "test",
      concurrency: e.CALC_WORKER_CONCURRENCY,
      pollMs: e.CALC_WORKER_POLL_MS,
      maxAttempts: e.CALC_MAX_ATTEMPTS,
      retryBaseMs: e.CALC_RETRY_BASE_MS,
      leaseMs: e.CALC_LEASE_MS,
      horizonDays: e.CALC_HORIZON_DAYS,
      refreshIntervalMs: e.CALC_REFRESH_INTERVAL_MS,
    },
    engineLabEnabled: e.ENGINE_LAB_ENABLED ?? e.NODE_ENV !== "production",
    todayPregen: {
      enabled: e.TODAY_PREGEN_ENABLED, localHour: e.TODAY_PREGEN_LOCAL_HOUR, intervalMs: e.TODAY_PREGEN_INTERVAL_MS,
      maxPerRun: e.TODAY_PREGEN_MAX_PER_RUN, concurrency: e.TODAY_PREGEN_CONCURRENCY,
    },
    weeklyPregen: { enabled: e.WEEKLY_PREGEN_ENABLED, intervalMs: e.WEEKLY_PREGEN_INTERVAL_MS, maxPerRun: e.TODAY_PREGEN_MAX_PER_RUN },
    push: {
      enabled: e.PUSH_ENABLED, transport: e.PUSH_TRANSPORT, expoAccessToken: e.PUSH_EXPO_ACCESS_TOKEN, fcmServiceAccountFile: e.PUSH_FCM_SERVICE_ACCOUNT_FILE,
      quietStart: minutesOfDay(e.PUSH_QUIET_START), quietEnd: minutesOfDay(e.PUSH_QUIET_END), intervalMs: e.PUSH_INTERVAL_MS, maxPerRun: e.PUSH_MAX_PER_RUN,
    },
    model: modelSettings(e),
    agent: {
      ratePerMinute: e.AGENT_RATE_LIMIT_PER_MINUTE, dailyTokenCap: e.AGENT_DAILY_TOKEN_CAP, maxInputTokens: e.AGENT_MAX_INPUT_TOKENS,
      maxOutputTokens: e.AGENT_MAX_OUTPUT_TOKENS, timeoutMs: e.AGENT_TIMEOUT_MS, maxSteps: e.AGENT_MAX_STEPS,
    },
    reportAlert: { enabled: e.REPORTS_ALERT_ENABLED ?? e.NODE_ENV !== "test", webhookUrl: e.REPORTS_ALERT_WEBHOOK_URL, intervalMs: e.REPORTS_ALERT_INTERVAL_MS },
    modelAdmission: { maxInFlight: e.MODEL_MAX_IN_FLIGHT, maxQueue: e.MODEL_MAX_QUEUE, queueTimeoutMs: e.MODEL_QUEUE_TIMEOUT_MS, maxPerMember: e.MODEL_MAX_PER_MEMBER },
    insight: { maxInFlight: e.INSIGHT_MAX_IN_FLIGHT, maxOutputTokens: e.INSIGHT_MAX_OUTPUT_TOKENS },
    patterns: { maxInFlight: e.PATTERN_MAX_IN_FLIGHT, maxOutputTokens: e.PATTERN_MAX_OUTPUT_TOKENS, timeoutMs: e.PATTERN_TIMEOUT_MS },
    checkInRetentionDays: e.CHECKIN_RETENTION_DAYS,
    backupPurgeNote: e.BACKUP_PURGE_NOTE,
  };
}

const minutesOfDay = (hhmm: string): number => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

function legalUrls(e: z.infer<typeof EnvSchema>): Config["legalUrls"] {
  const own = e.LEGAL_TERMS_URL && e.LEGAL_PRIVACY_URL ? { terms: e.LEGAL_TERMS_URL, privacy: e.LEGAL_PRIVACY_URL } : null;
  if (e.PUBLIC_BASE_URL === undefined) return own;
  const base = e.PUBLIC_BASE_URL.replace(/\/+$/, "");
  return { terms: `${base}/legal/terms`, privacy: `${base}/legal/privacy`, ...own, data: `${base}/legal/data`, ai: `${base}/legal/ai`, account_deletion: `${base}/account/delete` };
}

function modelSettings(e: z.infer<typeof EnvSchema>): Config["model"] {
  if (e.MODEL_PROVIDER !== "openai_compatible") return { provider: e.MODEL_PROVIDER };
  const list = (v: string | undefined): string[] => (v ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const chain = list(e.MODEL_CHAIN).length > 0 ? list(e.MODEL_CHAIN) : [...DEFAULT_MODEL_CHAIN];
  const override: Record<ModelFeature, string | undefined> = {
    daily_insight: e.MODEL_CHAIN_DAILY_INSIGHT, conversation: e.MODEL_CHAIN_CONVERSATION,
    audio_script: e.MODEL_CHAIN_AUDIO_SCRIPT, intent_classification: e.MODEL_CHAIN_INTENT, pattern_inference: e.MODEL_CHAIN_PATTERN_INFERENCE,
    // Nature and outlook copy uses the shared chain (no separate variable), so it follows MODEL_CHAIN.
    personal_layers: undefined,
    // People dynamics (STEP 3b) also uses the shared chain.
    people_dynamics: undefined,
    weekly_review: undefined,
  };
  const featureChains = Object.fromEntries(MODEL_FEATURES.map((f) => {
    const own = list(override[f]);
    return [f, own.length > 0 ? own : [...(DEFAULT_FEATURE_CHAINS[f] ?? chain)]];
  })) as Record<ModelFeature, string[]>;
  return {
    provider: "openai_compatible",
    // superRefine has already guaranteed both values exist.
    baseUrl: (e.MODEL_BASE_URL ?? e.OPENAI_BASE_URL ?? e.LITELLM_BASE_URL) as string,
    apiKey: (e.MODEL_API_KEY ?? e.OPENAI_API_KEY ?? e.LITELLM_API_KEY) as string,
    chain, featureChains,
  };
}
