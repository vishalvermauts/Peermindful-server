import { createHmac } from "node:crypto";
import pino, { type DestinationStream, type Logger, type LoggerOptions } from "pino";

/**
 * Paths whose values are censored wherever they appear (one and two levels deep). The app never logs request or
 * response bodies; this list is the second line of defence against an accidental `log.info({ body })`.
 */
const SENSITIVE_KEYS = [
  "authorization", "cookie", "set-cookie", "token", "access_token", "refresh_token", "password", "secret",
  "email", "display_name", "content", "title", "reason", "note", "notes", "summary", "label",
  "birth_date", "birth_time", "birth_place", "birthplace", "latitude", "longitude", "inputs", "body", "query",
  "message", "push_token_ref", "ct", "wdek",
];

export function redactPaths(): string[] {
  const out: string[] = [];
  for (const k of SENSITIVE_KEYS) {
    const key = k.includes("-") ? `["${k}"]` : `.${k}`;
    out.push(k.includes("-") ? `["${k}"]` : k, `*${key}`, `*.*${key}`);
  }
  return out;
}

export function createLogger(level: string, stream?: DestinationStream): Logger {
  const opts: LoggerOptions = {
    level,
    base: { service: "peermindful-api" },
    redact: { paths: redactPaths(), censor: "[REDACTED]" },
    timestamp: pino.stdTimeFunctions.isoTime,
  };
  return stream ? pino(opts, stream) : pino(opts);
}

/** Stable, non-reversible per-user label for correlating log lines without identifying anyone. */
export function pseudonym(userId: string, salt: string): string {
  return createHmac("sha256", salt).update(userId).digest("hex").slice(0, 12);
}
