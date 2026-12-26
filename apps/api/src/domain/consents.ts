import { ConsentType, PERSONAL_TIMING_DISCLOSURE_VERSION, type ConsentGrantRequest, type ConsentRecord } from "@peermindful/contracts";
import { AppError } from "../errors.js";
import type { UserTx } from "../db/database.js";
import { audit, iso } from "./common.js";
import { erasePatterns } from "./patterns.js";
import { eraseTimingData } from "./timing.js";

interface Row {
  consent_type: ConsentRecord["type"];
  version: string;
  locale: string;
  source: ConsentRecord["source"];
  granted: boolean;
  occurred_at: Date;
}
const LATEST = `SELECT DISTINCT ON (consent_type) consent_type, version, locale, source, granted, occurred_at
                FROM consents WHERE user_id = $1 ORDER BY consent_type, occurred_at DESC, id DESC`;

function toRecord(r: Row, grantedAt: Date | null): ConsentRecord {
  return {
    type: r.consent_type, granted: r.granted, version: r.version, locale: r.locale, source: r.source,
    granted_at: grantedAt ? iso(grantedAt) : null,
    revoked_at: r.granted ? null : iso(r.occurred_at),
  };
}

export async function listConsents(tx: UserTx): Promise<{ items: ConsentRecord[] }> {
  const latest = await tx.query<Row>(LATEST, [tx.userId]);
  const lastGrant = await tx.query<{ consent_type: string; at: Date }>(
    "SELECT consent_type, max(occurred_at) AS at FROM consents WHERE user_id=$1 AND granted GROUP BY consent_type",
    [tx.userId],
  );
  const grants = new Map(lastGrant.map((g) => [g.consent_type, g.at]));
  const byType = new Map(latest.map((r) => [r.consent_type, r]));
  const items = ConsentType.options.map((type): ConsentRecord => {
    const r = byType.get(type);
    if (!r) return { type, granted: false, version: "none", locale: "", source: "settings", granted_at: null, revoked_at: null };
    return toRecord(r, grants.get(type) ?? null);
  });
  return { items };
}

export async function hasConsent(tx: UserTx, type: ConsentRecord["type"]): Promise<boolean> {
  const r = await tx.query<{ granted: boolean }>(
    "SELECT granted FROM consents WHERE user_id=$1 AND consent_type=$2 ORDER BY occurred_at DESC, id DESC LIMIT 1",
    [tx.userId, type],
  );
  return r[0]?.granted === true;
}

async function record(tx: UserTx, type: ConsentRecord["type"]): Promise<ConsentRecord> {
  const all = await listConsents(tx);
  return all.items.find((i) => i.type === type)!;
}

/** Granting an already-granted type at the same version is a no-op (no duplicate history rows). */
export async function grantConsent(tx: UserTx, req: ConsentGrantRequest): Promise<ConsentRecord> {
  // One canonical disclosure copy: new personal_timing grants must carry it (legacy draft versions are honoured only for existing grants).
  if (req.type === "personal_timing" && req.version !== PERSONAL_TIMING_DISCLOSURE_VERSION) {
    throw new AppError("validation_failed", `personal_timing consent must use disclosure version ${PERSONAL_TIMING_DISCLOSURE_VERSION}`, {
      issues: [{ path: "version", code: "unsupported_disclosure_version" }],
    });
  }
  const current = await record(tx, req.type);
  if (!(current.granted && current.version === req.version)) {
    await tx.query("INSERT INTO consents (user_id, consent_type, version, locale, source, granted) VALUES ($1,$2,$3,$4,$5,true)", [tx.userId, req.type, req.version, req.locale, req.source]);
    if (req.type === "personal_timing") {
      await tx.query("UPDATE timing_consents SET revoked_at = now() WHERE user_id=$1 AND revoked_at IS NULL", [tx.userId]);
      await tx.query("INSERT INTO timing_consents (user_id, text_version, locale) VALUES ($1,$2,$3)", [tx.userId, req.version, req.locale]);
    }
    await audit(tx, tx.userId, "consent.granted", req.type);
  }
  return record(tx, req.type);
}

/** Revoking `personal_timing` erases birth inputs and everything derived from them; revoking `pattern_inference` erases every pattern, in the same transaction. */
export async function revokeConsent(tx: UserTx, type: ConsentRecord["type"]): Promise<ConsentRecord> {
  const current = await record(tx, type);
  if (current.granted) {
    await tx.query("INSERT INTO consents (user_id, consent_type, version, locale, source, granted) VALUES ($1,$2,$3,$4,'settings',false)", [tx.userId, type, current.version, current.locale]);
    if (type === "personal_timing") {
      await eraseTimingData(tx);
      await tx.query("UPDATE timing_consents SET revoked_at = now() WHERE user_id=$1 AND revoked_at IS NULL", [tx.userId]);
    }
    if (type === "pattern_inference") await erasePatterns(tx);
    await audit(tx, tx.userId, "consent.revoked", type);
  }
  return record(tx, type);
}
