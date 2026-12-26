import type { OneThing, WeekDay } from "@peermindful/contracts";
import type { UserTx } from "../db/database.js";
import { localDateIn } from "./user-context.js";

/**
 * The week strip and "one thing" for Today. Deterministic and model-free: everything comes from the user's own open goal
 * steps. A step's local date is its `scheduled_at` instant in the user's profile timezone.
 */
export interface OpenStep {
  id: string;
  title: string;
  goal_id: string;
  goal_title: string;
  scheduled_at: Date | null;
}

const addDays = (date: string, n: number): string => new Date(Date.parse(`${date}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

/**
 * `steps` must be ordered scheduled_at ascending, unscheduled last, then by creation (the SQL below does that). Seven days
 * from `today`; `focus` is the first open step scheduled on that local date. Overdue steps are not placed on the strip.
 */
export function deriveWeek(steps: readonly OpenStep[], tz: string, today: string): WeekDay[] {
  const byDate = new Map<string, string>();
  for (const s of steps) {
    if (s.scheduled_at === null) continue;
    const d = localDateIn(tz, new Date(s.scheduled_at));
    if (!byDate.has(d)) byDate.set(d, s.title);
  }
  return Array.from({ length: 7 }, (_, i) => {
    const date = addDays(today, i);
    return { date, focus: byDate.get(date) ?? null };
  });
}

/** The next open step: soonest scheduled first (overdue included), then unscheduled in creation order. */
export function pickOneThing(steps: readonly OpenStep[]): OneThing | null {
  const s = steps[0];
  return s === undefined ? null : { id: s.id, title: s.title, goal_id: s.goal_id, goal_title: s.goal_title };
}

export async function loadOpenSteps(tx: UserTx): Promise<OpenStep[]> {
  return tx.query<OpenStep>(
    `SELECT s.id, s.title, s.goal_id, g.title AS goal_title, s.scheduled_at
     FROM goal_steps s JOIN goals g ON g.user_id = s.user_id AND g.id = s.goal_id
     WHERE s.user_id=$1 AND s.status='open' AND g.status='active'
     ORDER BY s.scheduled_at ASC NULLS LAST, s.created_at, s.id LIMIT 200`,
    [tx.userId],
  );
}

export async function weekAndOneThing(tx: UserTx, tz: string, today: string): Promise<{ week: WeekDay[]; one_thing: OneThing | null }> {
  const steps = await loadOpenSteps(tx);
  return { week: deriveWeek(steps, tz, today), one_thing: pickOneThing(steps) };
}
