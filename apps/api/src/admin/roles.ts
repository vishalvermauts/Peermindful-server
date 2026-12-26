import type { Database } from "../db/database.js";

export const GRANTABLE_ROLES = ["internal_tester", "founder", "admin"] as const;
export type GrantableRole = (typeof GRANTABLE_ROLES)[number];

export class AdminError extends Error {}

/**
 * `admin` opens the admin panel (/admin and /v1/admin/*) and nothing else; `internal_tester` and `founder` open the Engine Lab.
 */
/**
 * Grants or revokes an internal role. This is the ONLY way roles are created: there is no HTTP endpoint for it, and
 * the app role (pm_app) has no write access to admin_roles. The account must already exist (the person signed in once),
 * so the script never provisions identities. Every change writes an audit event.
 */
export async function setInternalRole(db: Database, o: { subject: string; role: GrantableRole; revoke?: boolean; grantedBy: string }): Promise<"granted" | "revoked" | "unchanged"> {
  if (!GRANTABLE_ROLES.includes(o.role)) throw new AdminError(`role must be one of ${GRANTABLE_ROLES.join(", ")}`);
  return db.withSystem(async (q) => {
    const u = (await q.query<{ id: string }>("SELECT id FROM users WHERE auth_subject=$1", [o.subject]))[0];
    if (!u) throw new AdminError("no account with that auth subject; the person must sign in once first");
    if (o.revoke) {
      const del = await q.query("DELETE FROM admin_roles WHERE user_id=$1 AND role=$2 RETURNING user_id", [u.id, o.role]);
      if (del.length === 0) return "unchanged";
      await q.query("INSERT INTO audit_events (actor_id, user_id, action, object_type) VALUES (NULL,$1,'admin_role.revoked','role')", [u.id]);
      return "revoked";
    }
    const ins = await q.query("INSERT INTO admin_roles (user_id, role, granted_by) VALUES ($1,$2,$3) ON CONFLICT (user_id, role) DO NOTHING RETURNING user_id", [u.id, o.role, o.grantedBy]);
    if (ins.length === 0) return "unchanged";
    await q.query("INSERT INTO audit_events (actor_id, user_id, action, object_type) VALUES (NULL,$1,'admin_role.granted','role')", [u.id]);
    return "granted";
  });
}
