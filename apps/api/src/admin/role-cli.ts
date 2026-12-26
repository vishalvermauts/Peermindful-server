import { userInfo } from "node:os";
import { loadConfig } from "../config.js";
import { openDatabase } from "../db/open.js";
import { AdminError, GRANTABLE_ROLES, setInternalRole, type GrantableRole } from "./roles.js";

/**
 * Usage: node dist/admin/role-cli.js grant|revoke --subject <auth subject> --role internal_tester|founder|admin
 *
 * Needs the same DATABASE_DIR as the API and the API stopped (the embedded database allows one process).
 * Roles can only be created here, never through the HTTP API.
 */
function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const action = process.argv[2];
const subject = arg("subject");
const role = arg("role");
if ((action !== "grant" && action !== "revoke") || !subject || !role || !GRANTABLE_ROLES.includes(role as GrantableRole)) {
  console.error(`usage: role-cli grant|revoke --subject <auth subject> --role ${GRANTABLE_ROLES.join("|")}`);
  process.exit(2);
}

const config = loadConfig();
if (!config.databaseDir) {
  console.error("DATABASE_DIR is required: an in-memory database would lose the role immediately");
  process.exit(2);
}
const { db, close } = await openDatabase(config);
try {
  const result = await setInternalRole(db, { subject, role: role as GrantableRole, revoke: action === "revoke", grantedBy: `cli:${userInfo().username}` });
  console.log(`${role}: ${result}`);
} catch (e) {
  if (e instanceof AdminError) {
    console.error(e.message);
    process.exitCode = 1;
  } else {
    throw e;
  }
} finally {
  await close();
}
