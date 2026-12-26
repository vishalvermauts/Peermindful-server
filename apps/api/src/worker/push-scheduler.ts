import type { PushTokenType } from "@peermindful/contracts";
import type { Config } from "../config.js";
import type { Database } from "../db/database.js";
import { pushExpiryCutoff, tokenHash } from "../domain/push.js";
import { localDateIn } from "../domain/user-context.js";
import { pseudonym } from "../logger.js";
import type { PushMessage, PushResult, PushSender } from "../push/sender.js";
import type { WorkerLog } from "./calculation-worker.js";

export interface PushSchedulerDeps {
  db: Database;
  sender: PushSender;
  settings: Config["push"];
  log: WorkerLog;
  pseudonymSalt: string;
  /** Writes today's card ahead of the morning push (the pre-generation job). Absent without a model provider. */
  prepare?: (userId: string, timezone: string) => Promise<void>;
  /** The weekly review for the Sunday push. */
  review?: (userId: string) => Promise<{ ready: boolean; line: string | null }>;
  now?: () => Date;
}

export type PushKind = "morning" | "evening" | "weekly";

export const MORNING_TITLE = "Today";
/** The body unless the member asked for the line on their lock screen (DEC-037 undecided): no private content. */
export const MORNING_PRIVATE = "Your page for today is ready";
/** Used when there is no card for the day; it claims nothing about the day. */
export const MORNING_FALLBACK = "Open PeerMindful whenever you are ready for the reflection for today.";
export const EVENING_TITLE = "Did today fit?";
export const EVENING_BODY = "Open PeerMindful to say whether the day fitted.";
export const WEEKLY_TITLE = "Your week";
/** The body unless the member asked for the line on their lock screen. */
export const WEEKLY_PRIVATE = "Your weekly review is ready";
/** Sunday, member's own time. */
export const WEEKLY_TIME = "18:00";

/** How long after the chosen time a push may still go (a restart or a slow run), in minutes. */
const WINDOW_MINUTES: Record<PushKind, number> = { morning: 180, evening: 120, weekly: 180 };
const MAX_ATTEMPTS = 3;
const BACKOFF_MS = 5 * 60_000;
/** A change of timezone must not bring the same kind twice within this long. */
const MIN_GAP_MS = 18 * 3_600_000;
const RECEIPT_DELAY_MS = 15 * 60_000;
const DAY_MS = 86_400_000;
const PAGE_SIZE = 20;
const LANES = 2;

interface Registration {
  token: string; token_type: PushTokenType; timezone: string;
  morning_enabled: boolean; morning_time: string; evening_enabled: boolean; evening_time: string; show_line_on_lock_screen: boolean;
}

/** One claimed push for one member, for all of their devices. */
interface Job { userId: string; date: string; kind: PushKind; attempts: number; messages: PushMessage[] }

export interface PushTickResult { sent: number; retrying: number; failed: number; removedTokens: number }

/** 05:00 local: earlier than this, "today" has barely begun. */
const FIT_NOT_BEFORE_MINUTE = 5 * 60;

const minutesOf = (hhmm: string): number => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

function localMinutes(tz: string, now: Date): number {
  const format = (zone: string) => new Intl.DateTimeFormat("en-GB", { timeZone: zone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(now);
  try {
    return minutesOf(format(tz));
  } catch {
    return minutesOf(format("UTC"));
  }
}

/** Start inclusive, end exclusive; the quiet period may cross midnight. */
export function isQuiet(minute: number, start: number, end: number): boolean {
  if (start === end) return false;
  return start < end ? minute >= start && minute < end : minute >= start || minute < end;
}

/**
 * Sends the two opt-in pushes: the day's headline at the member's morning time and, in the evening, the fit question when
 * today's is not answered. At most one of each per member and local day (claimed before sending, so a restart never
 * repeats one), nothing in quiet hours, nothing for a day after a safety signal. Never logs a token or a message.
 */
export class PushScheduler {
  private timer: NodeJS.Timeout | undefined;
  private loop: Promise<void> | undefined;
  private stopped = true;

  constructor(private readonly d: PushSchedulerDeps) {}

  private now(): Date {
    return this.d.now ? this.d.now() : new Date();
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    const run = async (): Promise<void> => {
      try {
        const r = await this.tick();
        if (r.sent + r.retrying + r.failed + r.removedTokens > 0) this.d.log.info(r, "push run");
      } catch (e) {
        this.logError("push run failed", e);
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

  async tick(): Promise<PushTickResult> {
    const result: PushTickResult = { sent: 0, retrying: 0, failed: 0, removedTokens: 0 };
    await this.checkReceipts(result);
    const expired = await this.d.db.withSystem((q) => q.query("DELETE FROM push_registrations WHERE updated_at < $1::timestamptz RETURNING id", [pushExpiryCutoff(this.now())]));
    result.removedTokens += expired.length;
    const startedByLoop = !this.stopped;
    let claimed = 0;
    let after = "00000000-0000-0000-0000-000000000000";
    while (claimed < this.d.settings.maxPerRun && !(startedByLoop && this.stopped)) {
      const users = await this.d.db.withSystem((q) =>
        q.query<{ user_id: string }>(`SELECT DISTINCT user_id FROM push_registrations WHERE user_id > $1::uuid ORDER BY user_id LIMIT ${PAGE_SIZE}`, [after]));
      if (users.length === 0) break;
      after = users[users.length - 1]!.user_id;
      const jobs: Job[] = [];
      let next = 0;
      const lane = async (): Promise<void> => {
        while (next < users.length && claimed + jobs.length < this.d.settings.maxPerRun) {
          const userId = users[next++]!.user_id;
          try {
            jobs.push(...(await this.jobsFor(userId)));
          } catch (e) {
            this.logError("push not prepared", e, userId);
          }
        }
      };
      await Promise.all(Array.from({ length: LANES }, lane));
      claimed += jobs.length;
      await this.deliver(jobs, result);
      if (users.length < PAGE_SIZE) break;
    }
    return result;
  }

  private async jobsFor(userId: string): Promise<Job[]> {
    // A token belongs to whoever registered it last (someone else signing in on the same phone).
    const regs = await this.d.db.withSystem((q) =>
      q.query<Registration>(
        `SELECT r.token, r.token_type, r.timezone, r.morning_enabled, r.morning_time, r.evening_enabled, r.evening_time, r.show_line_on_lock_screen
         FROM push_registrations r WHERE r.user_id = $1
           AND NOT EXISTS (SELECT 1 FROM push_registrations o WHERE o.token_hash = r.token_hash AND o.user_id <> r.user_id AND o.updated_at > r.updated_at)
         ORDER BY r.updated_at DESC, r.id`,
        [userId],
      ));
    const latest = regs[0];
    if (!latest) return [];
    const now = this.now();
    const minute = localMinutes(latest.timezone, now);
    if (isQuiet(minute, this.d.settings.quietStart, this.d.settings.quietEnd)) return [];
    const jobs: Job[] = [];
    for (const kind of ["morning", "evening"] as const) {
      const devices = regs.filter((r) => (kind === "morning" ? r.morning_enabled : r.evening_enabled));
      if (devices.length === 0) continue;
      // The member's times and timezone are those of the device that registered last among those wanting this kind.
      const settings = devices[0]!;
      const since = minute - minutesOf(kind === "morning" ? settings.morning_time : settings.evening_time);
      if (since < 0 || since >= WINDOW_MINUTES[kind]) continue;
      // "Did today fit?" before the day has happened is not an honest question (PA-13).
      if (kind === "evening" && minute < FIT_NOT_BEFORE_MINUTE) continue;
      const date = localDateIn(latest.timezone, now);
      const job = await this.claim(userId, kind, date);
      if (!job) continue;
      const content = kind === "morning" ? await this.morning(userId) : { title: EVENING_TITLE, body: EVENING_BODY, data: { open: "fit" as const } };
      // Each device has its own lock screen choice. Only one that asked gets the line, on the public channel.
      job.messages = devices.map((r) => ({
        token: r.token, type: r.token_type, ...content,
        ...(kind !== "morning" ? {} : r.show_line_on_lock_screen ? { lockScreen: "public" as const } : { body: MORNING_PRIVATE }),
      }));
      jobs.push(job);
    }
    const weekly = await this.weeklyJob(userId, regs, latest.timezone, minute, now);
    if (weekly) jobs.push(weekly);
    return jobs;
  }

  /** One push on Sunday evening to phones that have either reminder on, once the week's review exists. */
  private async weeklyJob(userId: string, devices: Registration[], timezone: string, minute: number, now: Date): Promise<Job | null> {
    const wanted = devices.filter((r) => r.morning_enabled || r.evening_enabled);
    const since = minute - minutesOf(WEEKLY_TIME);
    const date = localDateIn(timezone, now);
    if (!this.d.review || wanted.length === 0 || since < 0 || since >= WINDOW_MINUTES.weekly || new Date(`${date}T00:00:00Z`).getUTCDay() !== 0) return null;
    let review: { ready: boolean; line: string | null };
    try {
      review = await this.d.review(userId);
    } catch (e) {
      this.logError("review not prepared for push", e, userId);
      return null;
    }
    if (!review.ready) return null;
    const job = await this.claim(userId, "weekly", date);
    if (!job) return null;
    job.messages = wanted.map((r) => ({
      token: r.token, type: r.token_type, title: WEEKLY_TITLE, data: { open: "review" as const },
      ...(r.show_line_on_lock_screen && review.line !== null ? { body: review.line, lockScreen: "public" as const } : { body: WEEKLY_PRIVATE }),
    }));
    return job;
  }

  /** The member's own day (profile timezone) is the one their card and fit answer are filed under. */
  private async readingDate(userId: string): Promise<{ date: string; timezone: string }> {
    const rows = await this.d.db.withUser(userId, (tx) => tx.query<{ timezone: string }>("SELECT timezone FROM user_profiles WHERE user_id=$1", [userId]));
    const timezone = rows[0]?.timezone ?? "UTC";
    return { date: localDateIn(timezone, this.now()), timezone };
  }

  private async claim(userId: string, kind: PushKind, date: string): Promise<Job | null> {
    const now = this.now();
    const reading = await this.readingDate(userId);
    return this.d.db.withUser(userId, async (tx) => {
      // Nothing is pushed for a day after a safety signal (the page itself is withheld then).
      const safety = await tx.query("SELECT 1 FROM safety_events WHERE user_id=$1 AND occurred_at > $2::timestamptz LIMIT 1", [userId, new Date(now.getTime() - DAY_MS)]);
      if (safety.length > 0) return null;
      if (kind === "evening") {
        const answered = await tx.query(
          "SELECT 1 FROM insight_fit f JOIN insights i ON i.user_id=f.user_id AND i.id=f.insight_id WHERE f.user_id=$1 AND i.local_date=$2::date LIMIT 1",
          [userId, reading.date],
        );
        if (answered.length > 0) return null;
      }
      const retry = await tx.query<{ attempts: number }>(
        `UPDATE push_deliveries SET status='claimed', attempts=attempts+1, claimed_at=$4::timestamptz
         WHERE user_id=$1 AND local_date=$2::date AND kind=$3 AND status='retry' AND next_attempt_at <= $4::timestamptz RETURNING attempts`,
        [userId, date, kind, now],
      );
      if (retry[0]) return { userId, date, kind, attempts: retry[0].attempts, messages: [] };
      const inserted = await tx.query(
        `INSERT INTO push_deliveries (user_id, local_date, kind, status, claimed_at)
         SELECT $1, $2::date, $3, 'claimed', $4::timestamptz
         WHERE NOT EXISTS (SELECT 1 FROM push_deliveries WHERE user_id=$1 AND kind=$3 AND claimed_at > $5::timestamptz)
         ON CONFLICT (user_id, local_date, kind) DO NOTHING RETURNING kind`,
        [userId, date, kind, now, new Date(now.getTime() - MIN_GAP_MS)],
      );
      if (inserted.length === 0) return null;
      await tx.query("DELETE FROM push_deliveries WHERE user_id=$1 AND claimed_at < $2::timestamptz", [userId, new Date(now.getTime() - 7 * DAY_MS)]);
      return { userId, date, kind, attempts: 1, messages: [] };
    });
  }

  private async morning(userId: string): Promise<Pick<PushMessage, "title" | "body" | "data">> {
    const { date, timezone } = await this.readingDate(userId);
    try {
      await this.d.prepare?.(userId, timezone);
    } catch (e) {
      this.logError("card not prepared for push", e, userId);
    }
    const rows = await this.d.db.withUser(userId, (tx) =>
      tx.query<{ headline: string | null }>(
        `SELECT today_card->>'headline' AS headline FROM insights WHERE user_id=$1 AND insight_type='daily' AND local_date=$2::date
           AND replaced_at IS NULL AND withdrawn_at IS NULL ORDER BY created_at DESC LIMIT 1`,
        [userId, date],
      ));
    return { title: MORNING_TITLE, body: rows[0]?.headline?.trim() || MORNING_FALLBACK, data: { open: "today" } };
  }

  private async deliver(jobs: Job[], result: PushTickResult): Promise<void> {
    const messages = jobs.flatMap((j) => j.messages);
    if (messages.length === 0) return;
    let results: PushResult[];
    try {
      results = await this.d.sender.send(messages);
    } catch (e) {
      // A sender that threw may have sent some: record a failure rather than risk a repeat.
      this.logError("push send failed", e);
      results = messages.map(() => ({ status: "failed", code: "sender_error" }));
    }
    let at = 0;
    for (const job of jobs) {
      const own = job.messages.map((m) => ({ message: m, outcome: results[at++] ?? ({ status: "failed", code: "no_result" } as const) }));
      try {
        await this.record(job, own, result);
      } catch (e) {
        this.logError("push outcome not recorded", e, job.userId);
      }
    }
  }

  private async record(job: Job, own: { message: PushMessage; outcome: PushResult }[], result: PushTickResult): Promise<void> {
    const now = this.now();
    const waits = own.flatMap(({ outcome }) => (outcome.status === "retry" ? [outcome.retryAfterMs ?? 0] : []));
    // Once one device has it, the others are not retried: a repeat would be worse than a miss.
    const sent = own.some(({ outcome }) => outcome.status === "ok");
    const status = sent ? "sent" : waits.length > 0 && job.attempts < MAX_ATTEMPTS ? "retry" : "failed";
    const next = status === "retry" ? new Date(now.getTime() + Math.max(BACKOFF_MS * 2 ** (job.attempts - 1), ...waits)) : null;
    await this.d.db.withUser(job.userId, async (tx) => {
      await tx.query("UPDATE push_deliveries SET status=$4, next_attempt_at=$5::timestamptz WHERE user_id=$1 AND local_date=$2::date AND kind=$3", [job.userId, job.date, job.kind, status, next]);
      for (const { message, outcome } of own) {
        if (outcome.status === "ok" && outcome.ticketId) {
          await tx.query("INSERT INTO push_tickets (ticket_id, user_id, token_hash, created_at) VALUES ($1,$2,$3,$4::timestamptz) ON CONFLICT (ticket_id) DO NOTHING",
            [outcome.ticketId, job.userId, tokenHash(message.token), now]);
        } else if (outcome.status === "invalid_token") {
          const gone = await tx.query("DELETE FROM push_registrations WHERE user_id=$1 AND token_hash=$2 RETURNING id", [job.userId, tokenHash(message.token)]);
          result.removedTokens += gone.length;
        } else if (outcome.status === "failed") {
          this.d.log.warn({ code: outcome.code, kind: job.kind }, "push not sent");
        }
      }
    });
    if (status === "sent") result.sent++;
    else if (status === "retry") result.retrying++;
    else result.failed++;
  }

  private async checkReceipts(result: PushTickResult): Promise<void> {
    if (!this.d.sender.receipts) return;
    try {
      const now = this.now().getTime();
      const due = await this.d.db.withSystem((q) =>
        q.query<{ ticket_id: string; user_id: string; token_hash: string; created_at: Date }>(
          "SELECT ticket_id, user_id, token_hash, created_at FROM push_tickets WHERE created_at <= $1::timestamptz ORDER BY created_at LIMIT 1000",
          [new Date(now - RECEIPT_DELAY_MS)],
        ));
      if (due.length === 0) return;
      const reports = await this.d.sender.receipts(due.map((t) => t.ticket_id));
      await this.d.db.withSystem(async (q) => {
        for (const t of due) {
          const report = reports.get(t.ticket_id);
          if (report?.status === "invalid_token") {
            const gone = await q.query("DELETE FROM push_registrations WHERE user_id=$1 AND token_hash=$2 RETURNING id", [t.user_id, t.token_hash]);
            result.removedTokens += gone.length;
          }
          // The provider keeps a report for a day; after that there is nothing left to ask.
          if (report || t.created_at.getTime() < now - DAY_MS) await q.query("DELETE FROM push_tickets WHERE ticket_id=$1", [t.ticket_id]);
        }
      });
    } catch (e) {
      this.logError("push receipts not checked", e);
    }
  }

  private logError(message: string, e: unknown, userId?: string): void {
    // Type and code only: provider and driver messages can echo values.
    this.d.log.error({ errName: (e as Error).name, errCode: (e as { code?: string }).code, ...(userId ? { user: pseudonym(userId, this.d.pseudonymSalt) } : {}) }, message);
  }
}
