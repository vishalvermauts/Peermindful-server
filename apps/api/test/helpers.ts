import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { Writable } from "node:stream";
import { AstroTimingEngine, buildApp, CalculationWorker, createProfilePolicy, DevKeyProvider, EnvelopeCrypto, loadConfig, migrate, PgliteDatabase, setInternalRole, type Config, type TimingEngine } from "../src/index.js";
import { DbCalculationQueue } from "../src/domain/calculation.js";
import type { DayOutput, EngineResult, PreparedNatal } from "../src/engine/timing-engine.js";
import { PERSONAL_TIMING_DISCLOSURE_VERSION } from "@peermindful/contracts";
import type { EngineProfileId } from "@peermindful/contracts/internal";

export const KEK = Buffer.alloc(32, 7).toString("base64");

export function testConfig(over: Record<string, string> = {}): Config {
  return loadConfig({
    NODE_ENV: "test", AUTH_MODE: "dev", AUTH_DEV_ENABLED: "true", KEY_PROVIDER: "dev", DEV_KEK_BASE64: KEK,
    LOG_LEVEL: "info", RATE_LIMIT_PER_MINUTE: "100000", MIN_CLIENT_VERSIONS: '{"web":"1.0.0","android":"2.0.0"}', ...over,
  });
}

export interface Harness {
  app: FastifyInstance;
  db: PgliteDatabase;
  logs: string[];
  close(): Promise<void>;
}

export async function startHarness(over: Record<string, string> = {}, dbArg?: PgliteDatabase, engine?: TimingEngine): Promise<Harness> {
  const db = dbArg ?? (await PgliteDatabase.open());
  await migrate(db);
  const logs: string[] = [];
  const logStream = new Writable({ write(chunk, _enc, cb) { logs.push(String(chunk)); cb(); } });
  const app = await buildApp({ config: testConfig(over), db, logStream, ...(engine ? { engine } : {}) });
  await app.ready();
  return { app, db, logs, close: async () => { await app.close(); await db.close(); } };
}

export interface CallOpts { key?: string | null; headers?: Record<string, string>; token?: string | null }

/** Calls the API as dev user `who`. Writes get a fresh idempotency key unless one is given (or null to omit). */
export async function call(h: Harness, who: string, method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", url: string, body?: unknown, o: CallOpts = {}) {
  const headers: Record<string, string> = { "x-client-platform": "web", "x-client-version": "1.0.0", "x-pm-api-version": "1", ...o.headers };
  const token = o.token === undefined ? `dev:${who}` : o.token;
  if (token) headers["authorization"] = `Bearer ${token}`;
  if (method !== "GET") {
    const key = o.key === undefined ? randomUUID() : o.key;
    if (key) headers["idempotency-key"] = key;
  }
  const res = await h.app.inject({ method, url, headers, ...(body !== undefined ? { payload: body as object } : {}) });
  let json: any;
  try { json = res.body ? JSON.parse(res.body) : undefined; } catch { json = undefined; }
  // Zero tolerance (rule 16): no consumer response may carry tradition or astrology vocabulary. Internal routes are exempt.
  if (!url.startsWith("/v1/internal/") && TRADITION_TERMS.test(res.body)) {
    throw new Error(`consumer response for ${method} ${url.split("?")[0]} contains a tradition term: ${TRADITION_TERMS.exec(res.body)?.[0]}`);
  }
  return { status: res.statusCode, body: json, headers: res.headers, raw: res.body };
}

export const TRADITION_TERMS = /astrolog|zodiac|horoscope|nakshatra|vedic|sidereal|western_tropical|ascendant|\bnatal\b|dasha|ephemeris|swisseph|engine[_-]lab|internal_trace/i;

export const subjectOf = (who: string) => `dev|${who}`;
export async function userIdOf(h: Harness, who: string): Promise<string> {
  const rows = await h.db.withSystem((q) => q.query<{ id: string }>("SELECT id FROM users WHERE auth_subject=$1", [subjectOf(who)]));
  if (!rows[0]) throw new Error(`no such user ${who}`);
  return rows[0].id;
}
/** Signs the dev user in once (provisions the account) and grants an internal role the way the admin CLI does. */
export async function makeInternal(h: Harness, who: string, role: "internal_tester" | "founder" = "internal_tester"): Promise<void> {
  await call(h, who, "GET", "/v1/me");
  await setInternalRole(h.db, { subject: subjectOf(who), role, grantedBy: "test" });
}

export const consentBody = (type: string) => ({ type, version: type === "personal_timing" ? PERSONAL_TIMING_DISCLOSURE_VERSION : "1", locale: "en-AU", source: "settings" });
export const timingBody = (over: object = {}) => ({
  base_version: null, birth_date: "1990-05-17", birth_time: "08:30", time_precision: "exact",
  birth_place: { text: "Hobart, Tasmania", latitude: -42.88, longitude: 147.33, timezone: "Australia/Hobart" }, disclosure_version: PERSONAL_TIMING_DISCLOSURE_VERSION, ...over,
});
/** A user with personal_timing consent and (optionally) a stored birth profile. */
export async function userWithTiming(h: Harness, who: string, body: object = timingBody()): Promise<void> {
  await call(h, who, "POST", "/v1/consents", consentBody("personal_timing"));
  const r = await call(h, who, "PUT", "/v1/me/timing-profile", body);
  if (r.status !== 200) throw new Error(`timing profile setup failed: ${r.status} ${r.raw}`);
}

export interface WorkerOver { concurrency?: number; maxAttempts?: number; retryBaseMs?: number; horizonDays?: number; leaseMs?: number; refreshIntervalMs?: number; now?: () => Date; workerId?: string; consumersExcluded?: boolean }
/** A second (or Nth) worker over the same database, to prove claims never double-process. */
export function makeWorker(h: Harness, engine: TimingEngine, o: WorkerOver = {}, cfg: Record<string, string> = {}): CalculationWorker {
  const config = testConfig(cfg);
  const crypto = new EnvelopeCrypto(new DevKeyProvider(KEK, "test"));
  return new CalculationWorker({
    db: h.db, crypto, engine, policy: createProfilePolicy(config), queue: new DbCalculationQueue(),
    settings: { ...config.calcWorker, concurrency: o.concurrency ?? 2, maxAttempts: o.maxAttempts ?? 4, retryBaseMs: o.retryBaseMs ?? 0, horizonDays: o.horizonDays ?? 3, leaseMs: o.leaseMs ?? 300000, refreshIntervalMs: o.refreshIntervalMs ?? 1 },
    consumersExcluded: o.consumersExcluded ?? config.consumerTimingProfile === null,
    log: { info() {}, warn() {}, error() {} }, pseudonymSalt: "test-salt-1234",
    ...(o.now ? { now: o.now } : {}), ...(o.workerId ? { workerId: o.workerId } : {}),
  });
}

/** Real engine with test seams: observe or delay each day, or inject failures. */
export class HookedEngine implements TimingEngine {
  dayCalls = 0;
  prepareCalls = 0;
  onDay: ((n: number) => Promise<void> | void) | undefined;
  failReady: (() => Error | undefined) | undefined;
  constructor(readonly inner: TimingEngine = new AstroTimingEngine()) {}
  async ready() {
    const e = this.failReady?.();
    if (e) throw e;
    return this.inner.ready();
  }
  engineId() { return this.inner.engineId(); }
  profileMeta(p: EngineProfileId) { return this.inner.profileMeta(p); }
  prepare(p: EngineProfileId, b: Parameters<TimingEngine["prepare"]>[1]): EngineResult<PreparedNatal> {
    this.prepareCalls++;
    return this.inner.prepare(p, b);
  }
  async day(p: PreparedNatal, d: { date: string; ianaTz: string }): Promise<EngineResult<DayOutput>> {
    this.dayCalls++;
    await this.onDay?.(this.dayCalls);
    return this.inner.day(p, d);
  }
  nature(p: PreparedNatal) { return this.inner.nature(p); }
  pair(a: PreparedNatal, b: PreparedNatal) { return this.inner.pair(a, b); }
  seasons(p: PreparedNatal, from: string, months: number) { return this.inner.seasons(p, from, months); }
  localDate(ms: number, tz: string) { return this.inner.localDate(ms, tz); }
  addDays(d: string, n: number) { return this.inner.addDays(d, n); }
  isValidTimezone(tz: string) { return this.inner.isValidTimezone(tz); }
}

export const uid = () => `u${randomUUID().replaceAll("-", "").slice(0, 12)}`;
export const goalBody = (title = "Run a 10k") => ({ title });
