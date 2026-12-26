import { buildApp } from "./app.js";
import { loadConfig } from "./config.js";
import { createKeyProvider } from "./crypto/key-provider.js";
import { KmsKeyProvider } from "./crypto/kms.js";
import { openDatabase } from "./db/open.js";
import { createModelGateway } from "./model/create-gateway.js";

const config = loadConfig();
const keyProvider = createKeyProvider(config);
// Refuse to start on a key that cannot be used, rather than fail on the first member's data.
if (keyProvider instanceof KmsKeyProvider) await keyProvider.check();
// Production never migrates here: a schema behind the code stops the start (db/open.ts).
const { db, close: closeDatabase } = await openDatabase(config);
let logModelAttempt: (event: object) => void = () => {};
const modelGateway = createModelGateway(config, (event) => logModelAttempt(event));
const app = await buildApp({ config, db, keyProvider, ...(modelGateway ? { modelGateway } : {}) });
// Model id, outcome and latency only: never prompts, user content or the key.
logModelAttempt = (event) => app.log.info(event, "model attempt");
if (config.nodeEnv === "production" && config.databaseDir) {
  app.log.warn("running production on the embedded PGlite database: one instance, daily backups only; move to managed Postgres before public launch (KI-137)");
}
app.log.info({ provider: config.model.provider, chain: config.model.provider === "openai_compatible" ? config.model.chain : undefined }, "model gateway");

const shutdown = async (signal: string) => {
  app.log.info({ signal }, "shutting down");
  await app.close();
  await closeDatabase();
  process.exit(0);
};
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));

await app.listen({ host: config.host, port: config.port });
