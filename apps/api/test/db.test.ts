import { describe, expect, it } from "vitest";
import { PgliteDatabase, migrate, readMigrations } from "../src/index.js";

describe("migrations", () => {
  it("applies forward-only, is idempotent and refuses modified history", async () => {
    const db = await PgliteDatabase.open();
    try {
      const files = readMigrations();
      expect(files.length).toBeGreaterThanOrEqual(3);
      expect(await migrate(db, files)).toEqual(files.map((f) => f.name));
      expect(await migrate(db, files)).toEqual([]);
      const tampered = files.map((f, i) => (i === 0 ? { ...f, checksum: "0".repeat(64) } : f));
      await expect(migrate(db, tampered)).rejects.toThrow(/modified after being applied/);
      const rows = await db.withOwner((q) => q.query<{ n: string }>("SELECT count(*)::text AS n FROM schema_migrations"));
      expect(Number(rows[0]!.n)).toBe(files.length);
    } finally {
      await db.close();
    }
  });

  it("pgvector is available and embeddings cascade with their memory", async () => {
    const db = await PgliteDatabase.open();
    try {
      await migrate(db);
      const u = "00000000-0000-4000-8000-0000000000aa";
      const m = "00000000-0000-4000-8000-0000000000bb";
      await db.withSystem(async (q) => {
        await q.query("INSERT INTO users (id, auth_subject) VALUES ($1,'s')", [u]);
        await q.query("INSERT INTO memory_items (id, user_id, type, content) VALUES ($1,$2,'episodic','x')", [m, u]);
        await q.query("INSERT INTO memory_embeddings (user_id, memory_id, embedding, model_version) VALUES ($1,$2,$3::vector,'t')", [u, m, `[${new Array(1536).fill(0.1).join(",")}]`]);
        expect(await q.query("SELECT 1 FROM memory_embeddings")).toHaveLength(1);
        await q.query("DELETE FROM memory_items WHERE id=$1", [m]);
        expect(await q.query("SELECT 1 FROM memory_embeddings")).toHaveLength(0);
      });
    } finally {
      await db.close();
    }
  });
});
