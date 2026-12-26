import { existsSync } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import { extname, join, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { brotliCompress, constants, gzip } from "node:zlib";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { browserHeaders, webAppCsp } from "./security-headers.js";

/*
 * The web app: a static export served at / from WEB_APP_DIR. API and server pages are never answered from here, whether
 * or not a file of that name exists.
 */
const RESERVED = ["/v1", "/healthz", "/readyz", "/legal", "/account/delete", "/admin"];
const isReserved = (path: string) => RESERVED.some((p) => path === p || path.startsWith(`${p}/`));
const WILDCARD = "/*";
/** Folders starting with a dot that are public: Expo puts fonts and images under `assets/__node_modules/.pnpm/`. */
const DOT_FOLDERS = new Set([".well-known", ".pnpm"]);
/** Dot files, `..` and odd separators: refused outright, not even answered with the app. */
const isHidden = (path: string) => path.includes("\0") || path.includes("\\") || path.split("/").some((s) => s.startsWith(".") && !DOT_FOLDERS.has(s));

function decodedPath(url: string): string | null {
  try {
    return decodeURIComponent(url.split("?")[0] ?? "");
  } catch {
    return null;
  }
}

/** True for a request the web app answers: no app-client headers are expected on it. */
export const isWebAppRequest = (req: FastifyRequest): boolean => {
  const path = decodedPath(req.url);
  return req.routeOptions.url === WILDCARD && path !== null && !isReserved(path);
};

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8", ".map": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
  ".webp": "image/webp", ".gif": "image/gif", ".ico": "image/x-icon", ".ttf": "font/ttf", ".otf": "font/otf",
  ".woff": "font/woff", ".woff2": "font/woff2", ".wasm": "application/wasm", ".webmanifest": "application/manifest+json",
};
const COMPRESSIBLE = new Set([".html", ".js", ".mjs", ".css", ".json", ".map", ".txt", ".svg", ".ttf", ".otf", ".wasm", ".webmanifest"]);
/** Expo names bundles and assets after their content, so those never change under the same name. */
const HASHED = /[.-][a-f0-9]{16,}\.[a-z0-9]+$/;

const brotli = promisify(brotliCompress);
const gz = promisify(gzip);

export function registerWebApp(app: FastifyInstance, o: { dir: string; authDomain: string | undefined }): void {
  const root = resolve(o.dir);
  if (!existsSync(join(root, "index.html"))) throw new Error("WEB_APP_DIR has no index.html: build the web export first, or unset WEB_APP_DIR");
  const headers = browserHeaders(webAppCsp(o.authDomain));
  /** Compressed copies, kept while the file is unchanged. One per file and encoding in the export. */
  const packed = new Map<string, { tag: string; body: Promise<Buffer> }>();

  /** The file for a path, or null. Never leaves `root` (links included) and never serves dot files. */
  const find = async (path: string) => {
    if (isHidden(path)) return null;
    try {
      const file = await realpath(resolve(root, `.${path}`));
      if (!file.startsWith((await realpath(root)) + sep)) return null;
      const info = await stat(file);
      return info.isFile() ? { file, info } : null;
    } catch {
      return null;
    }
  };

  const send = async (req: FastifyRequest, reply: FastifyReply, found: NonNullable<Awaited<ReturnType<typeof find>>>, path: string) => {
    const ext = extname(found.file).toLowerCase();
    const tag = `W/"${found.info.size.toString(16)}-${Math.floor(found.info.mtimeMs).toString(16)}"`;
    const immutable = ext !== ".html" && (path.startsWith("/_expo/static/") || HASHED.test(path));
    void reply.headers(headers).header("cache-control", immutable ? "public, max-age=31536000, immutable" : "no-cache").header("etag", tag);
    if (req.headers["if-none-match"] === tag) return reply.code(304).send();
    void reply.header("content-type", TYPES[ext] ?? "application/octet-stream");
    if (!COMPRESSIBLE.has(ext) || found.info.size < 1024) return reply.send(await readFile(found.file));
    void reply.header("vary", "accept-encoding");
    const accepts = String(req.headers["accept-encoding"] ?? "");
    const encoding = /\bbr\b/.test(accepts) ? "br" : /\bgzip\b/.test(accepts) ? "gzip" : null;
    if (encoding === null) return reply.send(await readFile(found.file));
    const key = `${encoding}:${found.file}`;
    let copy = packed.get(key);
    if (!copy || copy.tag !== tag) {
      const body = readFile(found.file).then((raw) => (encoding === "br" ? brotli(raw, { params: { [constants.BROTLI_PARAM_QUALITY]: 5 } }) : gz(raw)));
      copy = { tag, body };
      packed.set(key, copy);
      body.catch(() => packed.delete(key));
    }
    return reply.header("content-encoding", encoding).send(await copy.body);
  };

  app.get(WILDCARD, async (req, reply) => {
    const path = decodedPath(req.url);
    if (path === null || isReserved(path) || isHidden(path)) {
      reply.callNotFound();
      return reply;
    }
    const direct = path.endsWith("/") ? null : await find(path);
    if (direct) return send(req, reply, direct, path);
    // A missing file is a 404 (an old bundle name must not come back as a page); anything else is a client route.
    const index = extname(path) === "" || path.endsWith("/") ? await find("/index.html") : null;
    if (!index) {
      reply.callNotFound();
      return reply;
    }
    return send(req, reply, index, "/index.html");
  });
}
