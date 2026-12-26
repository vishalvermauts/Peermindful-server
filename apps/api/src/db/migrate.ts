import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import type { Database } from "./database.js";

const MIGRATIONS_DIR = new URL("../../migrations/", import.meta.url);

export interface MigrationFile {
  name: string;
  sql: string;
  checksum: string;
}

export function readMigrations(dir: URL = MIGRATIONS_DIR): MigrationFile[] {
  return readdirSync(dir)
    .filter((f) => /^\d{4}_[a-z0-9_]+\.sql$/.test(f))
    .sort()
    .map((name) => {
      const sql = readFileSync(new URL(name, dir), "utf8");
      return { name, sql, checksum: sha256(sql.replace(/\r\n/g, "\n")) };
    });
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** A database first migrated from a Windows checkout recorded the CRLF form of the same SQL. Nothing else differs. */
function sameMigration(recorded: string, f: MigrationFile): boolean {
  if (recorded === f.checksum) return true;
  const lf = f.sql.replace(/\r\n/g, "\n");
  return f.checksum === sha256(lf) && recorded === sha256(lf.replace(/\n/g, "\r\n"));
}

/**
 * Forward-only runner. Each file runs in its own transaction and is recorded with its checksum.
 * An already-applied file whose checksum changed aborts the run: applied migrations are immutable.
 */
export async function migrate(db: Database, files: MigrationFile[] = readMigrations()): Promise<string[]> {
  const applied: string[] = [];
  await db.withOwner((q) =>
    q.query(`CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`),
  );
  for (const f of files) {
    await db.withOwner(async (q) => {
      const rows = await q.query<{ checksum: string }>("SELECT checksum FROM schema_migrations WHERE name = $1", [f.name]);
      if (rows[0]) {
        if (!sameMigration(rows[0].checksum, f)) throw new Error(`Migration ${f.name} was modified after being applied`);
        return;
      }
      await q.exec(f.sql);
      await q.query("INSERT INTO schema_migrations (name, checksum) VALUES ($1, $2)", [f.name, f.checksum]);
      applied.push(f.name);
    });
  }
  return applied;
}

/** Names of the migrations not yet applied. Changes nothing. */
export async function pendingMigrations(db: Database, files: MigrationFile[] = readMigrations()): Promise<string[]> {
  return db.withOwner(async (q) => {
    const [table] = await q.query<{ found: boolean }>("SELECT to_regclass('schema_migrations') IS NOT NULL AS found");
    const applied = table?.found ? await q.query<{ name: string }>("SELECT name FROM schema_migrations") : [];
    const done = new Set(applied.map((r) => r.name));
    return files.filter((f) => !done.has(f.name)).map((f) => f.name);
  });
}
