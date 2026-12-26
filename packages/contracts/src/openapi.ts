import { z } from "zod";
import { API_VERSION, ErrorEnvelope, HEADER } from "./common.js";
import { internalOperations } from "./internal.js";
import { operations, isWrite, type OperationDef } from "./operations.js";

type Json = Record<string, unknown>;
const OPENAPI_DIALECT = "https://spec.openapis.org/oas/3.1/dialect/base";

function schemaOf(s: z.ZodType, io: "input" | "output", components: Json): Json {
  const raw = z.toJSONSchema(s, { target: "draft-2020-12", io, unrepresentable: "any" }) as Json;
  const defs = (raw["$defs"] ?? {}) as Json;
  delete raw["$defs"];
  delete raw["$schema"];
  for (const [k, v] of Object.entries(defs)) components[k] = v;
  return JSON.parse(JSON.stringify(raw).replaceAll("#/$defs/", "#/components/schemas/")) as Json;
}

function paramsOf(s: z.ZodType | undefined, where: "path" | "query", components: Json): Json[] {
  if (!s) return [];
  const obj = schemaOf(s, "input", components);
  const props = (obj["properties"] ?? {}) as Record<string, Json>;
  const required = new Set((obj["required"] ?? []) as string[]);
  return Object.entries(props).map(([name, schema]) => ({ name, in: where, required: where === "path" || required.has(name), schema }));
}

const errorStatuses: Record<number, string> = {
  400: "Validation failed", 401: "Unauthenticated", 403: "Forbidden or consent required", 404: "Not found",
  409: "Version conflict or idempotency conflict", 413: "Payload too large", 426: "Client upgrade required",
  422: "Idempotency key reused with a different request", 429: "Rate limited", 500: "Internal error", 503: "Unavailable (for example model_provider_not_configured)",
};

function buildDoc(title: string, ops: [string, { method: string; path: string; summary: string; tag?: string; status?: string; auth?: boolean; params?: z.ZodType | undefined; query?: z.ZodType | undefined; body?: z.ZodType | undefined; response?: z.ZodType | undefined; sse?: z.ZodType | undefined; successStatus?: number; requiresConsent?: string; errors?: number[] }][]): Json {
  const components: Json = {};
  components["ErrorEnvelope"] = schemaOf(ErrorEnvelope, "output", components);
  const paths: Record<string, Json> = {};
  for (const [id, o] of ops) {
    const successStatus = o.successStatus ?? 200;
    const headers: Json[] = [];
    if (o.auth !== false && isWrite(o.method as OperationDef["method"])) {
      headers.push({ name: "Idempotency-Key", in: "header", required: true, schema: { type: "string", minLength: 8, maxLength: 128 }, description: "Client generated unique key; a replay returns the stored response with Idempotent-Replay: true." });
    }
    const responses: Record<string, Json> = {};
    responses[String(successStatus)] = o.sse
      ? { description: "Server-sent events: each frame is `event: <name>` and `data: <json>`; `data` follows the schema of the matching event.", content: { "text/event-stream": { schema: schemaOf(o.sse, "output", components) } } }
      : o.response
        ? { description: "Success", content: { "application/json": { schema: schemaOf(o.response, "output", components) } } }
        : { description: "Success, no content" };
    for (const [code, desc] of Object.entries(errorStatuses)) {
      responses[code] = { description: desc, content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorEnvelope" } } } };
    }
    const op: Json = {
      operationId: id,
      summary: o.summary,
      tags: [o.tag ?? "internal"],
      "x-pm-status": o.status ?? "implemented",
      parameters: [...paramsOf(o.params, "path", components), ...paramsOf(o.query, "query", components), ...headers],
      responses,
    };
    if (o.requiresConsent) op["x-pm-requires-consent"] = o.requiresConsent;
    if (o.auth !== false) op["security"] = [{ bearerAuth: [] }];
    if (o.body) op["requestBody"] = { required: true, content: { "application/json": { schema: schemaOf(o.body, "input", components) } } };
    (paths[o.path] ??= {})[o.method] = op;
  }
  return {
    openapi: "3.1.0",
    jsonSchemaDialect: OPENAPI_DIALECT,
    info: { title, version: `${API_VERSION}.0.0`, description: `Generated from @peermindful/contracts zod schemas. Operations marked x-pm-status=contract_only are specified but not yet served. Send ${HEADER.apiVersion}, ${HEADER.clientPlatform} and ${HEADER.clientVersion} on every request.` },
    paths,
    components: { schemas: components, securitySchemes: { bearerAuth: { type: "http", scheme: "bearer", bearerFormat: "JWT" } } },
  };
}

export function buildConsumerOpenApi(): Json {
  return buildDoc("PeerMindful API", Object.entries(operations));
}
export function buildInternalOpenApi(): Json {
  return buildDoc("PeerMindful Internal API (Engine Lab)", Object.entries(internalOperations).map(([k, v]) => [k, { ...v, tag: "engine-lab", status: "implemented" }]));
}
