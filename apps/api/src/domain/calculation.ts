import type { CalculationJob } from "@peermindful/contracts/internal";
import type { Queryable } from "../db/database.js";

/**
 * Calculation job interface (API side). After birth inputs change, the API calls `enqueue` inside the same
 * transaction. The in-process worker (src/worker/calculation-worker.ts) claims queued runs, decrypts inputs inside
 * the vault role, calls `@peermindful/astro-engine`, writes expression-safe `vault.timing_contexts` and sets the run
 * status. The worker is the only consumer of this table, so it can move to a separate process unchanged.
 */
export interface CalculationQueue {
  /** Idempotent on (user_id, idempotency_key): enqueueing the same job twice creates one run. `q` runs as pm_vault. */
  enqueue(q: Queryable, job: CalculationJob): Promise<void>;
}

/** Persists runs in vault.calculation_runs for a worker to claim. */
export class DbCalculationQueue implements CalculationQueue {
  /**
   * `ruleset_version` and `settings_hash` are placeholders until the worker records the real values from the
   * engine's provenance when the run completes ("pending" never appears on a succeeded run).
   */
  async enqueue(q: Queryable, job: CalculationJob): Promise<void> {
    await q.query(
      `INSERT INTO vault.calculation_runs (id, user_id, birth_profile_version, profile_id, ruleset_version, window_local_date, window_tz, settings_hash, idempotency_key)
       VALUES ($1,$2,$3,$4,'pending',$5,$6,'pending',$7) ON CONFLICT (user_id, idempotency_key) DO NOTHING`,
      [job.run_id, job.user_id, job.birth_profile_version, job.profile_id, job.window?.local_date ?? null, job.window?.timezone ?? null, job.idempotency_key],
    );
  }
}
