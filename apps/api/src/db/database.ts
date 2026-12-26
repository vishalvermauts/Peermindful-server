import { PGlite, type Transaction } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";

/** Minimal query surface shared by every repository. Parameters are always bound, never interpolated. */
export interface Queryable {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
}

/** Owner context only: can run multi-statement scripts (migrations). */
export interface OwnerTx extends Queryable {
  exec(sql: string): Promise<void>;
}

/** Transaction scoped to one authenticated user (role pm_app, app.user_id set). */
export interface UserTx extends Queryable {
  readonly userId: string;
  /** Run `fn` as the Birth Data Vault role (pm_vault) within the same transaction. */
  vault<T>(fn: (q: Queryable) => Promise<T>): Promise<T>;
}

export interface Database {
  /**
   * Run `fn` in one transaction as pm_app with app.user_id = userId. `write: true` also takes a per-user advisory
   * lock so sync_changes sequence order equals commit order and concurrent writes for one user serialise.
   */
  withUser<T>(userId: string, fn: (tx: UserTx) => Promise<T>, opts?: { write?: boolean }): Promise<T>;
  /** pm_system (BYPASSRLS): identity resolution, account erasure, internal jobs. Never call with client-derived SQL. */
  withSystem<T>(fn: (q: Queryable) => Promise<T>): Promise<T>;
  /** Owner/superuser context for migrations only. */
  withOwner<T>(fn: (q: OwnerTx) => Promise<T>): Promise<T>;
  ping(): Promise<void>;
  close(): Promise<void>;
}

function wrap(tx: Pick<Transaction, "query">): Queryable {
  return {
    async query<T>(sql: string, params: unknown[] = []) {
      const r = await tx.query<T>(sql, params);
      return r.rows;
    },
  };
}

/**
 * PGlite-backed Database (dev/test). Production uses a managed Postgres adapter implementing the same interface
 * with the same migrations; it is not implemented yet (see README, open issues).
 */
export class PgliteDatabase implements Database {
  private constructor(private readonly pg: PGlite) {}

  static async open(dir?: string): Promise<PgliteDatabase> {
    const pg = await PGlite.create({ ...(dir ? { dataDir: dir } : {}), extensions: { vector } });
    return new PgliteDatabase(pg);
  }

  withUser<T>(userId: string, fn: (tx: UserTx) => Promise<T>, opts: { write?: boolean } = {}): Promise<T> {
    return this.pg.transaction(async (tx) => {
      await tx.query("SET LOCAL ROLE pm_app");
      await tx.query("SELECT set_config('app.user_id', $1, true)", [userId]);
      if (opts.write) await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [userId]);
      const base = wrap(tx);
      const userTx: UserTx = {
        userId,
        query: base.query,
        async vault<R>(inner: (q: Queryable) => Promise<R>): Promise<R> {
          await tx.query("SET LOCAL ROLE pm_vault");
          // On error the transaction aborts and rolls back, so the role needs no restore.
          const result = await inner(base);
          await tx.query("SET LOCAL ROLE pm_app");
          return result;
        },
      };
      return fn(userTx);
    });
  }

  withSystem<T>(fn: (q: Queryable) => Promise<T>): Promise<T> {
    return this.pg.transaction(async (tx) => {
      await tx.query("SET LOCAL ROLE pm_system");
      return fn(wrap(tx));
    });
  }

  withOwner<T>(fn: (q: OwnerTx) => Promise<T>): Promise<T> {
    return this.pg.transaction(async (tx) =>
      fn({
        ...wrap(tx),
        exec: async (sql: string) => {
          await tx.exec(sql);
        },
      }),
    );
  }

  async ping(): Promise<void> {
    await this.pg.query("SELECT 1");
  }

  async close(): Promise<void> {
    await this.pg.close();
  }
}
