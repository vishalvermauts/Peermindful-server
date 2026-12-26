import { loadConfig } from "../config.js";
import { migrate } from "./migrate.js";
import { openDatabase } from "./open.js";

const config = loadConfig();
const { db, close } = await openDatabase(config, { migrationTool: true });
try {
  const applied = await migrate(db);
  console.log(applied.length > 0 ? `applied: ${applied.join(", ")}` : "database is up to date");
} finally {
  await close();
}
