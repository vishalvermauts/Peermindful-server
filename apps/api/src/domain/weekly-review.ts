import { randomUUID } from "node:crypto";
import { IsoDate } from "@peermindful/contracts";
import type {
  Review, ReviewAheadDay, ReviewAnswers, ReviewAnswersRequest, ReviewStep, WeeklyReview, WeeklyReviewState,
} from "@peermindful/contracts";
import {
  WEEKLY_REVIEW_MIN_DAYS, authoredWeeklyReview, dayFlavour, deriveDayOutlook, generateWeeklyReview, loggedDates, sanitiseUserText, weekScore,
  type AheadDayRecord, type GenerationBudget, type ModelGateway, type WeekDayRecord, type WeekMaterial, type WeeklyReviewResult, type WeeklyReviewText,
} from "@peermindful/intelligence";
import type { Database, UserTx } from "../db/database.js";
import { AppError, notFound } from "../errors.js";
import { userScope, type UsageGovernor } from "./agent.js";
import { audit, iso } from "./common.js";
import { hasConsent } from "./consents.js";
import { isNotAdmitted, type ModelAdmission, type Release } from "./model-admission.js";
import { readLayers, type LayerDeps } from "./personal-layers.js";
import { inferLifeArea, loadTimingDays, localDateIn } from "./user-context.js";

/**
 * The weekly review (PM-REV-001). A week is Monday to Sunday and closes on Sunday at 17:00 local. Its review is written
 * when first opened, stored and reused. It is written again only when asked, when a record behind it has gone, when
 * memory use was switched, or when noticeably more has been recorded for that week. The day-by-day facts are read from
 * the member's records each time; only the prose is stored.
 * Cost (rule 18): at most three model calls per review, `WEEKLY_REVIEW_DAILY_CAP` reviews written per member and day, and
 * the shared daily token budget. The model call holds no transaction.
 */

export const WEEKLY_REVIEW_DAILY_CAP = 3;
/** Local hour on Sunday from which the week counts as closed. */
export const WEEK_CLOSES_HOUR = 17;
/** A stored authored review is kept this long before writing is tried again. */
const CATALOGUE_RETRY_MS = 6 * 3_600_000;
const MIN_OUTPUT_TOKENS = 3000;
const MIN_TIMEOUT_MS = 45_000;
const DAY_MS = 86_400_000;

export interface WeeklyReviewDeps extends LayerDeps {
  db: Database;
  gateway: ModelGateway | undefined;
  governor: UsageGovernor;
  admission: ModelAdmission;
  budget: GenerationBudget;
  pseudonymSalt: string;
  /** Receives codes only (never text). */
  onRejected?: (codes: string[]) => void;
  /** A refused draft: model id, codes and length only. */
  onDraft?: (draft: { modelId: string; codes: string[]; words: number }) => void;
  /** The model call that produced the stored prose: model id and attempt number only. */
  onKept?: (kept: { modelId: string; attempt: number }) => void;
}

const addDays = (date: string, n: number): string => new Date(Date.parse(`${date}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
const datesFrom = (start: string): string[] => Array.from({ length: 7 }, (_, i) => addDays(start, i));

export interface ReviewPeriod {
  readonly today: string;
  readonly start: string;
  readonly end: string;
  readonly fresh: boolean;
}

/** The newest closed week for a member in `tz` at `now`. */
export function reviewPeriod(tz: string, now: Date): ReviewPeriod {
  const today = localDateIn(tz, now);
  const hourIn = (zone: string) => Number(new Intl.DateTimeFormat("en-GB", { timeZone: zone, hour: "2-digit", hourCycle: "h23" }).format(now));
  let hour: number;
  try {
    hour = hourIn(tz);
  } catch {
    hour = hourIn("UTC");
  }
  const weekday = new Date(`${today}T00:00:00Z`).getUTCDay(); // 0 is Sunday
  const end = weekday === 0 && hour >= WEEK_CLOSES_HOUR ? today : addDays(today, -(weekday === 0 ? 7 : weekday));
  return { today, start: addDays(end, -6), end, fresh: today <= addDays(end, 2) };
}

const zoneOf = async (tx: UserTx): Promise<string> =>
  (await tx.query<{ timezone: string }>("SELECT timezone FROM user_profiles WHERE user_id=$1", [tx.userId]))[0]?.timezone ?? "UTC";

/* ------------------------------------------------------------------ records */

const AREA_NAME: Readonly<Record<string, string>> = {
  career: "Work and study", relationships: "The people around you", wellbeing: "Energy and rest", creativity: "What you are making", finance_reflection: "Money matters",
};

interface Week {
  readonly zone: string;
  readonly memory: boolean;
  /** What the screen shows: the member's records as they are. */
  readonly days: WeeklyReview["days"];
  readonly steps: ReviewStep[];
  /** What the writer may draw on: notes only with memory use, unsafe text left out. */
  readonly material: Omit<WeekMaterial, "ahead">;
  readonly checkInIds: readonly string[];
  readonly checkInsByDate: ReadonlyMap<string, readonly string[]>;
  readonly loggedDays: number;
  /** Ids of the goals and steps the writer is given. Stored with the prose, so deleting one empties it (forget.ts). */
  readonly sources: readonly string[];
}

async function gatherWeek(tx: UserTx, start: string): Promise<Week> {
  const userId = tx.userId;
  const zone = await zoneOf(tx);
  const dates = datesFrom(start);
  const end = dates[6] as string;
  const inWeek = new Set(dates);
  const memory = await hasConsent(tx, "memory_personalisation");
  /** A generous window in UTC; rows are then placed by the member's own calendar. */
  const window = [userId, `${addDays(start, -2)}T00:00:00Z`, `${addDays(end, 3)}T00:00:00Z`];

  const checkIns = (await tx.query<{ id: string; mood_label: string | null; energy_label: string | null; note: string | null; created_at: Date }>(
    `SELECT id, mood_label, energy_label, note, created_at FROM check_ins
     WHERE user_id=$1 AND (retention_until IS NULL OR retention_until > now()) AND created_at >= $2::timestamptz AND created_at < $3::timestamptz
     ORDER BY created_at DESC, id DESC LIMIT 200`, window)).map((c) => ({ ...c, date: localDateIn(zone, c.created_at) })).filter((c) => inWeek.has(c.date));

  const range = [userId, start, end];
  const pages = await tx.query<{ date: string; headline: string | null }>(
    `SELECT local_date::text AS date, today_card->>'headline' AS headline FROM insights
     WHERE user_id=$1 AND insight_type='daily' AND local_date BETWEEN $2::date AND $3::date AND replaced_at IS NULL AND withdrawn_at IS NULL
       AND COALESCE(provenance->>'written_ahead','false') <> 'true'`, range);
  const travelled = await tx.query<{ date: string; headline: string | null }>(
    "SELECT local_date::text AS date, reading->>'headline' AS headline FROM time_machine_readings WHERE user_id=$1 AND local_date BETWEEN $2::date AND $3::date", range);
  const fits = await tx.query<{ date: string; verdict: "yes" | "partly" | "no" }>(
    `SELECT i.local_date::text AS date, f.verdict FROM insight_fit f JOIN insights i ON i.user_id=f.user_id AND i.id=f.insight_id
     WHERE f.user_id=$1 AND i.insight_type='daily' AND i.local_date BETWEEN $2::date AND $3::date ORDER BY f.updated_at`, range);
  const answers = await tx.query<{ date: string; verdict: "yes" | "partly" | "no" }>(
    "SELECT local_date::text AS date, verdict FROM time_machine_answers WHERE user_id=$1 AND local_date BETWEEN $2::date AND $3::date", range);
  // The Time machine answer is the later look back, so it wins over the same day's "did it fit".
  const verdicts = new Map([...fits, ...answers].map((r) => [r.date, r.verdict]));

  const stepRows = await tx.query<{ id: string; goal_id: string; title: string; goal_title: string; status: "open" | "done" | "skipped"; marked: Date | null; created_at: Date; goal_status: string }>(
    `SELECT s.id, s.goal_id, s.title, g.title AS goal_title, s.status, CASE WHEN s.status='done' THEN COALESCE(s.completed_at, s.updated_at) WHEN s.status='skipped' THEN s.updated_at END AS marked,
            s.created_at, g.status AS goal_status
     FROM goal_steps s JOIN goals g ON g.user_id=s.user_id AND g.id=s.goal_id WHERE s.user_id=$1 ORDER BY s.created_at, s.id LIMIT 500`, [userId]);
  const steps: ReviewStep[] = [];
  const sources = new Set<string>();
  let waiting = 0;
  for (const s of stepRows) {
    if (s.status === "open") {
      if (waiting < 3 && s.goal_status === "active" && localDateIn(zone, s.created_at) <= end) {
        waiting += 1;
        steps.push({ title: s.title, goal_title: s.goal_title, status: "waiting", date: null });
        sources.add(s.id).add(s.goal_id);
      }
      continue;
    }
    const date = s.marked === null ? null : localDateIn(zone, s.marked);
    if (date !== null && inWeek.has(date)) {
      steps.push({ title: s.title, goal_title: s.goal_title, status: s.status, date });
      sources.add(s.id).add(s.goal_id);
    }
  }

  const goalRows = await tx.query<{ id: string; title: string }>("SELECT id, title FROM goals WHERE user_id=$1 AND status='active' ORDER BY created_at, id LIMIT 5", [userId]);
  for (const g of goalRows) sources.add(g.id);
  const goals = goalRows.flatMap((g) => sanitiseUserText(g.title) ?? []);

  const stepped = new Set(steps.flatMap((s) => (s.date === null ? [] : [s.date])));
  const records: WeekDayRecord[] = [];
  const days: WeeklyReview["days"] = [];
  for (const date of dates) {
    const own = checkIns.filter((c) => c.date === date); // newest first
    const mood = own.find((c) => c.mood_label !== null)?.mood_label ?? null;
    const energy = own.find((c) => c.energy_label !== null)?.energy_label ?? null;
    const notes = own.flatMap((c) => (c.note?.trim() ? [c.note.trim()] : []));
    const headline = pages.find((p) => p.date === date)?.headline ?? travelled.find((p) => p.date === date)?.headline ?? null;
    const verdict = verdicts.get(date) ?? null;
    days.push({ date, logged: own.length > 0 || verdict !== null || stepped.has(date), headline, mood, energy, note: notes[0] ?? null, verdict });
    const note = memory && notes.length > 0 ? sanitiseUserText(notes.slice(0, 2).reverse().join(" "), 240) : null;
    const area = note === null ? null : AREA_NAME[inferLifeArea(note, [])] ?? null;
    records.push({
      date, headline, note, area, verdict, checkedIn: own.length > 0,
      mood: mood === null ? null : sanitiseUserText(mood, 30), energy: energy === null ? null : sanitiseUserText(energy, 30),
    });
  }
  const material = {
    days: records, goals, memoryAllowed: memory,
    steps: steps.flatMap((s) => {
      const title = sanitiseUserText(s.title, 100);
      const goal = sanitiseUserText(s.goal_title, 100);
      return title === null || goal === null ? [] : [{ title, goal, status: s.status, date: s.date }];
    }),
  };
  return {
    zone, memory, days, steps, material,
    checkInIds: checkIns.map((c) => c.id),
    checkInsByDate: new Map(dates.map((d) => [d, checkIns.filter((c) => c.date === d).map((c) => c.id)])),
    loggedDays: loggedDates(material).length,
    sources: [...sources],
  };
}

/** The seven days after the week, in plain words. Empty without personal timing, its consent or computed days. */
async function aheadOf(tx: UserTx, d: WeeklyReviewDeps, start: string): Promise<ReviewAheadDay[]> {
  const zone = await zoneOf(tx);
  const layers = await readLayers(tx, d, localDateIn(zone, d.now()));
  if (layers.state !== "ready") return [];
  const profile = await d.policy.resolve(tx, tx.userId);
  if (profile === null) return [];
  const from = addDays(start, 7);
  const days = await loadTimingDays(tx, profile, from, zone);
  return datesFrom(from).flatMap((date) => {
    const outlook = deriveDayOutlook(days, date, layers.entry.seasons);
    if (outlook === null) return [];
    const label = outlook.dayLabel ?? outlook.label;
    const area = layers.entry.seasons.find((s) => s.startDate <= date && date <= s.endDate)?.lifeAreas[0];
    const leaning = label === "Building" ? ("outward" as const) : label === "Pausing" ? ("quiet" as const) : ("between" as const);
    return [{ date, leaning, line: dayFlavour({ date, label }, outlook.label, area, tx.userId) }];
  });
}

/* ------------------------------------------------------------------ storage */

interface Stored {
  text: WeeklyReviewText;
  ahead: ReviewAheadDay[];
  sources?: readonly string[];
}
interface Row {
  id: string; period_start: string; period_end: string; source: "generated" | "catalogue"; content: Stored | null; evidence_ids: string[];
  used_notes: boolean; memory_on: boolean; logged_days: number; check_in_count: number; created_at: Date; written_at: Date;
}
const COLS = "id, period_start::text AS period_start, period_end::text AS period_end, source, content, evidence_ids, used_notes, memory_on, logged_days, check_in_count, created_at, written_at";

const rowByStart = async (tx: UserTx, start: string): Promise<Row | undefined> =>
  (await tx.query<Row>(`SELECT ${COLS} FROM weekly_reviews WHERE user_id=$1 AND period_start=$2::date`, [tx.userId, start]))[0];
const rowById = async (tx: UserTx, id: string): Promise<Row | undefined> =>
  (await tx.query<Row>(`SELECT ${COLS} FROM weekly_reviews WHERE user_id=$1 AND id=$2`, [tx.userId, id]))[0];

/** The stored prose, unless a record it rests on has gone or its notes may no longer be used. */
function standing(row: Row | undefined, week: Week): Stored | null {
  if (row === undefined || row.content === null) return null;
  if (row.used_notes && !week.memory) return null;
  const live = new Set(week.checkInIds);
  return row.evidence_ids.every((id) => live.has(id)) ? row.content : null;
}

const worthRewriting = (row: Row, week: Week, d: WeeklyReviewDeps): boolean =>
  row.memory_on !== week.memory
  || week.loggedDays >= row.logged_days + 2
  || week.checkInIds.length >= row.check_in_count + 3
  || (row.source === "catalogue" && d.gateway !== undefined && d.now().getTime() - row.written_at.getTime() >= CATALOGUE_RETRY_MS);

async function save(tx: UserTx, d: WeeklyReviewDeps, start: string, week: Week, source: "generated" | "catalogue", content: Stored): Promise<Row> {
  const rows = await tx.query<Row>(
    `INSERT INTO weekly_reviews (user_id, id, period_start, period_end, source, content, evidence_ids, used_notes, memory_on, logged_days, check_in_count, written_at)
     VALUES ($1,$2,$3::date,$4::date,$5,$6::jsonb,$7::uuid[],$8,$9,$10,$11,$12::timestamptz)
     ON CONFLICT (user_id, period_start) DO UPDATE SET source=EXCLUDED.source, content=EXCLUDED.content, evidence_ids=EXCLUDED.evidence_ids,
       used_notes=EXCLUDED.used_notes, memory_on=EXCLUDED.memory_on, logged_days=EXCLUDED.logged_days, check_in_count=EXCLUDED.check_in_count,
       written_at=EXCLUDED.written_at
     RETURNING ${COLS}`,
    [tx.userId, randomUUID(), start, addDays(start, 6), source, JSON.stringify({ ...content, sources: week.sources }), [...week.checkInIds], week.material.days.some((x) => x.note !== null),
      week.memory, week.loggedDays, week.checkInIds.length, d.now().toISOString()]);
  await audit(tx, tx.userId, "weekly_review.written", "weekly_review", rows[0]!.id);
  return rows[0]!;
}

async function answersFor(tx: UserTx, start: string): Promise<ReviewAnswers | null> {
  const r = (await tx.query<Omit<ReviewAnswers, "updated_at"> & { updated_at: Date }>(
    "SELECT moved, blocked, goal, goal_note, updated_at FROM weekly_review_answers WHERE user_id=$1 AND period_start=$2::date", [tx.userId, start]))[0];
  return r === undefined ? null : { ...r, updated_at: iso(r.updated_at) };
}

const highlights = (content: Stored, week: Week): Review["highlights"] =>
  content.text.themes.map((t) => ({ title: t.title, evidence_ids: t.days.flatMap((d) => week.checkInsByDate.get(d) ?? []) }));

async function view(tx: UserTx, row: Row, content: Stored, week: Week): Promise<WeeklyReview> {
  const { text } = content;
  const themes = week.memory ? text.themes.map((t) => ({ title: t.title, detail: t.detail, days: [...t.days] })) : [];
  return {
    id: row.id, period: "weekly", period_start: row.period_start, period_end: row.period_end, created_at: iso(row.created_at),
    summary: text.headline, highlights: week.memory ? highlights(content, week) : [], source: row.source, opening: text.opening,
    days: week.days, score: weekScore(week.days),
    themes_state: !week.memory ? "memory_off" : themes.length > 0 ? "ready" : "none", themes,
    what_moved: text.moved, what_stuck: text.stuck, steps: week.steps, next_week: text.next, ahead: content.ahead,
    answers: await answersFor(tx, row.period_start),
  };
}

/* -------------------------------------------------------------- generation */

const capDay = (d: WeeklyReviewDeps): string => d.now().toISOString().slice(0, 10);

/** Takes one of the day's reviews. False when the cap or the shared budget is used. */
async function reserve(tx: UserTx, d: WeeklyReviewDeps): Promise<boolean> {
  if (d.gateway === undefined) return false;
  try {
    await d.governor.assertAllowed(tx);
  } catch (e) {
    if (e instanceof AppError && e.code === "rate_limited") return false;
    throw e;
  }
  return (await tx.query(
    `INSERT INTO weekly_review_usage (user_id, day, generations) VALUES ($1,$2::date,1)
     ON CONFLICT (user_id, day) DO UPDATE SET generations = weekly_review_usage.generations + 1
     WHERE weekly_review_usage.generations < $3 RETURNING generations`, [tx.userId, capDay(d), WEEKLY_REVIEW_DAILY_CAP])).length > 0;
}

/** A recent safety signal, or the member calling a page "creepy": nothing new is written (as for Today). */
async function paused(tx: UserTx, now: Date): Promise<boolean> {
  return (await tx.query(
    `SELECT 1 FROM safety_events WHERE user_id=$1 AND occurred_at > $2::timestamptz
     UNION ALL SELECT 1 FROM insight_feedback WHERE user_id=$1 AND feedback='creepy' AND created_at > $3::timestamptz LIMIT 1`,
    [tx.userId, new Date(now.getTime() - DAY_MS), new Date(now.getTime() - 30 * DAY_MS)])).length > 0;
}

interface Ask { readonly generate: boolean; readonly refresh: boolean; readonly rewrite: boolean }
type Outcome =
  | { kind: "ready"; review: WeeklyReview }
  | { kind: "available" | "not_enough_data" | "withheld" };

export class WeeklyReviewService {
  private readonly writing = new Map<string, Promise<Outcome>>();

  constructor(private readonly d: WeeklyReviewDeps) {}

  /** The review of the week starting on `start`, writing it when that is asked for and due. */
  private week(userId: string, start: string, ask: Ask): Promise<Outcome> {
    const key = `${userId}|${start}|${ask.generate}`;
    const running = this.writing.get(key);
    if (running !== undefined) return running;
    const job = this.read(userId, start, ask).finally(() => this.writing.delete(key));
    this.writing.set(key, job);
    return job;
  }

  private async read(userId: string, start: string, ask: Ask): Promise<Outcome> {
    const d = this.d;
    const first = await d.db.withUser(userId, async (tx) => {
      const week = await gatherWeek(tx, start);
      const row = await rowByStart(tx, start);
      const stored = standing(row, week);
      const rewrite = stored !== null && ask.generate && (ask.refresh || (ask.rewrite && worthRewriting(row!, week, d)));
      if (stored !== null && !rewrite) return { done: { kind: "ready" as const, review: await view(tx, row!, stored, week) } };
      const keep = async (): Promise<{ done: Outcome }> => ({ done: { kind: "ready", review: await view(tx, row!, stored!, week) } });
      if (week.loggedDays < WEEKLY_REVIEW_MIN_DAYS) return stored !== null ? keep() : { done: { kind: "not_enough_data" as const } };
      if (!ask.generate) return { done: { kind: "available" as const } };
      if (await paused(tx, d.now())) return stored !== null ? keep() : { done: { kind: "withheld" as const } };
      const ahead = await aheadOf(tx, d, start);
      const material: WeekMaterial = { ...week.material, ahead: ahead.map((a): AheadDayRecord => ({ date: a.date, leaning: a.leaning })) };
      // `kept` can be served if the model turns out to be busy.
      if (await reserve(tx, d)) return { write: { material, ahead, checkInIds: week.checkInIds, sources: week.sources, kept: stored === null ? undefined : (await keep()).done } };
      // Over the cap or without a model: what is stored stays, otherwise the authored review.
      if (stored !== null) return keep();
      const content = { text: authoredWeeklyReview(material), ahead };
      return { done: { kind: "ready" as const, review: await view(tx, await save(tx, d, start, week, "catalogue", content), content, week) } };
    }, { write: true });
    if ("done" in first) return first.done as Outcome;

    const { material, ahead } = first.write;
    let result: WeeklyReviewResult;
    let release: Release | undefined;
    try {
      release = await d.admission.acquire(userId, "weekly_review", d.budget);
      result = await generateWeeklyReview(material, {
        gateway: d.gateway as ModelGateway,
        budget: { ...d.budget, maxOutputTokens: Math.max(d.budget.maxOutputTokens, MIN_OUTPUT_TOKENS), timeoutMs: Math.max(d.budget.timeoutMs, MIN_TIMEOUT_MS) },
        attribution: { feature: "weekly_review", userScope: userScope(userId, d.pseudonymSalt), requestId: randomUUID() },
        onDraft: (draft) => d.onDraft?.(draft),
      });
    } catch (e) {
      release?.();
      await d.db.withUser(userId, async (tx) => {
        await tx.query("UPDATE weekly_review_usage SET generations = GREATEST(generations - 1, 0) WHERE user_id=$1 AND day=$2::date", [userId, capDay(d)]);
      }, { write: true });
      if (isNotAdmitted(e) && first.write.kept !== undefined) return first.write.kept;
      throw e;
    }
    if (result.text === null) d.onRejected?.([...result.codes]);
    return d.db.withUser(userId, async (tx) => {
      const units = result.usage.inputTokens + result.usage.outputTokens;
      if (units > 0) await d.governor.record(tx, { feature: "weekly_review", units, costMicros: result.usage.costMicros ?? null, provider: result.provider ?? "unknown", modelId: result.modelId ?? "unknown" });
      // Read again: a record may have been deleted, or memory use switched off, while the model was writing.
      const week = await gatherWeek(tx, start);
      const live = new Set(week.checkInIds);
      // The days ahead come from the birth data: if that was erased meanwhile, neither they nor prose about them is kept.
      const erased = ahead.length > 0 && (await aheadOf(tx, d, start)).length === 0;
      // A goal or step the writer was given may have been deleted meanwhile.
      const goalsLeft = (await tx.query(
        "SELECT id FROM goals WHERE user_id=$1 AND id = ANY($2::uuid[]) UNION ALL SELECT id FROM goal_steps WHERE user_id=$1 AND id = ANY($2::uuid[])",
        [userId, first.write.sources])).length === first.write.sources.length;
      const unchanged = !erased && goalsLeft && week.memory === material.memoryAllowed && first.write.checkInIds.every((id) => live.has(id));
      const now: WeekMaterial = { ...week.material, ahead: erased ? [] : material.ahead };
      const generated = unchanged ? result.text : null;
      if (generated !== null) d.onKept?.({ modelId: result.modelId ?? "unknown", attempt: result.attempt ?? result.calls });
      const content = { text: generated ?? authoredWeeklyReview(now), ahead: erased ? [] : ahead };
      const row = await save(tx, d, start, week, generated === null ? "catalogue" : "generated", content);
      return { kind: "ready" as const, review: await view(tx, row, content, week) };
    }, { write: true }).finally(release);
  }

  /** GET /v1/reviews/weekly. */
  async current(userId: string, ask: { generate: boolean; refresh: boolean }): Promise<WeeklyReviewState> {
    const d = this.d;
    const period = await d.db.withUser(userId, async (tx) => reviewPeriod(await zoneOf(tx), d.now()));
    const out = await this.week(userId, period.start, { ...ask, rewrite: true });
    const weekStart = addDays(period.end, 1);
    const logged = await d.db.withUser(userId, async (tx) => (await gatherWeek(tx, weekStart)).loggedDays);
    return {
      state: out.kind, fresh: period.fresh, period_start: period.start, period_end: period.end,
      review: out.kind === "ready" ? out.review : null,
      progress: { week_start: weekStart, week_end: addDays(weekStart, 6), logged_days: logged, needed: WEEKLY_REVIEW_MIN_DAYS },
    };
  }

  /** GET /v1/reviews/{id}. */
  async get(userId: string, id: string): Promise<WeeklyReview> {
    const row = await this.d.db.withUser(userId, (tx) => rowById(tx, id));
    if (row === undefined) throw notFound("Review");
    const out = await this.week(userId, row.period_start, { generate: true, refresh: false, rewrite: false });
    if (out.kind !== "ready") throw notFound("Review");
    return out.review;
  }

  /** Writes the week just closed when it has no review yet (never rewrites). False when there is nothing to store. */
  async prepare(userId: string): Promise<boolean> {
    return (await this.closedWeek(userId)).kind === "ready";
  }

  /** For the Sunday push, which only goes once the review exists: writes it first if nothing has yet. */
  async forPush(userId: string): Promise<{ ready: boolean; line: string | null }> {
    const out = await this.closedWeek(userId);
    return { ready: out.kind === "ready", line: out.kind === "ready" ? out.review.summary : null };
  }

  private async closedWeek(userId: string): Promise<Outcome> {
    const period = await this.d.db.withUser(userId, async (tx) => reviewPeriod(await zoneOf(tx), this.d.now()));
    return this.week(userId, period.start, { generate: true, refresh: false, rewrite: false });
  }
}

/* -------------------------------------------------------------------- reads */

/** GET /v1/reviews. Newest first. No model call. */
export async function listReviews(tx: UserTx, q: { cursor?: string | undefined; limit: number; period?: "weekly" | "monthly" | undefined }) {
  if (q.period === "monthly") return { items: [] as Review[], next_cursor: null };
  const before = IsoDate.safeParse(q.cursor).data ?? "9999-12-31";
  const rows = await tx.query<Row>(`SELECT ${COLS} FROM weekly_reviews WHERE user_id=$1 AND period_start < $2::date ORDER BY period_start DESC LIMIT $3`, [tx.userId, before, q.limit + 1]);
  const page = rows.slice(0, q.limit);
  const memory = await hasConsent(tx, "memory_personalisation");
  const items: Review[] = page.map((r) => {
    const content = r.used_notes && !memory ? null : r.content;
    return {
      id: r.id, period: "weekly", period_start: r.period_start, period_end: r.period_end, created_at: iso(r.created_at),
      summary: content?.text.headline ?? "Open to read this week again.",
      highlights: content === null || !memory ? [] : content.text.themes.map((t) => ({ title: t.title, evidence_ids: [] })),
    };
  });
  return { items, next_cursor: rows.length > q.limit ? (page[page.length - 1]?.period_start ?? null) : null };
}

/** POST /v1/reviews/{id}/answers. A later answer replaces the earlier one. */
export async function answerReview(tx: UserTx, d: Pick<WeeklyReviewDeps, "now">, id: string, req: ReviewAnswersRequest): Promise<ReviewAnswers> {
  const row = await rowById(tx, id);
  if (row === undefined) throw notFound("Review");
  const text = (v: string | undefined): string | null => (v?.trim() ? v.trim() : null);
  await tx.query(
    `INSERT INTO weekly_review_answers (user_id, id, period_start, moved, blocked, goal, goal_note, updated_at) VALUES ($1,$2,$3::date,$4,$5,$6,$7,$8::timestamptz)
     ON CONFLICT (user_id, period_start) DO UPDATE SET moved=EXCLUDED.moved, blocked=EXCLUDED.blocked, goal=EXCLUDED.goal, goal_note=EXCLUDED.goal_note, updated_at=EXCLUDED.updated_at`,
    [tx.userId, randomUUID(), row.period_start, text(req.moved), text(req.blocked), req.goal ?? null, text(req.goal_note), d.now().toISOString()]);
  await audit(tx, tx.userId, "weekly_review.answered", "weekly_review", id);
  return (await answersFor(tx, row.period_start))!;
}
