import type { Config } from "../config.js";
import type { Database } from "../db/database.js";
import type { WorkerLog } from "./calculation-worker.js";

/**
 * Tells the operator that "Report this" reports are waiting (KI-130). Once per UTC day it logs how many arrived the day
 * before and, when a webhook is configured, posts the same count. Only a date and a number leave: no member id, content id,
 * reason or note. Reports themselves are read locally with admin/inbox-cli.ts.
 * Per process: a restart reports the previous day again.
 */
export class ReportAlertWorker {
  private timer: NodeJS.Timeout | undefined;
  private loop: Promise<void> | undefined;
  private stopped = true;
  private logged: string | undefined;
  private sent: string | undefined;

  constructor(private readonly d: { db: Database; settings: Config["reportAlert"]; log: WorkerLog; now?: () => Date; fetch?: typeof fetch }) {}

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    const run = async (): Promise<void> => {
      await this.tick();
      if (!this.stopped) {
        this.timer = setTimeout(() => { this.loop = run(); }, this.d.settings.intervalMs);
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

  /** Reports the previous UTC day once. Never throws; a failed webhook is tried again on the next tick. */
  async tick(): Promise<void> {
    const now = this.d.now ? this.d.now() : new Date();
    const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    const start = new Date(end.getTime() - 86_400_000);
    const day = start.toISOString().slice(0, 10);
    const url = this.d.settings.webhookUrl;
    if (this.logged === day && (url === undefined || this.sent === day)) return;
    try {
      const count = (await this.d.db.withSystem((q) =>
        q.query<{ n: number }>("SELECT count(*)::int AS n FROM content_reports WHERE created_at >= $1::timestamptz AND created_at < $2::timestamptz", [start, end])))[0]!.n;
      if (this.logged !== day) {
        this.d.log.info({ day, newReports: count }, "content reports");
        this.logged = day;
      }
      if (url === undefined || this.sent === day) return;
      if (count > 0) {
        const res = await (this.d.fetch ?? fetch)(url, {
          method: "POST", redirect: "error", signal: AbortSignal.timeout(10_000),
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ service: "peermindful-api", event: "content_reports.daily", day, new_reports: count }),
        });
        if (!res.ok) throw new Error(`webhook answered ${res.status}`);
      }
      this.sent = day;
    } catch (e) {
      // The name only: the address may hold a secret, and driver messages can echo values.
      this.d.log.error({ errName: (e as Error).name }, "content report alert failed");
    }
  }
}
