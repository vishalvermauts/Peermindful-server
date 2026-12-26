import type { Database } from "../db/database.js";
import { isSemver } from "../http/semver.js";

/** A row is rewritten at most this often, so reading a page does not mean a write. */
export const ACTIVITY_EVERY_MS = 60_000;
const PLATFORMS = new Set(["web", "android", "ios"]);

/** Records that an account made a request: platform and app version from the client headers, and the time. */
export function createActivityRecorder(o: { db: Database; now: () => Date }) {
  const written = new Map<string, number>();
  return async (userId: string, platformHeader: unknown, versionHeader: unknown): Promise<void> => {
    const platform = typeof platformHeader === "string" && PLATFORMS.has(platformHeader) ? platformHeader : "unknown";
    const version = typeof versionHeader === "string" && versionHeader.length <= 40 && isSemver(versionHeader) ? versionHeader : null;
    const now = o.now();
    const key = `${userId}|${platform}`;
    const last = written.get(key);
    if (last !== undefined && now.getTime() - last < ACTIVITY_EVERY_MS) return;
    written.set(key, now.getTime());
    if (written.size > 50_000) for (const [k, t] of written) if (now.getTime() - t >= ACTIVITY_EVERY_MS) written.delete(k);
    await o.db.withUser(userId, (tx) =>
      tx.query(
        `INSERT INTO account_activity (user_id, platform, app_version, first_seen_at, last_seen_at) VALUES ($1,$2,$3,$4,$4)
         ON CONFLICT (user_id, platform) DO UPDATE SET app_version = EXCLUDED.app_version, last_seen_at = EXCLUDED.last_seen_at`,
        [userId, platform, version, now],
      ));
  };
}
