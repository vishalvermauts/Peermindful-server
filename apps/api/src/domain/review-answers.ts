import type { UserTx } from "../db/database.js";

/**
 * The member's latest answers to the weekly review's questions, in their own words, for the pages and replies of the
 * week that follows. The caller has already checked that memory use is allowed (consent `memory_personalisation`).
 */

/** A week, plus one day for time zones. */
const ANSWER_DAYS = 8;

export interface ReviewAnswerNote {
  readonly id: string;
  readonly at: string;
  readonly text: string;
}

const GOAL = { yes: "My goal still matters.", changed: "My goal has changed.", no: "My goal does not matter to me now." } as const;

export async function recentReviewAnswer(tx: UserTx, now: Date): Promise<ReviewAnswerNote | null> {
  const r = (await tx.query<{ id: string; moved: string | null; blocked: string | null; goal: keyof typeof GOAL | null; goal_note: string | null; updated_at: Date }>(
    `SELECT id, moved, blocked, goal, goal_note, updated_at FROM weekly_review_answers
     WHERE user_id=$1 AND updated_at > $2::timestamptz ORDER BY updated_at DESC, period_start DESC LIMIT 1`,
    [tx.userId, new Date(now.getTime() - ANSWER_DAYS * 86_400_000)]))[0];
  if (r === undefined) return null;
  const text = [
    r.blocked === null ? "" : `What got in the way: ${r.blocked}`,
    r.moved === null ? "" : `What moved: ${r.moved}`,
    r.goal === null ? "" : GOAL[r.goal],
    r.goal_note ?? "",
  ].filter((s) => s.length > 0).map((s) => (/[.!?]$/.test(s) ? s : `${s}.`)).join(" ");
  return text.length === 0 ? null : { id: r.id, at: r.updated_at.toISOString(), text };
}
