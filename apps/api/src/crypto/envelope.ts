import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { AppError } from "../errors.js";

/**
 * Envelope encryption: every sealed value gets a fresh 256-bit data key (DEK) used with AES-256-GCM; the DEK is
 * wrapped by a key-encryption key (KEK) held by a KeyProvider. The user id and purpose are bound as AAD, so a
 * ciphertext copied to another user or column fails authentication.
 *
 * Production KMS (AWS KMS / GCP KMS / Vault transit) is OPEN: implement KeyProvider against it. No home-grown
 * primitives: only node:crypto AES-GCM.
 */
export interface KeyProvider {
  /** Identifier recorded with each sealed value so keys can be rotated. */
  keyId(): string;
  wrap(dek: Buffer, aad: Buffer): Promise<Buffer>;
  unwrap(wrapped: Buffer, aad: Buffer, keyId: string): Promise<Buffer>;
}

export interface Sealed {
  v: 1;
  kid: string;
  /** Wrapped data key, nonce, auth tag and ciphertext, all base64. */
  wdek: string;
  iv: string;
  tag: string;
  ct: string;
}

const aadFor = (userId: string, purpose: string) => Buffer.from(`pm:v1:${userId}:${purpose}`, "utf8");

function gcmSeal(key: Buffer, plaintext: Buffer, aad: Buffer) {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  c.setAAD(aad);
  const ct = Buffer.concat([c.update(plaintext), c.final()]);
  return { iv, ct, tag: c.getAuthTag() };
}
function gcmOpen(key: Buffer, iv: Buffer, ct: Buffer, tag: Buffer, aad: Buffer): Buffer {
  const d = createDecipheriv("aes-256-gcm", key, iv);
  d.setAAD(aad);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(ct), d.final()]);
}

/** Dev-only provider with a local 32-byte KEK. Refuses to exist when NODE_ENV=production. */
export class DevKeyProvider implements KeyProvider {
  private readonly kek: Buffer;
  constructor(kekBase64: string | undefined, nodeEnv: string) {
    if (nodeEnv === "production") throw new Error("DevKeyProvider cannot be used when NODE_ENV=production");
    this.kek = kekBase64 ? Buffer.from(kekBase64, "base64") : randomBytes(32);
    if (this.kek.length !== 32) throw new Error("DEV_KEK_BASE64 must decode to exactly 32 bytes");
  }
  keyId(): string {
    return "dev-kek-1";
  }
  async wrap(dek: Buffer, aad: Buffer): Promise<Buffer> {
    const { iv, ct, tag } = gcmSeal(this.kek, dek, aad);
    return Buffer.concat([iv, tag, ct]);
  }
  async unwrap(wrapped: Buffer, aad: Buffer): Promise<Buffer> {
    return gcmOpen(this.kek, wrapped.subarray(0, 12), wrapped.subarray(28), wrapped.subarray(12, 28), aad);
  }
}

export class EnvelopeCrypto {
  constructor(private readonly provider: KeyProvider | undefined) {}

  private need(): KeyProvider {
    if (!this.provider) throw new AppError("unavailable", "Encryption key provider is not configured");
    return this.provider;
  }

  async seal(value: unknown, userId: string, purpose: string): Promise<Sealed> {
    const p = this.need();
    const aad = aadFor(userId, purpose);
    const dek = randomBytes(32);
    const { iv, ct, tag } = gcmSeal(dek, Buffer.from(JSON.stringify(value), "utf8"), aad);
    const wdek = await p.wrap(dek, aad);
    dek.fill(0);
    return { v: 1, kid: p.keyId(), wdek: wdek.toString("base64"), iv: iv.toString("base64"), tag: tag.toString("base64"), ct: ct.toString("base64") };
  }

  async open<T>(sealed: Sealed, userId: string, purpose: string): Promise<T> {
    const p = this.need();
    const aad = aadFor(userId, purpose);
    const dek = await p.unwrap(Buffer.from(sealed.wdek, "base64"), aad, sealed.kid);
    try {
      const pt = gcmOpen(dek, Buffer.from(sealed.iv, "base64"), Buffer.from(sealed.ct, "base64"), Buffer.from(sealed.tag, "base64"), aad);
      return JSON.parse(pt.toString("utf8")) as T;
    } finally {
      dek.fill(0);
    }
  }
}
