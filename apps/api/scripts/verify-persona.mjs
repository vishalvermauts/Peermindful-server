// Independent accuracy check of what the app shows one person (dev only; synthetic test accounts).
// 1. Reads, from a LOCAL dev API, exactly what the app reads: profile, stored birth details, traits, outlook, Today.
// 2. Runs the same engine build the API runs (packages/astro-engine/dist) on those stored birth details.
// 3. Recomputes every claim with astronomy-engine (an independent MIT ephemeris) and plain formulas, and compares.
// Usage (API started with scripts/dev-local.mjs, the person already through onboarding):
//   node apps/api/scripts/verify-persona.mjs --user <dev test name> [--api http://127.0.0.1:8097]
// Prints a markdown report; exits 1 if any check fails. A61.
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const arg = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : fallback; };
const BASE = arg("api", "http://127.0.0.1:8097").replace(/\/$/, "");
const USER = arg("user");
if (!USER || !/^[A-Za-z0-9_-]{1,64}$/.test(USER)) { console.error("--user <dev test name> is required"); process.exit(2); }
if (!/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(BASE)) { console.error("Only a local dev API is allowed (dev tokens never leave this machine)."); process.exit(2); }
const REPO = fileURLToPath(new URL("../../../", import.meta.url)).replace(/\\/g, "/").replace(/\/$/, "");
const req = createRequire(`${REPO}/packages/astro-engine/package.json`);
const E = await import(pathToFileURL(`${REPO}/packages/astro-engine/dist/index.js`).href);
const A = req("astronomy-engine");
const get = async (path) => {
  const r = await fetch(`${BASE}/v1/${path}`, { headers: { Authorization: `Bearer dev:${USER}` } });
  if (!r.ok) throw new Error(`GET /v1/${path}: HTTP ${r.status}`);
  return r.json();
};

const [me, tp, nature, outlook, today] = await Promise.all([get("me"), get("me/timing-profile"), get("nature"), get("outlook"), get("insights/today")]);
if (tp.readiness !== "ready") { console.error(`Birth details are not ready yet (${tp.readiness}); try again in a moment.`); process.exit(2); }

const out = [];
const log = (s = "") => { out.push(s); console.log(s); };
let pass = 0, fail = 0;
const check = (ok, what, detail = "") => { ok ? pass++ : fail++; log(`- ${ok ? "PASS" : "FAIL"}: ${what}${detail ? ` (${detail})` : ""}`); };
const SIGNS = ["Aries", "Taurus", "Gemini", "Cancer", "Leo", "Virgo", "Libra", "Scorpio", "Sagittarius", "Capricorn", "Aquarius", "Pisces"];
const fmt = (d) => `${(((d % 30) + 30) % 30).toFixed(2)}° ${SIGNS[Math.floor((((d % 360) + 360) % 360) / 30)]}`;
const norm = (d) => ((d % 360) + 360) % 360;
const sep = (a, b) => { const x = Math.abs(norm(a - b)); return x > 180 ? 360 - x : x; };

// ---------- birth moment, independently ----------
log(`# Accuracy check: dev account ${USER}`);
// A birth date alone has no time or place: the API gives the engine UTC and the engine takes the middle of that day
// (apps/api/src/domain/birth-inputs.ts, packages/astro-engine/src/natal.ts). The check mirrors that convention.
const place = tp.birth_place ?? null;
const exact = tp.time_precision === "exact" && tp.birth_time !== null && place !== null;
log(`Stored by the API: ${tp.birth_date} ${tp.birth_time ?? "no time"} (${tp.time_precision}), ${place ? `${place.text} at ${place.latitude}, ${place.longitude}, ${place.timezone}` : "no birthplace"}. Viewer time zone: ${me.timezone}.`);
log("");
log("## 1. Birth moment");
// The birthplace's UTC offset on that date, from the time zone database (Intl), independent of the engine's tz code.
const [y, m, d] = tp.birth_date.split("-").map(Number);
const [hh, mm] = exact ? tp.birth_time.split(":").map(Number) : [12, 0];
const zone = place?.timezone ?? "UTC";
const wallOf = (ms) => {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute);
};
const wall = Date.UTC(y, m - 1, d, hh, mm);
let utcMs = wall - (wallOf(wall) - wall);
utcMs = wall - (wallOf(utcMs) - utcMs);
const birthUtc = new Date(utcMs);
const offsetMin = (wall - utcMs) / 60000;
check(wallOf(utcMs) === wall, `${exact ? tp.birth_time : "no time, so midday (the engine's convention)"} in ${zone} on ${tp.birth_date} is ${birthUtc.toISOString().slice(11, 16)} UTC`, `offset ${offsetMin >= 0 ? "+" : ""}${offsetMin / 60} h`);

const adapter = new E.SwissEphemerisAdapter();
const settings = E.PROFILES.western_tropical_v0;
const birth = { date: tp.birth_date, ianaTz: zone, timePrecision: tp.time_precision, ...(exact ? { localTime: tp.birth_time } : {}), ...(place && place.latitude !== null ? { location: { latitudeDeg: place.latitude, longitudeDeg: place.longitude } } : {}) };
const natalR = E.computeNatal(adapter, settings, birth);
if (!natalR.ok) throw new Error(`engine natal failed: ${JSON.stringify(natalR)}`);
const natal = natalR.value;
check(Math.abs(Number(natal.referenceInstant) - utcMs) < 1000, "engine uses the same birth instant", new Date(Number(natal.referenceInstant)).toISOString());

// ---------- natal positions ----------
log("");
log("## 2. Birth chart: engine (Swiss Ephemeris) against astronomy-engine");
const t0 = A.MakeTime(birthUtc);
const eclOfDate = (body, time) => {
  if (body === "Moon") return A.EclipticGeoMoon(time).lon;
  if (body === "Sun") return A.SunPosition(time).elon;
  const v = A.GeoVector(body, time, true);
  const rot = A.Rotation_EQJ_ECT(time);
  return A.SphereFromVector(A.RotateVector(rot, v)).lon;
};
const BODIES = { sun: "Sun", moon: "Moon", mercury: "Mercury", venus: "Venus", mars: "Mars", jupiter: "Jupiter", saturn: "Saturn", uranus: "Uranus", neptune: "Neptune", pluto: "Pluto" };
const indep = {};
log("| Point | Engine | astronomy-engine | Difference |");
log("|---|---|---|---|");
let maxDiff = 0;
for (const [id, name] of Object.entries(BODIES)) {
  const eng = natal.bodies.find((b) => b.body === id);
  const ind = norm(eclOfDate(name, t0));
  indep[id] = ind;
  const diff = sep(eng.longitudeDeg, ind);
  maxDiff = Math.max(maxDiff, diff);
  log(`| ${id} | ${fmt(eng.longitudeDeg)} | ${fmt(ind)} | ${(diff * 3600).toFixed(1)}" |`);
}
// Ascendant and midheaven from apparent sidereal time and true obliquity (standard formulas). Only with an exact time and place.
if (exact) {
const gast = A.SiderealTime(t0); // hours
const ramc = norm(gast * 15 + place.longitude) * Math.PI / 180;
const eps = A.e_tilt(t0).tobl * Math.PI / 180;
const phi = place.latitude * Math.PI / 180;
const asc = norm(Math.atan2(Math.cos(ramc), -(Math.sin(ramc) * Math.cos(eps) + Math.tan(phi) * Math.sin(eps))) * 180 / Math.PI);
const mc = norm(Math.atan2(Math.sin(ramc), Math.cos(ramc) * Math.cos(eps)) * 180 / Math.PI);
indep.ascendant = asc; indep.mc = mc;
const engAsc = natal.angles?.ascendantDeg ?? natal.angles?.ascendant;
const engMc = natal.angles?.mcDeg ?? natal.angles?.mc ?? natal.angles?.midheavenDeg;
for (const [id, eng, ind] of [["ascendant", engAsc, asc], ["mc", engMc, mc]]) {
  const diff = sep(eng, ind); maxDiff = Math.max(maxDiff, diff);
  log(`| ${id} | ${fmt(eng)} | ${fmt(ind)} | ${(diff * 3600).toFixed(1)}" |`);
}
} else log("No exact birth time and place, so no rising point or midheaven (none is shown in the app either).");
check(maxDiff < 0.02, "every birth position agrees within 0.02° (72 arc seconds)", `largest difference ${(maxDiff * 3600).toFixed(1)}"`);

// ---------- traits ----------
log("");
log("## 3. Traits shown at the reveal");
const signOf = (deg) => Math.floor(norm(deg) / 30);
const ELEMENT = ["fire", "earth", "air", "water"];
const MODALITY = ["cardinal", "fixed", "mutable"];
const I = await import(pathToFileURL(`${REPO}/packages/intelligence/dist/timing-layers.js`).href);
// The app's theme id is a fixed hash of the catalogue id (apps/api/src/domain/personal-layers.ts consumerThemeId); titles
// are reworded per person (KI-078), so the id is the reliable link back to the rule.
const consumerId = (id) => `nt_${createHash("sha256").update(`nature:${id}`).digest("hex").slice(0, 10)}`;
const byId = new Map(I.NATURE_THEMES.map((x) => [consumerId(x.id), x.id]));
log(`Shown: ${nature.themes.map((x) => `"${x.title}"`).join(", ")}.`);
const POINT_W = { sun: 1, moon: 0.9, mars: 0.7, mercury: 0.6, venus: 0.6, ascendant: 0.8 };
// Without an exact time the engine uses only points that move less than nonExactMaxDailyRangeDeg over the birth day
// (packages/astro-engine/src/natal.ts). The daily movement is measured here independently, over the same UTC day.
const unusable = new Set();
if (!exact) {
  const limit = settings.nonExactMaxDailyRangeDeg;
  const NAME = { sun: "Sun", moon: "Moon", mercury: "Mercury", venus: "Venus", mars: "Mars" };
  const startT = A.MakeTime(new Date(`${tp.birth_date}T00:00:00Z`));
  const endT = A.MakeTime(new Date(Date.parse(`${tp.birth_date}T00:00:00Z`) + 86400000));
  for (const [pt, name] of Object.entries(NAME)) {
    const range = sep(eclOfDate(name, startT), eclOfDate(name, endT));
    if (range > limit) unusable.add(pt);
    log(`- ${pt} moves ${range.toFixed(2)}° over the birth day: ${range > limit ? `left out (over ${limit}°)` : "used"}`);
  }
}
for (const theme of nature.themes) {
  const id = byId.get(theme.id);
  if (!id) { check(false, `"${theme.title}" has a rule in the catalogue`); continue; }
  const parts = id.split(".");
  if (parts.length === 2 && POINT_W[parts[0]] !== undefined) {
    const deg = indep[parts[0]];
    if (unusable.has(parts[0])) { check(false, `"${theme.title}" (${id}) rests on ${parts[0]}, which moves too far in the birth day to use without a time`); continue; }
    check(ELEMENT[signOf(deg) % 4] === parts[1], `"${theme.title}" (${id}) needs ${parts[0]} in a ${parts[1]} sign`, `${parts[0]} ${fmt(deg)}`);
  } else if (parts[0] === "link" && parts[1] === "ascendant") {
    const s = sep(indep.ascendant, indep[parts[2]]);
    check(s <= 8, `"${theme.title}" (${id}) needs ${parts[2]} within 8° of the ascendant`, `${s.toFixed(2)}°`);
  } else if (parts[0] === "link") {
    const angles = parts[1] === "sun" && parts[2] === "moon" ? [90, 180] : [0, 90, 180];
    const s = sep(indep[parts[1]], indep[parts[2]]);
    const off = Math.min(...angles.map((a) => Math.abs(s - a)));
    check(off <= 3, `"${theme.title}" (${id}) needs ${parts[1]} within 3° of ${angles.join("/")}° to ${parts[2]}`, `${s.toFixed(2)}° apart, ${off.toFixed(2)}° from exact`);
  } else if (parts[0] === "element" || parts[0] === "modality") {
    // Weighted share of the six points, independently: the named element or modality must be the largest share.
    const share = {};
    for (const [pt, w] of Object.entries(POINT_W).filter(([pt]) => indep[pt] !== undefined && !unusable.has(pt))) { const s = signOf(indep[pt]); const key = parts[0] === "element" ? ELEMENT[s % 4] : MODALITY[s % 3]; share[key] = (share[key] ?? 0) + w; }
    const top = Object.entries(share).sort((a, b) => b[1] - a[1])[0][0];
    check(top === parts[1], `"${theme.title}" (${id}) needs ${parts[1]} to be the strongest ${parts[0]}`, Object.entries(share).map(([k, v]) => `${k} ${v.toFixed(1)}`).join(", "));
  } else check(false, `"${theme.title}" (${id}) has a known rule shape`);
}
const factors = E.computeNatureFactors(natal).factors.slice(0, 6).map((f) => `${f.id} ${f.weight.toFixed(2)}`);
log(`Engine's strongest factors: ${factors.join(", ")}.`);

// ---------- current stretch ----------
log("");
log("## 4. Current stretch (Ahead and the reveal's Right now panel)");
const viewerToday = new Intl.DateTimeFormat("en-CA", { timeZone: me.timezone }).format(new Date());
const tl = E.computeSeasons(adapter, settings, natal, viewerToday, 12);
if (!tl.ok) throw new Error(`engine seasons failed: ${JSON.stringify(tl)}`);
const cur = tl.value.seasons.find((s) => s.startDate <= viewerToday && viewerToday <= s.endDate) ?? tl.value.seasons[0];
log(`Viewer's today: ${viewerToday}. App shows: ${outlook.current.label}, "${outlook.current.title}", ${outlook.current.start} to ${outlook.current.end}, cycle since ${outlook.current.since ?? "- (not shown)"}, strongest ${(outlook.current.strongest ?? []).join(", ") || "- (not shown)"}.`);
log(`Engine: ${cur.body} ${cur.aspect} birth ${cur.natalPoint}, ${cur.startDate} to ${cur.endDate}, cycle ${cur.entryDate} to ${cur.exitDate}, exact ${cur.exactDates.join(", ")}.`);
check(cur.startDate === outlook.current.start && cur.endDate === outlook.current.end, "the app's stretch dates are the engine's", `${cur.startDate} to ${cur.endDate}`);
if (outlook.current.since === undefined) {
  // The history is left out when the cycle began with the stretch (packages/intelligence/src/timing-layers.ts sinceOf).
  const lead = cur.entryDate === null ? 0 : (Date.parse(`${cur.startDate}T00:00:00Z`) - Date.parse(`${cur.entryDate}T00:00:00Z`)) / 86400000;
  check(cur.entryDate === null || cur.windowOpenAtStart || lead < I.SINCE_MIN_DAYS, "the app leaves out \"since\" and \"strongest\" only because the cycle began with the stretch", `${lead} days before it, under ${I.SINCE_MIN_DAYS}`);
} else {
  check(JSON.stringify(cur.exactDates) === JSON.stringify(outlook.current.strongest), "the app's strongest days are the engine's exact days");
  check(cur.entryDate === outlook.current.since, "the app's \"since\" is the engine's cycle start");
}

const aspectAngle = { conjunction: 0, trine: 120, square: 90, opposition: 180 }[cur.aspect];
const orb = E.SEASON_ORB_DEG[cur.body];
const transitName = { jupiter: "Jupiter", saturn: "Saturn", uranus: "Uranus", neptune: "Neptune", pluto: "Pluto" }[cur.body];
const natalPointDeg = indep[cur.natalPoint];
// The moving point's daily position. Planets come from astronomy-engine. Stretches use the MEAN lunar node
// (packages/astro-engine/src/seasons.ts), which astronomy-engine does not give; it is the standard polynomial for the
// longitude of the Moon's mean ascending node (Meeus, Astronomical Algorithms, 2nd ed., eq. 47.7), computed here.
const meanNode = (ms) => {
  const T = (ms / 86400000 + 2440587.5 - 2451545) / 36525;
  return norm(125.0445479 - 1934.1362891 * T + 0.0020754 * T * T + T ** 3 / 467441 - T ** 4 / 60616000);
};
let posAt = null;
let bodyName = transitName;
if (transitName) posAt = (iso) => eclOfDate(transitName, A.MakeTime(new Date(`${iso}T12:00:00Z`)));
else if (cur.body === "node") {
  bodyName = "mean node";
  const engineNode = (ms) => norm(adapter.positions(ms, ["mean_node"])[0].longitudeDeg);
  let worst = 0;
  for (let ms = Date.parse(`${cur.startDate}T12:00:00Z`) - 200 * 86400000; ms <= Date.parse(`${cur.endDate}T12:00:00Z`) + 200 * 86400000; ms += 86400000) worst = Math.max(worst, sep(engineNode(ms), meanNode(ms)));
  check(worst < 0.01, "the engine's mean node matches the standard formula every day around the stretch", `largest difference ${(worst * 3600).toFixed(1)}"`);
  posAt = (iso) => meanNode(Date.parse(`${iso}T12:00:00Z`));
}
if (posAt && natalPointDeg !== undefined) {
  const transitName = bodyName;
  log(`Independent recomputation: ${transitName} against birth ${cur.natalPoint} at ${fmt(natalPointDeg)}, ${cur.aspect} (${aspectAngle}°), orb ${orb}°.`);
  const offAt = (iso) => Math.abs(sep(posAt(iso), natalPointDeg) - aspectAngle);
  // Strongest days (the app's claim): each is the closest approach of its pass, inside the orb. A pass where the planet
  // turns back before the aspect completes has a near miss as its strongest day, not an exact one; both are reported.
  for (const ex of cur.exactDates) {
    let best = { iso: ex, off: offAt(ex) };
    for (let k = -4; k <= 4; k++) {
      const dd = new Date(`${ex}T00:00:00Z`); dd.setUTCDate(dd.getUTCDate() + k);
      const iso = dd.toISOString().slice(0, 10); const o = offAt(iso);
      if (o < best.off) best = { iso, off: o };
    }
    const kind = best.off < 0.05 ? "exact" : `a near miss: ${transitName} turns ${best.off.toFixed(2)}° from exact`;
    check(Math.abs((Date.parse(best.iso) - Date.parse(ex)) / 86400000) <= 1 && best.off <= orb, `strongest day ${ex}: ${transitName}'s closest approach in that pass, inside the ${orb}° orb`, `closest ${best.iso}, ${(best.off * 60).toFixed(1)}' from exact; ${kind}`);
  }
  const shift = (iso, k) => { const dd = new Date(`${iso}T00:00:00Z`); dd.setUTCDate(dd.getUTCDate() + k); return dd.toISOString().slice(0, 10); };
  // The stretch is the whole back-and-forth cycle (ruleset 0.3.0), so today must fall inside entry..exit, not inside the orb.
  check(cur.entryDate <= viewerToday && viewerToday <= cur.exitDate, `today is inside the ${transitName} cycle (${cur.entryDate} to ${cur.exitDate})`);
  const offToday = offAt(viewerToday);
  log(`  Note: today ${transitName} is ${offToday.toFixed(2)}° from exact, ${offToday <= orb ? "inside" : "outside"} its ${orb}° orb${offToday <= orb ? "" : ": it is between passes" + (cur.exactDates.some((d) => d > viewerToday) ? ", heading for the next one, closest on " + cur.exactDates.find((d) => d > viewerToday) : "")}.`);
  // Entry and exit: the orb edge is crossed within a day of the date the engine gives.
  check(offAt(shift(cur.entryDate, -1)) > orb && offAt(shift(cur.entryDate, 1)) <= orb, `the cycle opens on ${cur.entryDate}, within a day of the orb edge`, `${offAt(shift(cur.entryDate, -1)).toFixed(2)}° the day before, ${offAt(shift(cur.entryDate, 1)).toFixed(2)}° the day after`);
  check(offAt(shift(cur.exitDate, -1)) <= orb && offAt(shift(cur.exitDate, 1)) > orb, `the cycle closes on ${cur.exitDate}, within a day of the orb edge`, `${offAt(shift(cur.exitDate, -1)).toFixed(2)}° the day before, ${offAt(shift(cur.exitDate, 1)).toFixed(2)}° the day after`);
} else {
  log(`Independent recomputation skipped for ${cur.body} to ${cur.natalPoint}: no independent position for it here.`);
}

// ---------- today ----------
log("");
log("## 5. Today");
const card = today.insight?.today_card ?? {};
log(`App's Today (${today.local_date}): "${card.headline}", area ${card.area}. Try: ${JSON.stringify(card.try).slice(0, 160)}. Skip: ${JSON.stringify(card.skip).slice(0, 160)}.`);
const day = E.computeDayThemes(adapter, settings, natal, { date: viewerToday, ianaTz: me.timezone });
if (day.ok) {
  log(`Engine's day themes: ${JSON.stringify(day.value.context).slice(0, 400)}`);
  log(`Engine's trace (first 6): ${day.value.internalTrace.slice(0, 6).map((t) => JSON.stringify(t)).join("; ").slice(0, 700)}`);
  // Each exact contact in the trace, recomputed: the transiting body's longitude at that moment against the birth point.
  const ASPECTS = { conjunction: 0, sextile: 60, square: 90, trine: 120, opposition: 180 };
  for (const tr of day.value.internalTrace) {
    const mt = /transit (\w+) (\w+) natal (\w+): min orb ([\d.]+) deg at (\S+) \((\w+)\)/.exec(tr.factor);
    if (!mt) continue;
    const [, tb, asp, np, minOrb, when] = mt;
    const target = indep[np];
    const body = BODIES[tb];
    if (target === undefined || !body || ASPECTS[asp] === undefined) continue;
    const at = A.MakeTime(new Date(when));
    const off = Math.abs(sep(eclOfDate(body, at), target) - ASPECTS[asp]);
    check(Math.abs(off - Number(minOrb)) < 0.05, `today's contact "${tb} ${asp} birth ${np}" at ${when.slice(11, 16)} UTC`, `engine ${Number(minOrb).toFixed(2)}°, independent ${off.toFixed(2)}° from exact`);
  }
  const cardJson = JSON.stringify(card);
  const top = day.value.context.themes[0];
  log(`Engine's strongest theme today: ${top.id} (${top.guidance_kind}). Outlook's label for today: "${outlook.week.find((w) => w.date === viewerToday)?.flavour}".`);
} else log(`Engine day failed: ${JSON.stringify(day)}`);

log("");
log(`Result: ${pass} passed, ${fail} failed.`);
process.exitCode = fail > 0 ? 1 : 0;
