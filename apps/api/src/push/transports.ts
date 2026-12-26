import { createSign } from "node:crypto";
import { readFileSync } from "node:fs";
import { z } from "zod";
import type { Config } from "../config.js";
import type { PushMessage, PushResult, PushSender } from "./sender.js";

/*
 * Transports: docs/research/PUSH_NOTIFICATIONS_2026-12.md (Expo push API, FCM HTTP v1).
 * Nothing here logs a token, a message or a credential.
 */

export interface TransportLog { info(obj: object, msg: string): void }

const EXPO_SEND = "https://exp.host/--/api/v2/push/send";
const EXPO_RECEIPTS = "https://exp.host/--/api/v2/push/getReceipts";
const EXPO_BATCH = 100;
const EXPO_RECEIPT_BATCH = 1000;
const TIMEOUT_MS = 15_000;
/** A morning line that cannot be delivered within this is dropped rather than arriving late at night. */
const TTL_SECONDS = 4 * 3600;
const CHANNEL = "reminders";
/** The app creates this channel, public on the lock screen, when the member switches the line on. */
const LINE_CHANNEL = "reminders_line";
const channelFor = (m: PushMessage): string => (m.lockScreen === "public" ? LINE_CHANNEL : CHANNEL);

/** Default for tests and local development: says how many would be sent and sends nothing. */
export class LogPushSender implements PushSender {
  constructor(private readonly log: TransportLog) {}
  delivers(): boolean {
    return false;
  }
  async send(messages: PushMessage[]): Promise<PushResult[]> {
    this.log.info({ count: messages.length }, "push dev transport: nothing sent");
    return messages.map(() => ({ status: "ok" }) as const);
  }
}

const retryAfter = (res: Response): { retryAfterMs?: number } => {
  const s = Number(res.headers.get("retry-after"));
  return Number.isFinite(s) && s > 0 ? { retryAfterMs: s * 1000 } : {};
};
const httpFailure = (res: Response): PushResult => (res.status === 429 || res.status >= 500 ? { status: "retry", ...retryAfter(res) } : { status: "failed", code: `http_${res.status}` });
/** A timeout may mean the provider already has the message, so it is not retried (no duplicates). */
const networkFailure = (e: unknown): PushResult => ((e as Error).name === "TimeoutError" ? { status: "failed", code: "timeout" } : { status: "retry" });

interface ExpoTicket { status: "ok" | "error"; id?: string; details?: { error?: string } }
function expoResult(t: ExpoTicket | undefined): PushResult {
  if (t?.status === "ok") return { status: "ok", ...(t.id ? { ticketId: t.id } : {}) };
  const code = t?.details?.error ?? "unknown";
  if (code === "DeviceNotRegistered") return { status: "invalid_token" };
  if (code === "MessageRateExceeded") return { status: "retry" };
  return { status: "failed", code };
}

export class ExpoPushSender {
  constructor(private readonly accessToken: string | undefined, private readonly http: typeof fetch = fetch) {}

  private post(url: string, body: unknown): Promise<Response> {
    return this.http(url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json", ...(this.accessToken ? { authorization: `Bearer ${this.accessToken}` } : {}) },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  }

  async send(messages: PushMessage[]): Promise<PushResult[]> {
    const out: PushResult[] = [];
    for (let i = 0; i < messages.length; i += EXPO_BATCH) {
      const batch = messages.slice(i, i + EXPO_BATCH);
      try {
        const res = await this.post(EXPO_SEND, batch.map((m) => ({ to: m.token, title: m.title, body: m.body, data: m.data, channelId: channelFor(m), ttl: TTL_SECONDS })));
        if (!res.ok) {
          out.push(...batch.map(() => httpFailure(res)));
          continue;
        }
        const tickets = ((await res.json()) as { data?: ExpoTicket[] }).data ?? [];
        out.push(...batch.map((_, n) => expoResult(tickets[n])));
      } catch (e) {
        out.push(...batch.map(() => networkFailure(e)));
      }
    }
    return out;
  }

  async receipts(ids: string[]): Promise<Map<string, PushResult>> {
    const out = new Map<string, PushResult>();
    for (let i = 0; i < ids.length; i += EXPO_RECEIPT_BATCH) {
      const res = await this.post(EXPO_RECEIPTS, { ids: ids.slice(i, i + EXPO_RECEIPT_BATCH) });
      if (!res.ok) continue;
      for (const [id, r] of Object.entries(((await res.json()) as { data?: Record<string, ExpoTicket> }).data ?? {})) out.set(id, expoResult(r));
    }
    return out;
  }
}

const ServiceAccount = z.object({ project_id: z.string().regex(/^[a-z0-9-]{4,64}$/), client_email: z.string().min(3), private_key: z.string().min(100) });
export type ServiceAccount = z.infer<typeof ServiceAccount>;

/** Read once at start-up. The error never echoes file contents. */
export function readServiceAccount(path: string): ServiceAccount {
  try {
    return ServiceAccount.parse(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    throw new Error("PUSH_FCM_SERVICE_ACCOUNT_FILE could not be read as a service account key");
  }
}

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const SCOPE = "https://www.googleapis.com/auth/firebase.messaging";
const b64 = (v: object): string => Buffer.from(JSON.stringify(v)).toString("base64url");
const FCM_CONCURRENCY = 5;

export class FcmPushSender {
  private cached: { token: string; until: number } | undefined;
  constructor(private readonly account: ServiceAccount, private readonly http: typeof fetch = fetch) {}

  private async accessToken(): Promise<string> {
    if (this.cached && Date.now() < this.cached.until) return this.cached.token;
    const iat = Math.floor(Date.now() / 1000);
    const unsigned = `${b64({ alg: "RS256", typ: "JWT" })}.${b64({ iss: this.account.client_email, scope: SCOPE, aud: TOKEN_URL, iat, exp: iat + 3600 })}`;
    const signature = createSign("RSA-SHA256").update(unsigned).sign(this.account.private_key, "base64url");
    const res = await this.http(TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${unsigned}.${signature}` }).toString(),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`token endpoint answered ${res.status}`);
    const body = (await res.json()) as { access_token?: string; expires_in?: number };
    if (!body.access_token) throw new Error("token endpoint sent no token");
    this.cached = { token: body.access_token, until: Date.now() + ((body.expires_in ?? 3600) - 60) * 1000 };
    return body.access_token;
  }

  private async one(m: PushMessage, bearer: string): Promise<PushResult> {
    try {
      const res = await this.http(`https://fcm.googleapis.com/v1/projects/${this.account.project_id}/messages:send`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${bearer}` },
        body: JSON.stringify({
          message: {
            token: m.token, notification: { title: m.title, body: m.body }, data: m.data,
            android: { ttl: `${TTL_SECONDS}s`, notification: { channel_id: channelFor(m), visibility: m.lockScreen === "public" ? "PUBLIC" : "PRIVATE" } },
          },
        }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (res.ok) return { status: "ok" };
      if (res.status === 401) {
        this.cached = undefined;
        return { status: "retry" };
      }
      const error = ((await res.json().catch(() => ({}))) as { error?: { status?: string; details?: { errorCode?: string }[] } }).error;
      if (error?.details?.some((d) => d.errorCode === "UNREGISTERED")) return { status: "invalid_token" };
      return httpFailure(res);
    } catch (e) {
      return networkFailure(e);
    }
  }

  async send(messages: PushMessage[]): Promise<PushResult[]> {
    let bearer: string;
    try {
      bearer = await this.accessToken();
    } catch {
      return messages.map(() => ({ status: "retry" }) as const);
    }
    const out: PushResult[] = new Array(messages.length);
    let next = 0;
    const lane = async () => {
      while (next < messages.length) {
        const i = next++;
        out[i] = await this.one(messages[i]!, bearer);
      }
    };
    await Promise.all(Array.from({ length: FCM_CONCURRENCY }, lane));
    return out;
  }
}

/** Sends each token by its own provider. FCM tokens need a service account; without one they are not sent. */
export class LivePushSender implements PushSender {
  constructor(private readonly expo: ExpoPushSender, private readonly fcm: FcmPushSender | undefined) {}

  delivers(type: "expo" | "fcm"): boolean {
    return type === "expo" || this.fcm !== undefined;
  }

  async send(messages: PushMessage[]): Promise<PushResult[]> {
    const out: PushResult[] = messages.map(() => ({ status: "failed", code: "not_configured" }));
    for (const type of ["expo", "fcm"] as const) {
      const transport = type === "expo" ? this.expo : this.fcm;
      const picked = messages.map((m, i) => ({ m, i })).filter(({ m }) => m.type === type);
      if (!transport || picked.length === 0) continue;
      const results = await transport.send(picked.map(({ m }) => m));
      picked.forEach(({ i }, n) => (out[i] = results[n]!));
    }
    return out;
  }

  receipts(ids: string[]): Promise<Map<string, PushResult>> {
    return this.expo.receipts(ids);
  }
}

export function createPushSender(config: Config["push"], log: TransportLog): PushSender {
  if (!config.enabled || config.transport === "log") return new LogPushSender(log);
  return new LivePushSender(new ExpoPushSender(config.expoAccessToken), config.fcmServiceAccountFile ? new FcmPushSender(readServiceAccount(config.fcmServiceAccountFile)) : undefined);
}
