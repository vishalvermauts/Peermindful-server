import type { GenerationBudget } from "@peermindful/intelligence";
import type { Database } from "../db/database.js";
import { AppError } from "../errors.js";
import type { UsageGovernor } from "./agent.js";

/**
 * Admission to the model, for every feature that calls it (KI-124, rules 04 and 18). One per process.
 *
 * A generation (all the attempts of one page or reply) holds one permit:
 *  - a process-wide limit on generations at once, with a bounded wait queue and a longest wait;
 *  - per member: a limit on generations at once, and one per kind of page, so one member cannot fan out. Waiting counts;
 *  - a reservation of the member's daily token budget, held until the permit is released. Release it only after the
 *    usage has been recorded, so there is no moment when neither is counted.
 * A full queue, a long wait or a member at their limit is a 503 `unavailable` with reason `model_busy`.
 * `acquire` opens a short transaction: never call it while holding one.
 */
export interface AdmissionSettings {
  maxInFlight: number;
  maxQueue: number;
  queueTimeoutMs: number;
  maxPerMember: number;
}

export type ModelJob = "companion" | "today" | "time_machine" | "chapter" | "weekly_review" | "nature" | "nature_essay" | "outlook" | "people" | "patterns";

/** Generations of one kind a member may have at once: one, except chapters (one written ahead and one being opened). */
const PER_JOB: Partial<Record<ModelJob, number>> = { chapter: 2 };
const RETRY_AFTER_SECONDS = 5;

export type Release = () => void;

const busy = () => new AppError("unavailable", "The assistant is busy right now. Please try again shortly.", { reason: "model_busy", retry_after_seconds: RETRY_AFTER_SECONDS });

/** True when a generation was not admitted (busy, or the daily budget is taken): nothing was called or spent. */
export const isNotAdmitted = (e: unknown): boolean =>
  e instanceof AppError && (e.details?.["reason"] === "model_busy" || e.details?.["reason"] === "daily_budget");

export class ModelAdmission {
  private active = 0;
  private readonly queue: (() => void)[] = [];
  /** Running and waiting generations per member. Holds only members with at least one. */
  private readonly members = new Map<string, ModelJob[]>();

  constructor(private readonly settings: AdmissionSettings, private readonly db: Database, private readonly governor: UsageGovernor) {}

  get inFlight(): number {
    return this.active;
  }
  get waiting(): number {
    return this.queue.length;
  }

  async acquire(userId: string, job: ModelJob, budget: GenerationBudget): Promise<Release> {
    const jobs = this.members.get(userId) ?? [];
    if (jobs.length >= this.settings.maxPerMember || jobs.filter((j) => j === job).length >= (PER_JOB[job] ?? 1)) throw busy();
    if (this.active >= this.settings.maxInFlight && this.queue.length >= this.settings.maxQueue) throw busy();
    this.members.set(userId, [...jobs, job]);
    let slot = false;
    let held: Release | undefined;
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      held?.();
      const left = this.members.get(userId) ?? [];
      left.splice(left.indexOf(job), 1);
      if (left.length === 0) this.members.delete(userId);
      if (!slot) return;
      const next = this.queue.shift();
      if (next) next(); // the slot passes to the longest-waiting generation
      else this.active -= 1;
    };
    try {
      await this.slot();
      slot = true;
      const reserve = this.governor.reserve?.bind(this.governor);
      if (reserve) held = await this.db.withUser(userId, (tx) => reserve(tx, budget.maxInputTokens + budget.maxOutputTokens));
      return release;
    } catch (e) {
      release();
      throw e;
    }
  }

  private slot(): Promise<void> {
    if (this.active < this.settings.maxInFlight) {
      this.active += 1;
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const start = (): void => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        this.queue.splice(this.queue.indexOf(start), 1);
        reject(busy());
      }, this.settings.queueTimeoutMs);
      this.queue.push(start);
    });
  }
}
