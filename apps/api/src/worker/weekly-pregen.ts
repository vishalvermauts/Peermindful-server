import type { Config } from "../config.js";
import type { Database } from "../db/database.js";
import type { WeeklyReviewService } from "../domain/weekly-review.js";
import { AppError } from "../errors.js";
import { pseudonym } from "../logger.js";
import type { WorkerLog } from "./calculation-worker.js";

export interface WeeklyPregenDeps {
  db: Database;
  reviews: WeeklyReviewService;
  settings: Config["weeklyPregen"];
  log: WorkerLog;
  pseudonymSalt: string;
  now?: () => Date;
}

export interface WeeklyPregenResult {
  /** Members whose closed week was claimed for writing in this run. */
  claimed: number;
  /** A review is stored for them. */
  written: number;
  failed: number;
}

/** Markers live in `idempotency_keys`, like the Today pre-generation claim. Client keys cannot contain `#`. */
const claimKey = (periodStart: string) => `weekly#${periodStart}`;
const OPENED_KEY = "opened#today";
const DAY_MS = 86_400_000;
const CLAIM_DAYS = 9;
const PAGE_SIZE = 500;

/**
 * Writes the weekly review once the member's week has closed (Sunday 17:00 their time), so the first open is instant.
 * The same service the route calls does the writing, so consent, safety, the daily cap and the token budget all apply.
 * One claim per member and week; without it (or if this is off) the review is written on open.
 */
export class WeeklyPregenWorker {
  private timer: NodeJS.Timeout | undefined;
  private loop: Promise<void> | undefined;
  private stopped = true;

  constructor(private readonly d: WeeklyPregenDeps) {}

  private now(): Date {
    return this.d.now ? this.d.now() : new Date();
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    const run = async (): Promise<void> => {
      try {
        const r = await this.tick();
        if (r.claimed > 0) this.d.log.info(r, "weekly review pre-writing run");
      } catch (e) {
        this.logError("weekly review pre-writing run failed", e);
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

  async stop(): Promise<void> {
    const wasRunning = !this.stopped;
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    if (wasRunning) await this.loop;
  }

  /** One run over recently active members, one at a time. */
  async tick(): Promise<WeeklyPregenResult> {
    const result: WeeklyPregenResult = { claimed: 0, written: 0, failed: 0 };
    const startedByLoop = !this.stopped;
    let after = "00000000-0000-0000-0000-000000000000";
    while (result.claimed < this.d.settings.maxPerRun && !(startedByLoop && this.stopped)) {
      const users = await this.activeUsers(after);
      if (users.length === 0) break;
      after = users[users.length - 1]!.user_id;
      for (const { user_id } of users) {
        if (result.claimed >= this.d.settings.maxPerRun || (startedByLoop && this.stopped)) break;
        await this.consider(user_id, result);
      }
      if (users.length < PAGE_SIZE) break;
    }
    return result;
  }

  private activeUsers(after: string): Promise<{ user_id: string }[]> {
    const now = this.now();
    return this.d.db.withSystem((q) =>
      q.query<{ user_id: string }>(
        `SELECT p.user_id FROM public.user_profiles p
         WHERE p.user_id > $1::uuid
           AND (EXISTS (SELECT 1 FROM public.check_ins x WHERE x.user_id = p.user_id AND x.created_at > $3::timestamptz)
             OR EXISTS (SELECT 1 FROM public.insight_fit t WHERE t.user_id = p.user_id AND t.updated_at > $3::timestamptz)
             OR EXISTS (SELECT 1 FROM public.idempotency_keys k WHERE k.user_id = p.user_id AND k.key = $2 AND k.expires_at > $4::timestamptz))
         ORDER BY p.user_id LIMIT ${PAGE_SIZE}`,
        [after, OPENED_KEY, new Date(now.getTime() - 9 * DAY_MS), now],
      ),
    );
  }

  private async consider(userId: string, result: WeeklyPregenResult): Promise<void> {
    try {
      // A look, not a write: only a week that has just closed, has enough on it and has no review yet is claimed.
      const state = await this.d.reviews.current(userId, { generate: false, refresh: false });
      if (!state.fresh || state.state !== "available" || !(await this.claim(userId, state.period_start))) return;
      result.claimed++;
      try {
        if (await this.d.reviews.prepare(userId)) result.written++;
        else await this.release(userId, state.period_start);
      } catch (e) {
        // Capacity is momentary: a later run tries again.
        if (e instanceof AppError && e.code === "unavailable") await this.release(userId, state.period_start);
        throw e;
      }
    } catch (e) {
      result.failed++;
      this.logError("weekly review not written ahead", e, userId);
    }
  }

  private async claim(userId: string, periodStart: string): Promise<boolean> {
    const expires = new Date(this.now().getTime() + CLAIM_DAYS * DAY_MS);
    return (await this.d.db.withUser(userId, (tx) =>
      tx.query(
        `INSERT INTO idempotency_keys (user_id, key, request_hash, status_code, expires_at) VALUES ($1,$2,'internal',0,$3::timestamptz)
         ON CONFLICT (user_id, key) DO NOTHING RETURNING key`,
        [userId, claimKey(periodStart), expires],
      ))).length > 0;
  }

  private async release(userId: string, periodStart: string): Promise<void> {
    await this.d.db.withUser(userId, (tx) => tx.query("DELETE FROM idempotency_keys WHERE user_id=$1 AND key=$2", [userId, claimKey(periodStart)]));
  }

  private logError(message: string, e: unknown, userId?: string): void {
    // Type and code only: driver and provider messages can echo values.
    this.d.log.error({ errName: (e as Error).name, errCode: (e as { code?: string }).code, ...(userId ? { user: pseudonym(userId, this.d.pseudonymSalt) } : {}) }, message);
  }
}
