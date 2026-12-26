import type { NatureDetailResponse, NatureFeedback, NatureFeedbackResult, NatureResponse, OutlookResponse, OutlookSeason } from "@peermindful/contracts";
import {
  dayFlavour, dayNote, daysBetween, deriveDayOutlook, expressCopy, natureCopyOutput, natureCopyPrompt, natureEssayOutput, natureEssayPrompt,
  repairNatureCopy, repairSeasonCopy, seasonCopyOutput, seasonCopyPrompt, validateNatureCopy, validateNatureEssay, validateSeasonCopy,
  type GenerationBudget, type ModelGateway, type NatureCopy, type NatureCopySeed, type NatureEssay, type SeasonCopy,
  type SeasonCopySeed, type SeasonView, type TimingDay,
} from "@peermindful/intelligence";
import type { Database, UserTx } from "../db/database.js";
import { AppError, notFound } from "../errors.js";
import { audit } from "./common.js";
import { isNotAdmitted, type ModelAdmission, type ModelJob, type Release } from "./model-admission.js";
import { userScope, type UsageGovernor } from "./agent.js";
import type { LayerEntry } from "./personal-cache.js";
import { copyScope, loadStoredCopy, seasonCopyKey, seasonKey, storeCopy, type CopyScope } from "./personal-copy.js";
import { consumerThemeId, natureVerdicts, readLayers, type Layers, type LayerDeps } from "./personal-layers.js";
import { loadTimingDays, localDateIn } from "./user-context.js";
import { randomUUID } from "node:crypto";

/**
 * The consumer views of the personal layers (A47): GET /v1/nature, the nature feedback write and GET /v1/outlook.
 * Model-written copy is validated; when it is missing or refused the editorial seed text is returned and `copy` says so.
 * Each model call runs between two short transactions (no connection is held while the model waits, as for Today).
 * Accepted copy is stored (`personal-copy.ts`, KI-078), so a period or theme keeps its wording across days and restarts.
 */

export interface PersonalDeps extends LayerDeps {
  db: Database;
  gateway: ModelGateway | undefined;
  governor: UsageGovernor;
  admission: ModelAdmission;
  budget: GenerationBudget;
  pseudonymSalt: string;
  /** Receives validator codes only (never model text). */
  onRejected?: (scope: "nature" | "outlook", codes: string[]) => void;
}

const shiftDays = (date: string, n: number): string => new Date(Date.parse(`${date}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const addMonths = (date: string, months: number): string => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() + months);
  return d.toISOString().slice(0, 10);
};
const catalogueBody = (s: SeasonView): string => (s.focus === undefined ? s.description : `${s.description} ${s.focus}`);

async function userZone(tx: UserTx): Promise<string> {
  return (await tx.query<{ timezone: string }>("SELECT timezone FROM user_profiles WHERE user_id=$1", [tx.userId]))[0]?.timezone ?? "UTC";
}

/** Whether a model call may be made now: a gateway is configured and today's budget is not used (rule 18). */
async function copyAllowed(tx: UserTx, d: PersonalDeps): Promise<boolean> {
  if (d.gateway === undefined) return false;
  try {
    await d.governor.assertAllowed(tx);
    return true;
  } catch (e) {
    if (e instanceof AppError && e.code === "rate_limited") return false;
    throw e;
  }
}

/** A permit for one piece of copy, or null when busy or the budget is taken: the authored text is shown, unstored. */
async function admitted(d: PersonalDeps, userId: string, job: ModelJob): Promise<Release | null> {
  try {
    return await d.admission.acquire(userId, job, d.budget);
  } catch (e) {
    if (isNotAdmitted(e)) return null;
    throw e;
  }
}

async function recordUsage(tx: UserTx, d: PersonalDeps, usage: { inputTokens: number; outputTokens: number; costMicros?: number }, provider?: string, modelId?: string): Promise<void> {
  const units = usage.inputTokens + usage.outputTokens;
  if (units <= 0) return;
  await d.governor.record(tx, { feature: "personal_layers", units, costMicros: usage.costMicros ?? null, provider: provider ?? "unknown", modelId: modelId ?? "unknown" });
}

/** The state of a layer read that did not yield a ready entry, in the consumer shape. */
function notReady(l: Exclude<Layers, { state: "ready" }>): { state: "consent_required" } | { state: "timing_unavailable"; reason: Extract<Layers, { state: "timing_unavailable" }>["reason"] } {
  return l.state === "consent_required" ? { state: "consent_required" } : { state: "timing_unavailable", reason: l.reason };
}

/* ------------------------------------------------------------------ nature */

function natureBody(entry: LayerEntry, copies: readonly NatureCopy[] | undefined, verdicts: ReadonlyMap<string, NatureFeedback>): NatureResponse {
  const byId = new Map((copies ?? []).map((c) => [c.id, c]));
  return {
    state: "ready",
    copy: copies === undefined ? "catalogue" : "generated",
    themes: entry.nature.map((n) => {
      const c = byId.get(n.id);
      const id = consumerThemeId(n.id);
      return { id, title: c?.title ?? n.title, body: c?.body ?? n.description, life_areas: [...n.lifeAreas], feedback: verdicts.get(id) ?? null };
    }),
  };
}

function fallbackEssay(title: string, description: string): NatureEssay {
  return {
    overview: description,
    work: `Pay attention to whether "${title}" tends to show up when you start a task, weigh trade-offs, or decide how much preparation feels like enough.`,
    relationships: "Notice whether this tendency helps others feel understood—or ever creates friction when someone around you moves at a different pace.",
    lowEnergy: "Tendencies that serve you well on steady days may feel louder when you are tired. Pause and ask whether it is helping right now.",
    leanInto: "Notice the moments this tendency gives you clarity, steadiness, or real ease without forcing it.",
    watchFor: "Watch for the point where a helpful instinct turns into an automatic habit you did not consciously choose.",
    questions: [
      `When did "${title}" genuinely help you over the past week?`,
      "When might a lighter version of this tendency serve you better?",
    ],
  };
}

const toEssay = (e: NatureEssay) => ({ ...e, questions: [...e.questions] });

/** GET /v1/nature/{id}/detail. Lazily generates and caches a deep, multi-section essay for one theme. */
export async function getNatureDetail(d: PersonalDeps, userId: string, themeId: string): Promise<NatureDetailResponse> {
  const first = await d.db.withUser(userId, async (tx) => {
    const layers = await readLayers(tx, d, await localToday(tx, d));
    if (layers.state === "consent_required") throw new AppError("consent_required", "Consent for personal timing is required", { consent: "personal_timing" });
    if (layers.state !== "ready") throw notFound("Nature theme");
    const theme = layers.entry.nature.find((n) => consumerThemeId(n.id) === themeId);
    if (!theme) throw notFound("Nature theme");
    const scope = await copyScope(d, layers.version, layers.entry.profile);
    if (!layers.entry.natureEssays.has(theme.id) || layers.entry.natureCopy === undefined) await loadStoredCopy(tx, layers.entry, scope);
    const cachedTitle = layers.entry.natureCopy?.find((c) => c.id === theme.id)?.title ?? theme.title;
    const cached = layers.entry.natureEssays.get(theme.id);
    if (cached !== undefined) return { done: { id: themeId, title: cachedTitle, copy: "generated" as const, essay: toEssay(cached) } };
    if (!(await copyAllowed(tx, d))) {
      return { done: { id: themeId, title: cachedTitle, copy: "catalogue" as const, essay: toEssay(fallbackEssay(cachedTitle, theme.description)) } };
    }
    // The other tendencies, so this essay does not contradict them (KI-083).
    const others = layers.entry.nature.filter((n) => n.id !== theme.id)
      .map((n) => layers.entry.natureCopy?.find((c) => c.id === n.id)?.title ?? n.title);
    return { entry: layers.entry, scope, theme, title: cachedTitle, others };
  });
  if ("done" in first) return first.done;

  const { entry, scope, theme, title, others } = first;
  const gateway = d.gateway as ModelGateway;
  const seed: NatureCopySeed = { id: theme.id, title, description: theme.description };
  const release = await admitted(d, userId, "nature_essay");
  if (release === null) return { id: themeId, title, copy: "catalogue", essay: toEssay(fallbackEssay(title, theme.description)) };
  const gen = await expressCopy(natureEssayPrompt(seed, others), natureEssayOutput, validateNatureEssay, {
    gateway, budget: d.budget, attribution: { feature: "personal_layers", userScope: userScope(userId, d.pseudonymSalt), requestId: randomUUID() },
  }).catch((e: unknown) => { release(); throw e; });
  if (gen.value === null && gen.codes.length > 0) d.onRejected?.("nature", [...gen.codes]);
  const essay = gen.value;
  await d.db.withUser(userId, async (tx) => {
    await recordUsage(tx, d, gen.usage, gen.provider, gen.modelId);
    if (essay !== null && (await storeCopy(tx, scope, [{ scope: "essay", itemKey: themeId, copy: essay, validUntil: null }]))) await loadStoredCopy(tx, entry, scope);
  }).finally(release);
  // A concurrent request may have stored its essay first: serve the stored one so both agree.
  const shown = entry.natureEssays.get(theme.id) ?? essay;
  if (shown !== null) return { id: themeId, title, copy: "generated", essay: toEssay(shown) };
  return { id: themeId, title, copy: "catalogue", essay: toEssay(fallbackEssay(title, theme.description)) };
}

/** GET /v1/nature. Copy is generated at most once per birth-input version and then served from the cache. */
export async function getNature(d: PersonalDeps, userId: string): Promise<NatureResponse> {
  const first = await d.db.withUser(userId, async (tx): Promise<{ done: NatureResponse } | { entry: LayerEntry; scope: CopyScope; verdicts: ReadonlyMap<string, NatureFeedback> }> => {
    const layers = await readLayers(tx, d, await localToday(tx, d));
    if (layers.state !== "ready") return { done: notReady(layers) };
    const { entry } = layers;
    const verdicts = await natureVerdicts(tx, layers.version);
    const scope = await copyScope(d, layers.version, entry.profile);
    if (entry.natureCopy === undefined) await loadStoredCopy(tx, entry, scope);
    if (entry.natureCopy !== undefined) return { done: natureBody(entry, entry.natureCopy, verdicts) };
    if (!(await copyAllowed(tx, d))) return { done: natureBody(entry, undefined, verdicts) };
    return { entry, scope, verdicts };
  });
  if ("done" in first) return first.done;

  const { entry, scope, verdicts } = first;
  const gateway = d.gateway as ModelGateway;
  const seeds: NatureCopySeed[] = entry.nature.map((n) => ({ id: n.id, title: n.title, description: n.description }));
  const ids = seeds.map((s) => s.id);
  // Phase 2: the model call, with no transaction held.
  const release = await admitted(d, userId, "nature");
  if (release === null) return natureBody(entry, undefined, verdicts);
  const gen = await expressCopy(natureCopyPrompt(seeds), natureCopyOutput(ids), (items) => validateNatureCopy(items, ids), {
    gateway, budget: d.budget, attribution: { feature: "personal_layers", userScope: userScope(userId, d.pseudonymSalt), requestId: randomUUID() },
  }, repairNatureCopy).catch((e: unknown) => { release(); throw e; });
  if (gen.value === null && gen.codes.length > 0) d.onRejected?.("nature", [...gen.codes]);
  // Phase 3: record the usage and store the copy for the birth-input version it was written for.
  const copies = gen.value;
  await d.db.withUser(userId, async (tx) => {
    await recordUsage(tx, d, gen.usage, gen.provider, gen.modelId);
    if (copies === null) return;
    const items = copies.map((c) => ({ scope: "nature" as const, itemKey: consumerThemeId(c.id), copy: { title: c.title, body: c.body }, validUntil: null }));
    if (await storeCopy(tx, scope, items)) await loadStoredCopy(tx, entry, scope);
  }).finally(release);
  return natureBody(entry, entry.natureCopy ?? copies ?? undefined, verdicts);
}

/**
 * POST /v1/nature/{id}/feedback. One answer per theme for the current birth-input version; a later answer replaces it.
 * Stored in `nature_feedback` (migration 0009), so it survives restarts and is erased with the birth data.
 */
export async function setNatureFeedback(tx: UserTx, d: LayerDeps, themeId: string, feedback: NatureFeedback): Promise<NatureFeedbackResult> {
  const layers = await readLayers(tx, d, await localToday(tx, d));
  if (layers.state === "consent_required") throw new AppError("consent_required", "Consent for personal timing is required", { consent: "personal_timing" });
  if (layers.state !== "ready") throw notFound("Nature theme");
  if (!layers.entry.nature.some((n) => consumerThemeId(n.id) === themeId)) throw notFound("Nature theme");
  await tx.query(
    `INSERT INTO nature_feedback (user_id, theme_id, birth_input_version, verdict) VALUES ($1,$2,$3,$4)
     ON CONFLICT (user_id, theme_id, birth_input_version) DO UPDATE SET verdict = EXCLUDED.verdict, updated_at = now()`,
    [tx.userId, themeId, layers.version, feedback],
  );
  // The object id is a uuid column; the theme id is an opaque string, so only the action is recorded.
  await audit(tx, tx.userId, "nature.feedback");
  return { id: themeId, feedback };
}

async function localToday(tx: UserTx, d: LayerDeps): Promise<string> {
  return localDateIn(await userZone(tx), d.now());
}

/* ----------------------------------------------------------------- outlook */

interface OutlookInput {
  readonly today: string;
  readonly entry: LayerEntry;
  readonly days: readonly TimingDay[];
  readonly months: number;
  /** The member's id: the week's lines rotate per person. */
  readonly personSeed: string;
}

function outlookBody(input: OutlookInput): OutlookResponse {
  const { today, entry, days, months, personSeed } = input;
  const current = entry.seasons.find((s) => s.startDate <= today && today <= s.endDate);
  if (current === undefined) return { state: "timing_unavailable", reason: "calculation_failed" };
  const limit = addMonths(today, months);
  // A cached timeline may still hold a season that has ended since it was computed.
  const shown = entry.seasons.filter((s) => s.endDate >= today && s.startDate <= limit);
  const copyOf = (s: SeasonView) => entry.seasonCopy.get(seasonKey(s));
  const seasons: OutlookSeason[] = shown.map((s) => {
    const c = copyOf(s);
    return { label: s.label, start: s.startDate, end: s.endDate, days: s.days, kind: s.kind, title: c?.title ?? s.title, body: withPeak(c?.body ?? catalogueBody(s), s, today), also: alsoOf(s), ...historyOf(s) };
  });
  const contacts = shown.filter((s) => s.kind === "contact");
  const copy = contacts.length > 0 && contacts.every((s) => copyOf(s) !== undefined) ? "generated" : "catalogue";
  const week: { date: string; flavour: string; note: string }[] = [];
  for (let i = 0; i < 7; i += 1) {
    const date = shiftDays(today, i);
    const o = deriveDayOutlook(days, date, entry.seasons);
    if (o === null) return { state: "timing_unavailable", reason: "calculation_failed" };
    const label = o.dayLabel ?? o.label;
    const stretch = entry.seasons.find((s) => s.startDate <= date && date <= s.endDate);
    week.push({ date, flavour: dayFlavour({ date, label }, o.label, stretch?.lifeAreas[0], personSeed), note: dayNote({ date, label }, stretch?.lifeAreas[0], personSeed) });
  }
  const cur = copyOf(current);
  return {
    state: "ready",
    copy,
    current: {
      label: current.label, start: current.startDate, end: current.endDate, days_left: daysBetween(today, current.endDate),
      title: cur?.title ?? current.title, body: withPeak(cur?.body ?? catalogueBody(current), current, today), also: alsoOf(current), ...historyOf(current),
    },
    seasons,
    week,
  };
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/**
 * The day a stretch is strongest, when the engine puts one inside it. A stretch with `since` already sends its days in
 * `strongest`, which the app words itself; the app drops them otherwise, so for the rest the day is said in the body.
 */
export function withPeak(body: string, s: SeasonView, today: string): string {
  if (s.since !== undefined) return body;
  const days = (s.strongest ?? []).filter((d) => d >= s.startDate && d <= s.endDate);
  const day = days.find((d) => d >= today) ?? days[days.length - 1];
  if (day === undefined) return body;
  const when = `${Number(day.slice(8, 10))} ${MONTHS[Number(day.slice(5, 7)) - 1]}`;
  return `${body} ${day >= today ? "It may be felt most" : "It may have been felt most"} around ${when}.`;
}

/** When the longer cycle behind a season began and when it was at its strongest (debate, A61). Absent for a cycle that began with it. */
function historyOf(s: SeasonView): { since?: string; strongest?: string[] } {
  return s.since === undefined ? {} : { since: s.since, strongest: [...(s.strongest ?? [])] };
}

/** Other cycles in play during a season, in contract form (KI-068). */
function alsoOf(s: SeasonView): { label: SeasonView["label"]; title: string; start: string; end: string }[] {
  return s.also.map((a) => ({ label: a.label, title: a.title, start: a.startDate, end: a.endDate }));
}

/** GET /v1/outlook?months=. Season copy is generated for the missing contact seasons only, then cached per season. */
export async function getOutlook(d: PersonalDeps, userId: string, months: number): Promise<OutlookResponse> {
  const first = await d.db.withUser(userId, async (tx): Promise<{ done: OutlookResponse } | { entry: LayerEntry; scope: CopyScope; missing: SeasonCopySeed[]; input: OutlookInput }> => {
    const today = await localToday(tx, d);
    const layers = await readLayers(tx, d, today);
    if (layers.state !== "ready") return { done: notReady(layers) as OutlookResponse };
    const profile = await d.policy.resolve(tx, userId);
    if (profile === null) return { done: { state: "timing_unavailable", reason: "not_enabled" } };
    const days = await loadTimingDays(tx, profile, today, await userZone(tx));
    const { entry } = layers;
    const input: OutlookInput = { today, entry, days, months, personSeed: userId };
    const limit = addMonths(today, months);
    const missingNow = () => entry.seasons
      .filter((s) => s.kind === "contact" && s.endDate >= today && s.startDate <= limit && !entry.seasonCopy.has(seasonKey(s)))
      .map((s) => ({ key: seasonKey(s), label: s.label, title: s.title, description: catalogueBody(s), startDate: s.startDate, endDate: s.endDate }));
    const scope = await copyScope(d, layers.version, entry.profile);
    let missing = missingNow();
    if (missing.length > 0) {
      await loadStoredCopy(tx, entry, scope);
      missing = missingNow();
    }
    if (missing.length === 0 || !(await copyAllowed(tx, d))) return { done: outlookBody(input) };
    return { entry, scope, missing, input };
  });
  if ("done" in first) return first.done;

  const { entry, scope, missing, input } = first;
  const gateway = d.gateway as ModelGateway;
  const keys = missing.map((m) => m.key);
  const taken = [...entry.seasonCopy.values()].map((c) => c.title);
  const release = await admitted(d, userId, "outlook");
  if (release === null) return outlookBody(input);
  const gen = await expressCopy(seasonCopyPrompt(missing, taken), seasonCopyOutput(keys), (items) => validateSeasonCopy(items, keys, taken), {
    gateway, budget: d.budget, attribution: { feature: "personal_layers", userScope: userScope(userId, d.pseudonymSalt), requestId: randomUUID() },
  }, (items) => repairSeasonCopy(items, missing, taken)).catch((e: unknown) => { release(); throw e; });
  if (gen.value === null && gen.codes.length > 0) d.onRejected?.("outlook", [...gen.codes]);
  const written = gen.value as SeasonCopy[] | null;
  await d.db.withUser(userId, async (tx) => {
    await recordUsage(tx, d, gen.usage, gen.provider, gen.modelId);
    if (written === null) return;
    const byKey = new Map(entry.seasons.map((s) => [seasonKey(s), s]));
    const items = written.flatMap((c) => {
      const s = byKey.get(c.key);
      return s === undefined ? [] : [{ scope: "season" as const, itemKey: seasonCopyKey(s), copy: { title: c.title, body: c.body }, validUntil: s.endDate }];
    });
    if (await storeCopy(tx, scope, items)) await loadStoredCopy(tx, entry, scope);
  }).finally(release);
  return outlookBody(input);
}
