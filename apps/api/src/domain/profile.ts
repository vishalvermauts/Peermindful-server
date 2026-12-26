import type { UserProfile, UserProfileUpdate } from "@peermindful/contracts";
import type { UserTx } from "../db/database.js";
import { AppError, notFound } from "../errors.js";
import { conflict, iso, logChange } from "./common.js";

interface Row {
  id: string;
  email_verified_at: Date | null;
  display_name: string | null;
  locale: string;
  timezone: string;
  country: string | null;
  communication_style: UserProfile["communication_style"];
  priorities: UserProfile["priorities"];
  version: number;
  created_at: Date;
  updated_at: Date;
}
const SELECT = `SELECT u.id, u.email_verified_at, p.display_name, p.locale, p.timezone, p.country, p.communication_style, p.priorities, p.version, p.created_at, p.updated_at
                FROM user_profiles p JOIN users u ON u.id = p.user_id WHERE p.user_id = $1`;
const toProfile = (r: Row): UserProfile => ({
  id: r.id, email_verified: r.email_verified_at !== null, display_name: r.display_name, locale: r.locale, timezone: r.timezone, country: r.country,
  communication_style: r.communication_style, priorities: r.priorities, version: r.version, created_at: iso(r.created_at), updated_at: iso(r.updated_at),
});

export async function getProfile(tx: UserTx): Promise<UserProfile> {
  const r = (await tx.query<Row>(SELECT, [tx.userId]))[0];
  if (!r) throw notFound("Profile");
  return toProfile(r);
}

function validTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** True when the update would change nothing: every field it carries already has that value. */
function alreadyApplied(current: UserProfile, input: UserProfileUpdate): boolean {
  return Object.entries(input).every(([key, value]) =>
    key === "version" || value === undefined || JSON.stringify(value) === JSON.stringify(current[key as keyof UserProfile]));
}

/**
 * Versioned partial update. A stale version yields 409 carrying the server copy, except when the stored profile already
 * holds every value asked for (PA-09: setup sends the time zone twice, the second time from an older copy). That is
 * answered with the current profile: nothing is written, so nothing can be lost.
 */
export async function updateProfile(tx: UserTx, input: UserProfileUpdate): Promise<UserProfile> {
  if (input.timezone !== undefined && !validTimezone(input.timezone)) {
    throw new AppError("validation_failed", "Unknown timezone", { issues: [{ path: ["timezone"], code: "invalid_timezone" }] });
  }
  const sets: string[] = [];
  const params: unknown[] = [tx.userId, input.version];
  const add = (col: string, v: unknown) => {
    params.push(v);
    sets.push(`${col} = $${params.length}`);
  };
  if (input.display_name !== undefined) add("display_name", input.display_name);
  if (input.locale !== undefined) add("locale", input.locale);
  if (input.timezone !== undefined) add("timezone", input.timezone);
  if (input.country !== undefined) add("country", input.country);
  if (input.communication_style !== undefined) add("communication_style", input.communication_style);
  if (input.priorities !== undefined) add("priorities", input.priorities);
  const upd = await tx.query<{ version: number }>(
    `UPDATE user_profiles SET ${sets.join(", ")}, version = version + 1, updated_at = now() WHERE user_id = $1 AND version = $2 RETURNING version`,
    params,
  );
  if (!upd[0]) {
    const current = await getProfile(tx);
    if (alreadyApplied(current, input)) return current;
    throw conflict("Profile was changed elsewhere", current);
  }
  await logChange(tx, tx.userId, "profile", tx.userId, "upsert", upd[0].version);
  return getProfile(tx);
}
