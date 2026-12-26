import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import {
  BACKUP_PURGE_STATEMENT, DELETION_REQUEST_DAYS, LEGAL_DOC_IDS, LEGAL_DOCS, LEGAL_DRAFT_NOTICE, LEGAL_LAST_UPDATED, LEGAL_VERSION, type LegalDoc,
} from "@peermindful/contracts";
import type { Database } from "../db/database.js";
import { recordWebDeletionRequest } from "../domain/contact.js";
import { InMemoryRateLimiter } from "./rate-limit.js";

/**
 * The public, unauthenticated web pages (A66): the legal documents and the account deletion page Google Play asks for.
 * Plain HTML with no script and no external resource. Nothing submitted is ever echoed back or logged.
 */
export const PUBLIC_PATHS: ReadonlySet<string> = new Set([...LEGAL_DOC_IDS.map((id) => `/legal/${id}`), "/account/delete"]);
const FORM_PER_MINUTE = 5;
/** One address may not use up the day's room for everyone (the table takes WEB_DELETION_PER_DAY requests a day). */
export const FORM_PER_DAY = 50;

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const STYLE = "body{font:1.05rem/1.6 Georgia,serif;max-width:40rem;margin:0 auto;padding:1.25rem;color:#1c1c1c;background:#fff}" +
  "h1,h2{line-height:1.25}a{color:#0b4f8a}.draft{border:2px solid #8a5a00;padding:.75rem}label{display:block;margin:.75rem 0 .25rem}" +
  "input,button{font:inherit;padding:.6rem;min-height:3rem;box-sizing:border-box}input{width:100%;border:1px solid #555}" +
  "button{margin-top:1rem;background:#1c1c1c;color:#fff;border:0}" +
  "@media(prefers-color-scheme:dark){body{background:#111;color:#eee}a{color:#9cc9f5}button{background:#eee;color:#111}}";

function page(reply: FastifyReply, status: number, title: string, body: string) {
  const nav = [...LEGAL_DOC_IDS.map((id) => `<a href="/legal/${id}">${esc(LEGAL_DOCS[id].title)}</a>`), `<a href="/account/delete">Delete your account</a>`].join(" | ");
  return reply
    .code(status)
    .header("content-type", "text/html; charset=utf-8")
    .header("content-security-policy", "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'")
    .header("x-content-type-options", "nosniff")
    .header("referrer-policy", "no-referrer")
    .send(`<!doctype html><html lang="en-GB"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">` +
      `<title>${esc(title)} - PeerMindful</title><style>${STYLE}</style></head><body><main><p>PeerMindful</p><h1>${esc(title)}</h1>${body}</main>` +
      `<hr><nav aria-label="Legal and help">${nav}</nav></body></html>`);
}

function documentBody(doc: LegalDoc): string {
  const contents = doc.sections.map((s) => `<li><a href="#${s.id}">${esc(s.heading)}</a></li>`).join("");
  const sections = doc.sections.map((s) =>
    `<section id="${s.id}"><h2>${esc(s.heading)}</h2>${(s.paragraphs ?? []).map((p) => `<p>${esc(p)}</p>`).join("")}` +
    `${s.bullets ? `<ul>${s.bullets.map((b) => `<li>${esc(b)}</li>`).join("")}</ul>` : ""}</section>`).join("");
  return `<p>Version ${esc(LEGAL_VERSION)}. Last updated ${esc(LEGAL_LAST_UPDATED)}.</p><p class="draft">${esc(LEGAL_DRAFT_NOTICE)}</p>` +
    `<p>${esc(doc.summary)}</p><nav aria-label="On this page"><ul>${contents}</ul></nav>${sections}`;
}

const DELETE_INFO =
  `<h2 id="request">Ask us to delete your account</h2>` +
  `<p>Type the email address you sign in with. A person reads each request and acts on it within ${DELETION_REQUEST_DAYS} days. ` +
  `They may write to that address to check that it is yours. Sending this form does not delete anything by itself and no email is sent automatically.</p>` +
  `<form method="post" action="/account/delete"><label for="email">Account email address</label>` +
  `<input id="email" name="email" type="email" required maxlength="254" autocomplete="email">` +
  `<button type="submit">Request account deletion</button></form>` +
  `<h2>Delete it yourself in the app</h2><p>Open PeerMindful, then You, then Your data, then Delete my account, and type DELETE. This takes effect straight away. You can export your data first from the same place.</p>` +
  `<h2>What is deleted and what is kept</h2><p>Your profile, birth details, people you added, check-ins, conversations, memories, echoes, goals, readings, answers, reports you sent with Report this (with their notes) and messages to us are deleted, and so is your sign-in record. ` +
  `A short record that the deletion happened and the request you send here are kept. ${BACKUP_PURGE_STATEMENT} See the <a href="/legal/privacy#retention">Privacy policy</a>.</p>`;

const Email = z.string().trim().email().max(254);

export function registerPublicPages(app: FastifyInstance, db: Database): void {
  for (const id of LEGAL_DOC_IDS) {
    app.get(`/legal/${id}`, async (_req, reply) => page(reply, 200, LEGAL_DOCS[id].title, documentBody(LEGAL_DOCS[id])));
  }
  app.get("/account/delete", async (_req, reply) => page(reply, 200, "Delete your PeerMindful account", DELETE_INFO));

  const limiter = new InMemoryRateLimiter(FORM_PER_MINUTE, () => Date.now());
  // Per process, like the limiter above: a restart starts the day again.
  let day = "";
  const today = new Map<string, number>();
  const overDay = (ip: string): boolean => {
    const now = new Date().toISOString().slice(0, 10);
    if (now !== day) {
      day = now;
      today.clear();
    }
    const n = (today.get(ip) ?? 0) + 1;
    today.set(ip, n);
    return n > FORM_PER_DAY;
  };
  // In its own scope so the form content type is accepted on this route only.
  void app.register(async (scope) => {
    scope.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string", bodyLimit: 4096 }, (_req, body, done) => done(null, new URLSearchParams(body as string)));
    scope.post("/account/delete", async (req, reply) => {
      const retry = (status: number, message: string) => page(reply, status, "Your request was not recorded", `<p role="alert">${message}</p><p><a href="/account/delete">Go back to the form</a></p>`);
      if (!(await limiter.consume(req.ip, "deletion_form")).allowed) return retry(429, "Too many requests. Please wait a minute and try again.");
      if (overDay(req.ip)) return retry(429, "Too many requests from your connection today. Please try again tomorrow.");
      const email = Email.safeParse(req.body instanceof URLSearchParams ? req.body.get("email") : undefined);
      if (!email.success) return retry(400, "Please enter a valid email address.");
      if ((await recordWebDeletionRequest(db, email.data)) === "full") return retry(503, "We cannot take more requests today. Please try again tomorrow.");
      return page(reply, 200, "Your request was recorded",
        `<p role="status">A person will handle it within ${DELETION_REQUEST_DAYS} days. They may write to the address you typed to check that it is yours. Nothing has been deleted yet and no email has been sent.</p>`);
    });
  });
}
