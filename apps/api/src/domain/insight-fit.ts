import type { InsightFit, InsightFitRequest, InsightFitVerdict } from "@peermindful/contracts";
import type { FitSummary } from "@peermindful/intelligence";
import type { UserTx } from "../db/database.js";
import { notFound } from "../errors.js";
import { audit, iso } from "./common.js";
import { hasConsent } from "./consents.js";

/**
 * "Did today fit?" (A51). One answer per insight and user; a later answer replaces it, so the same day's answer can change.
 * The note is stored with the answer and is never returned in a summary or sent to a model: the model sees counts only.
 */

/** The summary covers the last this-many days of answers. */
export const FIT_WINDOW_DAYS = 14;

interface FitRow {
  insight_id: string;
  verdict: InsightFitVerdict;
  note: string | null;
  updated_at: Date;
}

const toFit = (r: FitRow): InsightFit => ({ insight_id: r.insight_id, verdict: r.verdict, note: r.note, updated_at: iso(r.updated_at) });

/** The user's answer for one insight, or null. Used by the today response. */
export async function loadInsightFit(tx: UserTx, insightId: string): Promise<InsightFit | null> {
  const row = (await tx.query<FitRow>("SELECT insight_id, verdict, note, updated_at FROM insight_fit WHERE user_id=$1 AND insight_id=$2", [tx.userId, insightId]))[0];
  return row ? toFit(row) : null;
}

/** POST /v1/insights/{id}/fit. Another account's insight, a withdrawn insight and an unknown id are the same 404. */
export async function setInsightFit(tx: UserTx, insightId: string, req: InsightFitRequest): Promise<InsightFit> {
  const exists = await tx.query("SELECT 1 FROM insights WHERE user_id=$1 AND id=$2 AND withdrawn_at IS NULL", [tx.userId, insightId]);
  if (exists.length === 0) throw notFound("Insight");
  const note = req.note?.trim() ? req.note.trim() : null;
  const row = (
    await tx.query<FitRow>(
      `INSERT INTO insight_fit (user_id, insight_id, verdict, note) VALUES ($1,$2,$3,$4)
       ON CONFLICT (user_id, insight_id) DO UPDATE SET verdict = EXCLUDED.verdict, note = EXCLUDED.note, updated_at = now()
       RETURNING insight_id, verdict, note, updated_at`,
      [tx.userId, insightId, req.verdict, note],
    )
  )[0]!;
  await audit(tx, tx.userId, "insight.fit", "insight", insightId);
  return toFit(row);
}

interface SummaryRow {
  verdict: InsightFitVerdict;
  season: string;
  day_label: string;
}

/** Mutable while counting; the summary exposes it as the readonly FitTally of the intelligence package. */
type Tally = Record<InsightFitVerdict, number>;
const emptyTally = (): Tally => ({ yes: 0, partly: 0, no: 0 });

function tally(rows: readonly SummaryRow[], keyOf: (r: SummaryRow) => string): Map<string, Tally> {
  const out = new Map<string, Tally>();
  for (const r of rows) {
    const t = out.get(keyOf(r)) ?? emptyTally();
    t[r.verdict] += 1;
    out.set(keyOf(r), t);
  }
  return out;
}

/**
 * The summary for the prompt. Only with `memory_personalisation` consent (the answers describe what the user shares);
 * undefined otherwise or when there are no answers in the window, so the prompt carries nothing it does not need.
 */
export async function fitSummary(tx: UserTx, now: Date): Promise<FitSummary | undefined> {
  if (!(await hasConsent(tx, "memory_personalisation"))) return undefined;
  const since = new Date(now.getTime() - FIT_WINDOW_DAYS * 86_400_000);
  const rows = await tx.query<SummaryRow>(
    `SELECT f.verdict, COALESCE(i.today_card->'timing_period'->>'label', 'none') AS season,
            COALESCE(i.provenance->>'day_label', 'none') AS day_label
     FROM insight_fit f JOIN insights i ON i.user_id = f.user_id AND i.id = f.insight_id
     WHERE f.user_id=$1 AND f.updated_at > $2::timestamptz`,
    [tx.userId, since],
  );
  if (rows.length === 0) return undefined;
  const overall = emptyTally();
  for (const r of rows) overall[r.verdict] += 1;
  return {
    windowDays: FIT_WINDOW_DAYS,
    total: rows.length,
    overall,
    bySeason: [...tally(rows, (r) => r.season)].map(([season, t]) => ({ season, ...t })),
    byDayLabel: [...tally(rows, (r) => r.day_label)].map(([dayLabel, t]) => ({ dayLabel, ...t })),
  };
}
