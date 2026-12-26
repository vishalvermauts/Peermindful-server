import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { Database } from "../src/db/database.js";
import { migrate } from "../src/db/migrate.js";

const sha256 = (t: string) => createHash("sha256").update(t).digest("hex");
const lf = "CREATE TABLE a (id int);\nCREATE TABLE b (id int);\n";
const crlf = lf.replace(/\n/g, "\r\n");

/** A database that already has the migration recorded with `recorded`. */
function applied(recorded: string): Database {
  const q = { query: async (sql: string) => (sql.startsWith("SELECT") ? [{ checksum: recorded }] : []), exec: async () => {} };
  return { withOwner: async (fn: (x: typeof q) => unknown) => fn(q) } as unknown as Database;
}

const file = (sql: string) => [{ name: "0001_x.sql", sql, checksum: sha256(sql.replace(/\r\n/g, "\n")) }];

describe("migration checksums", () => {
  it("accepts a file whose only difference is its line endings", async () => {
    await expect(migrate(applied(sha256(crlf)), file(lf))).resolves.toEqual([]);
    await expect(migrate(applied(sha256(lf)), file(crlf))).resolves.toEqual([]);
  });

  it("still rejects a real change", async () => {
    await expect(migrate(applied(sha256(crlf)), file(lf.replace("b (", "c (")))).rejects.toThrow("modified after being applied");
  });
});
