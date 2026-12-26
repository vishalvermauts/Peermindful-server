import { createHash, randomUUID } from "node:crypto";
import type { EngineProfileId } from "@peermindful/contracts/internal";
import type { Config } from "../config.js";
import type { EnvelopeCrypto, Sealed } from "../crypto/envelope.js";
import type { Database, Queryable, UserTx } from "../db/database.js";
import { AppError } from "../errors.js";
import type { CalculationQueue } from "../domain/calculation.js";
import type { ProfilePolicy } from "../domain/engine-access.js";
import { pseudonym } from "../logger.js";
import { pushExpiryCutoff } from "../domain/push.js";
import { toBirthInput, BIRTH_PURPOSE, type BirthInputs } from "../domain/birth-inputs.js";
import { EngineUnavailableError, type BirthInput, type DayOutput, type TimingEngine } from "../engine/timing-engine.js";
import { engineErrorToFailure, PermanentFailure, TransientFailure, type FailureCode } from "./failure.js";

export interface WorkerLog {
  info(o: object, msg: string): void;
  warn(o: object, msg: string): void;
  error(o: object, msg: string): void;
}

export interface WorkerDeps {
  db: Database;
  crypto: EnvelopeCrypto;
  engine: TimingEngine;
  policy: ProfilePolicy;
  queue: CalculationQueue;
  settings: Config["calcWorker"];
  /** True when accounts without an internal role get no profile (CONSUMER_TIMING_PROFILE=none). */
  consumersExcluded: boolean;
  log: WorkerLog;
  pseudonymSalt: string;
  now?: () => Date;
  workerId?: string;
}

interface Claimed {
  id: string;
  user_id: string;
  birth_profile_version: number;
  profile_id: EngineProfileId;
  window_local_date: string | null;
  attempts: number;
}

export type RunOutcome = "succeeded" | "retry" | "failed" | "cancelled" | "abandoned";
export interface TickResult {
  claimed: number;
  outcomes: Record<RunOutcome, number>;
}

type Check = "ok" | "gone" | "lost" | "no_consent" | "stale";
type Opened = { check: Exclude<Check, "ok"> } | { check: "ok"; inputs: BirthInputs; precision: BirthInput["timePrecision"] };

const PERMANENT_CODES: readonly FailureCode[] = ["out_of_ephemeris_range", "birth_timezone_required", "birth_location_required", "birth_time_not_usable", "invalid_birth_input", "profile_not_enabled"];
const MAX_BACKOFF_MS = 3_600_000;
/** After a run exhausts its retries, the rolling horizon waits this long before queueing another. */
const FAILED_COOLDOWN_MS = 6 * 3_600_000;

const emptyOutcomes = (): Record<RunOutcome, number> => ({ succeeded: 0, retry: 0, failed: 0, cancelled: 0, abandoned: 0 });
const yieldToLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * In-process calculation worker behind the CalculationQueue table (vault.calculation_runs). It owns nothing the
 * queue does not already persist, so it can move to its own process without changing the API.
 *
 * Guarantees:
 * - Claim is a single UPDATE ... FOR UPDATE SKIP LOCKED, so two workers never process the same run.
 * - Birth inputs are opened only inside the vault role (`tx.vault`) and live in memory for the computation.
 * - Only `toExpressionThemes` output reaches the database. The internal trace is never read here.
 * - Before every day and before commit the run re-checks that it still exists, is still ours, consent is still
 *   open and the inputs are unchanged. Otherwise it stops, writes nothing and purges what it could have produced.
 * - Failures: permanent codes fail at once; transient ones retry with exponential backoff up to `maxAttempts`.
 * - Concurrency is bounded by `settings.concurrency`; each tick claims at most that many runs.
 */
export class CalculationWorker {
  private readonly id: string;
  private timer: NodeJS.Timeout | undefined;
  private loop: Promise<void> | undefined;
  private stopped = true;
  private lastMaintenance = 0;

  constructor(private readonly d: WorkerDeps) {
    this.id = d.workerId ?? `w-${randomUUID().slice(0, 8)}`;
  }

  private now(): Date {
    return this.d.now ? this.d.now() : new Date();
  }

  /** Starts the polling loop. Safe to call once; `stop()` waits for in-flight runs. */
  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    const run = async (): Promise<void> => {
      try {
        const r = await this.tick();
        if (r.claimed > 0) this.d.log.info({ worker: this.id, claimed: r.claimed, outcomes: r.outcomes }, "calculation tick");
      } catch (e) {
        this.d.log.error({ worker: this.id, errName: (e as Error).name, errCode: (e as { code?: string }).code }, "calculation tick failed");
      }
      if (!this.stopped) {
        this.timer = setTimeout(() => {
          this.loop = run();
        }, this.d.settings.pollMs);
        this.timer.unref();
      }
    };
    this.loop = run();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    await this.loop;
  }

  /** Runs ticks until nothing more is due. For tests and one-shot CLIs. */
  async drain(maxTicks = 100): Promise<TickResult> {
    const total: TickResult = { claimed: 0, outcomes: emptyOutcomes() };
    for (let i = 0; i < maxTicks; i++) {
      const r = await this.tick();
      total.claimed += r.claimed;
      for (const k of Object.keys(r.outcomes) as RunOutcome[]) total.outcomes[k] += r.outcomes[k];
      if (r.claimed === 0) break;
    }
    return total;
  }

  /** One scheduling round: maintenance (at most once per refresh interval), then claim and process due runs. */
  async tick(): Promise<TickResult> {
    const nowMs = this.now().getTime();
    if (nowMs - this.lastMaintenance >= this.d.settings.refreshIntervalMs) {
      this.lastMaintenance = nowMs;
      await this.maintain();
    }
    await this.recoverStale();
    const claimed = await this.claim(this.d.settings.concurrency);
    const outcomes = emptyOutcomes();
    const results = await Promise.all(claimed.map((run) => this.processSafely(run)));
    for (const o of results) outcomes[o]++;
    return { claimed: claimed.length, outcomes };
  }

  /* ---------------------------------------------------------------- claim */

  private async claim(limit: number): Promise<Claimed[]> {
    const now = this.now();
    return this.d.db.withSystem((q) =>
      q.query<Claimed>(
        `UPDATE vault.calculation_runs SET status='running', attempts = attempts + 1, locked_at = $1::timestamptz, locked_by = $2
         WHERE id IN (
           SELECT id FROM vault.calculation_runs WHERE status='queued' AND next_attempt_at <= $1::timestamptz
           ORDER BY next_attempt_at, created_at LIMIT $3 FOR UPDATE SKIP LOCKED)
         RETURNING id, user_id, birth_profile_version, profile_id, window_local_date::text AS window_local_date, attempts`,
        [now, this.id, limit],
      ),
    );
  }

  /** A worker that died mid-run leaves `running` rows. After the lease they return to the queue or fail at the cap. */
  private async recoverStale(): Promise<void> {
    const cutoff = new Date(this.now().getTime() - this.d.settings.leaseMs);
    await this.d.db.withSystem(async (q) => {
      await q.query(
        `UPDATE vault.calculation_runs SET status='failed', error_code='lease_expired', finished_at=$1::timestamptz, locked_at=NULL, locked_by=NULL
         WHERE status='running' AND locked_at < $2::timestamptz AND attempts >= $3`,
        [this.now(), cutoff, this.d.settings.maxAttempts],
      );
      await q.query(
        `UPDATE vault.calculation_runs SET status='queued', locked_at=NULL, locked_by=NULL, next_attempt_at=$1::timestamptz
         WHERE status='running' AND locked_at < $2::timestamptz AND attempts < $3`,
        [this.now(), cutoff, this.d.settings.maxAttempts],
      );
    });
  }

  /* -------------------------------------------------------------- process */

  private async processSafely(run: Claimed): Promise<RunOutcome> {
    const label = { worker: this.id, run: run.id, user: pseudonym(run.user_id, this.d.pseudonymSalt), attempt: run.attempts };
    try {
      const outcome = await this.process(run);
      this.d.log.info({ ...label, outcome }, "calculation run finished");
      return outcome;
    } catch (e) {
      const failure = this.classify(e);
      const permanent = failure instanceof PermanentFailure;
      const exhausted = !permanent && run.attempts >= this.d.settings.maxAttempts;
      this.d.log.warn({ ...label, code: failure.failureCode, permanent, exhausted, errName: (e as Error).name }, "calculation run failed");
      if (permanent || exhausted) {
        await this.finish(run, "failed", failure.failureCode);
        return "failed";
      }
      const delay = Math.min(this.d.settings.retryBaseMs * 2 ** (run.attempts - 1), MAX_BACKOFF_MS);
      await this.d.db.withSystem((q) =>
        q.query(
          `UPDATE vault.calculation_runs SET status='queued', error_code=$3, locked_at=NULL, locked_by=NULL, next_attempt_at=$4::timestamptz
           WHERE id=$1 AND locked_by=$2 AND status='running'`,
          [run.id, this.id, failure.failureCode, new Date(this.now().getTime() + delay)],
        ),
      );
      return "retry";
    }
  }

  private classify(e: unknown): PermanentFailure | TransientFailure {
    if (e instanceof PermanentFailure || e instanceof TransientFailure) return e;
    if (e instanceof EngineUnavailableError) return new TransientFailure("engine_unavailable", { cause: e });
    if (e instanceof AppError && e.code === "unavailable") return new TransientFailure("key_provider_unavailable", { cause: e });
    // Sealed data that fails authentication is not retryable, but anything else unknown is treated as an engine
    // or storage fault. The message is deliberately not logged: driver and engine errors can echo values.
    if ((e as Error).name === "EphemerisFailure") return new TransientFailure("engine_failure", { cause: e });
    return new TransientFailure("storage_failure", { cause: e });
  }

  private async process(run: Claimed): Promise<RunOutcome> {
    await this.d.engine.ready();

    /* A: verify and read inputs, decrypting only inside the vault role. */
    const prep = await this.d.db.withUser(run.user_id, async (tx) => {
      const profile = await this.d.policy.resolve(tx, tx.userId);
      const read = await tx.vault(async (q): Promise<Opened> => {
        const check = await this.check(q, run);
        if (check !== "ok") return { check };
        const row = (await q.query<{ inputs_sealed: Sealed; time_precision: BirthInput["timePrecision"] }>("SELECT inputs_sealed, time_precision FROM vault.birth_profiles WHERE user_id=$1", [tx.userId]))[0];
        if (!row) return { check: "gone" };
        const inputs = await this.d.crypto.open<BirthInputs>(row.inputs_sealed, tx.userId, BIRTH_PURPOSE);
        return { check: "ok", inputs, precision: row.time_precision };
      });
      const tz = (await tx.query<{ timezone: string }>("SELECT timezone FROM user_profiles WHERE user_id=$1", [tx.userId]))[0]?.timezone ?? "UTC";
      return { profile, read, tz };
    });

    const read = prep.read;
    if (read.check !== "ok") return this.abort(run, read.check);
    if (prep.profile !== run.profile_id) {
      await this.finish(run, "cancelled", "profile_not_enabled");
      return "cancelled";
    }

    /* B: compute (no transaction held). The engine is deterministic and synchronous per day. */
    const birth = toBirthInput(this.d.engine, read.inputs, read.precision);
    if (!this.d.engine.isValidTimezone(prep.tz)) throw new PermanentFailure("invalid_birth_input");
    const natal = this.d.engine.prepare(run.profile_id, birth);
    if (!natal.ok) throw new PermanentFailure(engineErrorToFailure(natal.code));
    const startDate = run.window_local_date ?? this.d.engine.localDate(this.now().getTime(), prep.tz);
    const days: DayOutput[] = [];
    for (let i = 0; i < this.d.settings.horizonDays; i++) {
      const check = await this.d.db.withSystem((q) => this.check(q, run));
      if (check !== "ok") return this.abort(run, check);
      const out = await this.d.engine.day(natal.value, { date: this.d.engine.addDays(startDate, i), ianaTz: prep.tz });
      if (!out.ok) throw new PermanentFailure(engineErrorToFailure(out.code));
      days.push(out.value);
      await yieldToLoop();
    }

    /* C: commit atomically under the per-user write lock, after re-verifying that nothing changed. */
    return this.d.db.withUser(
      run.user_id,
      async (tx) => {
        const profile = await this.d.policy.resolve(tx, tx.userId);
        return tx.vault(async (q) => {
          const check = await this.check(q, run);
          if (check !== "ok") return { check } as const;
          if (profile !== run.profile_id) return { check: "profile" } as const;
          await this.writeContexts(q, run, days, prep.tz, read.precision, startDate);
          return { check: "ok" } as const;
        });
      },
      { write: true },
    ).then(async (r) => {
      if (r.check === "ok") return "succeeded" as const;
      if (r.check === "profile") {
        await this.finish(run, "cancelled", "profile_not_enabled");
        return "cancelled" as const;
      }
      return this.abort(run, r.check);
    });
  }

  /** The run still exists, is ours, consent is still open and the birth inputs are the version it was queued for. */
  private async check(q: Queryable, run: Claimed): Promise<Check> {
    const r = (
      await q.query<{ status: string; locked_by: string | null; consented: boolean; birth_version: number | null }>(
        `SELECT r.status, r.locked_by,
                EXISTS (SELECT 1 FROM public.timing_consents c WHERE c.user_id = r.user_id AND c.revoked_at IS NULL) AS consented,
                (SELECT b.version FROM vault.birth_profiles b WHERE b.user_id = r.user_id) AS birth_version
         FROM vault.calculation_runs r WHERE r.id=$1 AND r.user_id=$2`,
        [run.id, run.user_id],
      )
    )[0];
    if (!r) return "gone";
    if (r.status !== "running" || r.locked_by !== this.id) return "lost";
    if (!r.consented) return "no_consent";
    if (r.birth_version !== run.birth_profile_version) return "stale";
    return "ok";
  }

  /** Stop without writing results. For revoked consent, also purge any derived rows for the user. */
  private async abort(run: Claimed, why: Exclude<Check, "ok">): Promise<RunOutcome> {
    if (why === "no_consent") {
      await this.d.db.withUser(
        run.user_id,
        (tx) =>
          tx.vault(async (q) => {
            await q.query("DELETE FROM vault.timing_contexts WHERE user_id=$1", [run.user_id]);
          }),
        { write: true },
      );
      await this.finish(run, "cancelled", "consent_revoked");
      return "cancelled";
    }
    if (why === "stale") {
      await this.finish(run, "cancelled", "inputs_changed");
      return "cancelled";
    }
    // gone: the run was erased (consent revoked, profile deleted/corrected, account deleted). lost: another party owns it.
    return "abandoned";
  }

  private async finish(run: Claimed, status: "failed" | "cancelled", code: FailureCode): Promise<void> {
    await this.d.db.withSystem((q) =>
      q.query(
        `UPDATE vault.calculation_runs SET status=$3, error_code=$4, finished_at=$5::timestamptz, locked_at=NULL, locked_by=NULL
         WHERE id=$1 AND locked_by=$2 AND status='running'`,
        [run.id, this.id, status, code, this.now()],
      ),
    );
  }

  private async writeContexts(q: Queryable, run: Claimed, days: DayOutput[], tz: string, precision: BirthInput["timePrecision"], startDate: string): Promise<void> {
    const now = this.now();
    for (const day of days) {
      const localDate = day.window.start.slice(0, 10);
      const end = new Date(day.window.end);
      await q.query(
        `INSERT INTO vault.timing_contexts (user_id, run_id, window_start, window_end, tz_id, themes, expires_at, profile_id, local_date, provenance, limitations)
         VALUES ($1,$2,$3::timestamptz,$4::timestamptz,$5,$6::jsonb,$7::timestamptz,$8,$9::date,$10::jsonb,$11::jsonb)
         ON CONFLICT (user_id, profile_id, local_date, tz_id) DO UPDATE SET
           run_id=EXCLUDED.run_id, window_start=EXCLUDED.window_start, window_end=EXCLUDED.window_end, themes=EXCLUDED.themes,
           expires_at=EXCLUDED.expires_at, provenance=EXCLUDED.provenance, limitations=EXCLUDED.limitations`,
        [
          run.user_id, run.id, day.window.start, day.window.end, tz, JSON.stringify(day.themes), new Date(end.getTime() + 86_400_000),
          run.profile_id, localDate,
          JSON.stringify({ ...day.provenance, run_id: run.id, calculated_at: now.toISOString() }),
          JSON.stringify(precision === "exact" ? [] : ["birth_time_not_exact"]),
        ],
      );
    }
    const first = days[0] as DayOutput;
    const done = await q.query<{ id: string }>(
      `UPDATE vault.calculation_runs SET status='succeeded', error_code=NULL, finished_at=$3::timestamptz, locked_at=NULL, locked_by=NULL,
         engine_id=$4, engine_version=$5, data_version=$6, instant_utc=$7::timestamptz, ruleset_version=$8, settings_hash=$9,
         window_local_date=$10::date, window_tz=$11, horizon_days=$12
       WHERE id=$1 AND locked_by=$2 AND status='running' RETURNING id`,
      [run.id, this.id, now, first.provenance.engine_id, first.provenance.engine_version, first.provenance.data_version, first.provenance.instant_utc, first.provenance.ruleset_version, first.provenance.settings_hash, startDate, tz, days.length],
    );
    if (done.length !== 1) throw new TransientFailure("storage_failure");
  }

  /* ---------------------------------------------------------- maintenance */

  /**
   * Housekeeping, at most once per refresh interval: expired contexts, expired check-ins, contexts of accounts that
   * are no longer entitled, stored copy of periods that have ended, and the rolling horizon (enqueue a run when the next days are not covered yet).
   */
  async maintain(): Promise<{ purgedContexts: number; purgedCheckIns: number; purgedCopy: number; enqueued: number }> {
    const now = this.now();
    const purged = await this.d.db.withSystem(async (q) => {
      const ctx = await q.query<{ id: string }>("DELETE FROM vault.timing_contexts WHERE expires_at IS NOT NULL AND expires_at < $1::timestamptz RETURNING id", [now]);
      let unentitled = 0;
      if (this.d.consumersExcluded) {
        const r = await q.query<{ id: string }>(
          `DELETE FROM vault.timing_contexts c WHERE NOT EXISTS (SELECT 1 FROM public.admin_roles a WHERE a.user_id=c.user_id AND a.role IN ('internal_tester','founder')) RETURNING c.id`,
        );
        unentitled = r.length;
      }
      const ci = await q.query<{ id: string }>("DELETE FROM check_ins WHERE retention_until IS NOT NULL AND retention_until < $1::timestamptz RETURNING id", [now]);
      // A phone that has not registered again in 30 days (a session that ended without sign-out) is forgotten.
      await q.query("DELETE FROM push_registrations WHERE updated_at < $1::timestamptz", [pushExpiryCutoff(now)]);
      // Copy of a period that ended (with two days' margin for every time zone) is no longer shown (migration 0012).
      const copy = await q.query<{ user_id: string }>(
        "DELETE FROM public.personal_copy WHERE valid_until IS NOT NULL AND valid_until < ($1::timestamptz - interval '2 days')::date RETURNING user_id",
        [now],
      );
      return { purgedContexts: ctx.length + unentitled, purgedCheckIns: ci.length, purgedCopy: copy.length };
    });
    const enqueued = await this.refreshHorizon();
    return { ...purged, enqueued };
  }

  /** Enqueues a run for each entitled user whose next `horizonDays` days have no contexts yet. Idempotent per day. */
  async refreshHorizon(): Promise<number> {
    // The horizon uses the engine's calendar helpers. Right after start-up the engine may still be loading; without this
    // wait the first maintenance failed and the horizon waited a whole refresh interval (A61). An engine that cannot load
    // schedules nothing here; queued runs meet the same fault in `process` and are retried there.
    try {
      await this.d.engine.ready();
    } catch (e) {
      if (e instanceof EngineUnavailableError) return 0;
      throw e;
    }
    const now = this.now();
    const H = this.d.settings.horizonDays;
    return this.d.db.withSystem(async (q) => {
      const candidates = await q.query<{ user_id: string; version: number; tz: string | null }>(
        `SELECT bp.user_id, bp.version, (SELECT p.timezone FROM public.user_profiles p WHERE p.user_id = bp.user_id) AS tz
         FROM vault.birth_profiles bp
         WHERE EXISTS (SELECT 1 FROM public.timing_consents c WHERE c.user_id = bp.user_id AND c.revoked_at IS NULL)
           AND NOT EXISTS (SELECT 1 FROM vault.calculation_runs r WHERE r.user_id = bp.user_id AND r.birth_profile_version = bp.version AND r.status IN ('queued','running'))
           ${this.d.consumersExcluded ? "AND EXISTS (SELECT 1 FROM public.admin_roles a WHERE a.user_id = bp.user_id AND a.role IN ('internal_tester','founder'))" : ""}
         ORDER BY bp.user_id LIMIT 500`,
      );
      let enqueued = 0;
      for (const c of candidates) {
        const profile = await this.d.policy.resolve(q, c.user_id);
        if (!profile) continue;
        const tz = c.tz ?? "UTC";
        if (!this.d.engine.isValidTimezone(tz)) continue;
        // Inputs that can never compute (bad birth data, out of range) are not retried every day: the user must correct them.
        const last = (
          await q.query<{ status: string; error_code: string | null; finished_at: Date | null }>(
            "SELECT status, error_code, finished_at FROM vault.calculation_runs WHERE user_id=$1 AND birth_profile_version=$2 AND profile_id=$3 ORDER BY created_at DESC, id DESC LIMIT 1",
            [c.user_id, c.version, profile],
          )
        )[0];
        if (last && (last.status === "cancelled" || (last.status === "failed" && PERMANENT_CODES.includes(last.error_code as FailureCode)))) continue;
        if (last?.status === "failed" && last.finished_at && now.getTime() - last.finished_at.getTime() < FAILED_COOLDOWN_MS) continue;
        const today = this.d.engine.localDate(now.getTime(), tz);
        const last_day = this.d.engine.addDays(today, H - 1);
        const covered = await q.query<{ n: string }>(
          "SELECT count(DISTINCT local_date)::text AS n FROM vault.timing_contexts WHERE user_id=$1 AND profile_id=$2 AND tz_id=$3 AND local_date BETWEEN $4::date AND $5::date",
          [c.user_id, profile, tz, today, last_day],
        );
        if (Number(covered[0]?.n ?? "0") >= H) continue;
        await this.d.queue.enqueue(q, {
          run_id: randomUUID(),
          user_id: c.user_id,
          profile_id: profile,
          birth_profile_version: c.version,
          idempotency_key: createHash("sha256").update(`${c.user_id}|${c.version}|${profile}|${tz}|${today}|daily`).digest("hex"),
          reason: "daily_window",
          window: { local_date: today, timezone: tz },
        });
        enqueued++;
      }
      return enqueued;
    });
  }
}

export type { UserTx };
