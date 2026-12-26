import { randomUUID } from "node:crypto";
import type { InsightFit, TimeMachineAnswer, TimeMachineAnswerRequest, TimeMachineAnswerResult, TimeMachineDay, TimeMachineReading, TimeMachineStretch, TimeMachineTally, TodayInsight } from "@peermindful/contracts";
import {
  calendarContext, composeDailyInsight, deriveDayOutlook, expressTodayCard, fallbackTodayCard, sanitiseUserText, seasonViewsFor, speakOfDay, suitHour, isClosedDay,
  type CheckIn, type ComposeBase, type GenerationBudget, type Goal, type InsightPlan, type ModelGateway, type SeasonView,
  type TodayCardResult, type UserNote, type UserPriority,
} from "@peermindful/intelligence";
import type { Database, UserTx } from "../db/database.js";
import type { TimingEngine } from "../engine/timing-engine.js";
import { AppError, notFound } from "../errors.js";
import { PermanentFailure, engineErrorToFailure } from "../worker/failure.js";
import { userScope, type UsageGovernor } from "./agent.js";
import { openBirthInputs, toBirthInput, type BirthInputs, type Precision } from "./birth-inputs.js";
import { audit, iso } from "./common.js";
import { hasConsent } from "./consents.js";
import { loadInsightFit } from "./insight-fit.js";
import type { ModelAdmission, Release } from "./model-admission.js";
import type { InsightModelRunner } from "./insight-model.js";
import { getInsight } from "./insights.js";
import { consumerThemeId, personalReason, readLayers, type LayerDeps } from "./personal-layers.js";
import { inferLifeArea, localDateIn, localHourIn, parseEnergy, parseThemes, priorityId, PROMPT_VERSION } from "./user-context.js";

/**
 * The time machine: one day, past or future, so a member can hold the reading against what happened.
 *
 *  - A day on which PeerMindful showed a Today page returns that stored page (`shown_then`).
 *  - Any other day is computed by the engine for that date and written now with the Today card pipeline (`written_now`).
 *  - The inputs of a written reading are only what was known before that date began: goals unchanged since then, check-ins
 *    made before it, and priorities only when the profile has not changed since. Nothing later is read, so a past reading
 *    is a fair test.
 *  - One cached reading per member and date; at most `TIME_MACHINE_DAILY_CAP` new model readings a day, then the authored
 *    catalogue. Each generation makes at most
 *    `TIME_MACHINE_MAX_CALLS` model calls: a refused draft gets one rewrite by its writer, then the next model (rule 18).
 */

export const TIME_MACHINE_DAILY_CAP = 10;
export const TIME_MACHINE_MAX_CALLS = 3;
const YEARS_BACK = 10;
const MONTHS_AHEAD = 12;
const DAY_MS = 86_400_000;

export interface TimeMachineDeps extends LayerDeps {
  db: Database;
  gateway: ModelGateway | undefined;
  governor: UsageGovernor;
  admission: ModelAdmission;
  budget: GenerationBudget;
  pseudonymSalt: string;
  runner: InsightModelRunner<TodayCardResult>;
  /** Makes (or returns) today's own Today page, so the time machine and Today never disagree about today. */
  today: (userId: string) => Promise<TodayInsight>;
  /** Receives codes only (never text). */
  onRejected?: (codes: string[]) => void;
}

const PRIORITY: Readonly<Record<string, readonly [UserPriority["lifeArea"], string]>> = {
  career: ["career", "Career"], relationships: ["relationships", "Relationships"], wellbeing: ["wellbeing", "Wellbeing"],
  learning: ["growth", "Learning"], creativity: ["creativity", "Creativity"], home_life: ["relationships", "Home life"],
};

const shiftMonths = (date: string, months: number): string => {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  const last = new Date(Date.UTC(y, m - 1 + months + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m - 1 + months, Math.min(d, last))).toISOString().slice(0, 10);
};

async function profileOf(tx: UserTx): Promise<{ timezone: string; country: string | null }> {
  const row = (await tx.query<{ timezone: string; country: string | null }>("SELECT timezone, country FROM user_profiles WHERE user_id=$1", [tx.userId]))[0];
  return { timezone: row?.timezone ?? "UTC", country: row?.country ?? null };
}

interface Frame {
  readonly today: string;
  readonly earliest: string;
  readonly latest: string;
  readonly timezone: string;
  readonly country: string | null;
  readonly birth: { inputs: BirthInputs; precision: Precision; version: number } | null;
}

/** Today, the dates that may be opened and (with consent) the birth inputs. Birth inputs are never opened without consent. */
async function frameFor(tx: UserTx, d: TimeMachineDeps): Promise<Frame> {
  const { timezone, country } = await profileOf(tx);
  const today = localDateIn(timezone, d.now());
  const birth = (await hasConsent(tx, "personal_timing")) ? await openBirthInputs(tx, d.crypto) : null;
  const floor = shiftMonths(today, -12 * YEARS_BACK);
  const born = birth?.inputs.birth_date;
  return { today, earliest: born !== undefined && born > floor ? born : floor, latest: shiftMonths(today, MONTHS_AHEAD), timezone, country, birth };
}

function assertInRange(date: string, f: Frame): void {
  if (date < f.earliest || date > f.latest) throw new AppError("validation_failed", "That date cannot be opened", { issues: [{ path: "date", code: "out_of_range" }] });
}

/* ------------------------------------------------------------------ answers */

interface AnswerRow { verdict: TimeMachineAnswer["verdict"]; note: string | null; updated_at: Date }
const toAnswer = (r: AnswerRow): TimeMachineAnswer => ({ verdict: r.verdict, note: r.note, updated_at: iso(r.updated_at) });

async function answerFor(tx: UserTx, date: string): Promise<TimeMachineAnswer | null> {
  const r = (await tx.query<AnswerRow>("SELECT verdict, note, updated_at FROM time_machine_answers WHERE user_id=$1 AND local_date=$2::date", [tx.userId, date]))[0];
  return r ? toAnswer(r) : null;
}

async function tallyOf(tx: UserTx): Promise<TimeMachineTally> {
  const r = (await tx.query<{ checked: string; matched: string; partly: string }>(
    `SELECT count(*)::text AS checked, count(*) FILTER (WHERE verdict='yes')::text AS matched, count(*) FILTER (WHERE verdict='partly')::text AS partly
     FROM time_machine_answers WHERE user_id=$1`, [tx.userId]))[0];
  return { checked: Number(r?.checked ?? 0), matched: Number(r?.matched ?? 0), partly: Number(r?.partly ?? 0) };
}

/* ------------------------------------------------------------- stored pages */

interface Stored { reading: TimeMachineReading; fit: InsightFit | null }

/** The Today page the member saw on `date`, if any. A page written ahead and never opened was not shown. */
async function storedPage(tx: UserTx, date: string): Promise<Stored | null> {
  const row = (await tx.query<{ id: string; generation_version: string | null }>(
    `SELECT id, generation_version FROM insights WHERE user_id=$1 AND insight_type='daily' AND local_date=$2::date
       AND replaced_at IS NULL AND withdrawn_at IS NULL AND COALESCE(provenance->>'written_ahead','false') <> 'true'`,
    [tx.userId, date]))[0];
  if (!row) return null;
  let insight;
  try {
    insight = await getInsight(tx, row.id); // withdraws a page whose quoted record has since been deleted
  } catch (e) {
    if (e instanceof AppError && e.code === "not_found") return null;
    throw e;
  }
  const card = insight.today_card;
  const reading: TimeMachineReading = card?.kind === "full"
    ? { source: "shown_then", written_on: date, copy: row.generation_version?.startsWith("today-catalogue") === true ? "catalogue" : "generated", headline: card.headline, paragraphs: [card.teaser, ...card.story], try: [...card.try], skip: [...card.skip] }
    : { source: "shown_then", written_on: date, copy: "catalogue", headline: card?.headline ?? "Your page for that day", paragraphs: [card?.teaser ?? insight.content, insight.why], try: [], skip: [] };
  return { reading, fit: await loadInsightFit(tx, row.id) };
}

/* -------------------------------------------------------------- the engine */

interface Computed {
  readonly key: { version: number; profile: string };
  readonly stretch: TimeMachineStretch;
  readonly outlook: NonNullable<ReturnType<typeof deriveDayOutlook>>;
  readonly themes: ReturnType<typeof parseThemes>;
  readonly profile: string;
  readonly nature: readonly { id: string; title: string; description: string }[];
}

type Engine = { state: "ready"; computed: Computed } | { state: "consent_required" } | { state: "timing_unavailable"; reason: NonNullable<TimeMachineDay["reason"]> };

/** The engine's view of one date: the stretch it falls in and the day's own themes. Same gates as the personal layers. */
async function compute(tx: UserTx, d: TimeMachineDeps, f: Frame, date: string): Promise<Engine> {
  const layers = await readLayers(tx, d, f.today);
  if (layers.state === "consent_required") return { state: "consent_required" };
  if (layers.state !== "ready") return { state: "timing_unavailable", reason: layers.reason };
  const profile = await d.policy.resolve(tx, tx.userId);
  if (profile === null || f.birth === null) return { state: "timing_unavailable", reason: "not_enabled" };
  const failed = (code: Parameters<typeof engineErrorToFailure>[0]): Engine => ({ state: "timing_unavailable", reason: personalReason(engineErrorToFailure(code)) });
  try {
    await d.engine.ready();
    const prepared = d.engine.prepare(profile as Parameters<TimingEngine["prepare"]>[0], toBirthInput(d.engine, f.birth.inputs, f.birth.precision));
    if (!prepared.ok) return failed(prepared.code);
    // Dates the Ahead timeline covers use that timeline, so the two screens name a stretch the same way.
    let seasons: readonly SeasonView[] = layers.entry.seasons;
    if (date < layers.entry.fromDate || date > layers.entry.coveredUntil) {
      const timeline = d.engine.seasons(prepared.value, date, 1);
      if (!timeline.ok) return failed(timeline.code);
      seasons = seasonViewsFor(timeline.value);
    }
    const day = await d.engine.day(prepared.value, { date, ianaTz: f.timezone });
    if (!day.ok) return failed(day.code);
    const themes = parseThemes(day.value.themes);
    const season = seasons.find((s) => s.startDate <= date && date <= s.endDate);
    const outlook = deriveDayOutlook([{ date, themes }], date, seasons);
    if (season === undefined || outlook === null) return { state: "timing_unavailable", reason: "calculation_failed" };
    // Nature answers given later than the date are not used for it.
    const notMe = new Set((await tx.query<{ theme_id: string }>(
      "SELECT theme_id FROM nature_feedback WHERE user_id=$1 AND birth_input_version=$2 AND verdict='not_me' AND updated_at < ($3::date)::timestamp AT TIME ZONE $4",
      [tx.userId, layers.version, date, f.timezone])).map((r) => r.theme_id));
    return {
      state: "ready",
      computed: {
        key: { version: layers.version, profile }, profile, themes, outlook,
        nature: layers.entry.nature.filter((n) => !notMe.has(consumerThemeId(n.id))).map((n) => ({ id: n.id, title: n.title, description: n.description })),
        stretch: {
          label: season.label, title: season.title, start: season.startDate, end: season.endDate,
          also: season.also.filter((a) => a.startDate <= date && date <= a.endDate).slice(0, 5).map((a) => ({ label: a.label, title: a.title, start: a.startDate, end: a.endDate })),
          peaks: (season.strongest ?? []).filter((p) => p >= season.startDate && p <= season.endDate).slice(0, 24),
        },
      },
    };
  } catch (e) {
    if (e instanceof PermanentFailure) return { state: "timing_unavailable", reason: personalReason(e.failureCode) };
    throw e;
  }
}

/* ------------------------------------------------------- what was known then */

/**
 * The plan for `date` from what existed before it began (for a date still to come: before now). Records changed after that
 * moment are left out rather than shown in their later form.
 */
async function planAsOf(tx: UserTx, d: TimeMachineDeps, f: Frame, date: string, c: Computed): Promise<{ plan: InsightPlan; usedNotes: boolean; recordIds: string[] }> {
  const userId = tx.userId;
  const cutoff = (await tx.query<{ cutoff: Date }>("SELECT LEAST(($1::date)::timestamp AT TIME ZONE $2, $3::timestamptz) AS cutoff", [date, f.timezone, d.now()]))[0]!.cutoff;

  // Priorities have no history: they count only when the profile has not changed since the cut-off.
  const ranked = (await tx.query<{ priorities: string[] }>("SELECT priorities FROM user_profiles WHERE user_id=$1 AND updated_at <= $2", [userId, cutoff]))[0]?.priorities ?? [];
  const priorities: UserPriority[] = ranked.flatMap((p, i) => {
    const known = PRIORITY[p];
    return known === undefined ? [] : [{ id: priorityId(userId, p), lifeArea: known[0], label: known[1], rank: i + 1 }];
  });

  const goalRows = await tx.query<{ id: string; title: string; reason: string | null; step: string | null }>(
    `SELECT g.id, g.title, g.reason,
            (SELECT s.title FROM goal_steps s WHERE s.user_id=g.user_id AND s.goal_id=g.id AND s.status='open' AND s.created_at < $2 AND s.updated_at < $2
              ORDER BY s.scheduled_at NULLS LAST, s.created_at, s.id LIMIT 1) AS step
     FROM goals g WHERE g.user_id=$1 AND g.status='active' AND g.created_at < $2 AND g.updated_at < $2 ORDER BY g.created_at, g.id LIMIT 50`, [userId, cutoff]);
  const goals: Goal[] = goalRows.map((g) => ({
    id: g.id, title: g.title, lifeArea: inferLifeArea(`${g.title} ${g.reason ?? ""}`, priorities), status: "active", epistemicStatus: "user_stated",
    ...(g.step === null ? {} : { nextStep: g.step }),
  }));

  const rows = await tx.query<{ id: string; energy_label: string | null; note: string | null; created_at: Date }>(
    `SELECT id, energy_label, note, created_at FROM check_ins WHERE user_id=$1 AND (retention_until IS NULL OR retention_until > now())
       AND created_at < $2 AND created_at > $3 ORDER BY created_at DESC, id DESC LIMIT 60`,
    [userId, cutoff, new Date(cutoff.getTime() - 14 * DAY_MS)]);
  const checkIns: CheckIn[] = rows.map((r) => {
    const energy = parseEnergy(r.energy_label);
    return { id: r.id, at: r.created_at.toISOString(), ...(energy === undefined ? {} : { energy }) };
  });
  const notes: UserNote[] = (await hasConsent(tx, "memory_personalisation"))
    ? rows.filter((r) => r.note !== null && r.note.trim().length > 0 && r.created_at.getTime() > cutoff.getTime() - 8 * DAY_MS)
      .map((r) => ({ id: r.id, source: "check_in" as const, at: r.created_at.toISOString(), text: r.note as string }))
    : [];

  const base: ComposeBase = {
    today: date, priorities, goals, memories: [], patterns: [], checkIns, notes, calendar: calendarContext(date, f.country),
    preferences: { timingEnabled: true, allowGeneralThemes: c.themes.length > 0 }, directives: [],
    dayOutlook: c.outlook, ...(c.nature.length > 0 ? { nature: c.nature } : {}),
    ...(c.themes.length > 0 ? { timing: { themes: c.themes, calculationRunId: "time-machine", profileId: c.profile, rulesetVersion: d.engine.profileMeta(c.profile as Parameters<TimingEngine["profileMeta"]>[0]).rulesetVersion, windowDate: date } } : {}),
    safety: { crisis: false }, promptVersion: PROMPT_VERSION,
  };
  const reference = dayReference(date, f.today);
  return {
    plan: { ...composeDailyInsight(base), personSeed: userId, ...(reference === undefined ? {} : { dayReference: reference }) },
    usedNotes: notes.some((n) => sanitiseUserText(n.text, 200) !== null),
    recordIds: [...goals.map((g) => g.id), ...checkIns.map((c) => c.id)],
  };
}

/* ------------------------------------------------------------------- cache */

interface CacheRow {
  birth_input_version: number; profile_id: string; written_on: string; copy: "generated" | "catalogue"; capped: boolean;
  reading: Pick<TimeMachineReading, "headline" | "paragraphs" | "try" | "skip">; evidence_ids: string[]; used_notes: boolean;
}

async function cacheRow(tx: UserTx, date: string): Promise<CacheRow | undefined> {
  return (await tx.query<CacheRow>(
    `SELECT birth_input_version, profile_id, written_on::text AS written_on, copy, capped, reading, evidence_ids, used_notes
     FROM time_machine_readings WHERE user_id=$1 AND local_date=$2::date`, [tx.userId, date]))[0];
}

/** A cached reading still stands: same birth inputs, and every record it drew on still exists and may still be used. */
async function stillStands(tx: UserTx, row: CacheRow, key: Computed["key"]): Promise<boolean> {
  if (row.birth_input_version !== key.version || row.profile_id !== key.profile) return false;
  if (row.used_notes && !(await hasConsent(tx, "memory_personalisation"))) return false;
  if (row.evidence_ids.length === 0) return true;
  const found = await tx.query<{ id: string }>(
    `SELECT id FROM goals WHERE user_id=$1 AND id = ANY($2::uuid[])
     UNION ALL SELECT id FROM check_ins WHERE user_id=$1 AND (retention_until IS NULL OR retention_until > now()) AND id = ANY($2::uuid[])`,
    [tx.userId, row.evidence_ids]);
  return found.length === row.evidence_ids.length;
}

const dayReference = (date: string, today: string): "that day" | "this day" | undefined => (date === today ? undefined : date < today ? "that day" : "this day");

/** The wording is settled when the reading is served, so one written for a day ahead still reads right once it has passed. */
function fromCache(row: CacheRow, date: string, today: string): TimeMachineReading {
  const reference = dayReference(date, today);
  const say = (s: string): string => (reference === undefined ? s : speakOfDay(s, reference));
  const r = row.reading;
  return { source: "written_now", written_on: row.written_on, copy: row.copy, headline: say(r.headline), paragraphs: r.paragraphs.map(say), try: suitHour(r.try.map(say), null, isClosedDay(date)), skip: r.skip.map(say) };
}

/* ------------------------------------------------------------- generation */

const capDay = (d: TimeMachineDeps): string => d.now().toISOString().slice(0, 10);

/** Takes one of the day's generations. False when the cap is used. */
async function reserve(tx: UserTx, day: string): Promise<boolean> {
  return (await tx.query(
    `INSERT INTO time_machine_usage (user_id, day, generations) VALUES ($1,$2::date,1)
     ON CONFLICT (user_id, day) DO UPDATE SET generations = time_machine_usage.generations + 1
     WHERE time_machine_usage.generations < $3 RETURNING generations`, [tx.userId, day, TIME_MACHINE_DAILY_CAP])).length > 0;
}

async function capLeft(tx: UserTx, day: string): Promise<boolean> {
  const r = (await tx.query<{ generations: number }>("SELECT generations FROM time_machine_usage WHERE user_id=$1 AND day=$2::date", [tx.userId, day]))[0];
  return (r?.generations ?? 0) < TIME_MACHINE_DAILY_CAP;
}

async function budgetLeft(tx: UserTx, d: TimeMachineDeps): Promise<boolean> {
  try {
    await d.governor.assertAllowed(tx);
    return true;
  } catch (e) {
    if (e instanceof AppError && e.code === "rate_limited") return false;
    throw e;
  }
}

/** A recent safety signal, or the member calling a reading "creepy": nothing new is written from timing (as for Today). */
async function paused(tx: UserTx, now: Date): Promise<boolean> {
  return (await tx.query(
    `SELECT 1 FROM safety_events WHERE user_id=$1 AND occurred_at > $2::timestamptz
     UNION ALL SELECT 1 FROM insight_feedback WHERE user_id=$1 AND feedback='creepy' AND created_at > $3::timestamptz LIMIT 1`,
    [tx.userId, new Date(now.getTime() - DAY_MS), new Date(now.getTime() - 30 * DAY_MS)])).length > 0;
}

interface Write { frame: Frame; computed: Computed; plan: InsightPlan; usedNotes: boolean; recordIds: string[]; useModel: boolean; capped: boolean }

/**
 * Whether what a reading was written from is still there. The member may erase birth details, delete a record or switch
 * memory use off while the model is writing: nothing derived from it may then be stored (rule 05). The birth row is
 * share-locked so an erase waits for this write and removes it with the rest.
 */
async function inputsStillThere(tx: UserTx, w: Write): Promise<boolean> {
  const birth = (await tx.vault((q) => q.query<{ version: number }>("SELECT version FROM vault.birth_profiles WHERE user_id=$1 FOR SHARE", [tx.userId])))[0];
  if (birth?.version !== w.computed.key.version || !(await hasConsent(tx, "personal_timing"))) return false;
  if (w.usedNotes && !(await hasConsent(tx, "memory_personalisation"))) return false;
  if (w.recordIds.length === 0) return true;
  const found = await tx.query(
    "SELECT id FROM goals WHERE user_id=$1 AND id = ANY($2::uuid[]) UNION ALL SELECT id FROM check_ins WHERE user_id=$1 AND id = ANY($2::uuid[])",
    [tx.userId, w.recordIds]);
  return found.length === w.recordIds.length;
}

async function store(tx: UserTx, d: TimeMachineDeps, date: string, w: Write, card: TodayCardResult["card"]): Promise<CacheRow> {
  const written = card?.kind === "full" ? card : null;
  const body = written ?? fallbackTodayCard(w.plan);
  if (body === null) throw new AppError("internal_error", "A reading could not be written for that date");
  const known = new Set((await tx.query<{ id: string }>(
    "SELECT id FROM goals WHERE user_id=$1 UNION ALL SELECT id FROM check_ins WHERE user_id=$1", [tx.userId])).map((r) => r.id));
  const evidence = written === null ? [] : [...new Set(w.plan.evidence.map((e) => e.sourceId).filter((id) => known.has(id)))];
  const reading = { headline: body.headline, paragraphs: [body.teaser, ...body.story], try: [...body.try], skip: [...body.skip] };
  // The first writer wins; only a reading that was held back by the cap may be written over.
  await tx.query(
    `INSERT INTO time_machine_readings (user_id, local_date, birth_input_version, profile_id, written_on, copy, capped, reading, evidence_ids, used_notes)
     VALUES ($1,$2::date,$3,$4,$5::date,$6,$7,$8::jsonb,$9::uuid[],$10)
     ON CONFLICT (user_id, local_date) DO UPDATE SET birth_input_version=EXCLUDED.birth_input_version, profile_id=EXCLUDED.profile_id,
       written_on=EXCLUDED.written_on, copy=EXCLUDED.copy, capped=EXCLUDED.capped, reading=EXCLUDED.reading,
       evidence_ids=EXCLUDED.evidence_ids, used_notes=EXCLUDED.used_notes, created_at=now()
     WHERE time_machine_readings.capped`,
    [tx.userId, date, w.computed.key.version, w.computed.key.profile, w.frame.today, written === null ? "catalogue" : "generated", w.capped,
      JSON.stringify(reading), evidence, written !== null && w.usedNotes]);
  await audit(tx, tx.userId, "time_machine.generated");
  return (await cacheRow(tx, date))!;
}

/* -------------------------------------------------------------------- reads */

/** GET /v1/time-machine/{date}. `today` stands for the member's local today. */
export async function getTimeMachineDay(d: TimeMachineDeps, userId: string, asked: string): Promise<TimeMachineDay> {
  const opening = await d.db.withUser(userId, async (tx) => {
    const frame = await frameFor(tx, d);
    const date = asked === "today" ? frame.today : asked;
    assertInRange(date, frame);
    return { date, isToday: date === frame.today, seen: date === frame.today && (await storedPage(tx, date)) !== null };
  });
  // Today's reading is the Today page itself, made now if the member has not opened it yet.
  if (opening.isToday && !opening.seen) await d.today(userId);

  const date = opening.date;
  const respond = async (tx: UserTx, frame: Frame, over: Partial<TimeMachineDay>): Promise<TimeMachineDay> => ({
    date, today: frame.today, earliest: frame.earliest, latest: frame.latest, state: "ready", reason: null, reading: null, day_type: null,
    stretch: null, fit: null, answer: date < frame.today ? await answerFor(tx, date) : null, tally: await tallyOf(tx), ...over,
  });

  const first = await d.db.withUser(userId, async (tx): Promise<{ done: TimeMachineDay } | { write: Write }> => {
    await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`time_machine:${userId}:${date}`]);
    const frame = await frameFor(tx, d);
    const shown = date <= frame.today ? await storedPage(tx, date) : null;
    const engine = await compute(tx, d, frame, date);
    const facts = engine.state === "ready" ? { stretch: engine.computed.stretch, day_type: engine.computed.outlook.dayLabel ?? engine.computed.outlook.label } : {};
    if (shown !== null) {
      // Today's suggestions fit the reader's hour, as on the Today page (KI-123).
      const reading = { ...shown.reading, try: suitHour(shown.reading.try, date === frame.today ? localHourIn(frame.timezone, d.now()) : null, isClosedDay(date)) };
      return { done: await respond(tx, frame, { reading, fit: shown.fit, ...facts }) };
    }
    if (engine.state === "consent_required") return { done: await respond(tx, frame, { state: "consent_required" }) };
    if (engine.state === "timing_unavailable") return { done: await respond(tx, frame, { state: "timing_unavailable", reason: engine.reason }) };
    if (await paused(tx, d.now())) return { done: await respond(tx, frame, { state: "withheld" }) };

    const { computed } = engine;
    const cached = await cacheRow(tx, date);
    const stands = cached !== undefined && (await stillStands(tx, cached, computed.key));
    if (cached !== undefined && !stands) await tx.query("DELETE FROM time_machine_readings WHERE user_id=$1 AND local_date=$2::date", [userId, date]);
    // A reading held back by the cap is written properly on a later visit, unless the member already answered it.
    const upgrade = stands && cached.capped && (await capLeft(tx, capDay(d))) && (await answerFor(tx, date)) === null && d.gateway !== undefined;
    if (stands && !upgrade) return { done: await respond(tx, frame, { reading: fromCache(cached, date, frame.today), ...facts }) };

    const { plan, usedNotes, recordIds } = await planAsOf(tx, d, frame, date, computed);
    if (plan.kind === "blank") return { done: await respond(tx, frame, { state: "timing_unavailable", reason: "calculation_failed" }) };
    const modelPossible = d.gateway !== undefined && (await budgetLeft(tx, d));
    const useModel = modelPossible && (await reserve(tx, capDay(d)));
    const write: Write = { frame, computed, plan, usedNotes, recordIds, useModel, capped: modelPossible && !useModel };
    if (useModel) return { write };
    return { done: await respond(tx, frame, { reading: fromCache(await store(tx, d, date, write, null), date, frame.today), ...facts }) };
  });
  if ("done" in first) return first.done;

  // The model call runs with no transaction held.
  const { write } = first;
  let result: TodayCardResult;
  let leader: boolean;
  let release: Release | undefined;
  try {
    ({ result, leader } = await d.runner.run(`${userId}:${date}`, async () => {
      release = await d.admission.acquire(userId, "time_machine", d.budget);
      return expressTodayCard(write.plan, {
        gateway: d.gateway as ModelGateway, budget: { ...d.budget, maxSteps: TIME_MACHINE_MAX_CALLS }, maxAttempts: TIME_MACHINE_MAX_CALLS, selfRepair: true,
        attribution: { feature: "daily_insight", userScope: userScope(userId, d.pseudonymSalt), requestId: randomUUID() },
      });
    }));
  } catch (e) {
    release?.();
    await d.db.withUser(userId, async (tx) => {
      await tx.query("UPDATE time_machine_usage SET generations = GREATEST(generations - 1, 0) WHERE user_id=$1 AND day=$2::date", [userId, capDay(d)]);
    });
    throw e;
  }
  if (leader) {
    const codes = [...new Set(result.attempts.filter((a) => a.outcome !== "accepted").flatMap((a): readonly string[] => (a.codes.length > 0 ? a.codes : [a.outcome])))];
    if (codes.length > 0) d.onRejected?.(codes);
  }
  const written = await d.db.withUser(userId, async (tx) => {
    const units = result.usage.inputTokens + result.usage.outputTokens;
    if (leader && units > 0) {
      await d.governor.record(tx, { feature: "time_machine", units, costMicros: result.usage.costMicros ?? null, provider: result.provider ?? "unknown", modelId: result.modelId ?? "unknown" });
    }
    // Returned, not thrown, so the usage above is still recorded.
    if (!(await inputsStillThere(tx, write))) return null;
    const row = await store(tx, d, date, write, result.card);
    const { computed } = write;
    return respond(tx, write.frame, { reading: fromCache(row, date, write.frame.today), stretch: computed.stretch, day_type: computed.outlook.dayLabel ?? computed.outlook.label });
  }, { write: true }).finally(() => release?.());
  if (written === null) throw new AppError("unavailable", "Something changed while this was being written. Please open the day again.", { reason: "inputs_changed" });
  return written;
}

/* ------------------------------------------------------------------ answers */

/** POST /v1/time-machine/{date}/answer. Past dates only, and only for a date the member has a reading for. */
export async function answerTimeMachineDay(tx: UserTx, d: TimeMachineDeps, date: string, req: TimeMachineAnswerRequest): Promise<TimeMachineAnswerResult> {
  const frame = await frameFor(tx, d);
  assertInRange(date, frame);
  if (date >= frame.today) throw new AppError("validation_failed", "Only a day that has passed can be answered", { issues: [{ path: "date", code: "not_past" }] });
  if ((await storedPage(tx, date)) === null && (await cacheRow(tx, date)) === undefined) throw notFound("Reading");
  const note = req.note?.trim() ? req.note.trim() : null;
  const row = (await tx.query<AnswerRow>(
    `INSERT INTO time_machine_answers (user_id, local_date, verdict, note) VALUES ($1,$2::date,$3,$4)
     ON CONFLICT (user_id, local_date) DO UPDATE SET verdict = EXCLUDED.verdict, note = EXCLUDED.note, updated_at = now()
     RETURNING verdict, note, updated_at`, [tx.userId, date, req.verdict, note]))[0]!;
  await audit(tx, tx.userId, "time_machine.answered");
  return { date, answer: toAnswer(row), tally: await tallyOf(tx) };
}
