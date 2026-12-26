import { createHash } from "node:crypto";
import type { ExpressionTheme } from "@peermindful/astro-engine";
import {
  calendarContext, deriveDayOutlook, type DayOutlook, type RecentCard,
} from "@peermindful/intelligence";
import type {
  CheckIn as IntelCheckIn, ComposeBase, ContinuityFact, EvidenceRef, Goal as IntelGoal, LifeArea, MemoryItem as IntelMemory, NatureSeed, PatternItem,
  RecentInsight, TimingDay, UserDirective, UserNote, UserPriority,
} from "@peermindful/intelligence";
import { GUIDANCE_KINDS, HIGH_STAKES_TOPICS, LIFE_AREAS, pageOpening, sanitiseUserText } from "@peermindful/intelligence";
import type { UserTx } from "../db/database.js";
import type { EnvelopeCrypto } from "../crypto/envelope.js";
import { hasConsent } from "./consents.js";
import { recentUserMessages } from "./conversations.js";
import type { ProfilePolicy } from "./engine-access.js";
import { consumerThemeId, natureVerdicts, readLayers, type LayerDeps } from "./personal-layers.js";
import { fitSummary } from "./insight-fit.js";
import { recentReviewAnswer } from "./review-answers.js";

/**
 * Gathers everything the intelligence layer may use for one user and one user-local day, from the user's own rows.
 * Nothing here is invented: a missing source yields an empty list, never a placeholder. Rule 16 precedence is kept by
 * the orchestrator; this module only supplies honest inputs and the lookups needed to explain them later.
 */

export const PROMPT_VERSION = "daily-insight-template-1";

const PRIORITY_AREA: Readonly<Record<string, LifeArea>> = {
  career: "career", relationships: "relationships", wellbeing: "wellbeing", learning: "growth", creativity: "creativity",
  // The profile has no finance priority; "home life" is closest to the people and household around the user.
  home_life: "relationships",
};
const PRIORITY_LABEL: Readonly<Record<string, string>> = {
  career: "Career", relationships: "Relationships", wellbeing: "Wellbeing", learning: "Learning", creativity: "Creativity", home_life: "Home life",
};

/** Deterministic RFC-4122-shaped id so a profile priority can be cited as evidence like any other record. */
export function priorityId(userId: string, priority: string): string {
  const h = createHash("sha256").update(`${userId}:priority:${priority}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/**
 * The goals table has no life area. It is inferred from the goal's own words; when nothing matches, the user's single
 * priority is used, otherwise "growth". This is a heuristic that only decides which priority a goal can support.
 */
const AREA_WORDS: ReadonlyArray<readonly [LifeArea, RegExp]> = [
  ["career", /\b(?:job|work|career|cv|resume|interview|boss|manager|colleague|promotion|office|client|applications?|business|clients?|portfolio|salary)\b/i],
  ["relationships", /\b(?:partner|friends?|family|relationship|mum|mom|dad|sister|brother|dating|lonely|parents?|kids?|children|call)\b/i],
  ["wellbeing", /\b(?:sleep|energy|rest|exercise|run|running|walk|walking|routine|health|wellbeing|burnout|stress|gym|10k|swim\w*|yoga|meditat\w*)\b/i],
  ["creativity", /\b(?:write|writing|draw|paint|music|create|creative|design|novel|song|poem|photograph\w*|art)\b/i],
  ["growth", /\b(?:learn|habit|growth|improve|course|study|read|reading|skill|language|exam|degree)\b/i],
  ["finance_reflection", /\b(?:money|budget|spend|spending|saving|savings|bills|debt)\b/i],
];
export function inferLifeArea(text: string, priorities: readonly UserPriority[]): LifeArea {
  const hit = AREA_WORDS.find(([, re]) => re.test(text));
  if (hit) return hit[0];
  const areas = new Set(priorities.map((p) => p.lifeArea));
  const only = areas.size === 1 ? [...areas][0] : undefined;
  return only ?? "growth";
}

/** check_ins.energy_label is free text. Only unambiguous labels become a 1 to 5 value; everything else stays unknown. */
export function parseEnergy(label: string | null): number | undefined {
  if (label === null) return undefined;
  const t = label.trim().toLowerCase();
  if (/^[1-5]$/.test(t)) return Number(t);
  if (/^(very low|exhausted|depleted|drained out)$/.test(t)) return 1;
  if (/^(low|tired|drained|flat)$/.test(t)) return 2;
  if (/^(medium|ok|okay|moderate|fine|neutral|steady)$/.test(t)) return 3;
  if (/^(high|good|bright)$/.test(t)) return 4;
  if (/^(very high|great|energised|energized)$/.test(t)) return 5;
  return undefined;
}

/** The user-local calendar date of `now` in `tz` (YYYY-MM-DD). Falls back to UTC for an unknown zone. */
/** The hour of the day (0 to 23) in `tz`; UTC for an unknown zone. */
export function localHourIn(tz: string, now: Date): number {
  const fmt = (zone: string) => Number(new Intl.DateTimeFormat("en-GB", { timeZone: zone, hour: "2-digit", hourCycle: "h23" }).format(now));
  try {
    return fmt(tz);
  } catch {
    return fmt("UTC");
  }
}

export function localDateIn(tz: string, now: Date): string {
  const fmt = (zone: string) => new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
  try {
    return fmt(tz);
  } catch {
    return fmt("UTC");
  }
}

export interface TimingUse {
  readonly contextId: string;
  readonly runId: string | null;
  readonly profileId: string;
  readonly rulesetVersion: string;
}

export interface EvidenceLookup {
  readonly goals: ReadonlyMap<string, { title: string }>;
  readonly memories: ReadonlyMap<string, { content: string; createdAt: string; hypothesis: boolean }>;
  readonly patterns: ReadonlyMap<string, { title: string; confirmed: boolean }>;
  readonly checkIns: ReadonlyMap<string, { label: string; createdAt: string; note?: string }>;
  /** The user's own Reflect messages used as card material. */
  readonly messages: ReadonlyMap<string, { content: string; createdAt: string }>;
  readonly priorities: ReadonlyMap<string, { label: string }>;
  /** The member's weekly review answers used as card material. */
  readonly reviews?: ReadonlyMap<string, { content: string; createdAt: string }>;
}

export interface UserContext {
  readonly timezone: string;
  readonly region: string | null;
  readonly localToday: string;
  readonly compose: ComposeBase;
  readonly lookup: EvidenceLookup;
  readonly timingUse: TimingUse | null;
  /** The person's top nature theme seeds (plain, for the card). Empty without a ready timing layer. */
  readonly nature: readonly NatureSeed[];
  /** Today's day outlook (period and position), present whenever the account has a timing context today, quiet days included. */
  readonly dayOutlook: DayOutlook | null;
  readonly hasActiveGoal: boolean;
  readonly hasPriority: boolean;
  /** Changes whenever anything the insight is composed from changes. */
  readonly fingerprint: string;
}

export interface GatherDeps {
  policy: ProfilePolicy;
  /**
   * Opens the user's sealed Reflect messages. Given only by the Today insight; without it no message text is gathered.
   * Check-in notes and messages are used only while the user allows memory use (consent `memory_personalisation`).
   */
  crypto?: EnvelopeCrypto;
  /**
   * Loads the personal layers (season timeline and nature themes) for the period and the card. Without it the timing path
   * falls back to the day-based derivation, which only the legacy callers use.
   */
  layers?: LayerDeps;
}

/** Notes and messages reach the composer for this many days (the card quotes the last 7; one extra day covers time zones). */
const NOTE_DAYS = 8;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const oneOf = <T extends string>(list: readonly T[], v: unknown): v is T => typeof v === "string" && (list as readonly string[]).includes(v);

/** Stored themes are expression-safe by construction; they are still re-checked here because the row is data, not code. */
export function parseThemes(raw: unknown): ExpressionTheme[] {
  if (!Array.isArray(raw)) return [];
  const out: ExpressionTheme[] = [];
  for (const t of raw) {
    if (!isRecord(t)) continue;
    const { id, strength, lifeArea, guidanceKind, allowedGuidanceKinds, description, bannedUses } = t;
    if (typeof id !== "string" || typeof strength !== "number" || typeof description !== "string") continue;
    if (!oneOf(LIFE_AREAS, lifeArea) || !oneOf(GUIDANCE_KINDS, guidanceKind)) continue;
    if (!Array.isArray(allowedGuidanceKinds) || !allowedGuidanceKinds.every((k) => oneOf(GUIDANCE_KINDS, k))) continue;
    if (!Array.isArray(bannedUses) || !bannedUses.every((k) => oneOf(HIGH_STAKES_TOPICS, k))) continue;
    out.push({ id, strength, lifeArea, guidanceKind, allowedGuidanceKinds, description, bannedUses });
  }
  return out;
}

const DAY_MS = 86_400_000;

/** A check-in label is the person's own free text: only a short, safe one is put into a fact. */
function factLabel(label: string | null): string | null {
  if (label === null) return null;
  const clean = sanitiseUserText(label)?.trim().toLowerCase().replace(/["\n]+/g, " ") ?? "";
  return clean.length > 0 && clean.length <= 30 ? clean : null;
}

const FIT_FACT: Readonly<Record<string, string>> = {
  yes: "Yesterday you said the page fitted.", partly: "Yesterday you said the page partly fitted.", no: "Yesterday you said the page did not fit.",
};

/**
 * What the person recorded today or yesterday, as plain facts the page may refer to (A65): the latest check-in labels of each
 * day and their answer to yesterday's page. Never a note, never a reading of what it means. The caller has already checked
 * that memory use is allowed.
 */
async function continuityFacts(
  tx: UserTx, date: string, timezone: string,
  checkIns: readonly { id: string; mood_label: string | null; energy_label: string | null; created_at: Date }[],
): Promise<ContinuityFact[]> {
  const yesterday = new Date(Date.parse(`${date}T00:00:00Z`) - DAY_MS).toISOString().slice(0, 10);
  const facts: ContinuityFact[] = [];
  for (const [day, on, opening] of [["yesterday", yesterday, "Yesterday you checked in"], ["today", date, "Today you checked in"]] as const) {
    const c = checkIns.find((row) => localDateIn(timezone, row.created_at) === on); // newest first
    if (c === undefined) continue;
    const mood = factLabel(c.mood_label);
    const energy = factLabel(c.energy_label);
    const parts = [...(mood === null ? [] : [`mood "${mood}"`]), ...(energy === null ? [] : [`energy "${energy}"`])];
    if (parts.length === 0) continue;
    facts.push({
      day, text: `${opening}: ${parts.join(", ")}.`, words: [mood, energy, "check"].filter((w): w is string => w !== null),
      evidence: { class: "user_stated", sourceId: c.id },
    });
  }
  const fit = (await tx.query<{ verdict: string }>(
    `SELECT f.verdict FROM insight_fit f JOIN insights i ON i.user_id = f.user_id AND i.id = f.insight_id
     WHERE f.user_id=$1 AND i.insight_type='daily' AND i.local_date=$2::date ORDER BY f.updated_at DESC LIMIT 1`, [tx.userId, yesterday]))[0];
  const text = fit === undefined ? undefined : FIT_FACT[fit.verdict];
  if (text !== undefined) facts.push({ day: "yesterday", text, words: ["fit", "page"] });
  return facts;
}

/** Computed days from `date` on for the entitled profile (same consent and run gates as the day itself). */
export async function loadTimingDays(tx: UserTx, profile: string, date: string, timezone: string): Promise<TimingDay[]> {
  const rows = await tx.vault(async (q) =>
    q.query<{ local_date: string; themes: unknown }>(
      `SELECT c.local_date::text AS local_date, c.themes
       FROM vault.timing_contexts c
       JOIN vault.calculation_runs r ON r.id = c.run_id AND r.status = 'succeeded'
       JOIN vault.birth_profiles b ON b.user_id = c.user_id AND b.version = r.birth_profile_version
       JOIN public.timing_consents tc ON tc.user_id = c.user_id AND tc.revoked_at IS NULL
       WHERE c.user_id=$1 AND c.profile_id=$2 AND c.local_date >= $3::date AND c.local_date <= ($3::date + 30) AND c.tz_id=$4
         AND (c.expires_at IS NULL OR c.expires_at > now())
       ORDER BY c.local_date`,
      [tx.userId, profile, date, timezone],
    ),
  );
  return rows.map((r) => ({ date: r.local_date, themes: parseThemes(r.themes) }));
}

export async function gatherUserContext(tx: UserTx, deps: GatherDeps, opts: { date?: string; now: Date }): Promise<UserContext> {
  const userId = tx.userId;
  const profileRow = (await tx.query<{ timezone: string; locale: string; country: string | null; priorities: string[] }>("SELECT timezone, locale, country, priorities FROM user_profiles WHERE user_id=$1", [userId]))[0];
  const timezone = profileRow?.timezone ?? "UTC";
  const localToday = localDateIn(timezone, opts.now);
  const date = opts.date ?? localToday;
  const region = /-([A-Za-z]{2})$/.exec(profileRow?.locale ?? "")?.[1]?.toUpperCase() ?? null;

  /* priorities, in the order the user ranked them */
  const priorities: UserPriority[] = (profileRow?.priorities ?? [])
    .filter((p) => PRIORITY_AREA[p] !== undefined)
    .map((p, i) => ({ id: priorityId(userId, p), lifeArea: PRIORITY_AREA[p] as LifeArea, label: PRIORITY_LABEL[p] as string, rank: i + 1 }));

  /* goals and the user's own next step (first open step) */
  const goalRows = await tx.query<{ id: string; title: string; reason: string | null }>(
    "SELECT id, title, reason FROM goals WHERE user_id=$1 AND status='active' ORDER BY created_at, id LIMIT 50", [userId]);
  const steps = await tx.query<{ goal_id: string; title: string }>(
    `SELECT DISTINCT ON (goal_id) goal_id, title FROM goal_steps WHERE user_id=$1 AND status='open'
     ORDER BY goal_id, scheduled_at NULLS LAST, created_at, id`, [userId]);
  const stepOf = new Map(steps.map((s) => [s.goal_id, s.title]));
  const goals: IntelGoal[] = goalRows.map((g) => ({
    id: g.id, title: g.title, lifeArea: inferLifeArea(`${g.title} ${g.reason ?? ""}`, priorities), status: "active", epistemicStatus: "user_stated",
    ...(stepOf.has(g.id) ? { nextStep: stepOf.get(g.id) as string } : {}),
  }));

  /* memory use (consent `memory_personalisation`) covers kept memories, check-in notes, Reflect messages and continuity */
  const memoryAllowed = await hasConsent(tx, "memory_personalisation");

  /* memories: only active, unexpired, ordinary (sensitive or pending items never reach the composer) */
  const memRows = !memoryAllowed ? [] : await tx.query<{ id: string; content: string; sensitivity: string; created_at: Date }>(
    `SELECT id, content, sensitivity, created_at FROM memory_items
     WHERE user_id=$1 AND status='active' AND sensitivity='ordinary_personal_reflection' AND (retention_until IS NULL OR retention_until > now())
     ORDER BY created_at DESC, id DESC LIMIT 50`, [userId]);
  const memories: IntelMemory[] = memRows.map((m) => ({
    id: m.id, content: m.content, epistemicStatus: "user_stated", sensitivity: "normal", observedAt: m.created_at.toISOString(),
    lifeArea: inferLifeArea(m.content, []),
  }));

  /* pattern hypotheses */
  const patRows = await tx.query<{ id: string; title: string; status: string; confidence: number; evidence_ids: string[]; review_after: Date | null }>(
    `SELECT id, title, status, confidence, evidence_ids, review_after FROM pattern_hypotheses
     WHERE user_id=$1 AND status IN ('user_unconfirmed','confirmed') ORDER BY last_observed_at DESC, id LIMIT 20`, [userId]);
  const patterns: PatternItem[] = patRows.map((p) => ({
    id: p.id, title: p.title, status: p.status === "confirmed" ? "user_confirmed" : "user_unconfirmed", confidence: p.confidence, evidenceIds: p.evidence_ids,
    ...(p.review_after ? { reviewAfter: p.review_after.toISOString() } : {}),
  }));

  /* check-ins from the last 14 days that have not expired */
  const ciRows = await tx.query<{ id: string; energy_label: string | null; mood_label: string | null; note: string | null; created_at: Date }>(
    `SELECT id, energy_label, mood_label, note, created_at FROM check_ins
     WHERE user_id=$1 AND (retention_until IS NULL OR retention_until > now()) AND created_at > $2::timestamptz
     ORDER BY created_at DESC, id DESC LIMIT 60`, [userId, new Date(opts.now.getTime() - 14 * DAY_MS)]);
  const checkIns: IntelCheckIn[] = ciRows.map((c) => {
    const energy = parseEnergy(c.energy_label);
    return { id: c.id, at: c.created_at.toISOString(), ...(energy === undefined ? {} : { energy }) };
  });

  /* the user's own words: check-in notes and Reflect messages, only while memory use is allowed */
  const notes: UserNote[] = [];
  const messageRows: { id: string; content: string; at: Date }[] = [];
  let continuity: ContinuityFact[] = [];
  if (memoryAllowed) {
    continuity = await continuityFacts(tx, date, timezone, ciRows);
    // Last week's review answers are the member's own words for this week's pages.
    const answered = await recentReviewAnswer(tx, opts.now);
    if (answered !== null) notes.push({ id: answered.id, source: "review", at: answered.at, text: answered.text });
    const since = new Date(opts.now.getTime() - NOTE_DAYS * DAY_MS);
    for (const c of ciRows) {
      if (c.note === null || c.note.trim().length === 0 || c.created_at <= since) continue;
      const energy = parseEnergy(c.energy_label);
      notes.push({ id: c.id, source: "check_in", at: c.created_at.toISOString(), text: c.note, ...(energy === undefined ? {} : { energy }) });
    }
    if (deps.crypto !== undefined) {
      messageRows.push(...(await recentUserMessages(tx, deps.crypto, since, 5)));
      for (const m of messageRows) notes.push({ id: m.id, source: "reflect", at: m.at.toISOString(), text: m.content });
    }
  }

  /* weekday, weekend and public holiday in the user's country (KI-060) */
  const calendar = calendarContext(date, profileRow?.country);

  /* previous days' insights, for repetition control */
  const recentRows = await tx.query<{ local_date: string; provenance: Record<string, unknown>; content: string; today_card: unknown }>(
    `SELECT local_date::text AS local_date, provenance, content, today_card FROM insights
     WHERE user_id=$1 AND insight_type='daily' AND replaced_at IS NULL AND withdrawn_at IS NULL AND local_date < $2::date AND local_date >= ($2::date - 7)
     ORDER BY local_date DESC LIMIT 7`, [userId, date]);
  const recentInsights: RecentInsight[] = recentRows.map((r) => {
    const p = r.provenance;
    const strengths = isRecord(p["theme_strengths"]) ? (p["theme_strengths"] as Record<string, number>) : undefined;
    return {
      date: r.local_date, themeIds: Array.isArray(p["theme_ids"]) ? (p["theme_ids"] as string[]) : [], text: r.content,
      ...(strengths ? { themeStrengths: strengths } : {}),
      ...(typeof p["goal_id"] === "string" ? { goalId: p["goal_id"] } : {}),
      ...(oneOf(GUIDANCE_KINDS, p["guidance_kind"]) ? { guidanceKind: p["guidance_kind"] } : {}),
    };
  });

  // The headlines, try and skip items and areas already shown, newest first, so today's page does not repeat them (KI-058, KI-081).
  const recentCards: RecentCard[] = recentRows.flatMap((r) => {
    const card = r.today_card;
    if (!isRecord(card) || card["kind"] !== "full" || typeof card["headline"] !== "string" || !Array.isArray(card["try"])) return [];
    const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((t): t is string => typeof t === "string") : []);
    return [{
      date: r.local_date, headline: card["headline"], try: strings(card["try"]), skip: strings(card["skip"]),
      ...(typeof card["area"] === "string" ? { area: card["area"] } : {}),
      openings: strings(card["story"]).map(pageOpening),
      texts: [...strings([card["teaser"]]), ...strings(card["story"])],
    }];
  });
  // Headlines of the week before as well, so a headline does not come back two weeks later word for word (KI-081).
  const olderHeadlines = await tx.query<{ local_date: string; headline: string | null }>(
    `SELECT local_date::text AS local_date, today_card->>'headline' AS headline FROM insights
     WHERE user_id=$1 AND insight_type='daily' AND replaced_at IS NULL AND withdrawn_at IS NULL
       AND local_date < ($2::date - 7) AND local_date >= ($2::date - 14) AND today_card->>'kind' = 'full'
     ORDER BY local_date DESC LIMIT 7`, [userId, date]);
  for (const r of olderHeadlines) if (r.headline !== null) recentCards.push({ date: r.local_date, headline: r.headline, try: [], skip: [] });

  /* The user's feedback is an explicit statement and outranks timing (rule 16 section 10). */
  const fbRows = await tx.query<{ id: string; feedback: string; created_at: Date; themes: string[] | null }>(
    `SELECT f.id, f.feedback, f.created_at, (SELECT array_agg(t) FROM jsonb_array_elements_text(COALESCE(i.provenance->'theme_ids','[]'::jsonb)) t) AS themes
     FROM insight_feedback f JOIN insights i ON i.user_id=f.user_id AND i.id=f.insight_id
     WHERE f.user_id=$1 AND f.feedback IN ('not_relevant','inaccurate','creepy') AND f.created_at > now() - interval '30 days'`, [userId]);
  const directives: UserDirective[] = [];
  let timingPaused = false;
  for (const f of fbRows) {
    const themes = f.themes ?? [];
    if (themes.length === 0) continue;
    if (f.feedback === "creepy") timingPaused = true;
    else if (f.created_at.getTime() > opts.now.getTime() - 14 * DAY_MS) {
      directives.push({ id: f.id, statedAt: f.created_at.toISOString(), expiresAt: new Date(f.created_at.getTime() + 14 * DAY_MS).toISOString(), blocks: { themeIds: themes } });
    }
  }

  /* recent safety signal: the day's guidance is withheld */
  const crisis = (await tx.query("SELECT 1 FROM safety_events WHERE user_id=$1 AND occurred_at > $2::timestamptz LIMIT 1", [userId, new Date(opts.now.getTime() - DAY_MS)])).length > 0;

  /* timing: only what the worker produced, for an account the server flag enables, with consent active */
  let timing: ComposeBase["timing"];
  let timingUse: TimingUse | null = null;
  let dayOutlook: DayOutlook | null = null;
  let nature: NatureSeed[] = [];
  const profile = await deps.policy.resolve(tx, userId);
  if (profile !== null && !timingPaused && (await hasConsent(tx, "personal_timing"))) {
    const row = await tx.vault(async (q) =>
      (
        await q.query<{ id: string; run_id: string; themes: unknown; profile_id: string; provenance: Record<string, unknown> }>(
          `SELECT c.id, c.run_id, c.themes, c.profile_id, c.provenance
           FROM vault.timing_contexts c
           JOIN vault.calculation_runs r ON r.id = c.run_id AND r.status = 'succeeded'
           JOIN vault.birth_profiles b ON b.user_id = c.user_id AND b.version = r.birth_profile_version
           JOIN public.timing_consents tc ON tc.user_id = c.user_id AND tc.revoked_at IS NULL
           WHERE c.user_id=$1 AND c.profile_id=$2 AND c.local_date=$3::date AND c.tz_id=$4 AND (c.expires_at IS NULL OR c.expires_at > now())`,
          [userId, profile, date, timezone],
        )
      )[0],
    );
    if (row) {
      const themes = parseThemes(row.themes);
      const ruleset = typeof row.provenance["ruleset_version"] === "string" ? (row.provenance["ruleset_version"] as string) : "unknown";
      // The period and outlook come from the computed days, so a quiet day (no theme) still has one (KI-036).
      const days = await loadTimingDays(tx, profile, date, timezone);
      timingUse = { contextId: row.id, runId: row.run_id, profileId: row.profile_id, rulesetVersion: ruleset };
      // The period is the current SEASON (A47). Its label and dates come from the season timeline; the day's own themes add only flavour.
      if (deps.layers === undefined) {
        dayOutlook = deriveDayOutlook(days, date);
      } else {
        const layers = await readLayers(tx, deps.layers, date);
        if (layers.state === "ready") {
          dayOutlook = deriveDayOutlook(days, date, layers.entry.seasons);
          // Themes the person marked "not me" never reach the card (A51). The rest are ranked as the engine ranked them; the
          // day brief rotates through all of them, one a day, so the whole profile is used (KI-081).
          const verdicts = await natureVerdicts(tx, layers.version);
          nature = layers.entry.nature
            .filter((n) => verdicts.get(consumerThemeId(n.id)) !== "not_me")
            .map((n) => ({ id: n.id, title: n.title, description: n.description }));
        }
      }
      if (themes.length > 0) timing = { themes, calculationRunId: row.run_id, profileId: row.profile_id, rulesetVersion: ruleset, windowDate: date };
    }
  }

  // Counts of the recent "did it fit" answers, only with memory use allowed (A51). Notes are never gathered here.
  const fit = await fitSummary(tx, opts.now);

  const compose: ComposeBase = {
    today: date, priorities, goals, memories, patterns, checkIns, notes, calendar, recentCards,
    // With a ready timing context the day's strongest theme may carry the outlook even when no theme matches a priority:
    // priorities rank the themes, they never gate them (DEC-070). Without timing there is nothing to carry it.
    preferences: { timingEnabled: timingUse !== null, allowGeneralThemes: timing !== undefined },
    directives, recentInsights, ...(timing ? { timing } : {}), ...(dayOutlook ? { dayOutlook } : {}), ...(nature.length > 0 ? { nature } : {}),
    ...(fit ? { fit } : {}),
    ...(continuity.length > 0 ? { continuity } : {}),
    safety: { crisis }, promptVersion: PROMPT_VERSION,
  };

  const lookup: EvidenceLookup = {
    goals: new Map(goalRows.map((g) => [g.id, { title: g.title }])),
    memories: new Map(memRows.map((m) => [m.id, { content: m.content, createdAt: m.created_at.toISOString(), hypothesis: false }])),
    patterns: new Map(patRows.map((p) => [p.id, { title: p.title, confirmed: p.status === "confirmed" }])),
    checkIns: new Map(ciRows.map((c) => [c.id, {
      label: c.energy_label ?? c.mood_label ?? "Check-in", createdAt: c.created_at.toISOString(),
      ...(c.note !== null && c.note.trim().length > 0 ? { note: c.note } : {}),
    }])),
    reviews: new Map(notes.filter((n) => n.source === "review").map((n) => [n.id, { content: n.text, createdAt: n.at }])),
    messages: new Map(messageRows.map((m) => [m.id, { content: m.content, createdAt: m.at.toISOString() }])),
    priorities: new Map(priorities.map((p) => [p.id, { label: p.label }])),
  };
  // The composer's own sources (not the clock, not the recent history) decide whether a refresh is a real change.
  const fingerprint = createHash("sha256")
    .update(JSON.stringify({ date, calendar, priorities, goals, memories: memories.map((m) => [m.id, m.content]), patterns, checkIns, notes, directives, timing, dayOutlook, nature, fit, continuity, crisis, timingPaused }))
    .digest("hex");
  return { timezone, region, localToday, compose, lookup, timingUse, nature, dayOutlook, hasActiveGoal: goals.length > 0, hasPriority: priorities.length > 0, fingerprint };
}

export type { EvidenceRef };
