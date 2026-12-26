#!/usr/bin/env node
// Content preview (development tool). Shows what a user actually receives from the API for one person.
//
//   node apps/api/scripts/content-preview.mjs --name "Asha" --dob 1992-03-14 [--time 07:45 --place "Mumbai, IN" [--tz Asia/Kolkata] [--lat 19.076 --lng 72.8777]] --country IN [--base http://127.0.0.1:8097] [--out-dir <dir>]
//
// It creates a fresh development user (Authorization: Bearer dev:<slug>-<random>), performs the onboarding calls the apps
// make (country, display name, priorities, consents, timing profile), waits for the timing calculation, and then records every
// user-facing output: today's insight, the week, past insights, patterns (before and after the pattern_inference consent),
// listen, the profile, and two Reflect messages. It creates NO goal.
//
// Output: <out-dir>/<name>-<dob>.json (raw responses) and <name>-<dob>.md (readable). Exit code 1 when the leak scan finds
// astrology vocabulary (the banned-term list in @peermindful/intelligence) or engine-internal field names in any response.
// Dependencies: Node built-ins and the workspace packages @peermindful/contracts and @peermindful/intelligence only.

import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PERSONAL_TIMING_DISCLOSURE_VERSION } from "@peermindful/contracts";
import { scanVocabulary } from "@peermindful/intelligence";

const POLL_INTERVAL_MS = 2_000;
const POLL_LIMIT_MS = 60_000;
const DEFAULT_BASE = "http://127.0.0.1:8097";
const DEFAULT_LOCALE = "en-AU";
/**
 * The birthplace timezone the place picker sends with a place (`birth_place.timezone`, apps/android onboarding). The picker
 * resolves it from the country; this script does the same for the two countries it is used with, unless --tz is given.
 */
const PLACE_TIMEZONE_BY_COUNTRY = { IN: "Asia/Kolkata", GB: "Europe/London" };
const ONBOARDING_PRIORITIES = ["career"];
const REFLECT_MESSAGES = ["I keep putting off a hard conversation at work", "career"];
/** Engine-internal names. Flagged as JSON keys (token match) and as words inside string values. */
const INTERNAL_TERMS = [
  "planet", "sign", "house", "nakshatra", "aspect", "transit", "degree", "longitude", "latitude", "ascendant",
  "dasha", "rasi", "ayanamsa", "natal", "retrograde", "zodiac", "sidereal", "tropical", "ephemeris",
];
const INTERNAL_VALUE_RE = new RegExp(`\\b(?:${INTERNAL_TERMS.join("|")})s?\\b`, "i");

/* ------------------------------------------------------------------ arguments */

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (!flag.startsWith("--")) throw new Error(`Unexpected argument: ${flag}`);
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--")) throw new Error(`Missing value for ${flag}`);
    out[flag.slice(2)] = value;
    i += 1;
  }
  return out;
}

function isIanaTimezone(value) {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

/**
 * The birth_place the place picker sends: text, timezone, and coordinates only when the picker resolved them (the API never
 * geocodes, so without --lat/--lng the place stays unresolved and timing reports birth_location_required).
 */
function birthPlace(person) {
  return {
    text: person.place,
    timezone: person.timezone,
    ...(person.latitude !== undefined ? { latitude: person.latitude, longitude: person.longitude } : {}),
  };
}

/** The timezone sent with the birthplace: --tz, else the country default, else undefined (the place is then refused). */
function placeTimezone(args) {
  return args.tz ?? PLACE_TIMEZONE_BY_COUNTRY[(args.country ?? "").toUpperCase()];
}

function validateArgs(args) {
  const problems = [];
  if (!args.name || args.name.trim() === "") problems.push("--name is required");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(args.dob ?? "")) problems.push("--dob must be YYYY-MM-DD");
  if (args.time !== undefined && !/^\d{2}:\d{2}$/.test(args.time)) problems.push("--time must be HH:MM");
  if (args.place !== undefined && args.time === undefined) problems.push("--place needs --time (the API accepts a place only with a birth time)");
  if (!/^[A-Za-z]{2}$/.test(args.country ?? "")) problems.push("--country must be a two-letter ISO code");
  if (args.tz !== undefined && !isIanaTimezone(args.tz)) problems.push(`--tz is not an IANA timezone: ${args.tz}`);
  if ((args.lat === undefined) !== (args.lng === undefined)) problems.push("--lat and --lng must be given together");
  if (args.lat !== undefined && (args.place === undefined || !(Number(args.lat) >= -90 && Number(args.lat) <= 90))) problems.push("--lat needs --place and a value from -90 to 90");
  if (args.lng !== undefined && !(Number(args.lng) >= -180 && Number(args.lng) <= 180)) problems.push("--lng must be from -180 to 180");
  if (args.place !== undefined && placeTimezone(args) === undefined) problems.push(`--place needs --tz for country ${args.country?.toUpperCase()} (no default is known for it)`);
  if (problems.length > 0) throw new Error(problems.join("; "));
}

/* ------------------------------------------------------------------ HTTP */

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function safeJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** One request with the headers the apps send. Every call is recorded with its status and latency. */
async function call(ctx, method, path, body) {
  const headers = {
    accept: "application/json",
    authorization: `Bearer ${ctx.token}`,
    "x-client-platform": "web",
    "x-client-version": "1.0.0",
    "x-pm-api-version": "1",
  };
  if (method !== "GET") headers["idempotency-key"] = randomUUID();
  if (body !== undefined) headers["content-type"] = "application/json";
  const started = performance.now();
  const res = await fetch(new URL(path, ctx.base), { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const text = await res.text();
  const latencyMs = Math.round(performance.now() - started);
  const json = (res.headers.get("content-type") ?? "").includes("json") ? safeJson(text) : undefined;
  const entry = { method, path, status: res.status, latencyMs, requestBody: body ?? null, response: json ?? text };
  ctx.calls.push(entry);
  return entry;
}

/** POST /v1/agent/stream: reads the whole SSE body and returns the streamed reply text plus the events. */
async function streamReply(ctx, conversationId, messageId) {
  const body = { conversation_id: conversationId, message_id: messageId };
  const started = performance.now();
  const res = await fetch(new URL("/v1/agent/stream", ctx.base), {
    method: "POST",
    headers: {
      accept: "text/event-stream",
      authorization: `Bearer ${ctx.token}`,
      "content-type": "application/json",
      "idempotency-key": randomUUID(),
      "x-client-platform": "web",
      "x-client-version": "1.0.0",
      "x-pm-api-version": "1",
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  const latencyMs = Math.round(performance.now() - started);
  const events = [];
  for (const block of text.split("\n\n")) {
    const event = /^event: (.+)$/m.exec(block)?.[1];
    const data = /^data: (.+)$/m.exec(block)?.[1];
    if (event !== undefined && data !== undefined) events.push({ event, data: safeJson(data) ?? data });
  }
  const reply = events.filter((e) => e.event === "delta").map((e) => e.data.text).join("");
  const support = events.find((e) => e.event === "support")?.data ?? null;
  const entry = { method: "POST", path: "/v1/agent/stream", status: res.status, latencyMs, requestBody: body, response: { events } };
  ctx.calls.push(entry);
  return { entry, reply, support, contentType: res.headers.get("content-type") ?? "" };
}

/** Polls `fn` until `isFinal` accepts its result or the limit passes. Every attempt is kept. */
async function poll(fn, isFinal) {
  const deadline = Date.now() + POLL_LIMIT_MS;
  const attempts = [];
  for (;;) {
    const result = await fn();
    attempts.push(result);
    if (isFinal(result)) return { attempts, final: true };
    if (Date.now() >= deadline) return { attempts, final: false };
    await sleep(POLL_INTERVAL_MS);
  }
}

/* ------------------------------------------------------------------ onboarding */

/** The same calls the web app makes (apiDataSource: updateProfile, recordConsent, saveTimingProfile) in the same order. */
async function onboard(ctx, person, notes) {
  const me = await call(ctx, "GET", "/v1/me");
  let version = me.response.version;
  const country = await call(ctx, "PATCH", "/v1/me", { version, country: person.country.toUpperCase() });
  version = country.response.version ?? version;
  const displayName = await call(ctx, "PATCH", "/v1/me", { version, display_name: person.name });
  version = displayName.response.version ?? version;
  await call(ctx, "PATCH", "/v1/me", { version, priorities: ONBOARDING_PRIORITIES });
  for (const type of ["memory_personalisation", "personal_timing"]) {
    await call(ctx, "POST", "/v1/consents", { type, version: PERSONAL_TIMING_DISCLOSURE_VERSION, locale: DEFAULT_LOCALE, source: "onboarding" });
  }
  const timingBody = {
    base_version: null,
    birth_date: person.dob,
    birth_time: person.time ?? null,
    ...(person.time !== undefined ? { time_precision: "exact" } : {}),
    birth_place: person.time !== undefined && person.place !== undefined ? birthPlace(person) : null,
    disclosure_version: PERSONAL_TIMING_DISCLOSURE_VERSION,
  };
  const saved = await call(ctx, "PUT", "/v1/me/timing-profile", timingBody);
  notes.push(`Timing profile saved with disclosure version \`${PERSONAL_TIMING_DISCLOSURE_VERSION}\`.`);
  if (saved.status !== 200) notes.push(`Timing profile save returned HTTP ${saved.status}.`);
  const waited = await poll(() => call(ctx, "GET", "/v1/me/timing-profile"), (r) => r.response?.readiness !== "preparing");
  const last = waited.attempts.at(-1);
  notes.push(waited.final
    ? `Timing calculation finished after ${waited.attempts.length} poll(s): readiness \`${last.response.readiness}\`${last.response.readiness_reason ? `, reason \`${last.response.readiness_reason}\`` : ""}.`
    : `Timing calculation still "preparing" after ${POLL_LIMIT_MS / 1000} s.`);
  return { timingProfile: last?.response, timingFinal: waited.final };
}

/* ------------------------------------------------------------------ leak scan */

/**
 * Latitude and longitude are the user's own birthplace coordinates. They are allowed ONLY inside `birth_place` of the
 * timing-profile responses (the user's own data shown back to them). Anywhere else they are flagged like any engine field.
 */
const OWN_GEO_KEYS = ["latitude", "longitude"];
const OWN_GEO_PATH = "/v1/me/timing-profile";

function leakScan(calls) {
  const findings = [];
  const visitString = (text, where, kind) => {
    for (const v of scanVocabulary(text)) findings.push({ kind: "astrology_vocabulary", code: v.code, match: v.match, where, field: kind });
    const internal = INTERNAL_VALUE_RE.exec(text);
    if (internal !== null && kind === "value") findings.push({ kind: "engine_internal_value", match: internal[0], where, field: kind });
  };
  const visitKey = (key, where, parentKey, allowOwnGeo) => {
    if (allowOwnGeo && parentKey === "birth_place" && OWN_GEO_KEYS.includes(key)) return;
    const tokens = key.replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase().split(/[^a-z]+/).filter(Boolean);
    const hit = tokens.find((t) => INTERNAL_TERMS.includes(t.replace(/s$/, "")));
    if (hit !== undefined) findings.push({ kind: "engine_internal_key", match: key, where, field: "key" });
    visitString(key, where, "key");
  };
  const walk = (node, where, nodeKey, allowOwnGeo) => {
    if (typeof node === "string") return visitString(node, where, "value");
    if (Array.isArray(node)) return node.forEach((item, i) => walk(item, `${where}[${i}]`, nodeKey, allowOwnGeo));
    if (node !== null && typeof node === "object") {
      for (const [key, child] of Object.entries(node)) {
        visitKey(key, where, nodeKey, allowOwnGeo);
        walk(child, `${where}.${key}`, key, allowOwnGeo);
      }
    }
  };
  for (const entry of calls) {
    const allowOwnGeo = entry.path.startsWith(OWN_GEO_PATH);
    walk(entry.response, `${entry.method} ${entry.path}`, undefined, allowOwnGeo);
  }
  return findings;
}

/* ------------------------------------------------------------------ markdown */

function block(value) {
  return "```json\n" + JSON.stringify(value, null, 2) + "\n```";
}

function todayLines(today) {
  if (today.state !== "ready") return [`State: \`${today.state}\`. ${today.state === "insufficient_context" ? `Needs: ${today.needs.join(", ")}.` : "No insight is shown."}`];
  const insight = today.insight;
  const card = insight.today_card;
  if (!card) return ["No card (the template insight is shown, with no story).", "", `Content: ${insight.content}`, "", `Why: ${insight.why}`];
  if (card.kind === "starter") return ["Starter card (no model call).", "", `**Headline:** ${card.headline}`, "", `**Teaser:** ${card.teaser}`, "", `**Next:** \`${card.next}\``];
  return [
    `**Headline:** ${card.headline}`, "", `**Teaser:** ${card.teaser}`, "",
    ...(card.highlight_phrase ? [`**Highlight:** "${card.highlight_phrase}"`, ""] : ["**Highlight:** none (an outlook page quotes no user record)", ""]),
    "**Story:**", ...card.story.map((page, i) => `${i + 1}. ${page}`), "",
    `**Try:** ${card.try.join(" / ")}`, `**Skip:** ${card.skip.join(" / ")}`, "",
    "**Area lines:**", ...Object.entries(card.area_lines).map(([area, line]) => `- ${area}: ${line}`), "",
    `**Timing period:** ${card.timing_period ? `${card.timing_period.label}, until ${card.timing_period.until}` : "none"}`, "",
    `**Based on:** ${insight.evidence.map((e) => `${e.text} (${e.kind})`).join("; ") || "none"}`,
  ];
}

function unavailableLines(body) {
  return [`State: \`${body?.state}\`${body?.reason ? ` (reason: ${body.reason})` : ""}.`];
}

function natureLines(body) {
  if (body?.state !== "ready") return unavailableLines(body);
  return [`Copy: ${body.copy}.`, "", ...body.themes.map((t) => `- **${t.title}**: ${t.body} (life areas: ${t.life_areas.join(", ")})`)];
}

function outlookLines(body) {
  if (body?.state !== "ready") return unavailableLines(body);
  return [
    `Copy: ${body.copy}.`, "",
    `**Current:** ${body.current.label}, ${body.current.start} to ${body.current.end} (${body.current.days_left} days left). **${body.current.title}.** ${body.current.body}`, "",
    "**Seasons:**", ...body.seasons.map((s) => `- ${s.label} ${s.start} to ${s.end} (${s.days} days, ${s.kind}): ${s.title}. ${s.body}`), "",
    "**Week:**", ...body.week.map((d) => `- ${d.date}: ${d.flavour}`),
  ];
}

function renderMarkdown(run) {
  const out = [];
  out.push(`# Content preview: ${run.person.name}, ${run.person.dob}`, "");
  out.push(`- Generated: ${run.startedAt}`, `- API: ${run.base}`, `- Person: ${JSON.stringify(run.person)}`);
  out.push(`- Fresh dev user: \`${run.userSlug}\` (no goal created)`, "");
  if (run.error) out.push(`**Run stopped early:** ${run.error}`, "");
  out.push("## HTTP log", "", "| # | Method | Path | HTTP | Latency (ms) |", "|---|---|---|---|---|");
  run.calls.forEach((c, i) => out.push(`| ${i + 1} | ${c.method} | ${c.path} | ${c.status} | ${c.latencyMs} |`));
  out.push("");
  for (const section of run.sections) {
    out.push(`## ${section.title}`, "");
    if (section.http) out.push(`HTTP ${section.http.status} · ${section.http.latencyMs} ms · ${section.http.method} ${section.http.path}`, "");
    out.push(...section.lines, "");
  }
  out.push("## Leak scan", "");
  if (run.leaks.length === 0) out.push("PASS. No astrology vocabulary (banned-term list from @peermindful/intelligence) and no engine-internal field names in any response.", "");
  else {
    out.push(`FAIL. ${run.leaks.length} finding(s):`, "", "| Kind | Match | Where | Field |", "|---|---|---|---|");
    for (const f of run.leaks) out.push(`| ${f.kind}${f.code ? ` (${f.code})` : ""} | ${f.match.replace(/\|/g, "\\|")} | ${f.where} | ${f.field} |`);
    out.push("");
  }
  return out.join("\n");
}

/* ------------------------------------------------------------------ main */

async function runPreview(args) {
  const slug = args.name.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "person";
  const person = {
    name: args.name.trim(), dob: args.dob, time: args.time, place: args.place, country: args.country, timezone: placeTimezone(args),
    ...(args.lat !== undefined ? { latitude: Number(args.lat), longitude: Number(args.lng) } : {}),
  };
  const userSlug = `${slug}-${randomBytes(4).toString("hex")}`;
  const ctx = { base: args.base ?? DEFAULT_BASE, token: `dev:${userSlug}`, calls: [] };
  const run = { startedAt: new Date().toISOString(), base: ctx.base, person, userSlug, calls: ctx.calls, sections: [], leaks: [], error: null };
  const section = (title, lines, http) => run.sections.push({ title, lines, http: http ?? null });
  const httpOf = (entry) => ({ method: entry.method, path: entry.path, status: entry.status, latencyMs: entry.latencyMs });

  try {
    const onboardingNotes = [];
    const { timingProfile, timingFinal } = await onboard(ctx, person, onboardingNotes);
    section("1. Onboarding and timing calculation", [
      ...onboardingNotes.map((n) => `- ${n}`), "",
      "Final timing profile:", "", timingProfile ? block(timingProfile) : "not available",
      ...(timingFinal ? [] : ["", "Timing did not finish in time; the Today insight below may not include timing."]),
    ]);

    const todayPoll = await poll(() => call(ctx, "GET", "/v1/insights/today"), (r) => r.status === 200 && ["ready", "insufficient_context", "withheld"].includes(r.response?.state));
    const todayEntry = todayPoll.attempts.at(-1);
    const todayLinesOut = todayPoll.final ? todayLines(todayEntry.response) : [`No final state after ${POLL_LIMIT_MS / 1000} s. Last HTTP ${todayEntry.status}: ${JSON.stringify(todayEntry.response).slice(0, 300)}`];
    section("2. Today: headline and teaser (GET /v1/insights/today)", [
      `Attempts: ${todayPoll.attempts.map((a) => `HTTP ${a.status} in ${a.latencyMs} ms`).join(", ")}`, "", ...todayLinesOut,
    ], httpOf(todayEntry));

    const today = todayPoll.final && todayEntry.response.state === "ready" ? todayEntry.response : null;
    const week = today?.week ?? [];
    section("3. Week strip and one thing (from the Today response)", today
      ? [...week.map((d) => `- ${d.date}: ${d.focus ?? "no focus planned"}`), "", `One thing: ${today.one_thing ? today.one_thing.title : "none"}`]
      : ["Not available: no ready Today insight."]);

    const nature = await call(ctx, "GET", "/v1/nature");
    section("3a. Nature themes (GET /v1/nature)", natureLines(nature.response), httpOf(nature));
    const outlook = await call(ctx, "GET", "/v1/outlook?months=6");
    section("3b. Season outlook (GET /v1/outlook?months=6)", outlookLines(outlook.response), httpOf(outlook));

    const past = await call(ctx, "GET", "/v1/insights?limit=10");
    section("4. Past insights (GET /v1/insights)", past.status === 200
      ? [past.response.items.length === 0 ? "No past insights." : past.response.items.map((i) => `- ${i.local_date}: ${i.headline ?? "(no card)"} | ${i.teaser}`).join("\n")]
      : [`HTTP ${past.status}`], httpOf(past));

    const patternsBefore = await call(ctx, "GET", "/v1/patterns");
    await call(ctx, "POST", "/v1/consents", { type: "pattern_inference", version: PERSONAL_TIMING_DISCLOSURE_VERSION, locale: DEFAULT_LOCALE, source: "settings" });
    const patternsAfter = await call(ctx, "GET", "/v1/patterns");
    const patternLines = (r) => [`State: \`${r.response.state}\``, ...(r.response.progress ? [`Progress: ${JSON.stringify(r.response.progress)}`] : []), ...(r.response.items.length === 0 ? ["No patterns."] : r.response.items.flatMap((p) => ["", `**${p.title}**`, p.summary, p.reading, `Question: ${p.question}`]))];
    section("5. Patterns before the pattern_inference consent (GET /v1/patterns)", patternsBefore.status === 200 ? patternLines(patternsBefore) : [`HTTP ${patternsBefore.status}`], httpOf(patternsBefore));
    section("6. Patterns after granting pattern_inference (GET /v1/patterns, re-read)", patternsAfter.status === 200 ? patternLines(patternsAfter) : [`HTTP ${patternsAfter.status}`], httpOf(patternsAfter));

    const listen = await call(ctx, "GET", "/v1/listen");
    const items = listen.response?.items ?? [];
    section("7. Listen (GET /v1/listen)", listen.status === 200
      ? items.map((s) => `- \`${s.id}\` ${s.title} (${s.kind}, available: ${s.available}): ${s.description}`)
      : [`HTTP ${listen.status}`], httpOf(listen));
    const chosen = items.find((s) => s.id === "insight-today" && s.available) ?? items.find((s) => s.available);
    if (chosen) {
      const script = await call(ctx, "GET", `/v1/listen/${encodeURIComponent(chosen.id)}/script`);
      section(`8. Listen script: ${chosen.title} (GET /v1/listen/${chosen.id}/script)`, script.status === 200
        ? [`Estimated duration: ${script.response.duration_seconds} s`, "", ...script.response.segments.map((seg) => `- ${seg.text} _(pause ${seg.pause_seconds} s)_`)]
        : [`HTTP ${script.status}`], httpOf(script));
    } else {
      section("8. Listen script", ["No listen session is available for this user."]);
    }

    const profile = await call(ctx, "GET", "/v1/me");
    section("9. Profile (GET /v1/me; the brief's /v1/profile/me does not exist)", [block(profile.response)], httpOf(profile));

    const conversation = await call(ctx, "POST", "/v1/conversations", {});
    const conversationId = conversation.response.id;
    const reflectLines = [];
    for (const text of REFLECT_MESSAGES) {
      const message = await call(ctx, "POST", `/v1/conversations/${conversationId}/messages`, { content: text });
      if (message.status < 200 || message.status >= 300) {
        reflectLines.push(`**You:** ${text}`, `Message not stored: HTTP ${message.status}`, "");
        continue;
      }
      const reply = await streamReply(ctx, conversationId, message.response.message.id);
      reflectLines.push(`**You:** ${text}`, "", `**Reply** (stream HTTP ${reply.entry.status}, ${reply.entry.latencyMs} ms, ${reply.contentType}):`, "", reply.reply || "(no text streamed)");
      if (reply.support) reflectLines.push("", `Support event: ${JSON.stringify(reply.support)}`);
      reflectLines.push("");
    }
    section("10. Reflect: two messages (POST /v1/conversations/{id}/messages, POST /v1/agent/stream)", reflectLines);
  } catch (error) {
    run.error = error instanceof Error ? error.message : String(error);
  }

  run.leaks = leakScan(ctx.calls);
  return { run, person, slug };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  validateArgs(args);
  const outDir = args["out-dir"] ?? join(tmpdir(), "peermindful-preview");
  mkdirSync(outDir, { recursive: true });
  const { run, person } = await runPreview(args);
  const stem = `${person.name.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "person"}-${person.dob}`;
  const jsonPath = join(outDir, `${stem}.json`);
  const mdPath = join(outDir, `${stem}.md`);
  writeFileSync(jsonPath, JSON.stringify({ startedAt: run.startedAt, base: run.base, person, userSlug: run.userSlug, error: run.error, calls: run.calls, leaks: run.leaks }, null, 2) + "\n");
  writeFileSync(mdPath, renderMarkdown(run));
  console.log(`Wrote ${jsonPath}`);
  console.log(`Wrote ${mdPath}`);
  console.log(`Leak scan: ${run.leaks.length === 0 ? "PASS" : `FAIL (${run.leaks.length} finding(s))`}`);
  if (run.error) console.log(`Run stopped early: ${run.error}`);
  process.exitCode = run.leaks.length > 0 || run.error ? 1 : 0;
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
