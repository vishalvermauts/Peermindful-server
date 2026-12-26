// The admin panel. No framework. Text only reaches the page through textContent, never as HTML.
const $ = (id) => document.getElementById(id);
const main = $("main");
const PAGE = 25;
const REFRESH_MS = 15000;

let getToken = null; // () => Promise<string>
let signOutNow = () => {};
let accountRef = "";
let timer = 0;
let turn = 0; // a slower answer for a page already left is dropped

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else if (k === "class") node.className = v;
    else if (v !== false && v !== null && v !== undefined) node.setAttribute(k, v === true ? "" : v);
  }
  node.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
  return node;
}

const number = (n) => new Intl.NumberFormat("en-GB").format(n);
const when = (s) => (s ? new Date(s).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" }) : "Never");
const day = (s) => new Date(`${s}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
const money = (micros) => (micros === null ? "Not reported" : `US$${(micros / 1e6).toFixed(4)}`);
const words = (s) => s.replace(/[._]/g, " ");
const duration = (s) => `${Math.floor(s / 86400)} d ${Math.floor((s % 86400) / 3600)} h ${Math.floor((s % 3600) / 60)} min`;

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function api(path) {
  const res = await fetch(`/v1/admin/${path}`, {
    headers: { authorization: `Bearer ${await getToken()}`, "x-client-platform": "web", "x-client-version": "1.0.0" },
    cache: "no-store",
  });
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new ApiError(res.status, body?.error?.message ?? `The server answered ${res.status}.`);
  return body;
}

/* ---------- pieces ---------- */
const card = (label, value) => el("div", { class: "card" }, el("span", {}, label), el("strong", {}, value));
const empty = (text) => el("p", { class: "panel note" }, text);

/** columns: [heading, (row) => content, numeric?] */
function table(columns, rows, emptyText) {
  if (rows.length === 0) return empty(emptyText);
  return el("div", { class: "scroll", tabindex: "0" },
    el("table", {},
      el("thead", {}, el("tr", {}, columns.map(([h, , num]) => el("th", { scope: "col", class: num ? "num" : "" }, h)))),
      el("tbody", {}, rows.map((r) => el("tr", {}, columns.map(([, cell, num]) => el("td", { class: num ? "num" : "" }, cell(r))))))));
}

function pager(total, offset, go) {
  if (total <= PAGE) return el("p", { class: "note" }, `${number(total)} in total`);
  return el("div", { class: "pager" },
    el("button", { type: "button", class: "quiet", disabled: offset === 0, onclick: () => go(Math.max(0, offset - PAGE)) }, "Previous"),
    el("button", { type: "button", class: "quiet", disabled: offset + PAGE >= total, onclick: () => go(offset + PAGE) }, "Next"),
    el("span", { class: "note" }, `${number(offset + 1)} to ${number(Math.min(total, offset + PAGE))} of ${number(total)}`));
}

const SVG = "http://www.w3.org/2000/svg";
function svg(tag, attrs, text) {
  const node = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  if (text !== undefined) node.textContent = text;
  return node;
}

/** One series of daily values: bars from zero, a value on hover, and the same figures as a table. */
function barChart(points, label, unit) {
  const W = 720, H = 210, bottom = 24, top = 10;
  const max = Math.max(...points.map((p) => p.value));
  if (max === 0) return empty(`Nothing to chart: no ${unit} in the last ${points.length} days.`);
  // Round steps (1, 2 or 5 times a power of ten), and room for the widest axis label.
  const rough = Math.max(1, max / 4);
  const base = 10 ** Math.floor(Math.log10(rough));
  const step = base * [1, 2, 5, 10].find((m) => m * base >= rough);
  const ceiling = step * Math.ceil(max / step);
  const left = 14 + number(ceiling).length * 7;
  const y = (v) => top + (H - top - bottom) * (1 - v / ceiling);
  const root = svg("svg", { viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": `${label}, last ${points.length} days` });
  for (let v = 0; v <= ceiling; v += step) {
    root.append(svg("line", { class: "grid", x1: left, x2: W, y1: y(v), y2: y(v) }), svg("text", { x: left - 6, y: y(v) + 4, "text-anchor": "end" }, number(v)));
  }
  const slot = (W - left) / points.length;
  const width = Math.max(2, Math.min(16, slot - 2));
  points.forEach((p, i) => {
    const x = left + i * slot + (slot - width) / 2;
    const h = y(0) - y(p.value);
    const r = Math.min(4, width / 2, h);
    if (p.value > 0) root.append(svg("path", { class: "bar", d: `M${x} ${y(0)}v${-(h - r)}q0 ${-r} ${r} ${-r}h${width - 2 * r}q${r} 0 ${r} ${r}v${h - r}z` }));
    const hit = svg("rect", { class: "hit", x: left + i * slot, y: top, width: slot, height: H - top - bottom });
    hit.addEventListener("pointermove", (e) => {
      const tip = $("tip");
      tip.textContent = `${day(p.date)}: ${number(p.value)} ${unit}`;
      tip.hidden = false;
      tip.style.left = `${Math.min(e.clientX + 12, innerWidth - 180)}px`;
      tip.style.top = `${e.clientY - 34}px`;
    });
    hit.addEventListener("pointerleave", () => { $("tip").hidden = true; });
    root.append(hit);
    if (i % 7 === (points.length - 1) % 7) root.append(svg("text", { x: x + width / 2, y: H - 6, "text-anchor": i === points.length - 1 ? "end" : "middle" }, day(p.date)));
  });
  return el("div", { class: "panel chart" }, root,
    el("details", {}, el("summary", {}, "Show as a table"),
      table([["Date (UTC)", (p) => p.date], [label, (p) => number(p.value), true]], [...points].reverse(), "")));
}

/* ---------- pages ---------- */
const memberState = { offset: 0, q: "" };
const state = { live: 0, inbox: 0, installations: 0 };

const pages = {
  async overview() {
    const d = await api("overview");
    return [
      el("h1", {}, "Overview"),
      el("div", { class: "cards" },
        card("Members", number(d.total_members)),
        card(`Live now (last ${d.live_window_minutes} min)`, number(d.live_members)),
        card("Active today (UTC)", number(d.active.today)),
        card("Active in 7 days", number(d.active.last_7_days)),
        card("Active in 30 days", number(d.active.last_30_days))),
      el("p", { class: "note" }, d.activity_recorded_since
        ? `Activity has been recorded since ${when(d.activity_recorded_since)}. Earlier use is not counted.`
        : "No member activity has been recorded yet."),
      el("h2", {}, "New members per day, last 30 days"),
      barChart(d.new_members_by_day.map((x) => ({ date: x.date, value: x.count })), "New members", "new members"),
    ];
  },
  async live() {
    const d = await api(`live?limit=${PAGE}&offset=${state.live}`);
    return [
      el("h1", {}, "Live now"),
      el("div", { class: "cards" }, card("Live members", number(d.total))),
      el("p", { class: "note" }, `Accounts with a request in the last ${d.window_minutes} minutes. Updated ${new Date(d.generated_at).toLocaleTimeString("en-GB")}; refreshes every ${REFRESH_MS / 1000} seconds.`),
      table([["Member", (r) => el("code", {}, r.id)], ["Platform", (r) => r.platforms.join(", ")], ["App version", (r) => r.app_versions.join(", ") || "Not sent"], ["Last seen", (r) => when(r.last_seen_at)]],
        d.items, "Nobody is using the app at the moment."),
      pager(d.total, d.offset, (o) => { state.live = o; show(); }),
    ];
  },
  async members() {
    const d = await api(`members?limit=${PAGE}&offset=${memberState.offset}&q=${encodeURIComponent(memberState.q)}`);
    const input = el("input", { type: "search", id: "q", value: memberState.q, maxlength: "12", pattern: "[0-9a-f]{1,12}", title: "Part of a member id: digits and letters a to f", placeholder: "Member id" });
    return [
      el("h1", {}, "Members"),
      el("form", { class: "row", onsubmit: (e) => { e.preventDefault(); memberState.q = input.value.trim().toLowerCase(); memberState.offset = 0; show(); } },
        el("label", { for: "q" }, "Search by member id"), input, el("button", { type: "submit" }, "Search")),
      table([["Member", (r) => el("code", {}, r.id)], ["Joined (UTC)", (r) => r.created_date], ["Last seen", (r) => when(r.last_seen_at)], ["Platforms", (r) => r.platforms.join(", ") || "None recorded"], ["Country", (r) => r.country ?? "Not set"], ["Birth details", (r) => (r.has_birth_details ? "Set" : "Not set")]],
        d.items, memberState.q ? "No member id matches that search." : "There are no members yet."),
      pager(d.total, d.offset, (o) => { memberState.offset = o; show(); }),
      el("p", { class: "note" }, "Member ids are the pseudonyms used in the server logs. Names, email addresses and anything a member wrote are not available here."),
    ];
  },
  async installations() {
    const d = await api(`installations?limit=${PAGE}&offset=${state.installations}`);
    return [
      el("h1", {}, "Installations"),
      d.platforms.length === 0 ? empty("No app has made a signed-in request yet.")
        : el("div", { class: "cards" }, d.platforms.map((p) => card(`${p.platform}: ${number(p.active_30_days)} active in 30 days, last seen ${when(p.last_seen_at)}`, number(p.accounts)))),
      el("h2", {}, "App versions"),
      table([["Platform", (r) => r.platform], ["App version", (r) => r.app_version ?? "Not sent"], ["Accounts", (r) => number(r.accounts), true], ["Last seen", (r) => when(r.last_seen_at)]], d.versions.items, "No versions reported yet."),
      pager(d.versions.total, d.versions.offset, (o) => { state.installations = o; show(); }),
      el("h2", {}, "Notification registrations"),
      table([["Platform", (r) => r.platform], ["App version", (r) => r.app_version], ["Registrations", (r) => number(r.registrations), true], ["Last updated", (r) => when(r.last_updated_at)]], d.notification_registrations, "No phone has registered for notifications."),
      el("p", { class: "note" }, `Counted as one account on one kind of app. Not recorded by the apps: ${d.not_recorded.join(", ")}.`),
    ];
  },
  async usage() {
    const d = await api("ai-usage?days=30");
    const tokens = d.by_day.reduce((n, x) => n + x.tokens, 0);
    const priced = d.by_day.filter((x) => x.cost_micros !== null);
    return [
      el("h1", {}, "AI usage and cost"),
      el("div", { class: "cards" },
        card("Model tokens, 30 days", number(tokens)),
        card("Estimated cost, 30 days", money(priced.length ? priced.reduce((n, x) => n + x.cost_micros, 0) : null))),
      el("h2", {}, "Model tokens per day"),
      barChart(d.by_day.map((x) => ({ date: x.date, value: x.tokens })), "Model tokens", "tokens"),
      el("h2", {}, "By day and feature"),
      table([["Date (UTC)", (r) => r.date], ["Feature", (r) => words(r.feature)], ["Records", (r) => number(r.events), true], ["Units", (r) => number(r.units), true], ["Estimated cost", (r) => money(r.cost_micros), true]], d.items, "No usage has been recorded in the last 30 days."),
      el("p", { class: "note" }, "Cost is the estimate reported with each call. Usage of deleted accounts is removed with them."),
    ];
  },
  async inbox() {
    const d = await api(`inbox?limit=${PAGE}&offset=${state.inbox}`);
    return [
      el("h1", {}, "Inbox and reports"),
      el("div", { class: "cards" },
        card("Contact messages", number(d.contact.total)),
        card("Content reports", number(d.reports.total)),
        card("Open web deletion requests", number(d.deletion_requests.open))),
      d.deletion_requests.open > 0 ? el("p", { class: "alert" }, `The oldest open deletion request was made ${when(d.deletion_requests.oldest_open_at)}.`) : null,
      el("p", { class: "note" }, "Message text, notes and addresses are not shown here. Read them with the inbox tool on the server (admin/inbox-cli)."),
      el("h2", {}, "Contact messages"),
      table([["Received", (r) => when(r.created_at)], ["Topic", (r) => words(r.topic)], ["Member", (r) => el("code", {}, r.member)], ["App version", (r) => r.app_version], ["Reply address", (r) => (r.has_reply_address ? "Given" : "None")]], d.contact.recent, "No messages."),
      el("h2", {}, "Content reports"),
      table([["Received", (r) => when(r.created_at)], ["Reported", (r) => words(r.content_type)], ["Reason", (r) => words(r.reason)], ["Member", (r) => el("code", {}, r.member)], ["Note", (r) => (r.has_note ? "Yes" : "No")], ["Hidden", (r) => (r.hidden ? "Yes" : "No")]], d.reports.recent, "No reports."),
      Math.max(d.contact.total, d.reports.total) > PAGE ? pager(Math.max(d.contact.total, d.reports.total), d.offset, (o) => { state.inbox = o; show(); }) : null,
    ];
  },
  async health() {
    const d = await api("health");
    const rows = [
      ["Version", d.version], ["API version", d.api_version], ["Node", d.node_version], ["Environment", d.environment], ["Running for", duration(d.uptime_seconds)],
      ["Memory in use", `${number(Math.round(d.memory_rss_bytes / 1048576))} MB`],
      ["Database", d.database.ok ? `Reachable (${d.database.latency_ms} ms)` : "Not reachable"],
      ["Latest migration", d.database.latest_migration ?? "Unknown"],
      ["AI provider", words(d.ai.provider)], ["AI jobs running", `${d.ai.in_flight} of ${d.ai.max_in_flight}`], ["AI jobs waiting", number(d.ai.waiting)],
      ["Requests refused for rate limits since start", number(d.since_start.rate_limited)], ["Server errors since start", number(d.since_start.server_errors)],
      ["Background jobs switched on", Object.entries(d.jobs).filter(([, on]) => on).map(([k]) => words(k)).join(", ") || "None"],
    ];
    return [el("h1", {}, "System health"), d.database.ok ? null : el("p", { class: "alert" }, "The database is not reachable."),
      table([["Item", (r) => r[0]], ["Value", (r) => r[1]]], rows, "")];
  },
};

function problem(err) {
  if (err.status === 403) {
    return [el("h1", {}, "No access"),
      el("div", { class: "alert" },
        el("p", {}, "You are signed in, but this account is not an admin."),
        el("p", {}, "Account reference for granting the role: ", el("code", {}, accountRef)),
        el("p", {}, "The role is granted on the server with admin/role-cli. It cannot be granted from this page."))];
  }
  if (err.status === 401) {
    return [el("h1", {}, "Signed out"), el("p", { class: "alert" }, "Your sign-in is no longer valid."),
      el("button", { type: "button", onclick: () => signOutNow() }, "Sign in again")];
  }
  return [el("h1", {}, "Could not load this page"), el("p", { class: "alert" }, err.status ? err.message : "The server cannot be reached."),
    el("button", { type: "button", onclick: () => show() }, "Try again")];
}

const current = () => (pages[location.hash.slice(1)] ? location.hash.slice(1) : "overview");

async function show({ quiet = false } = {}) {
  if (!getToken) return;
  clearTimeout(timer);
  const mine = ++turn;
  const name = current();
  for (const a of $("nav").querySelectorAll("a")) a.toggleAttribute("aria-current", false);
  $("nav").querySelector(`a[href="#${name}"]`).setAttribute("aria-current", "page");
  $("tip").hidden = true;
  if (!quiet) main.replaceChildren(el("p", {}, "Loading\u2026"));
  let content;
  let ok = true;
  try {
    content = await pages[name]();
  } catch (err) {
    content = problem(err);
    ok = err.status !== 401 && err.status !== 403;
  }
  if (mine !== turn || !getToken) return;
  main.replaceChildren(...content.filter(Boolean));
  if (name === "live" && ok) timer = setTimeout(() => show({ quiet: true }), REFRESH_MS);
}

/* ---------- sign-in ---------- */
function signedIn(label) {
  $("who").textContent = label;
  $("signout").hidden = false;
  $("nav").hidden = false;
  show();
}

function signedOut(...extra) {
  getToken = null;
  turn++;
  clearTimeout(timer);
  $("who").textContent = "";
  $("signout").hidden = true;
  $("nav").hidden = true;
  main.replaceChildren(el("div", { class: "signin" },
    el("img", { src: "/admin/icon.png", width: "112", height: "112", alt: "" }),
    el("h1", {}, "Admin sign-in"),
    el("p", {}, "For PeerMindful operators. An account needs the admin role to see anything."),
    ...extra));
}

async function start() {
  const res = await fetch("/admin/config.json", { cache: "no-store" });
  if (!res.ok) throw new Error(`config ${res.status}`);
  const config = await res.json();
  $("signout").addEventListener("click", () => signOutNow());
  addEventListener("hashchange", () => show());

  if (config.mode === "dev") {
    // Offered only when the server runs development sign-in, which it refuses to do in production.
    const enter = (name) => {
      accountRef = `dev|${name}`;
      getToken = async () => `dev:${name}`;
      sessionStorage.setItem("pm-admin-dev", name);
      signedIn(accountRef);
    };
    const form = () => {
      const input = el("input", { id: "dev", required: true, maxlength: "64", pattern: "[A-Za-z0-9_\\-]{1,64}" });
      return el("form", { class: "row", onsubmit: (e) => { e.preventDefault(); enter(input.value); } },
        el("label", { for: "dev" }, "Development name"), input, el("button", { type: "submit" }, "Sign in"));
    };
    signOutNow = () => { sessionStorage.removeItem("pm-admin-dev"); signedOut(form()); };
    const kept = sessionStorage.getItem("pm-admin-dev");
    if (kept) enter(kept);
    else signedOut(form());
    return;
  }

  if (config.mode !== "firebase") {
    signedOut(el("p", { class: "alert" }, "Sign-in is not set up on this server. Set AUTH_MODE=firebase, AUTH_FIREBASE_PROJECT_ID and FIREBASE_WEB_API_KEY, then restart it."));
    return;
  }

  const { initializeApp } = await import("./vendor/firebase-app.js");
  const fb = await import("./vendor/firebase-auth.js");
  const auth = fb.initializeAuth(initializeApp(config.firebase), { persistence: fb.browserSessionPersistence, popupRedirectResolver: fb.browserPopupRedirectResolver });
  const button = () => {
    const error = el("p", { class: "alert", role: "alert", hidden: true });
    const go = el("button", { type: "button", onclick: async () => {
      error.hidden = true;
      try {
        await fb.signInWithPopup(auth, new fb.GoogleAuthProvider());
      } catch (e) {
        error.textContent = `Sign-in did not finish (${e.code ?? "unknown error"}).`;
        error.hidden = false;
      }
    } }, "Sign in with Google");
    return [go, error];
  };
  signOutNow = () => fb.signOut(auth);
  fb.onAuthStateChanged(auth, (user) => {
    if (!user) {
      signedOut(...button());
      return;
    }
    accountRef = user.uid;
    getToken = () => user.getIdToken();
    signedIn(user.email ?? user.uid);
  });
}

start().catch(() => {
  signedOut(el("p", { class: "alert", role: "alert" }, "The admin page could not start. Check the connection and reload."));
});
