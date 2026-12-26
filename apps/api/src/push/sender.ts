import type { PushTokenType } from "@peermindful/contracts";

/** One push to one device. `token`, `title` and `body` are private: never log them. */
export interface PushMessage {
  token: string;
  type: PushTokenType;
  title: string;
  body: string;
  /** What a tap opens. */
  /** `url` may name an app screen (peermindful://…) or an https page; the app checks it before opening anything. */
  data: { open: "today" | "fit" | "review"; url?: string };
  /** "public" only when the member asked for the line on the lock screen; otherwise the notification is private. */
  lockScreen?: "public";
}

export type PushResult =
  | { status: "ok"; ticketId?: string }
  /** The provider says the token no longer reaches a device: remove it. */
  | { status: "invalid_token" }
  /** Momentary (rate limit, provider outage): safe to try again. */
  | { status: "retry"; retryAfterMs?: number }
  /** Not sent and not to be retried. `code` is a provider code, never message or token text. */
  | { status: "failed"; code: string };

export interface PushSender {
  /** True when a push to this kind of token really leaves the server. */
  delivers(type: PushTokenType): boolean;
  /** One result per message, in order. Never throws for a provider error. */
  send(messages: PushMessage[]): Promise<PushResult[]>;
  /** Later delivery reports for earlier `ok` results; ids without a report yet are left out. */
  receipts?(ticketIds: string[]): Promise<Map<string, PushResult>>;
}
