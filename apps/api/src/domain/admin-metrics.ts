/*
 * Read-only figures for the admin panel (DEC-079). Members appear only as the pseudonym used in the logs. No query here
 * selects a name, email address, auth subject, birth input, note, message or anything else a member wrote.
 */
import type { Database } from "../db/database.js";
import { pseudonym } from "../logger.js";
import { summariseInbox } from "./contact.js";
import { summariseReports } from "./reports.js";
import { iso, isoOrNull } from "./common.js";

export interface AdminReads {
  db: Database;
  salt: string;
  now: () => Date;
}

export const LIVE_WINDOW_MINUTES = 5;
const DAY_MS = 86_400_000;
const utcDay = (d: Date) => d.toISOString().slice(0, 10);
/** The last `n` UTC dates, oldest first, ending today. */
const lastDays = (now: Date, n: number) => Array.from({ length: n }, (_, i) => utcDay(new Date(now.getTime() - (n - 1 - i) * DAY_MS)));
const startOfDay = (day: string) => new Date(`${day}T00:00:00.000Z`);
const before = (now: Date, ms: number) => new Date(now.getTime() - ms);

export async function overview(r: AdminReads) {
  const now = r.now();
  const days = lastDays(now, 30);
  return r.db.withSystem(async (q) => {
    const members = (await q.query<{ n: number }>("SELECT count(*)::int AS n FROM users"))[0]!.n;
    const created = await q.query<{ day: string; n: number }>(
      "SELECT to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day, count(*)::int AS n FROM users WHERE created_at >= $1 GROUP BY 1", [startOfDay(days[0]!)]);
    const byDay = new Map(created.map((c) => [c.day, c.n]));
    const active = (await q.query<{ today: number; week: number; month: number; live: number }>(
      `SELECT count(DISTINCT user_id) FILTER (WHERE last_seen_at >= $1)::int AS today,
              count(DISTINCT user_id) FILTER (WHERE last_seen_at >= $2)::int AS week,
              count(DISTINCT user_id) FILTER (WHERE last_seen_at >= $3)::int AS month,
              count(DISTINCT user_id) FILTER (WHERE last_seen_at >= $4)::int AS live
       FROM account_activity`,
      [startOfDay(utcDay(now)), before(now, 7 * DAY_MS), before(now, 30 * DAY_MS), before(now, LIVE_WINDOW_MINUTES * 60_000)]))[0]!;
    const since = (await q.query<{ t: Date | null }>("SELECT min(first_seen_at) AS t FROM account_activity"))[0]!.t;
    return {
      generated_at: iso(now),
      total_members: members,
      new_members_by_day: days.map((date) => ({ date, count: byDay.get(date) ?? 0 })),
      active: { today: active.today, last_7_days: active.week, last_30_days: active.month },
      live_members: active.live,
      live_window_minutes: LIVE_WINDOW_MINUTES,
      activity_recorded_since: isoOrNull(since),
    };
  });
}

export async function live(r: AdminReads, page: { limit: number; offset: number }) {
  const now = r.now();
  const since = before(now, LIVE_WINDOW_MINUTES * 60_000);
  return r.db.withSystem(async (q) => {
    const total = (await q.query<{ n: number }>("SELECT count(DISTINCT user_id)::int AS n FROM account_activity WHERE last_seen_at >= $1", [since]))[0]!.n;
    const rows = await q.query<{ user_id: string; platforms: string[]; app_versions: (string | null)[]; last_seen_at: Date }>(
      `SELECT user_id, array_agg(platform ORDER BY platform) AS platforms, array_agg(app_version ORDER BY platform) AS app_versions, max(last_seen_at) AS last_seen_at
       FROM account_activity WHERE last_seen_at >= $1 GROUP BY user_id ORDER BY max(last_seen_at) DESC, user_id LIMIT $2 OFFSET $3`,
      [since, page.limit, page.offset]);
    return {
      generated_at: iso(now),
      window_minutes: LIVE_WINDOW_MINUTES,
      total,
      ...page,
      items: rows.map((x) => ({
        id: pseudonym(x.user_id, r.salt),
        platforms: x.platforms,
        app_versions: [...new Set(x.app_versions.filter((v): v is string => v !== null))],
        last_seen_at: iso(x.last_seen_at),
      })),
    };
  });
}

/** `q` is part of a pseudonym. The pseudonym is not stored, so a search works it out for each account. */
export async function members(r: AdminReads, o: { limit: number; offset: number; q?: string | undefined }) {
  return r.db.withSystem(async (q) => {
    let total: number;
    let ids: string[];
    if (o.q === undefined) {
      total = (await q.query<{ n: number }>("SELECT count(*)::int AS n FROM users"))[0]!.n;
      ids = (await q.query<{ id: string }>("SELECT id FROM users ORDER BY created_at DESC, id LIMIT $1 OFFSET $2", [o.limit, o.offset])).map((x) => x.id);
    } else {
      const matches = (await q.query<{ id: string }>("SELECT id FROM users ORDER BY created_at DESC, id")).filter((x) => pseudonym(x.id, r.salt).includes(o.q!));
      total = matches.length;
      ids = matches.slice(o.offset, o.offset + o.limit).map((x) => x.id);
    }
    const rows = await q.query<{ id: string; created_at: Date; country: string | null; birth: boolean; last_seen_at: Date | null; platforms: string[] | null }>(
      `SELECT u.id, u.created_at, p.country,
              EXISTS (SELECT 1 FROM vault.birth_profiles b WHERE b.user_id = u.id) AS birth,
              (SELECT max(a.last_seen_at) FROM account_activity a WHERE a.user_id = u.id) AS last_seen_at,
              (SELECT array_agg(a.platform ORDER BY a.platform) FROM account_activity a WHERE a.user_id = u.id) AS platforms
       FROM users u LEFT JOIN user_profiles p ON p.user_id = u.id
       WHERE u.id = ANY($1::uuid[]) ORDER BY u.created_at DESC, u.id`,
      [ids]);
    return {
      total,
      limit: o.limit,
      offset: o.offset,
      items: rows.map((x) => ({
        id: pseudonym(x.id, r.salt),
        created_date: utcDay(x.created_at),
        last_seen_at: isoOrNull(x.last_seen_at),
        platforms: x.platforms ?? [],
        country: x.country,
        has_birth_details: x.birth,
      })),
    };
  });
}

/**
 * An "installation" here is one account on one kind of app: the clients send no install identifier and no operating
 * system version, so physical devices cannot be counted.
 */
export async function installations(r: AdminReads, page: { limit: number; offset: number }) {
  const month = before(r.now(), 30 * DAY_MS);
  return r.db.withSystem(async (q) => {
    const platforms = await q.query<{ platform: string; accounts: number; active_30_days: number; last_seen_at: Date }>(
      `SELECT platform, count(*)::int AS accounts, count(*) FILTER (WHERE last_seen_at >= $1)::int AS active_30_days, max(last_seen_at) AS last_seen_at
       FROM account_activity GROUP BY platform ORDER BY platform`, [month]);
    const total = (await q.query<{ n: number }>("SELECT count(*)::int AS n FROM (SELECT 1 FROM account_activity GROUP BY platform, app_version) v"))[0]!.n;
    const versions = await q.query<{ platform: string; app_version: string | null; accounts: number; last_seen_at: Date }>(
      `SELECT platform, app_version, count(*)::int AS accounts, max(last_seen_at) AS last_seen_at
       FROM account_activity GROUP BY platform, app_version ORDER BY platform, app_version DESC NULLS LAST LIMIT $1 OFFSET $2`, [page.limit, page.offset]);
    const push = await q.query<{ platform: string; app_version: string; registrations: number; last_updated_at: Date }>(
      `SELECT platform, app_version, count(*)::int AS registrations, max(updated_at) AS last_updated_at
       FROM push_registrations GROUP BY platform, app_version ORDER BY platform, app_version DESC LIMIT 100`);
    return {
      platforms: platforms.map((p) => ({ ...p, last_seen_at: iso(p.last_seen_at) })),
      versions: { total, ...page, items: versions.map((v) => ({ ...v, last_seen_at: iso(v.last_seen_at) })) },
      notification_registrations: push.map((p) => ({ ...p, last_updated_at: iso(p.last_updated_at) })),
      not_recorded: ["operating system version", "install or device identifier"],
    };
  });
}

/** From `usage_events`, by UTC day and feature. Units are model tokens for `agent.*` events. Cost is null when no call reported one. */
export async function usage(r: AdminReads, o: { days: number }) {
  const dates = lastDays(r.now(), o.days);
  const rows = await r.db.withSystem((q) =>
    q.query<{ date: string; feature: string; events: number; units: string; cost_micros: string | null; priced_events: number }>(
      `SELECT to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS date, event_type AS feature, count(*)::int AS events,
              sum(units)::text AS units, sum(cost_estimate_micros)::text AS cost_micros, count(cost_estimate_micros)::int AS priced_events
       FROM usage_events WHERE created_at >= $1 GROUP BY 1, 2 ORDER BY 1 DESC, 2`,
      [startOfDay(dates[0]!)]));
  const items = rows.map((x) => ({ ...x, units: Number(x.units), cost_micros: x.cost_micros === null ? null : Number(x.cost_micros) }));
  const by_day = dates.map((date) => {
    const day = items.filter((i) => i.date === date);
    const priced = day.filter((i) => i.cost_micros !== null);
    return {
      date,
      events: day.reduce((n, i) => n + i.events, 0),
      tokens: day.filter((i) => i.feature.startsWith("agent.")).reduce((n, i) => n + i.units, 0),
      cost_micros: priced.length === 0 ? null : priced.reduce((n, i) => n + i.cost_micros!, 0),
    };
  });
  return { days: o.days, by_day, items };
}

export async function inbox(r: AdminReads, page: { limit: number; offset: number }) {
  const [contact, reports] = [await summariseInbox(r.db, page), await summariseReports(r.db, page)];
  const member = <T extends { user_id: string; created_at: Date }>({ user_id, created_at, ...rest }: T) => ({ member: pseudonym(user_id, r.salt), created_at: iso(created_at), ...rest });
  return {
    ...page,
    contact: { total: contact.total, by_topic: contact.topics, recent: contact.recent.map(member) },
    reports: { total: reports.total, by_type_and_reason: reports.groups, recent: reports.recent.map(member) },
    deletion_requests: { open: contact.deletions.open, oldest_open_at: isoOrNull(contact.deletions.oldest) },
  };
}
