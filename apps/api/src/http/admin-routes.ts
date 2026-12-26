import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { API_VERSION } from "@peermindful/contracts";
import type { Config } from "../config.js";
import * as metrics from "../domain/admin-metrics.js";
import type { ModelAdmission } from "../domain/model-admission.js";
import { AppError } from "../errors.js";
import { pseudonym } from "../logger.js";
import { authenticate, limit, type RouteDeps } from "./route.js";
import { adminCsp, browserHeaders } from "./security-headers.js";

/*
 * The admin panel (DEC-079): a static page at /admin and read-only figures at /v1/admin/*. The page is public and holds no
 * data; every figure needs a signed-in account with the `admin` role, granted only by admin/role-cli.
 */
export const isAdminPath = (path: string): boolean => path === "/admin" || path.startsWith("/admin/") || path.startsWith("/v1/admin/");

const UI = new URL("../../admin-ui/", import.meta.url);
const VERSION = (JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string }).version;

const PageQuery = z.object({ limit: z.coerce.number().int().min(1).max(100).default(25), offset: z.coerce.number().int().min(0).max(1_000_000).default(0) });
const MembersQuery = PageQuery.extend({ q: z.preprocess((v) => (v === "" ? undefined : v), z.string().regex(/^[0-9a-f]{1,12}$/).optional()) });
const UsageQuery = z.object({ days: z.coerce.number().int().min(1).max(90).default(30) });

function query<T extends z.ZodType>(schema: T, req: FastifyRequest): z.output<T> {
  const r = schema.safeParse(req.query);
  if (!r.success) throw new AppError("validation_failed", "Invalid query", { issues: r.error.issues.map((i) => ({ path: i.path.join("."), code: i.code })) });
  return r.data;
}

/** The Firebase web SDK's browser builds, taken from the installed package so the page loads no code from a CDN. */
function vendoredFirebase(): Record<string, Buffer> {
  const dir = dirname(createRequire(import.meta.url).resolve("firebase/package.json"));
  const { version } = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { version: string };
  return Object.fromEntries(["firebase-app.js", "firebase-auth.js"].map((name) => {
    const source = readFileSync(join(dir, name), "utf8").replaceAll(`https://www.gstatic.com/firebasejs/${version}/`, "./").replace(/\n\/\/# sourceMappingURL=.*$/m, "");
    return [name, Buffer.from(source)];
  }));
}

export interface AdminServices {
  config: Config;
  admission: ModelAdmission;
  now: () => Date;
}

export function registerAdmin(app: FastifyInstance, deps: RouteDeps, s: AdminServices): void {
  registerPanel(app, s.config);
  const reads: metrics.AdminReads = { db: deps.db, salt: deps.pseudonymSalt, now: s.now };

  const route = (path: string, read: (req: FastifyRequest) => Promise<unknown>) => {
    const name = `/v1/admin/${path}`;
    app.get(name, async (req, reply) => {
      await limit(deps, reply, `ip:${req.ip}`, "admin");
      const { resolved } = await authenticate(deps, req);
      if (resolved.kind === "deleted") throw new AppError("account_deleted", "This account has been deleted");
      const userId = resolved.userId;
      req.userLabel = pseudonym(userId, deps.pseudonymSalt);
      await limit(deps, reply, `user:${userId}`, "admin");
      const allowed = await deps.db.withUser(userId, async (tx) => (await tx.query("SELECT 1 FROM admin_roles WHERE user_id=$1 AND role='admin'", [userId])).length > 0);
      // Who, which route and (from the logger) when. Never the query or anything that was returned.
      req.log.info({ audit: "admin", route: name, user: req.userLabel, allowed }, "admin access");
      if (!allowed) throw new AppError("forbidden", "This account is not an admin");
      return read(req);
    });
  };

  route("overview", () => metrics.overview(reads));
  route("live", (req) => metrics.live(reads, query(PageQuery, req)));
  route("members", (req) => metrics.members(reads, query(MembersQuery, req)));
  route("installations", (req) => metrics.installations(reads, query(PageQuery, req)));
  route("ai-usage", (req) => metrics.usage(reads, query(UsageQuery, req)));
  route("inbox", (req) => metrics.inbox(reads, query(PageQuery, req)));
  route("health", async () => {
    const started = performance.now();
    let database: { ok: boolean; latency_ms: number | null; migrations: number | null; latest_migration: string | null };
    try {
      const m = await deps.db.withSystem(async (q) => (await q.query<{ n: number; latest: string | null }>("SELECT count(*)::int AS n, max(name) AS latest FROM schema_migrations"))[0]!);
      database = { ok: true, latency_ms: Math.round(performance.now() - started), migrations: m.n, latest_migration: m.latest };
    } catch {
      database = { ok: false, latency_ms: null, migrations: null, latest_migration: null };
    }
    const c = s.config;
    return {
      version: VERSION,
      api_version: API_VERSION,
      node_version: process.version,
      environment: c.nodeEnv,
      uptime_seconds: Math.floor(process.uptime()),
      memory_rss_bytes: process.memoryUsage().rss,
      database,
      ai: { provider: c.model.provider, in_flight: s.admission.inFlight, waiting: s.admission.waiting, max_in_flight: c.modelAdmission.maxInFlight },
      since_start: { rate_limited: deps.stats?.rateLimited ?? 0, server_errors: deps.stats?.serverErrors ?? 0 },
      jobs: { calculation: c.calcWorker.enabled, today_cards: c.todayPregen.enabled, weekly_review: c.weeklyPregen.enabled, push: c.push.enabled },
    };
  });
}

function registerPanel(app: FastifyInstance, config: Config): void {
  const headers = browserHeaders(adminCsp(config.firebaseWeb.authDomain));
  const file = (path: string, type: string, body: Buffer, cache = "no-cache") =>
    app.get(path, async (_req, reply) => reply.headers(headers).header("cache-control", cache).header("content-type", type).send(body));
  const own = (name: string) => readFileSync(fileURLToPath(new URL(name, UI)));

  const page = own("index.html");
  file("/admin", "text/html; charset=utf-8", page);
  file("/admin/", "text/html; charset=utf-8", page);
  file("/admin/admin.css", "text/css; charset=utf-8", own("admin.css"));
  file("/admin/admin.js", "text/javascript; charset=utf-8", own("admin.js"));
  file("/admin/icon.png", "image/png", own("icon.png"), "public, max-age=86400");
  for (const font of ["fraunces-600.ttf", "archivo-400.ttf", "archivo-600.ttf"]) file(`/admin/fonts/${font}`, "font/ttf", own(`fonts/${font}`), "public, max-age=86400");
  for (const [name, body] of Object.entries(vendoredFirebase())) file(`/admin/vendor/${name}`, "text/javascript; charset=utf-8", body);

  // What the page needs to sign in. These Firebase values are public by design; nothing here is a secret.
  const { apiKey, authDomain } = config.firebaseWeb;
  const signIn =
    config.authMode === "dev" ? { mode: "dev" as const }
    : config.authMode === "firebase" && !config.firebaseEmulator && apiKey && authDomain && config.firebaseProjectId
      ? { mode: "firebase" as const, firebase: { apiKey, authDomain, projectId: config.firebaseProjectId } }
      : { mode: "unconfigured" as const };
  app.get("/admin/config.json", async (_req, reply) => reply.headers(headers).send(signIn));
}
