import { AppError } from "../errors.js";

/**
 * Bounds the model calls made for the daily insight (rule 04: explicit in-flight limits). One runner per process.
 *
 * - `maxInFlight` caps concurrent model calls. When every slot is taken a new call is refused at once with a typed 503
 *   `unavailable` (reason `insight_capacity`, `retry_after_seconds`), which clients already treat as retryable.
 *   Nothing waits in a queue, so no request holds memory or a socket for longer than the model timeout.
 * - Calls for the same key (user, date, input fingerprint) share one flight: concurrent requests in this process make
 *   one model call. Only the leader consumes a slot and records usage; followers reuse its result.
 * - Two runners may share one `FlightTable` while keeping their own slot limits: the morning pre-generation job and the
 *   user's own open then make one call for the same card, not two (KI-071).
 *
 * The runner never touches the database: callers must not hold a transaction while awaiting `run`.
 */
/** In-progress model calls by key. Shared between runners that produce the same result for the same key. */
export type FlightTable<T> = Map<string, Promise<T>>;

export class InsightModelRunner<T> {
  private active = 0;

  constructor(
    readonly maxInFlight: number,
    private readonly retryAfterSeconds = 5,
    private readonly flights: FlightTable<T> = new Map(),
  ) {}

  get inFlight(): number {
    return this.active;
  }

  async run(key: string, call: () => Promise<T>): Promise<{ result: T; leader: boolean }> {
    const shared = this.flights.get(key);
    if (shared) return { result: await shared, leader: false };
    if (this.active >= this.maxInFlight) {
      throw new AppError("unavailable", "Today's insight is busy right now. Please try again shortly.", {
        reason: "insight_capacity", retry_after_seconds: this.retryAfterSeconds,
      });
    }
    this.active += 1;
    const flight = call();
    this.flights.set(key, flight);
    try {
      return { result: await flight, leader: true };
    } finally {
      this.active -= 1;
      this.flights.delete(key);
    }
  }
}
