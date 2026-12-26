import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliDecompressSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startHarness, testConfig, type Harness } from "./helpers.js";
import { buildApp, PgliteDatabase } from "../src/index.js";

const INDEX = '<!doctype html><title>PeerMindful</title><div id="root"></div>';
const BUNDLE = `/* bundle */\n${"const a = 1;\n".repeat(400)}`;
const dir = mkdtempSync(join(tmpdir(), "pm-web-"));
const root = join(dir, "web");
let h: Harness;
const get = (url: string, headers: Record<string, string> = {}) => h.app.inject({ method: "GET", url, headers });

beforeAll(async () => {
  mkdirSync(join(root, "_expo", "static", "js", "web"), { recursive: true });
  mkdirSync(join(root, "v1"), { recursive: true });
  writeFileSync(join(root, "index.html"), INDEX);
  writeFileSync(join(root, "_expo", "static", "js", "web", "index-0123456789abcdef0123456789abcdef.js"), BUNDLE);
  writeFileSync(join(root, "favicon.ico"), "icon");
  mkdirSync(join(root, "assets", "__node_modules", ".pnpm", "font@1"), { recursive: true });
  writeFileSync(join(root, "assets", "__node_modules", ".pnpm", "font@1", "Font.0123456789abcdef0123456789abcdef.ttf"), "font");
  writeFileSync(join(root, ".env"), "SECRET=1");
  writeFileSync(join(root, "v1", "config"), "shadow");
  writeFileSync(join(root, "healthz"), "shadow");
  writeFileSync(join(dir, "outside.txt"), "OUTSIDE");
  h = await startHarness({ WEB_APP_DIR: root, AUTH_FIREBASE_PROJECT_ID: "peermindful-app" });
});
afterAll(async () => {
  await h.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("web app hosting", () => {
  it("serves the index at / and for client routes, never cached without a check", async () => {
    for (const url of ["/", "/today", "/settings/your-data", "/account", "/index.html", "/?x=1"]) {
      const r = await get(url);
      expect(r.statusCode, url).toBe(200);
      expect(r.body).toBe(INDEX);
      expect(r.headers["cache-control"]).toBe("no-cache");
    }
    const tag = String((await get("/")).headers["etag"]);
    expect((await get("/", { "if-none-match": tag })).statusCode).toBe(304);
    expect((await h.app.inject({ method: "HEAD", url: "/" })).statusCode).toBe(200);
  });

  it("caches hashed bundles for good and compresses them", async () => {
    const url = "/_expo/static/js/web/index-0123456789abcdef0123456789abcdef.js";
    const plain = await get(url);
    expect(plain.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
    expect(plain.headers["content-type"]).toContain("text/javascript");
    expect(plain.body).toBe(BUNDLE);
    const packed = await get(url, { "accept-encoding": "br, gzip" });
    expect(packed.headers["content-encoding"]).toBe("br");
    expect(brotliDecompressSync(packed.rawPayload).toString()).toBe(BUNDLE);
    expect((await get(url, { "accept-encoding": "gzip" })).headers["content-encoding"]).toBe("gzip");
    expect((await get("/favicon.ico")).headers["cache-control"]).toBe("no-cache");
  });

  it("serves the assets Expo puts under .pnpm", async () => {
    const r = await get("/assets/__node_modules/.pnpm/font@1/Font.0123456789abcdef0123456789abcdef.ttf");
    expect(r.statusCode).toBe(200);
    expect(r.headers["content-type"]).toBe("font/ttf");
  });

  it("sends a policy that allows the app and Firebase web sign-in and nothing inline", async () => {
    const csp = String((await get("/")).headers["content-security-policy"]);
    expect(csp).toContain("script-src 'self' https://apis.google.com;");
    expect(csp).toContain("connect-src 'self' https://identitytoolkit.googleapis.com https://securetoken.googleapis.com");
    expect(csp).toContain("frame-src https://peermindful-app.firebaseapp.com https://accounts.google.com");
    expect((await get("/")).headers["cross-origin-opener-policy"]).toBe("same-origin-allow-popups");
  });

  it("never answers for the API or the server's own pages", async () => {
    expect((await get("/healthz")).json()).toEqual({ status: "ok" });
    expect((await get("/readyz")).json().status).toBe("ready");
    expect((await get("/legal/privacy")).body).toContain("Privacy policy");
    expect((await get("/account/delete")).body).toContain("Delete your PeerMindful account");
    expect((await get("/admin")).body).toContain("PeerMindful admin");
    expect((await get("/v1/config/client")).json().api_version).toBeTruthy();
    for (const url of ["/v1/config", "/v1/nothing", "/v1", "/%76%31/config", "/legal/nothing", "/admin/nothing", "/healthz/x"]) {
      const r = await get(url);
      expect(r.statusCode, url).toBe(404);
      expect(r.json().error.code, url).toBe("not_found");
    }
    expect((await h.app.inject({ method: "POST", url: "/today" })).statusCode).toBe(404);
  });

  it("serves nothing outside its folder, no dot files, and 404 for a missing file", async () => {
    for (const url of ["/.env", "/%2e%2e/outside.txt", "/..%2foutside.txt", "/..%5coutside.txt", "/assets/%00.png", "/_expo/static/js/web/old.js", "/missing.png", "/%zz"]) {
      const r = await get(url);
      expect(r.body, url).not.toContain("OUTSIDE");
      expect(r.body, url).not.toContain("SECRET");
      expect(r.statusCode, url).toBeGreaterThanOrEqual(400);
    }
  });

  it("changes nothing when WEB_APP_DIR is unset, and refuses a folder with no index", async () => {
    const bare = await startHarness();
    try {
      expect((await bare.app.inject({ method: "GET", url: "/" })).statusCode).toBe(404);
      expect((await bare.app.inject({ method: "GET", url: "/today" })).statusCode).toBe(404);
    } finally {
      await bare.close();
    }
    const db = await PgliteDatabase.open();
    await expect(buildApp({ config: testConfig({ WEB_APP_DIR: join(dir, "nowhere") }), db })).rejects.toThrow("index.html");
    await db.close();
  });
});
