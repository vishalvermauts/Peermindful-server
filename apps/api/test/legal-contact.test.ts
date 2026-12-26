import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LEGAL_DOC_IDS, LEGAL_DOCS, LEGAL_DRAFT_NOTICE } from "@peermindful/contracts";
import { DevKeyProvider, EnvelopeCrypto, loadConfig } from "../src/index.js";
import { CONTACT_PER_MINUTE, markWebDeletionHandled, readInbox } from "../src/domain/contact.js";
import { call, KEK, startHarness, testConfig, uid, userIdOf, type Harness } from "./helpers.js";

let h: Harness;
beforeAll(async () => { h = await startHarness({ NODE_ENV: "test" }); });
afterAll(async () => { await h.close(); });

const crypto = new EnvelopeCrypto(new DevKeyProvider(KEK, "test"));
const message = (over: object = {}) => ({ topic: "privacy", message: "SECRET-TEXT please help", reply_email: "person@example.test", app_version: "0.1.0", ...over });
const rows = <T>(sql: string, params: unknown[] = []) => h.db.withSystem((q) => q.query<T>(sql, params));
// Each test posts from its own address so the per-minute limit of one test does not affect the next.
const form = (body: string, ip: string) => h.app.inject({ method: "POST", url: "/account/delete", remoteAddress: ip, headers: { "content-type": "application/x-www-form-urlencoded" }, payload: body });

describe("public pages", () => {
  it.each(LEGAL_DOC_IDS)("serves /legal/%s with no sign-in or client headers", async (id) => {
    const res = await h.app.inject({ method: "GET", url: `/legal/${id}` });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toBe("text/html; charset=utf-8");
    expect(res.headers["content-security-policy"]).toContain("default-src 'none'");
    expect(res.body).toContain(LEGAL_DRAFT_NOTICE);
    expect(res.body).toContain("Last updated");
    expect(res.body).toContain('<html lang="en-GB">');
    for (const s of LEGAL_DOCS[id].sections) expect(res.body).toContain(`<section id="${s.id}">`);
    expect(res.body).not.toMatch(/<script|<link|<img|src=|https?:\/\//i);
  });

  it("serves the pages and the form in production, where client headers are otherwise required", async () => {
    const res = await h.app.inject({ method: "GET", url: "/account/delete?utm=1" });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain("PeerMindful");
    expect(res.body).toContain('<label for="email">');
    expect(res.body).toContain("within 30 days");
  });

  it("promises the same 30 days for backups on the deletion screen, the public page and the privacy policy (DEC-076)", async () => {
    const note = "Copies in backups are removed within 30 days.";
    expect(testConfig({}).backupPurgeNote).toBe(note);
    for (const url of ["/account/delete", "/legal/privacy", "/legal/data"]) {
      expect((await h.app.inject({ method: "GET", url })).body, url).toContain(note);
    }
    expect(JSON.stringify(LEGAL_DOCS)).not.toContain("rolling schedule");
  });

  it("records a deletion request once, echoes nothing, sends nothing and logs no address", async () => {
    const res = await form("email=Gone%40Example.test", "10.0.0.1");
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain("Your request was recorded");
    expect(res.body.toLowerCase()).not.toContain("gone@example.test");
    expect((await form("email=gone%40example.test", "10.0.0.1")).statusCode).toBe(200);
    expect(await rows("SELECT 1 FROM web_deletion_requests WHERE email='gone@example.test'")).toHaveLength(1);
    expect(h.logs.join("")).not.toMatch(/example\.test/i);
    const open = (await readInbox(h.db, crypto)).deletion_requests.find((d) => d.email === "gone@example.test")!;
    expect(await markWebDeletionHandled(h.db, open.id)).toBe(true);
    expect((await readInbox(h.db, crypto)).deletion_requests.map((d) => d.id)).not.toContain(open.id);
  });

  it("refuses a bad address and limits repeated posts", async () => {
    const bad = await form("email=%3Cscript%3E", "10.0.0.2");
    expect(bad.statusCode).toBe(400);
    expect(bad.body).not.toContain("<script");
    let last = 0;
    for (let i = 0; i < 6; i++) last = (await form(`email=a${i}%40example.test`, "10.0.0.3")).statusCode;
    expect(last).toBe(429);
  });
});

describe("POST /v1/contact", () => {
  it("needs sign-in and an idempotency key, and validates the body", async () => {
    expect((await call(h, uid(), "POST", "/v1/contact", message(), { token: null })).status).toBe(401);
    expect((await call(h, uid(), "POST", "/v1/contact", message(), { key: null })).status).toBe(400);
    expect((await call(h, uid(), "POST", "/v1/contact", message({ topic: "sales" }))).status).toBe(400);
    expect((await call(h, uid(), "POST", "/v1/contact", message({ message: "" }))).status).toBe(400);
  });

  it("stores the message sealed, replays the receipt, exports it and deletes it with the account", async () => {
    const who = uid();
    const first = await call(h, who, "POST", "/v1/contact", message(), { key: "contact-key-1" });
    expect(first.status).toBe(201);
    const again = await call(h, who, "POST", "/v1/contact", message(), { key: "contact-key-1" });
    expect(again.body).toEqual(first.body);
    const userId = await userIdOf(h, who);
    const stored = await rows("SELECT * FROM contact_messages WHERE user_id=$1", [userId]);
    expect(stored).toHaveLength(1);
    expect(JSON.stringify(stored)).not.toMatch(/SECRET-TEXT|person@example/);
    expect(h.logs.join("")).not.toMatch(/SECRET-TEXT|person@example/);

    const job = await call(h, who, "POST", "/v1/account/export");
    const out = await call(h, who, "GET", `/v1/account/export/${job.body.id}`);
    const doc = JSON.parse(decodeURIComponent(out.body.download_url.split(",")[1]));
    expect(doc.contact_messages).toEqual([expect.objectContaining({ topic: "privacy", message: "SECRET-TEXT please help", reply_email: "person@example.test", app_version: "0.1.0" })]);

    const other = uid();
    const otherJob = await call(h, other, "POST", "/v1/account/export");
    const otherOut = await call(h, other, "GET", `/v1/account/export/${otherJob.body.id}`);
    expect(decodeURIComponent(otherOut.body.download_url)).not.toContain("SECRET-TEXT");

    expect((await call(h, who, "POST", "/v1/account/deletion", { confirm: "DELETE_MY_ACCOUNT" })).status).toBe(201);
    expect(await rows("SELECT 1 FROM contact_messages WHERE user_id=$1", [userId])).toHaveLength(0);
  });

  it("limits how many messages one account can send", async () => {
    const who = uid();
    for (let i = 0; i < CONTACT_PER_MINUTE; i++) expect((await call(h, who, "POST", "/v1/contact", message({ reply_email: null }))).status).toBe(201);
    expect((await call(h, who, "POST", "/v1/contact", message())).status).toBe(429);
  });
});

describe("client config legal addresses", () => {
  it("builds them from PUBLIC_BASE_URL, keeps explicit overrides and gives none by default", async () => {
    expect(testConfig().legalUrls).toBeNull();
    const base = testConfig({ PUBLIC_BASE_URL: "https://api.example.test/" }).legalUrls;
    expect(base).toEqual({
      terms: "https://api.example.test/legal/terms", privacy: "https://api.example.test/legal/privacy", data: "https://api.example.test/legal/data",
      ai: "https://api.example.test/legal/ai", account_deletion: "https://api.example.test/account/delete",
    });
    expect(testConfig({ PUBLIC_BASE_URL: "https://a.test", LEGAL_TERMS_URL: "https://b.test/t", LEGAL_PRIVACY_URL: "https://b.test/p" }).legalUrls).toMatchObject({ terms: "https://b.test/t", privacy: "https://b.test/p", account_deletion: "https://a.test/account/delete" });
    expect(() => loadConfig({ AUTH_MODE: "dev", AUTH_DEV_ENABLED: "true", PUBLIC_BASE_URL: "http://a.test" })).toThrow(/https/);
    const h2 = await startHarness({ PUBLIC_BASE_URL: "https://api.example.test" });
    const res = await h2.app.inject({ method: "GET", url: "/v1/config/client" });
    expect(res.json().legal_urls.account_deletion).toBe("https://api.example.test/account/delete");
    await h2.close();
  });
});
