import { randomUUID } from "node:crypto";
import type { ExportJob } from "@peermindful/contracts";
import type { EnvelopeCrypto, Sealed } from "../crypto/envelope.js";
import type { UserTx } from "../db/database.js";
import { notFound } from "../errors.js";
import { BIRTH_PURPOSE, type BirthInputs } from "./birth-inputs.js";
import { audit, iso, isoOrNull } from "./common.js";
import { exportContactMessages } from "./contact.js";
import { exportContentReports } from "./reports.js";

/**
 * Account export: the caller's own data only. Every read runs as pm_app or pm_vault with row-level security on the
 * caller, and also filters on the user id. The job row holds no content: the document is built when the job is read and
 * travels inside the authenticated response as a `data:` URL, so no copy of it is stored (not even in the idempotency
 * cache) and no signed link exists that could be shared. A production object store would replace the data URL.
 *
 * Left out on purpose: calculation runs, timing contexts, engine provenance, theme ids, safety signals and usage
 * counters. Those are internal working values, not things the person entered.
 */
const EXPORT_TTL_MINUTES = 15;

interface JobRow { id: string; expires_at: Date; created_at: Date; expired: boolean }

const toJob = (r: JobRow, document: string | null): ExportJob => ({
  id: r.id,
  status: r.expired ? "expired" : "ready",
  format: "json",
  download_url: document === null ? null : `data:application/json;charset=utf-8,${encodeURIComponent(document)}`,
  expires_at: iso(r.expires_at),
  created_at: iso(r.created_at),
});

export async function createExport(tx: UserTx): Promise<ExportJob> {
  await tx.query("DELETE FROM export_jobs WHERE user_id=$1 AND expires_at <= now()", [tx.userId]);
  const rows = await tx.query<JobRow>(
    `INSERT INTO export_jobs (id, user_id, status, expires_at) VALUES ($1,$2,'ready', now() + make_interval(mins => $3))
     RETURNING id, expires_at, created_at, false AS expired`,
    [randomUUID(), tx.userId, EXPORT_TTL_MINUTES],
  );
  await audit(tx, tx.userId, "account.export_requested", "export_job", rows[0]!.id);
  return toJob(rows[0]!, null);
}

export async function getExport(tx: UserTx, crypto: EnvelopeCrypto, id: string): Promise<ExportJob> {
  const row = (await tx.query<JobRow>("SELECT id, expires_at, created_at, expires_at <= now() AS expired FROM export_jobs WHERE user_id=$1 AND id=$2", [tx.userId, id]))[0];
  if (!row) throw notFound("Export");
  if (row.expired) return toJob(row, null);
  const document = JSON.stringify(await buildExport(tx, crypto), null, 2);
  await audit(tx, tx.userId, "account.export_downloaded", "export_job", id);
  return toJob(row, document);
}

type Row = Record<string, unknown>;
/** Database timestamps become ISO strings; everything else is passed through. */
const plain = (rows: Row[]): Row[] => rows.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v instanceof Date ? v.toISOString() : v])));

export async function buildExport(tx: UserTx, crypto: EnvelopeCrypto) {
  const u = tx.userId;
  const read = async (sql: string) => plain(await tx.query<Row>(sql, [u]));

  const account = (await read("SELECT created_at, email_verified_at IS NOT NULL AS email_verified FROM users WHERE id=$1"))[0] ?? null;
  const profile = (await read("SELECT display_name, country, locale, timezone, communication_style, priorities, created_at, updated_at FROM user_profiles WHERE user_id=$1"))[0] ?? null;
  const consents = await read("SELECT consent_type AS type, version, locale, source, granted, occurred_at FROM consents WHERE user_id=$1 ORDER BY occurred_at, id");

  const vault = await tx.vault(async (q) => ({
    birth: (await q.query<{ inputs_sealed: Sealed; time_precision: string; updated_at: Date }>("SELECT inputs_sealed, time_precision, updated_at FROM vault.birth_profiles WHERE user_id=$1", [u]))[0],
    people: await q.query<{ id: string; display_name: string; relationship: string; inputs_sealed: Sealed; created_at: Date; updated_at: Date }>(
      "SELECT id, display_name, relationship, inputs_sealed, created_at, updated_at FROM vault.people WHERE user_id=$1 ORDER BY created_at, id", [u]),
  }));
  const entered = (i: BirthInputs) => ({ birth_date: i.birth_date, birth_time: i.birth_time, ...(i.birth_time_fold ? { time_fold: i.birth_time_fold } : {}), birth_place: i.place_text ? { text: i.place_text, latitude: i.latitude, longitude: i.longitude, timezone: i.timezone } : null });
  const timing = vault.birth
    ? { ...entered(await crypto.open<BirthInputs>(vault.birth.inputs_sealed, u, BIRTH_PURPOSE)), time_precision: vault.birth.time_precision, updated_at: iso(vault.birth.updated_at) }
    : null;
  const people = [];
  for (const p of vault.people) {
    const inputs = await crypto.open<BirthInputs>(p.inputs_sealed, u, `people.inputs:${p.id}`);
    people.push({ name: p.display_name, relationship: p.relationship, ...entered(inputs), created_at: iso(p.created_at), updated_at: iso(p.updated_at) });
  }

  const messages = await tx.query<{ id: string; conversation_id: string; role: string; content_sealed: Sealed; created_at: Date }>(
    "SELECT id, conversation_id, role, content_sealed, created_at FROM messages WHERE user_id=$1 ORDER BY created_at, id", [u]);
  const byConversation = new Map<string, { role: string; content: string; created_at: string }[]>();
  for (const m of messages) {
    const list = byConversation.get(m.conversation_id) ?? [];
    list.push({ role: m.role, content: await crypto.open<string>(m.content_sealed, u, `message.content:${m.id}`), created_at: iso(m.created_at) });
    byConversation.set(m.conversation_id, list);
  }
  const conversations = (await tx.query<{ id: string; title: string | null; created_at: Date; archived_at: Date | null }>(
    "SELECT id, title, created_at, archived_at FROM conversations WHERE user_id=$1 ORDER BY created_at, id", [u]))
    .map((c) => ({ title: c.title, created_at: iso(c.created_at), archived_at: isoOrNull(c.archived_at), messages: byConversation.get(c.id) ?? [] }));

  const steps = await read("SELECT goal_id, title, status, scheduled_at, completed_at, created_at FROM goal_steps WHERE user_id=$1 ORDER BY created_at, id");
  const goals = (await read("SELECT id, title, reason, status, target_date::text AS target_date, priority, created_at, completed_at FROM goals WHERE user_id=$1 ORDER BY created_at, id"))
    .map(({ id, ...g }) => ({ ...g, steps: steps.filter((s) => s["goal_id"] === id).map(({ goal_id: _g, ...s }) => s) }));

  return {
    format_version: 1,
    exported_at: new Date().toISOString(),
    account,
    profile,
    consents,
    // Which devices are set up for notifications. The device token itself is a delivery address and is left out.
    notification_devices: await read("SELECT token_type, platform, app_version, timezone, morning_enabled, morning_time, evening_enabled, evening_time, show_line_on_lock_screen, created_at, updated_at FROM push_registrations WHERE user_id=$1 ORDER BY created_at, id"),
    // When and from which kind of app the account was last used.
    app_activity: await read("SELECT platform, app_version, first_seen_at, last_seen_at FROM account_activity WHERE user_id=$1 ORDER BY platform"),
    timing_profile: timing,
    people,
    check_ins: await read("SELECT mood_label AS mood, energy_label AS energy, note, created_at FROM check_ins WHERE user_id=$1 ORDER BY created_at, id"),
    // Withdrawn and replaced readings are never shown again (they may quote something since deleted), so they stay out.
    readings: await read("SELECT local_date::text AS date, content, why, created_at FROM insights WHERE user_id=$1 AND replaced_at IS NULL AND withdrawn_at IS NULL ORDER BY local_date, created_at"),
    fit_answers: await read("SELECT i.local_date::text AS date, f.verdict, f.note, f.updated_at FROM insight_fit f JOIN insights i ON i.user_id=f.user_id AND i.id=f.insight_id WHERE f.user_id=$1 ORDER BY f.updated_at"),
    reading_feedback: await read("SELECT i.local_date::text AS date, f.feedback, f.created_at FROM insight_feedback f JOIN insights i ON i.user_id=f.user_id AND i.id=f.insight_id WHERE f.user_id=$1 ORDER BY f.created_at"),
    time_machine_answers: await read("SELECT local_date::text AS date, verdict, note, updated_at FROM time_machine_answers WHERE user_id=$1 ORDER BY local_date"),
    time_machine_readings: await read("SELECT local_date::text AS date, written_on::text AS written_on, reading, created_at FROM time_machine_readings WHERE user_id=$1 ORDER BY local_date"),
    nature_chapters: await read("SELECT chapter_id AS chapter, content, verdict AS your_answer, written_at FROM library_chapters WHERE user_id=$1 ORDER BY chapter_id"),
    weekly_reviews: await read("SELECT period_start::text AS week_start, period_end::text AS week_end, content->'text' AS review, content->'ahead' AS days_ahead, created_at FROM weekly_reviews WHERE user_id=$1 ORDER BY period_start"),
    weekly_review_answers: await read("SELECT period_start::text AS week_start, moved AS what_moved, blocked AS what_got_in_the_way, goal AS goal_still_matters, goal_note, updated_at FROM weekly_review_answers WHERE user_id=$1 ORDER BY period_start"),
    portrait_answers: await read("SELECT verdict, updated_at FROM nature_feedback WHERE user_id=$1 ORDER BY updated_at"),
    conversations,
    contact_messages: await exportContactMessages(tx, crypto),
    content_reports: await exportContentReports(tx, crypto),
    memories: await read("SELECT type, content, status, sensitivity, retention_until, created_at, updated_at FROM memory_items WHERE user_id=$1 ORDER BY created_at, id"),
    patterns: await read("SELECT title, summary, reading, question, status, user_correction, first_observed_at, last_observed_at FROM pattern_hypotheses WHERE user_id=$1 ORDER BY first_observed_at, id"),
    pattern_feedback: await read("SELECT p.title AS pattern, f.feedback, f.correction_text, f.created_at FROM pattern_feedback f JOIN pattern_hypotheses p ON p.user_id=f.user_id AND p.id=f.pattern_id WHERE f.user_id=$1 ORDER BY f.created_at"),
    goals,
  };
}
