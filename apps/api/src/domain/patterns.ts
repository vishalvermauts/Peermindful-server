import { createHash, randomUUID } from "node:crypto";
import type { Pattern, PatternDetail, PatternEvidenceView, PatternFeedbackRequest, PatternListQuery, PatternListResponse } from "@peermindful/contracts";
import {
  detectCrisisSignals, enoughForPatterns, inferPatterns, isSensitiveText, normaliseTitle, patternConfidence, PATTERN_MAX_SOURCES, PATTERN_MIN_DAYS, PATTERN_MIN_ENTRIES, PATTERN_PROMPT_VERSION,
  type GenerationBudget, type ModelGateway, type PatternResult, type PatternSource,
} from "@peermindful/intelligence";
import type { EnvelopeCrypto, Sealed } from "../crypto/envelope.js";
import type { Database, UserTx } from "../db/database.js";
import { AppError, notFound } from "../errors.js";
import type { UsageGovernor } from "./agent.js";
import type { ModelAdmission, Release } from "./model-admission.js";
import { userScope } from "./agent.js";
import { audit, decodeCursor, encodeCursor, iso, isoOrNull } from "./common.js";
import { hasConsent } from "./consents.js";
import type { InsightModelRunner } from "./insight-model.js";
import { localDateIn } from "./user-context.js";

/**
 * Patterns (PRD 7.4, 9.3, 9.5). Inference is gated by the `pattern_inference` consent and reads only the user's own
 * check-ins, messages they sent, active goals and memories they kept. It runs at most once per user and local day, in the
 * background, and never holds a database connection while the model works. Revoking the consent deletes every pattern.
 */

const WINDOW_DAYS = 60;
const REVIEW_DAYS = 30;
const CONFIRMED_REVIEW_DAYS = 90;
/** A run still "running" after this long is treated as dead (a restart or crash) and may be replaced. */
const STALE_RUN_MS = 3 * 60_000;
/** After a failed run the same user waits this long before the next attempt. */
const RETRY_AFTER_FAILURE_MS = 30 * 60_000;
const POLL_SECONDS = 5;
const MAX_TEXT = 400;

export interface PatternDeps {
  crypto: EnvelopeCrypto;
  db: Database;
  gateway: ModelGateway | undefined;
  governor: UsageGovernor;
  admission: ModelAdmission;
  budget: GenerationBudget;
  pseudonymSalt: string;
  now: () => Date;
  runner: InsightModelRunner<PatternResult>;
  /** Codes only, never text. */
  onRejected?: (codes: string[]) => void;
  onError?: (name: string) => void;
}

interface Src extends PatternSource { readonly at: Date }

const purposeFor = (messageId: string) => `message.content:${messageId}`;
const clip = (s: string, n = MAX_TEXT): string => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}\u2026` : s);
const checkInText = (r: { mood_label: string | null; energy_label: string | null; note: string | null }): string =>
  [r.mood_label ? `Mood: ${r.mood_label}` : "", r.energy_label ? `Energy: ${r.energy_label}` : "", r.note ?? ""].filter(Boolean).join(". ");

interface Row {
  id: string; title: string; summary: string; reading: string; question: string; status: Pattern["status"]; confidence: number; evidence_ids: string[];
  first_observed_at: Date; last_observed_at: Date; review_after: Date | null; user_correction: string | null; version: number;
}
const COLS = "id, title, summary, reading, question, status, confidence, evidence_ids, first_observed_at, last_observed_at, review_after, user_correction, version";

const toPattern = (r: Row, liveCount: number): Pattern => ({
  id: r.id, title: r.title, summary: r.summary, reading: r.reading, question: r.question, status: r.status, confidence: r.confidence,
  evidence_ids: r.evidence_ids, evidence_count: liveCount, first_observed_at: iso(r.first_observed_at), last_observed_at: iso(r.last_observed_at),
  review_after: isoOrNull(r.review_after), user_correction: r.user_correction, version: r.version,
});

type Kind = PatternEvidenceView["kind"];
interface Live { id: string; kind: Kind; at: Date }

/** Which of the cited records still exist in a state that may be cited. One query, no decryption. */
async function liveEvidence(tx: UserTx, ids: readonly string[]): Promise<Map<string, Live>> {
  if (ids.length === 0) return new Map();
  const rows = await tx.query<Live>(
    `SELECT id, 'check_in' AS kind, created_at AS at FROM check_ins WHERE user_id=$1 AND id = ANY($2::uuid[]) AND (retention_until IS NULL OR retention_until > now())
     UNION ALL SELECT id, 'memory', created_at FROM memory_items WHERE user_id=$1 AND id = ANY($2::uuid[]) AND status='active' AND sensitivity='ordinary_personal_reflection' AND (retention_until IS NULL OR retention_until > now())
     UNION ALL SELECT id, 'goal', created_at FROM goals WHERE user_id=$1 AND id = ANY($2::uuid[])
     UNION ALL SELECT id, 'message', created_at FROM messages WHERE user_id=$1 AND id = ANY($2::uuid[]) AND role='user'`,
    [tx.userId, [...ids]],
  );
  return new Map(rows.map((r) => [r.id, r]));
}

const countLive = (r: Row, live: ReadonlyMap<string, Live>): number => r.evidence_ids.filter((id) => live.has(id)).length;

/** Marks patterns whose evidence fell below two records (deleted sources) or whose unconfirmed review date passed as expired. */
async function expireStale(tx: UserTx, now: Date): Promise<Row[]> {
  const rows = await tx.query<Row>(`SELECT ${COLS} FROM pattern_hypotheses WHERE user_id=$1 AND status <> 'expired' ORDER BY last_observed_at DESC, id DESC LIMIT 200`, [tx.userId]);
  const live = await liveEvidence(tx, [...new Set(rows.flatMap((r) => r.evidence_ids))]);
  const keep: Row[] = [];
  for (const r of rows) {
    const dead = countLive(r, live) < 2 || (r.status === "user_unconfirmed" && r.review_after !== null && r.review_after < now);
    if (dead) {
      await tx.query("UPDATE pattern_hypotheses SET status='expired', version=version+1 WHERE user_id=$1 AND id=$2", [tx.userId, r.id]);
      await audit(tx, tx.userId, "pattern.expired", "pattern", r.id);
    } else keep.push(r);
  }
  return keep;
}

/** Everything the model may see: recent, ordinary, non-crisis records the user wrote. Texts are clipped. */
async function collectSources(tx: UserTx, crypto: EnvelopeCrypto, tz: string, now: Date): Promise<Src[]> {
  const since = new Date(now.getTime() - WINDOW_DAYS * 86_400_000);
  const out: Omit<Src, "key">[] = [];
  const add = (kind: Src["kind"], id: string, at: Date, text: string): void => {
    const t = clip(text.replace(/\s+/g, " ").trim());
    if (t.split(" ").length < 2 || isSensitiveText(t) || detectCrisisSignals(t).length > 0) return;
    out.push({ kind, id, at, date: localDateIn(tz, at), text: t });
  };
  for (const r of await tx.query<{ id: string; created_at: Date; mood_label: string | null; energy_label: string | null; note: string | null }>(
    `SELECT id, created_at, mood_label, energy_label, note FROM check_ins WHERE user_id=$1 AND created_at > $2::timestamptz AND (retention_until IS NULL OR retention_until > now()) ORDER BY created_at DESC LIMIT 60`, [tx.userId, since])) {
    add("check_in", r.id, r.created_at, checkInText(r));
  }
  for (const r of await tx.query<{ id: string; created_at: Date; content_sealed: Sealed }>(
    `SELECT id, created_at, content_sealed FROM messages WHERE user_id=$1 AND role='user' AND created_at > $2::timestamptz ORDER BY created_at DESC LIMIT 60`, [tx.userId, since])) {
    add("message", r.id, r.created_at, await crypto.open<string>(r.content_sealed, tx.userId, purposeFor(r.id)));
  }
  for (const r of await tx.query<{ id: string; created_at: Date; content: string }>(
    `SELECT id, created_at, content FROM memory_items WHERE user_id=$1 AND status='active' AND sensitivity='ordinary_personal_reflection' AND (retention_until IS NULL OR retention_until > now()) AND created_at > $2::timestamptz ORDER BY created_at DESC LIMIT 40`, [tx.userId, since])) {
    add("memory", r.id, r.created_at, r.content);
  }
  for (const r of await tx.query<{ id: string; created_at: Date; title: string; reason: string | null }>(
    `SELECT id, created_at, title, reason FROM goals WHERE user_id=$1 AND status IN ('active','paused') AND created_at > $2::timestamptz ORDER BY created_at DESC LIMIT 20`, [tx.userId, since])) {
    add("goal", r.id, r.created_at, r.reason ? `${r.title}. ${r.reason}` : r.title);
  }
  // Newest records win the budget; the prompt lists them oldest first so the model reads them in order.
  return out.sort((a, b) => b.at.getTime() - a.at.getTime()).slice(0, PATTERN_MAX_SOURCES).sort((a, b) => a.at.getTime() - b.at.getTime()).map((s, i) => ({ ...s, key: `E${i + 1}` }));
}

const fingerprintOf = (sources: readonly Src[]): string =>
  createHash("sha256").update(JSON.stringify(sources.map((s) => [s.id, createHash("sha256").update(s.text).digest("hex")]).sort())).digest("hex");

const titleKey = normaliseTitle;

interface RunRow { id: string; local_date: string; status: "running" | "completed" | "failed"; input_fingerprint: string; started_at: Date; finished_at: Date | null }

export class PatternService {
  private readonly pending = new Set<Promise<void>>();
  constructor(private readonly deps: PatternDeps) {}

  /** Resolves when no background run is in flight (tests, graceful shutdown). */
  async idle(): Promise<void> {
    while (this.pending.size > 0) await Promise.allSettled([...this.pending]);
  }

  /* ------------------------------------------------------------------ list */

  async list(userId: string, q: PatternListQuery): Promise<PatternListResponse> {
    const now = this.deps.now();
    const decided = await this.deps.db.withUser(userId, async (tx) => this.decide(tx, now), { write: true });
    if (decided.start) this.start(userId, decided.start);
    return this.page(decided, q);
  }

  private page(r: { response: PatternListResponse; rows: Row[]; live: Map<string, Live> }, q: PatternListQuery): PatternListResponse {
    const all = r.rows.filter((x) => (q.status ? x.status === q.status : true));
    type K = { c: string; i: string };
    const isKey = (v: unknown): v is K => typeof v === "object" && v !== null && typeof (v as K).c === "string" && typeof (v as K).i === "string";
    const after = q.cursor ? decodeCursor(q.cursor, isKey) : null;
    const rest = after ? all.filter((x) => iso(x.last_observed_at) < after.c || (iso(x.last_observed_at) === after.c && x.id < after.i)) : all;
    const page = rest.slice(0, q.limit);
    const last = page[page.length - 1];
    return { ...r.response, items: page.map((x) => toPattern(x, countLive(x, r.live))), next_cursor: rest.length > q.limit && last ? encodeCursor({ c: iso(last.last_observed_at), i: last.id }) : null };
  }

  /** One short transaction: consent, expiry, the day's run ledger, and whether to start a background run. */
  private async decide(tx: UserTx, now: Date): Promise<{ response: PatternListResponse; rows: Row[]; live: Map<string, Live>; start?: StartArgs }> {
    const base: Omit<PatternListResponse, "state"> = { items: [], next_cursor: null, progress: null, retry_after_seconds: null, last_checked_at: null };
    const empty = { rows: [] as Row[], live: new Map<string, Live>() };
    if (!(await hasConsent(tx, "pattern_inference"))) return { ...empty, response: { ...base, state: "consent_required" } };

    // Serialise decisions for one user so two polls cannot both start a run.
    await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`patterns:${tx.userId}`]);
    const rows = await expireStale(tx, now);
    const live = await liveEvidence(tx, [...new Set(rows.flatMap((r) => r.evidence_ids))]);
    const shown = rows.filter((r) => r.status !== "expired");
    const lastRun = (await tx.query<RunRow>("SELECT id, local_date::text AS local_date, status, input_fingerprint, started_at, finished_at FROM pattern_runs WHERE user_id=$1 ORDER BY started_at DESC LIMIT 1", [tx.userId]))[0];
    const lastDone = (await tx.query<{ finished_at: Date }>("SELECT finished_at FROM pattern_runs WHERE user_id=$1 AND status='completed' ORDER BY started_at DESC LIMIT 1", [tx.userId]))[0];
    const withMeta = (state: PatternListResponse["state"], extra: Partial<PatternListResponse> = {}) => ({
      rows: shown, live, response: { ...base, state, last_checked_at: isoOrNull(lastDone?.finished_at ?? null), ...extra } as PatternListResponse,
    });
    const readyOr = (otherwise: PatternListResponse["state"]) => withMeta(shown.length > 0 ? "ready" : otherwise);

    if (lastRun?.status === "running" && now.getTime() - lastRun.started_at.getTime() < STALE_RUN_MS) return withMeta("analysing", { retry_after_seconds: POLL_SECONDS });
    const tz = (await tx.query<{ timezone: string }>("SELECT timezone FROM user_profiles WHERE user_id=$1", [tx.userId]))[0]?.timezone ?? "UTC";
    const today = localDateIn(tz, now);
    if (lastRun?.status === "completed" && lastRun.local_date === today) return withMeta("ready");
    if (lastRun?.status === "failed" && lastRun.finished_at && now.getTime() - lastRun.finished_at.getTime() < RETRY_AFTER_FAILURE_MS) return readyOr("unavailable");
    if ((await tx.query("SELECT 1 FROM safety_events WHERE user_id=$1 AND occurred_at > $2::timestamptz LIMIT 1", [tx.userId, new Date(now.getTime() - 86_400_000)])).length > 0) return withMeta("ready");

    const sources = await collectSources(tx, this.deps.crypto, tz, now);
    const check = enoughForPatterns(sources);
    if (!check.enough) {
      return shown.length > 0 ? withMeta("ready") : withMeta("not_enough_data", { progress: { have_entries: check.entries, need_entries: PATTERN_MIN_ENTRIES, have_days: check.days, need_days: PATTERN_MIN_DAYS } });
    }
    const fingerprint = fingerprintOf(sources);
    if (lastRun?.status === "completed" && lastRun.input_fingerprint === fingerprint) {
      // Nothing changed since the last check: record the day as checked without a model call.
      await tx.query("INSERT INTO pattern_runs (user_id, local_date, status, input_fingerprint, produced, started_at, finished_at) VALUES ($1,$2::date,'completed',$3,0,$4,$4)", [tx.userId, today, fingerprint, now]);
      return withMeta("ready");
    }
    if (!this.deps.gateway) return readyOr("unavailable");
    try {
      await this.deps.governor.assertAllowed(tx);
    } catch (e) {
      if (e instanceof AppError && e.code === "rate_limited") return readyOr("unavailable");
      throw e;
    }
    await tx.query("UPDATE pattern_runs SET status='failed', finished_at=$2 WHERE user_id=$1 AND status='running'", [tx.userId, now]);
    const runId = randomUUID();
    await tx.query("INSERT INTO pattern_runs (id, user_id, local_date, status, input_fingerprint, started_at) VALUES ($1,$2,$3::date,'running',$4,$5)", [runId, tx.userId, today, fingerprint, now]);
    const suppressed = (await tx.query<{ title_key: string }>("SELECT title_key FROM pattern_suppressions WHERE user_id=$1", [tx.userId])).map((s) => s.title_key);
    const avoid = [...suppressed, ...shown.map((r) => r.title)];
    return { ...withMeta("analysing", { retry_after_seconds: POLL_SECONDS }), start: { runId, sources, fingerprint, avoid, suppressed, today } };
  }

  /* ------------------------------------------------------------ background */

  private start(userId: string, args: StartArgs): void {
    const job = this.run(userId, args).catch((e: unknown) => this.deps.onError?.((e as Error).name ?? "error"));
    const tracked = job.finally(() => { this.pending.delete(tracked); });
    this.pending.add(tracked);
  }

  private async finish(userId: string, runId: string, status: "completed" | "failed", produced: number): Promise<void> {
    await this.deps.db.withUser(userId, (tx) => tx.query("UPDATE pattern_runs SET status=$3, produced=$4, finished_at=$5 WHERE user_id=$1 AND id=$2", [tx.userId, runId, status, produced, this.deps.now()]), { write: true });
  }

  private async run(userId: string, a: StartArgs): Promise<void> {
    const d = this.deps;
    const gateway = d.gateway as ModelGateway;
    let result: PatternResult;
    let release: Release | undefined;
    try {
      const out = await d.runner.run(`${userId}:${a.fingerprint}`, async () => {
        release = await d.admission.acquire(userId, "patterns", d.budget); // refused: the run is marked failed, tried later
        return inferPatterns(a.sources, {
          gateway, budget: d.budget, suppressedTitles: a.suppressed, avoidTitles: a.avoid,
          attribution: { feature: "pattern_inference", userScope: userScope(userId, d.pseudonymSalt), requestId: randomUUID() },
        });
      });
      result = out.result;
      if (out.leader && !result.completed) {
        const codes = [...new Set(result.attempts.flatMap((x) => x.codes))];
        if (codes.length > 0) d.onRejected?.(codes);
      }
    } catch (e) {
      release?.();
      await this.finish(userId, a.runId, "failed", 0);
      if (!(e instanceof AppError)) throw e;
      return;
    }
    await d.db.withUser(userId, async (tx) => {
      const usage = result.usage;
      if (usage.inputTokens + usage.outputTokens > 0) {
        await d.governor.record(tx, { feature: "pattern_inference", units: usage.inputTokens + usage.outputTokens, costMicros: usage.costMicros ?? null, provider: result.provider ?? "unknown", modelId: result.modelId ?? "unknown" });
      }
      // The consent may have been revoked while the model worked: nothing derived from the user's data is stored then.
      if (!(await hasConsent(tx, "pattern_inference"))) {
        await tx.query("DELETE FROM pattern_runs WHERE user_id=$1 AND id=$2", [tx.userId, a.runId]);
        return;
      }
      const existing = new Set((await tx.query<{ title: string }>("SELECT title FROM pattern_hypotheses WHERE user_id=$1 AND status <> 'expired'", [tx.userId])).map((r) => titleKey(r.title)));
      const blocked = new Set((await tx.query<{ title_key: string }>("SELECT title_key FROM pattern_suppressions WHERE user_id=$1", [tx.userId])).map((r) => r.title_key));
      let produced = 0;
      if (result.completed) {
        // A record may have been deleted while the model was working: nothing is written from it.
        const live = await liveEvidence(tx, a.sources.map((s) => s.id));
        for (const p of result.patterns) {
          const key = titleKey(p.title);
          if (existing.has(key) || blocked.has(key) || p.evidence.some((e) => !live.has(e.id))) continue;
          const bySource = new Map(a.sources.map((s) => [s.id, s]));
          const cited = p.evidence.map((e) => bySource.get(e.id)).filter((s): s is Src => s !== undefined);
          const times = cited.map((s) => s.at.getTime());
          const id = randomUUID();
          await tx.query(
            `INSERT INTO pattern_hypotheses (id, user_id, title, summary, reading, question, status, confidence, evidence_ids, first_observed_at, last_observed_at, review_after, prompt_version, generated_on)
             VALUES ($1,$2,$3,$4,$5,$6,'user_unconfirmed',$7,$8::uuid[],$9,$10,$11,$12,$13::date)`,
            [id, tx.userId, p.title, p.summary, p.reading, p.question, patternConfidence(cited.length, new Set(cited.map((s) => s.date)).size), cited.map((s) => s.id),
              new Date(Math.min(...times)), new Date(Math.max(...times)), new Date(d.now().getTime() + REVIEW_DAYS * 86_400_000), PATTERN_PROMPT_VERSION, a.today],
          );
          existing.add(key);
          produced += 1;
          await audit(tx, tx.userId, "pattern.suggested", "pattern", id);
        }
      }
      await tx.query("UPDATE pattern_runs SET status=$3, produced=$4, finished_at=$5 WHERE user_id=$1 AND id=$2", [tx.userId, a.runId, result.completed ? "completed" : "failed", produced, d.now()]);
    }, { write: true }).finally(release);
  }

  /* ----------------------------------------------------------- detail etc. */

  async get(tx: UserTx, id: string): Promise<PatternDetail> {
    const row = (await tx.query<Row>(`SELECT ${COLS} FROM pattern_hypotheses WHERE user_id=$1 AND id=$2`, [tx.userId, id]))[0];
    if (!row || row.status === "expired") throw notFound("Echo");
    const live = await liveEvidence(tx, row.evidence_ids);
    const alive = row.evidence_ids.filter((e) => live.has(e));
    if (alive.length < 2) {
      await tx.query("UPDATE pattern_hypotheses SET status='expired', version=version+1 WHERE user_id=$1 AND id=$2", [tx.userId, id]);
      await audit(tx, tx.userId, "pattern.expired", "pattern", id);
      throw notFound("Echo");
    }
    const evidence = await this.resolve(tx, alive.map((e) => live.get(e) as Live));
    return { ...toPattern(row, alive.length), evidence };
  }

  private async resolve(tx: UserTx, items: Live[]): Promise<PatternEvidenceView[]> {
    const ids = items.map((i) => i.id);
    const check = new Map((await tx.query<{ id: string; mood_label: string | null; energy_label: string | null; note: string | null }>("SELECT id, mood_label, energy_label, note FROM check_ins WHERE user_id=$1 AND id = ANY($2::uuid[])", [tx.userId, ids])).map((r) => [r.id, checkInText(r)]));
    const mem = new Map((await tx.query<{ id: string; content: string }>("SELECT id, content FROM memory_items WHERE user_id=$1 AND id = ANY($2::uuid[])", [tx.userId, ids])).map((r) => [r.id, r.content]));
    const goal = new Map((await tx.query<{ id: string; title: string }>("SELECT id, title FROM goals WHERE user_id=$1 AND id = ANY($2::uuid[])", [tx.userId, ids])).map((r) => [r.id, r.title]));
    const msgRows = await tx.query<{ id: string; content_sealed: Sealed }>("SELECT id, content_sealed FROM messages WHERE user_id=$1 AND id = ANY($2::uuid[])", [tx.userId, ids]);
    const msg = new Map<string, string>();
    for (const r of msgRows) msg.set(r.id, await this.deps.crypto.open<string>(r.content_sealed, tx.userId, purposeFor(r.id)));
    const SOURCE: Record<Kind, string> = { check_in: "Your check-in", message: "Something you wrote in Reflect", memory: "Something you asked PeerMindful to remember", goal: "One of your goals" };
    const text: Record<Kind, Map<string, string>> = { check_in: check, message: msg, memory: mem, goal };
    return items
      .map((i) => ({ id: i.id, kind: i.kind, occurred_at: iso(i.at), source: SOURCE[i.kind], text: clip(text[i.kind].get(i.id) ?? "") }))
      .filter((e) => e.text.length > 0)
      .sort((a, b) => a.occurred_at.localeCompare(b.occurred_at));
  }

  async feedback(tx: UserTx, id: string, req: PatternFeedbackRequest): Promise<Pattern> {
    const row = (await tx.query<Row>(`SELECT ${COLS} FROM pattern_hypotheses WHERE user_id=$1 AND id=$2 AND status <> 'expired'`, [tx.userId, id]))[0];
    if (!row) throw notFound("Echo");
    if (req.feedback === "correct" && (req.correction_text ?? "").trim().length === 0) {
      throw new AppError("validation_failed", "correction_text is required to correct an echo", { issues: [{ path: "correction_text", code: "required" }] });
    }
    const now = this.deps.now();
    if (req.feedback === "confirm") {
      await tx.query("UPDATE pattern_hypotheses SET status='confirmed', reviewed_at=$3, review_after=$4, version=version+1 WHERE user_id=$1 AND id=$2", [tx.userId, id, now, new Date(now.getTime() + CONFIRMED_REVIEW_DAYS * 86_400_000)]);
    } else if (req.feedback === "reject") {
      await tx.query("UPDATE pattern_hypotheses SET status='rejected', reviewed_at=$3, review_after=NULL, version=version+1 WHERE user_id=$1 AND id=$2", [tx.userId, id, now]);
      await tx.query("INSERT INTO pattern_suppressions (user_id, title_key) VALUES ($1,$2) ON CONFLICT DO NOTHING", [tx.userId, titleKey(row.title)]);
    } else {
      await tx.query("UPDATE pattern_hypotheses SET user_correction=$3, reviewed_at=$4, version=version+1 WHERE user_id=$1 AND id=$2", [tx.userId, id, (req.correction_text ?? "").trim(), now]);
    }
    await tx.query("INSERT INTO pattern_feedback (user_id, pattern_id, feedback, correction_text) VALUES ($1,$2,$3,$4)", [tx.userId, id, req.feedback, req.feedback === "correct" ? (req.correction_text ?? "").trim() : null]);
    await audit(tx, tx.userId, `pattern.${req.feedback}`, "pattern", id);
    const next = (await tx.query<Row>(`SELECT ${COLS} FROM pattern_hypotheses WHERE user_id=$1 AND id=$2`, [tx.userId, id]))[0] as Row;
    const live = await liveEvidence(tx, next.evidence_ids);
    return toPattern(next, countLive(next, live));
  }

  async remove(tx: UserTx, id: string): Promise<void> {
    const row = (await tx.query<{ title: string }>("DELETE FROM pattern_hypotheses WHERE user_id=$1 AND id=$2 RETURNING title", [tx.userId, id]))[0];
    if (!row) throw notFound("Echo");
    await tx.query("INSERT INTO pattern_suppressions (user_id, title_key) VALUES ($1,$2) ON CONFLICT DO NOTHING", [tx.userId, titleKey(row.title)]);
    await audit(tx, tx.userId, "pattern.deleted", "pattern", id);
  }
}

interface StartArgs { runId: string; sources: Src[]; fingerprint: string; avoid: string[]; suppressed: string[]; today: string }

/** Revoking `pattern_inference` erases every pattern, its feedback, the run ledger and the suppression list. */
export async function erasePatterns(tx: UserTx): Promise<void> {
  await tx.query("DELETE FROM pattern_hypotheses WHERE user_id=$1", [tx.userId]);
  await tx.query("DELETE FROM pattern_runs WHERE user_id=$1", [tx.userId]);
  await tx.query("DELETE FROM pattern_suppressions WHERE user_id=$1", [tx.userId]);
  await audit(tx, tx.userId, "pattern.erased");
}
