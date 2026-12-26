import { createHash } from "node:crypto";
import type { PushRegistration, PushRegistrationRequest, PushTokenType } from "@peermindful/contracts";
import type { UserTx } from "../db/database.js";
import { iso } from "./common.js";

/** Devices one member can have registered; the oldest is dropped beyond this. */
export const MAX_PUSH_REGISTRATIONS = 5;

/** A registration the app has not refreshed for this long is removed (the app registers again when it is opened). */
export const PUSH_REGISTRATION_TTL_DAYS = 30;
export const pushExpiryCutoff = (now: Date): Date => new Date(now.getTime() - PUSH_REGISTRATION_TTL_DAYS * 86_400_000);

export const tokenHash = (token: string): string => createHash("sha256").update(token).digest("hex");

interface Row {
  id: string; token_type: PushTokenType; platform: "android" | "ios"; app_version: string; timezone: string;
  morning_enabled: boolean; morning_time: string; evening_enabled: boolean; evening_time: string; show_line_on_lock_screen: boolean; updated_at: Date;
}
const COLUMNS = "id, token_type, platform, app_version, timezone, morning_enabled, morning_time, evening_enabled, evening_time, show_line_on_lock_screen, updated_at";

/** Adds or updates this device's token. The token itself is never returned. */
export async function registerPushToken(tx: UserTx, req: PushRegistrationRequest, delivers: (type: PushTokenType) => boolean, now: Date): Promise<PushRegistration> {
  const row = (await tx.query<Row>(
    `INSERT INTO push_registrations (user_id, token, token_hash, token_type, platform, app_version, timezone, morning_enabled, morning_time, evening_enabled, evening_time, created_at, updated_at, show_line_on_lock_screen)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::timestamptz,$12::timestamptz,$13)
     ON CONFLICT (user_id, token_hash) DO UPDATE SET token_type = EXCLUDED.token_type, platform = EXCLUDED.platform, app_version = EXCLUDED.app_version,
       timezone = EXCLUDED.timezone, morning_enabled = EXCLUDED.morning_enabled, morning_time = EXCLUDED.morning_time,
       evening_enabled = EXCLUDED.evening_enabled, evening_time = EXCLUDED.evening_time, updated_at = EXCLUDED.updated_at, show_line_on_lock_screen = EXCLUDED.show_line_on_lock_screen
     RETURNING ${COLUMNS}`,
    [tx.userId, req.token, tokenHash(req.token), req.token_type, req.platform, req.app_version, req.timezone, req.morning_enabled, req.morning_time, req.evening_enabled, req.evening_time, now, req.show_line_on_lock_screen ?? false],
  ))[0]!;
  await tx.query(
    `DELETE FROM push_registrations WHERE user_id=$1 AND id NOT IN (SELECT id FROM push_registrations WHERE user_id=$1 ORDER BY updated_at DESC, id LIMIT ${MAX_PUSH_REGISTRATIONS})`,
    [tx.userId],
  );
  return { ...row, updated_at: iso(row.updated_at), delivery_active: delivers(row.token_type) };
}

/** Removing an unknown or already removed registration is not an error. */
export async function removePushRegistration(tx: UserTx, id: string): Promise<void> {
  await tx.query("DELETE FROM push_registrations WHERE user_id=$1 AND id=$2", [tx.userId, id]);
}
