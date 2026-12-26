import { writeFileSync } from "node:fs";
import { buildConsumerOpenApi, buildInternalOpenApi } from "../openapi.js";

const root = new URL("../../", import.meta.url);
writeFileSync(new URL("openapi.json", root), `${JSON.stringify(buildConsumerOpenApi(), null, 2)}\n`);
writeFileSync(new URL("openapi.internal.json", root), `${JSON.stringify(buildInternalOpenApi(), null, 2)}\n`);
console.log("wrote openapi.json and openapi.internal.json");
