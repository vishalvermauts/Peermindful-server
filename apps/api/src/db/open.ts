import type { Config } from "../config.js";
import { PgliteDatabase } from "./database.js";
import { lockDataDir } from "./instance-lock.js";
import { migrate, pendingMigrations } from "./migrate.js";

/**
 * Opens the database for an entry point (server or CLI). In production the single-instance lock is taken and, unless the
 * caller is the migration tool, nothing is migrated: a schema that is behind the code stops the process.
 */
export async function openDatabase(config: Config, o: { migrationTool?: boolean } = {}): Promise<{ db: PgliteDatabase; close(): Promise<void> }> {
  const unlock = config.nodeEnv === "production" && config.databaseDir ? await lockDataDir(config.databaseDir) : async () => {};
  const db = await PgliteDatabase.open(config.databaseDir);
  const close = async () => {
    await db.close();
    await unlock();
  };
  if (!o.migrationTool) {
    if (config.nodeEnv === "production") {
      const pending = await pendingMigrations(db);
      if (pending.length > 0) {
        await close();
        throw new Error(`database migrations are pending and are not run automatically in production: ${pending.join(", ")}`);
      }
    } else {
      await migrate(db);
    }
  }
  return { db, close };
}
