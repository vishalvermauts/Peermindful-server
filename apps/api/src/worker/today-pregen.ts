import type { Config } from "../config.js";
import type { Database, UserTx } from "../db/database.js";
import type { UsageGovernor } from "../domain/agent.js";
import { getTodayInsight, type InsightDeps } from "../domain/insights.js";
import type { ProfilePolicy } from "../domain/engine-access.js";
import { localDateIn } from "../domain/user-context.js";
import { AppError } from "../errors.js";
import { pseudonym } from "../logger.js";
import type { WorkerLog } from "./calculation-worker.js";

export interface TodayPregenDeps {
  db: Database;
  /** The same dependencies as GET /v1/insights/today, with this job's own model runner. */
  insights: InsightDeps;
  policy: ProfilePolicy;
  governor: UsageGovernor;
  settings: Config["todayPregen"];
  log: WorkerLog;
  pseudonymSalt: string;
  now?: () => Date;
}

export interface PregenResult {
  /** Users claimed in this run (at most `maxPerRun`). */
  claimed: number;
  /** A full card was stored. */
  generated: number;
  /** No card could be made; anything stored was set aside so the user's own open generates again. */
  discarded: number;
  /** Nothing to store (withheld after a safety signal, or too little context). */
  skipped: number;
  failed: number;
}

/**
 * Markers live in `idempotency_keys` (indexed by user, expiring, erased with the account), so no migration is needed.
 * Client idempotency keys cannot contain `#`, so these can never collide with one.
 */
const OPENED_KEY = "opened#today";
const claimKey = (localDate: string) => `pregen#${localDate}`;

const DAY_MS = 86_400_000;
const ACTIVE_DAYS = 7;
const CLAIM_DAYS = 3;
/** No pre-generation from this local hour on: a card written late in the evening is unlikely to be read. */
const LAST_LOCAL_HOUR = 20;
const PAGE_SIZE = 500;

function localHour(tz: string, now: Date): number {
  const hour = (zone: string) => Number(new Intl.DateTimeFormat("en-GB", { timeZone: zone, hour: "2-digit", hourCycle: "h23" }).format(now));
  try {
    return hour(tz);
  } catch {
    return hour("UTC");
  }
}

async function mark(tx: UserTx, key: string, expiresAt: Date): Promise<void> {
  await tx.query(
    `INSERT INTO idempotency_keys (user_id, key, request_hash, status_code, expires_at) VALUES ($1,$2,'internal',0,$3::timestamptz)
     ON CONFLICT (user_id, key) DO UPDATE SET expires_at = EXCLUDED.expires_at`,
    [tx.userId, key, expiresAt],
  );
}

/**
 * Writes today's card before the user's first open (KI-061), by calling the same `getTodayInsight` the route calls.
 *
 * - Who: timing consent, a birth profile, computed timing for the local date, and a sign of use in the last 7 days
 *   (an open of Today, a check-in, or an answer on a card). The job's own cards never count as use.
 * - When: from `localHour` in the user's timezone, at most one attempt per user and local day. The claim is an atomic
 *   insert, so several API instances never generate the same user's day twice.
 * - Cost: at most `maxPerRun` users per run and `concurrency` model calls at once; the per-user daily token budget
 *   applies and usage is recorded by `getTodayInsight` as for any open.
 * - Failure: a result without a card is set aside, so it never stands in the way of the user's own open.
 */
export class TodayPregenWorker {
  private timer: NodeJS.Timeout | undefined;
  private loop: Promise<void> | undefined;
  private stopped = true;
  private readonly pending = new Set<Promise<void>>();

  constructor(private readonly d: TodayPregenDeps) {}

  private now(): Date {
    return this.d.now ? this.d.now() : new Date();
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    const run = async (): Promise<void> => {
      try {
        const r = await this.tick();
        if (r.claimed > 0) this.d.log.info(r, "today pre-generation run");
      } catch (e) {
        this.logError("today pre-generation run failed", e);
      }
      if (!this.stopped) {
        this.timer = setTimeout(() => {
          this.loop = run();
        }, this.d.settings.intervalMs);
        this.timer.unref();
      }
    };
    this.loop = run();
  }

  /** No new generation starts after this; the ones in flight finish (each bounded by the model timeout). */
  async stop(): Promise<void> {
    const wasRunning = !this.stopped;
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    if (wasRunning) await this.loop;
    await this.idle();
  }

  /** Records that the user opened Today, the main "active recently" signal. Never throws. */
  recordOpen(userId: () => Promise<string | null>): Promise<void> {
    const work = (async () => {
      try {
        const id = await userId();
        if (id !== null) await this.d.db.withUser(id, (tx) => mark(tx, OPENED_KEY, new Date(this.now().getTime() + ACTIVE_DAYS * DAY_MS)));
      } catch (e) {
        this.logError("today open not recorded", e);
      }
    })();
    this.pending.add(work);
    return work.finally(() => this.pending.delete(work));
  }

  async idle(): Promise<void> {
    await Promise.all(this.pending);
  }

  /** One run: page through active users, claim the due ones and generate, `concurrency` at a time. */
  async tick(): Promise<PregenResult> {
    const result: PregenResult = { claimed: 0, generated: 0, discarded: 0, skipped: 0, failed: 0 };
    const { maxPerRun, concurrency } = this.d.settings;
    // A run of the started loop ends early on `stop()`; a manual `tick()` on a stopped worker still runs.
    const startedByLoop = !this.stopped;
    const halted = () => startedByLoop && this.stopped;
    let after = "00000000-0000-0000-0000-000000000000";
    while (result.claimed < maxPerRun && !halted()) {
      const page = await this.activeUsers(after);
      if (page.length === 0) break;
      after = page[page.length - 1]!.user_id;
      let next = 0;
      const lane = async (): Promise<void> => {
        while (next < page.length && result.claimed < maxPerRun && !halted()) {
          const user = page[next++]!;
          await this.consider(user.user_id, user.timezone, result);
        }
      };
      await Promise.all(Array.from({ length: concurrency }, lane));
      if (page.length < PAGE_SIZE) break;
    }
    return result;
  }

  private activeUsers(after: string): Promise<{ user_id: string; timezone: string }[]> {
    const now = this.now();
    return this.d.db.withSystem((q) =>
      q.query<{ user_id: string; timezone: string }>(
        `SELECT p.user_id, p.timezone FROM public.user_profiles p
         WHERE p.user_id > $1::uuid
           AND EXISTS (SELECT 1 FROM public.timing_consents c WHERE c.user_id = p.user_id AND c.revoked_at IS NULL)
           AND EXISTS (SELECT 1 FROM vault.birth_profiles b WHERE b.user_id = p.user_id)
           AND (EXISTS (SELECT 1 FROM public.idempotency_keys k WHERE k.user_id = p.user_id AND k.key = $2 AND k.expires_at > $3::timestamptz)
             OR EXISTS (SELECT 1 FROM public.check_ins x WHERE x.user_id = p.user_id AND x.created_at > $4::timestamptz)
             OR EXISTS (SELECT 1 FROM public.insight_feedback f WHERE f.user_id = p.user_id AND f.created_at > $4::timestamptz)
             OR EXISTS (SELECT 1 FROM public.insight_fit t WHERE t.user_id = p.user_id AND t.updated_at > $4::timestamptz))
         ORDER BY p.user_id LIMIT ${PAGE_SIZE}`,
        [after, OPENED_KEY, now, new Date(now.getTime() - ACTIVE_DAYS * DAY_MS)],
      ),
    );
  }

  /** Makes sure one member's card for today exists (the morning push). Same claim, budget and failure rules as a run. */
  async prepare(userId: string, timezone: string): Promise<void> {
    await this.consider(userId, timezone, { claimed: 0, generated: 0, discarded: 0, skipped: 0, failed: 0 }, true);
  }

  private async consider(userId: string, timezone: string, result: PregenResult, anyHour = false): Promise<void> {
    const now = this.now();
    const hour = localHour(timezone, now);
    if (!anyHour && (hour < this.d.settings.localHour || hour >= LAST_LOCAL_HOUR)) return;
    const date = localDateIn(timezone, now);
    const user = pseudonym(userId, this.d.pseudonymSalt);
    try {
      if (!(await this.claim(userId, date, timezone, result))) return;
      const body = await getTodayInsight(this.d.db, userId, { ...this.d.insights, catalogueFallback: false, writtenAhead: true }, {});
      if (body.state !== "ready") result.skipped++;
      else if (body.insight.today_card === null) {
        await this.discard(userId, date, body.insight.id);
        result.discarded++;
      } else result.generated++;
    } catch (e) {
      result.failed++;
      this.logError("today pre-generation failed", e, user);
      // Capacity is momentary: give the claim back so a later run can try again.
      if (e instanceof AppError && e.code === "unavailable") await this.release(userId, date).catch((err) => this.logError("claim not released", err, user));
    }
  }

  /** True when this instance now owns the user's day: due, computed, inside budget, and nobody else has it. */
  private claim(userId: string, date: string, timezone: string, result: PregenResult): Promise<boolean> {
    return this.d.db.withUser(userId, async (tx) => {
      const taken = await tx.query(
        `SELECT 1 FROM idempotency_keys WHERE user_id=$1 AND key=$2
         UNION ALL SELECT 1 FROM insights WHERE user_id=$1 AND insight_type='daily' AND local_date=$3::date AND replaced_at IS NULL AND withdrawn_at IS NULL`,
        [userId, claimKey(date), date],
      );
      if (taken.length > 0) return false;
      const profile = await this.d.policy.resolve(tx, userId);
      if (profile === null) return false;
      const computed = await tx.vault((q) =>
        q.query(
          `SELECT 1 FROM vault.timing_contexts c
           JOIN vault.calculation_runs r ON r.id = c.run_id AND r.status = 'succeeded'
           JOIN vault.birth_profiles b ON b.user_id = c.user_id AND b.version = r.birth_profile_version
           WHERE c.user_id=$1 AND c.profile_id=$2 AND c.local_date=$3::date AND c.tz_id=$4`,
          [userId, profile, date, timezone],
        ),
      );
      if (computed.length === 0) return false; // not calculated yet: a later run picks it up
      try {
        await this.d.governor.assertAllowed(tx);
      } catch (e) {
        if (e instanceof AppError && e.code === "rate_limited") return false;
        throw e;
      }
      if (result.claimed >= this.d.settings.maxPerRun) return false;
      const inserted = await tx.query(
        `INSERT INTO idempotency_keys (user_id, key, request_hash, status_code, expires_at) VALUES ($1,$2,'internal',0,$3::timestamptz)
         ON CONFLICT (user_id, key) DO NOTHING RETURNING key`,
        [userId, claimKey(date), new Date(this.now().getTime() + CLAIM_DAYS * DAY_MS)],
      );
      if (inserted.length === 0) return false;
      result.claimed++;
      return true;
    });
  }

  private async release(userId: string, date: string): Promise<void> {
    await this.d.db.withUser(userId, (tx) => tx.query("DELETE FROM idempotency_keys WHERE user_id=$1 AND key=$2", [userId, claimKey(date)]));
  }

  /**
   * `getTodayInsight` keeps one row per day and returns it as stored, card or not. A card-less row made ahead of time is
   * marked replaced (the same state a refresh leaves behind), unless the user has already answered on it.
   */
  private async discard(userId: string, date: string, insightId: string): Promise<void> {
    await this.d.db.withUser(userId, async (tx) => {
      await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`insight:${userId}:${date}`]);
      await tx.query(
        `UPDATE insights SET replaced_at = now() WHERE user_id=$1 AND id=$2 AND today_card IS NULL AND replaced_at IS NULL
           AND NOT EXISTS (SELECT 1 FROM insight_fit t WHERE t.user_id=$1 AND t.insight_id=$2)
           AND NOT EXISTS (SELECT 1 FROM insight_feedback f WHERE f.user_id=$1 AND f.insight_id=$2)`,
        [userId, insightId],
      );
    });
  }

  private logError(message: string, e: unknown, user?: string): void {
    // Type and code only: driver and provider messages can echo values.
    this.d.log.error({ errName: (e as Error).name, errCode: (e as { code?: string }).code, ...(user ? { user } : {}) }, message);
  }
}
