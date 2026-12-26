// Local test launcher (development only). Usage: node scripts/dev-local.mjs real|fake [firebase|firebase-emulator]
// `firebase` verifies real Firebase sign-in tokens (project peermindful-app) instead of dev test names, for an end-to-end
// sign-in from a Firebase build of the app (apps/android/docs/LOCAL_DEVICE_RUN.md). Dev names are then refused.
// `firebase-emulator` accepts tokens from a local Firebase Auth emulator for project demo-peermindful instead: the whole
// sign-in runs on this machine with test addresses, no real accounts and no email sent.
// Starts the built API (dist/main.js) on 127.0.0.1:8080 with dev auth, an in-memory database, dev keys, the calculation
// worker on and a local-only timing override. `real` reads the model key from the repository root .env (git-ignored);
// the key is never printed or copied. Run `pnpm build` first (the package scripts do).
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const mode = process.argv[2];
const auth = process.argv[3] ?? "dev";
if ((mode !== "real" && mode !== "fake") || !["dev", "firebase", "firebase-emulator"].includes(auth)) {
  console.error("usage: node scripts/dev-local.mjs real|fake [firebase|firebase-emulator]");
  process.exit(2);
}

if (mode === "real") {
  const envFile = fileURLToPath(new URL("../../../.env", import.meta.url));
  if (!existsSync(envFile)) {
    console.error("Missing .env at the repository root. It needs OPENAI_BASE_URL and OPENAI_API_KEY (or LITELLM_*).");
    process.exit(1);
  }
  process.loadEnvFile(envFile); // does not override variables already set in the shell
}

const forced = {
  NODE_ENV: "development",
  HOST: "127.0.0.1",
  ...(auth === "firebase"
    ? { AUTH_MODE: "firebase", AUTH_FIREBASE_PROJECT_ID: "peermindful-app" }
    : auth === "firebase-emulator"
      ? { AUTH_MODE: "firebase", AUTH_FIREBASE_PROJECT_ID: "demo-peermindful", AUTH_FIREBASE_EMULATOR: "true" }
      : { AUTH_MODE: "dev", AUTH_DEV_ENABLED: "true" }),
  KEY_PROVIDER: "dev",
  CALC_WORKER_ENABLED: "true",
  ENGINE_LAB_ENABLED: "true",
  DEV_CONSUMER_TIMING_PROFILE: "hybrid_western_vedic_v0",
  MODEL_PROVIDER: mode === "real" ? "openai_compatible" : "dev_fake",
};
for (const [k, v] of Object.entries(forced)) process.env[k] = v;
if (auth !== "dev") delete process.env.AUTH_DEV_ENABLED; // the API refuses dev names alongside Firebase
// Today's card ahead of the first open (KI-061). Set TODAY_PREGEN_ENABLED=false to turn it off.
process.env.TODAY_PREGEN_ENABLED ??= "true";
// The weekly review ahead of Sunday evening. Set WEEKLY_PREGEN_ENABLED=false to turn it off.
process.env.WEEKLY_PREGEN_ENABLED ??= "true";
process.env.PORT ??= "8080"; // override with PORT=... if 8080 is taken
// The local web app (next dev) calls the API from the browser, so it needs CORS. Override with CORS_ORIGINS=...
process.env.CORS_ORIGINS ||= "http://localhost:3000,http://127.0.0.1:3000";
delete process.env.DATABASE_DIR; // in-memory: nothing persists between runs

console.log(`PeerMindful API (local, model: ${forced.MODEL_PROVIDER}) on http://127.0.0.1:${process.env.PORT} - dev auth, in-memory database`);
await import("../dist/main.js");
