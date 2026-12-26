import { loadConfig } from "../config.js";
import { EnvelopeCrypto } from "../crypto/envelope.js";
import { createKeyProvider } from "../crypto/key-provider.js";
import { openDatabase } from "../db/open.js";
import { markWebDeletionHandled, readInbox } from "../domain/contact.js";
import { readReports } from "../domain/reports.js";

/**
 * Usage: node dist/admin/inbox-cli.js                   lists Contact us messages, open web deletion requests and reports
 *        node dist/admin/inbox-cli.js handled <id>      marks a web deletion request as dealt with
 *
 * The output holds personal information: do not paste it into logs or tickets. Needs the same DATABASE_DIR and key as the
 * API, with the API stopped (the embedded database allows one process). Production: run it on the server with the service stopped.
 */
const config = loadConfig();
if (!config.databaseDir) {
  console.error("DATABASE_DIR is required");
  process.exit(2);
}
const { db, close } = await openDatabase(config);
try {
  if (process.argv[2] === "handled" && process.argv[3]) {
    console.log((await markWebDeletionHandled(db, process.argv[3])) ? "marked as handled" : "no open request with that id");
  } else {
    const crypto = new EnvelopeCrypto(createKeyProvider(config));
    console.log(JSON.stringify({ ...(await readInbox(db, crypto)), reports: await readReports(db, crypto) }, null, 2));
  }
} finally {
  await close();
}
