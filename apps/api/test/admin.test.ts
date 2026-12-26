import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { setInternalRole } from "../src/index.js";
import { pseudonym } from "../src/logger.js";
import { call, consentBody, goalBody, startHarness, subjectOf, timingBody, userIdOf, type Harness } from "./helpers.js";

const SALT = "admin-test-salt-1234";
let h: Harness;

const ENDPOINTS = ["overview", "live", "members", "installations", "ai-usage", "inbox", "health"] as const;
/** Things a member entered. None may appear in any admin response. */
const PRIVATE = ["PRIVATE-NAME", "PRIVATE-GOAL", "PRIVATE-MESSAGE", "PRIVATE-NOTE", "reply@private.example", "gone@private.example", "PRIVATE-NOTE-CHECKIN", "1990-05-17", "Hobart", "-42.88", "dev|"];

const admin = (path: string) => call(h, "boss", "GET", `/v1/admin/${path}`);
const idOf = async (who: string) => pseudonym(await userIdOf(h, who), SALT);

beforeAll(async () => {
  h = await startHarness({ LOG_PSEUDONYM_SALT: SALT, KEY_PROVIDER: "dev" });
  await call(h, "boss", "GET", "/v1/me");
  await setInternalRole(h.db, { subject: subjectOf("boss"), role: "admin", grantedBy: "test" });

  await call(h, "alice", "PATCH", "/v1/me", { version: 1, display_name: "PRIVATE-NAME", country: "AU" });
  await call(h, "alice", "POST", "/v1/goals", goalBody("PRIVATE-GOAL"));
  await call(h, "alice", "POST", "/v1/consents", consentBody("personal_timing"));
  await call(h, "alice", "PUT", "/v1/me/timing-profile", timingBody());
  await call(h, "alice", "POST", "/v1/contact", { topic: "problem", message: "PRIVATE-MESSAGE", reply_email: "reply@private.example", app_version: "1.0.0" });
  await call(h, "alice", "POST", "/v1/reports", { content_type: "daily_page", content_id: "page-1", reason: "other", note: "PRIVATE-NOTE" });
  await call(h, "bob", "GET", "/v1/me", undefined, { headers: { "x-client-platform": "android", "x-client-version": "2.3.0" } });
  await h.app.inject({ method: "POST", url: "/account/delete", headers: { "content-type": "application/x-www-form-urlencoded" }, payload: "email=gone%40private.example" });
  const bob = await userIdOf(h, "bob");
  await h.db.withUser(bob, (tx) => tx.query("INSERT INTO usage_events (user_id, event_type, units, cost_estimate_micros) VALUES ($1,'agent.conversation',1200,450), ($1,'agent.daily_insight',800,NULL)", [bob]));
});
afterAll(() => h.close());

describe("admin access", () => {
  it.each(ENDPOINTS)("%s: anonymous 401, member 403, admin 200", async (path) => {
    expect((await call(h, "x", "GET", `/v1/admin/${path}`, undefined, { token: null })).status).toBe(401);
    const member = await call(h, "alice", "GET", `/v1/admin/${path}`);
    expect(member.status).toBe(403);
    expect(member.body.error.code).toBe("forbidden");
    expect(Object.keys(member.body)).toEqual(["error"]);
    const ok = await admin(path);
    expect(ok.status, ok.raw).toBe(200);
    expect(ok.headers["cache-control"]).toBe("no-store");
  });

  it("does not open for the Engine Lab roles", async () => {
    await call(h, "tess", "GET", "/v1/me");
    for (const role of ["founder", "internal_tester"] as const) await setInternalRole(h.db, { subject: subjectOf("tess"), role, grantedBy: "test" });
    expect((await call(h, "tess", "GET", "/v1/admin/overview")).status).toBe(403);
  });

  it("closes again when the role is revoked", async () => {
    await call(h, "temp", "GET", "/v1/me");
    await setInternalRole(h.db, { subject: subjectOf("temp"), role: "admin", grantedBy: "test" });
    expect((await call(h, "temp", "GET", "/v1/admin/overview")).status).toBe(200);
    await setInternalRole(h.db, { subject: subjectOf("temp"), role: "admin", grantedBy: "test", revoke: true });
    expect((await call(h, "temp", "GET", "/v1/admin/overview")).status).toBe(403);
  });

  it("has no write routes", async () => {
    for (const path of ENDPOINTS) expect((await call(h, "boss", "POST", `/v1/admin/${path}`, {})).status).toBe(404);
  });

  it("logs who looked at which route, and nothing that was asked for or returned", async () => {
    h.logs.length = 0;
    await admin("members?q=abc");
    const lines = h.logs.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l["msg"] === "admin access");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ audit: "admin", route: "/v1/admin/members", user: await idOf("boss"), allowed: true });
    expect(lines[0]!["time"]).toBeTruthy();
    expect(h.logs.join("")).not.toContain("q=abc");
  });

  it("is rate limited", async () => {
    const small = await startHarness({ RATE_LIMIT_PER_MINUTE: "3" });
    try {
      const statuses = [];
      for (let i = 0; i < 5; i++) statuses.push((await call(small, "boss", "GET", "/v1/admin/overview")).status);
      expect(statuses).toEqual([403, 403, 403, 429, 429]);
    } finally {
      await small.close();
    }
  });
});

describe("admin figures", () => {
  it("never carry member content, names, addresses, birth details or auth subjects", async () => {
    for (const path of ENDPOINTS) {
      const r = await admin(path);
      for (const secret of PRIVATE) expect(r.raw, `${path} leaks ${secret}`).not.toContain(secret);
      for (const who of ["alice", "bob"]) expect(r.raw).not.toContain(await userIdOf(h, who));
    }
  });

  it("overview counts members, activity and 30 days of sign-ups without counting panel use", async () => {
    const { body } = await admin("overview");
    expect(body.total_members).toBeGreaterThanOrEqual(3);
    expect(body.new_members_by_day).toHaveLength(30);
    expect(body.new_members_by_day.at(-1).count).toBe(body.total_members);
    // alice and bob used the app; boss signed in through /v1/me in the setup.
    expect(body.active).toEqual({ today: body.live_members, last_7_days: body.live_members, last_30_days: body.live_members });
    expect(body.activity_recorded_since).toBeTruthy();
    const ghost = await startHarness();
    try {
      await call(ghost, "g", "GET", "/v1/admin/overview");
      const rows = await ghost.db.withSystem((q) => q.query("SELECT 1 FROM account_activity"));
      expect(rows).toHaveLength(0);
    } finally {
      await ghost.close();
    }
  });

  it("live and members show pseudonyms, platforms, country and whether birth details are set", async () => {
    const live = (await admin("live?limit=100")).body;
    const bob = live.items.find((i: any) => i.platforms.includes("android"));
    expect(bob).toMatchObject({ id: await idOf("bob"), app_versions: ["2.3.0"] });

    const all = (await admin("members?limit=100")).body;
    const alice = all.items.find((i: any) => i.id === pseudonymOfAlice);
    expect(Object.keys(all.items[0]).sort()).toEqual(["country", "created_date", "has_birth_details", "id", "last_seen_at", "platforms"]);
    expect(alice).toMatchObject({ country: "AU", has_birth_details: true, platforms: ["web"] });
  });

  let pseudonymOfAlice = "";
  beforeAll(async () => {
    pseudonymOfAlice = await idOf("alice");
  });

  it("members can be paged and searched by id, within limits", async () => {
    const first = (await admin("members?limit=1")).body;
    const second = (await admin("members?limit=1&offset=1")).body;
    expect(first.items).toHaveLength(1);
    expect(first.total).toBe(second.total);
    expect(first.items[0].id).not.toBe(second.items[0].id);
    const found = (await admin(`members?q=${pseudonymOfAlice}`)).body;
    expect(found.total).toBe(1);
    expect(found.items[0].id).toBe(pseudonymOfAlice);
    for (const bad of ["members?limit=101", "members?limit=0", "members?q=ALICE%25", "live?offset=-1", "ai-usage?days=91", "inbox?limit=1000", "installations?limit=x"]) {
      expect((await admin(bad)).status, bad).toBe(400);
    }
  });

  it("installations group accounts by platform and version and say what is not recorded", async () => {
    const { body } = await admin("installations");
    expect(body.platforms.map((p: any) => p.platform)).toEqual(["android", "web"]);
    expect(body.versions.items).toContainEqual(expect.objectContaining({ platform: "android", app_version: "2.3.0", accounts: 1 }));
    expect(body.notification_registrations).toEqual([]);
    expect(body.not_recorded).toContain("operating system version");
  });

  it("usage sums recorded events per day and keeps an unknown cost unknown", async () => {
    const { body } = await admin("ai-usage?days=7");
    expect(body.by_day).toHaveLength(7);
    expect(body.by_day.at(-1)).toMatchObject({ events: 2, tokens: 2000, cost_micros: 450 });
    expect(body.by_day[0]).toMatchObject({ events: 0, tokens: 0, cost_micros: null });
    expect(body.items).toContainEqual(expect.objectContaining({ feature: "agent.daily_insight", units: 800, cost_micros: null, priced_events: 0 }));
  });

  it("inbox gives counts and metadata only", async () => {
    const { body } = await admin("inbox");
    expect(body.contact).toMatchObject({ total: 1, by_topic: [{ topic: "problem", total: 1, last_30_days: 1 }] });
    expect(Object.keys(body.contact.recent[0]).sort()).toEqual(["app_version", "created_at", "has_reply_address", "member", "topic"]);
    expect(body.reports.total).toBe(1);
    expect(Object.keys(body.reports.recent[0]).sort()).toEqual(["content_type", "created_at", "has_note", "hidden", "member", "reason"]);
    expect(body.deletion_requests.open).toBe(1);
  });

  it("health reports the version, database and AI jobs", async () => {
    const { body } = await admin("health");
    expect(body).toMatchObject({ version: "0.1.0", environment: "test", database: { ok: true, latest_migration: "0021_account_activity.sql" }, ai: { in_flight: 0, waiting: 0 } });
    expect(body.uptime_seconds).toBeGreaterThanOrEqual(0);
  });
});

describe("activity record", () => {
  it("is written at most once a minute, is in the export and goes with the account", async () => {
    let now = new Date();
    const { createActivityRecorder } = await import("../src/domain/activity.js");
    await call(h, "carol", "GET", "/v1/me");
    const carol = await userIdOf(h, "carol");
    const seen = async () => (await h.db.withSystem((q) => q.query<{ last_seen_at: Date; app_version: string | null }>("SELECT last_seen_at, app_version FROM account_activity WHERE user_id=$1 AND platform='android'", [carol])))[0];
    const record = createActivityRecorder({ db: h.db, now: () => now });
    await record(carol, "android", "2.0.0");
    const first = (await seen())!.last_seen_at.getTime();
    now = new Date(now.getTime() + 30_000);
    await record(carol, "android", "2.0.1");
    expect((await seen())!.last_seen_at.getTime()).toBe(first);
    now = new Date(now.getTime() + 31_000);
    await record(carol, "android", "not a version");
    expect((await seen())!.last_seen_at.getTime()).toBeGreaterThan(first);
    expect((await seen())!.app_version).toBeNull();

    const job = await call(h, "carol", "POST", "/v1/account/export", {});
    const got = await call(h, "carol", "GET", `/v1/account/export/${job.body.id}`);
    const doc = JSON.parse(decodeURIComponent(got.body.download_url.split(",")[1]));
    expect(doc.app_activity.map((a: any) => a.platform)).toEqual(["android", "web"]);

    expect((await call(h, "carol", "POST", "/v1/account/deletion", { confirm: "DELETE_MY_ACCOUNT" })).status).toBe(201);
    expect(await h.db.withSystem((q) => q.query("SELECT 1 FROM account_activity WHERE user_id=$1", [carol]))).toHaveLength(0);
  });
});

describe("admin panel page", () => {
  const get = (url: string) => h.app.inject({ method: "GET", url });

  it("is served with a strict policy and no version headers", async () => {
    const page = await get("/admin");
    expect(page.statusCode).toBe(200);
    expect(page.headers["content-type"]).toContain("text/html");
    const csp = String(page.headers["content-security-policy"]);
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("script-src 'self' https://apis.google.com;");
    expect(csp).not.toContain("unsafe");
    expect(page.body).not.toMatch(/<script(?![^>]*src=)|\son\w+=|style="/);
    for (const url of ["/admin/admin.js", "/admin/admin.css", "/admin/icon.png", "/admin/fonts/fraunces-600.ttf"]) expect((await get(url)).statusCode, url).toBe(200);
    expect((await get("/admin/nothing")).statusCode).toBe(404);
  });

  it("serves the Firebase SDK itself, with no CDN address left in it", async () => {
    const auth = await get("/admin/vendor/firebase-auth.js");
    expect(auth.statusCode).toBe(200);
    expect(auth.body).toContain('"./firebase-app.js"');
    expect(auth.body).not.toContain("gstatic.com/firebasejs");
    expect((await get("/admin/vendor/firebase-app.js")).statusCode).toBe(200);
  });

  it("tells the page how to sign in", async () => {
    expect((await get("/admin/config.json")).json()).toEqual({ mode: "dev" });
    const live = await startHarness({ AUTH_MODE: "firebase", AUTH_DEV_ENABLED: "false", AUTH_FIREBASE_PROJECT_ID: "peermindful-app", FIREBASE_WEB_API_KEY: "test-web-key-0000000000000" });
    try {
      expect((await live.app.inject({ method: "GET", url: "/admin/config.json" })).json()).toEqual({
        mode: "firebase", firebase: { apiKey: "test-web-key-0000000000000", authDomain: "peermindful-app.firebaseapp.com", projectId: "peermindful-app" },
      });
      const csp = String((await live.app.inject({ method: "GET", url: "/admin" })).headers["content-security-policy"]);
      expect(csp).toContain("frame-src https://peermindful-app.firebaseapp.com");
    } finally {
      await live.close();
    }
  });
});
