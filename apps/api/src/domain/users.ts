import { createHash } from "node:crypto";
import type { Database } from "../db/database.js";
import { logChange } from "./common.js";

export type Resolved = { kind: "active"; userId: string } | { kind: "deleted"; requestId: string };

export const subjectHash = (subject: string) => createHash("sha256").update(subject).digest("hex");

/** Maps a verified identity to a user, provisioning on first sight. Subjects of erased accounts stay blocked. */
export async function resolveIdentity(db: Database, subject: string, emailVerified: boolean): Promise<Resolved> {
  return db.withSystem(async (q) => {
    const found = await q.query<{ id: string }>("SELECT id FROM users WHERE auth_subject=$1", [subject]);
    if (found[0]) return { kind: "active", userId: found[0].id };
    const del = await q.query<{ id: string }>("SELECT id FROM deletion_requests WHERE auth_subject_hash=$1 ORDER BY requested_at DESC LIMIT 1", [subjectHash(subject)]);
    if (del[0]) return { kind: "deleted", requestId: del[0].id };
    const ins = await q.query<{ id: string }>(
      `INSERT INTO users (auth_subject, email_verified_at) VALUES ($1, CASE WHEN $2::boolean THEN now() END)
       ON CONFLICT (auth_subject) DO UPDATE SET auth_subject = EXCLUDED.auth_subject RETURNING id`,
      [subject, emailVerified],
    );
    const id = ins[0]!.id;
    const prof = await q.query("INSERT INTO user_profiles (user_id) VALUES ($1) ON CONFLICT DO NOTHING RETURNING user_id", [id]);
    if (prof.length > 0) {
      await q.query("INSERT INTO notification_preferences (user_id) VALUES ($1) ON CONFLICT DO NOTHING", [id]);
      await logChange(q, id, "profile", id, "upsert", 1);
    }
    return { kind: "active", userId: id };
  });
}
