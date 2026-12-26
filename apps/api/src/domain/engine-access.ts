import type { EngineProfileId, InternalRole } from "@peermindful/contracts/internal";
import type { Config } from "../config.js";
import type { Queryable } from "../db/database.js";

/**
 * Who may reach the hidden timing layer, and which profile it computes for them.
 *
 * - Internal roles (`internal_tester`, `founder`) live in `admin_roles`, written only by the admin CLI (src/admin).
 *   An internal account computes its own active profile (Engine Lab choice, else ENGINE_DEFAULT_PROFILE).
 * - Every other account computes `CONSUMER_TIMING_PROFILE`, which is `none` until DEC-044: no contexts at all.
 */
export interface ProfilePolicy {
  /** Profile to compute for this user, or null when the layer produces nothing for the account. */
  resolve(q: Queryable, userId: string): Promise<EngineProfileId | null>;
  roles(q: Queryable, userId: string): Promise<InternalRole[]>;
}

export async function internalRoles(q: Queryable, userId: string): Promise<InternalRole[]> {
  const rows = await q.query<{ role: InternalRole }>(
    "SELECT role FROM admin_roles WHERE user_id=$1 AND role IN ('internal_tester','founder') ORDER BY role",
    [userId],
  );
  return rows.map((r) => r.role);
}

export function createProfilePolicy(config: Pick<Config, "engineDefaultProfile" | "consumerTimingProfile">): ProfilePolicy {
  return {
    roles: internalRoles,
    async resolve(q, userId) {
      if ((await internalRoles(q, userId)).length === 0) return config.consumerTimingProfile;
      const r = await q.query<{ active_profile: EngineProfileId }>("SELECT active_profile FROM engine_lab_settings WHERE user_id=$1", [userId]);
      return r[0]?.active_profile ?? config.engineDefaultProfile;
    },
  };
}
