import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { DecryptCommand, GenerateDataKeyCommand, KMSClient } from "@aws-sdk/client-kms";
import type { KeyProvider } from "./envelope.js";

/*
 * AWS KMS envelope encryption (KEY_PROVIDER=aws_kms). KMS generates a 256-bit key-encryption data key and returns it in
 * the clear plus encrypted under the customer master key. The per-value key of EnvelopeCrypto is wrapped locally with it
 * (AES-256-GCM, the value's AAD bound). The KMS-encrypted copy travels inside `wdek`, so the sealed format is unchanged
 * and any instance allowed to call kms:Decrypt can open it.
 *
 *   wdek = u16 length of KMS blob | KMS blob | iv (12) | tag (16) | wrapped key
 *
 * Plaintext data keys live only in memory, for a bounded time and number of uses. Credentials come from the SDK's default
 * chain (the EC2 instance role); no keys are configured.
 */

/** Recorded in `Sealed.kid`. The master key itself is identified inside the KMS blob and pinned on every Decrypt. */
export const KMS_KEY_ID = "aws-kms-v1";
/** Bound to every data key by KMS; an IAM condition may require it. */
export const ENCRYPTION_CONTEXT = { app: "peermindful", purpose: "field-kek" } as const;

export interface KmsKeyOptions {
  /** Key ARN of the customer managed key. */
  keyArn: string;
  /** How long a plaintext data key may stay in memory. */
  ttlMs?: number;
  /** Values wrapped with one data key before a new one is generated. */
  maxUses?: number;
  /** Decrypted data keys held at once. */
  maxCached?: number;
  now?: () => number;
  client?: Pick<KMSClient, "send">;
}

export const regionOfKeyArn = (arn: string): string => arn.split(":")[3] ?? "";

interface DataKey {
  plain: Buffer;
  blob: Buffer;
  expires: number;
  uses: number;
}

export class KmsKeyProvider implements KeyProvider {
  private readonly client: Pick<KMSClient, "send">;
  private readonly keyArn: string;
  private readonly ttlMs: number;
  private readonly maxUses: number;
  private readonly maxCached: number;
  private readonly now: () => number;
  private current: DataKey | undefined;
  private generating: Promise<DataKey> | undefined;
  private readonly opened = new Map<string, { plain: Buffer; expires: number }>();
  private readonly opening = new Map<string, Promise<Buffer>>();

  constructor(o: KmsKeyOptions) {
    this.keyArn = o.keyArn;
    this.ttlMs = o.ttlMs ?? 10 * 60_000;
    this.maxUses = o.maxUses ?? 10_000;
    this.maxCached = o.maxCached ?? 500;
    this.now = o.now ?? Date.now;
    this.client = o.client ?? new KMSClient({ region: regionOfKeyArn(o.keyArn), maxAttempts: 3 });
  }

  keyId(): string {
    return KMS_KEY_ID;
  }

  async wrap(dek: Buffer, aad: Buffer): Promise<Buffer> {
    const key = await this.wrappingKey();
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", key.plain, iv);
    c.setAAD(aad);
    const ct = Buffer.concat([c.update(dek), c.final()]);
    const length = Buffer.alloc(2);
    length.writeUInt16BE(key.blob.length);
    return Buffer.concat([length, key.blob, iv, c.getAuthTag(), ct]);
  }

  async unwrap(wrapped: Buffer, aad: Buffer, keyId: string): Promise<Buffer> {
    if (keyId !== KMS_KEY_ID) throw new Error("sealed value was not written by the KMS key provider");
    const blobEnd = 2 + (wrapped.length >= 2 ? wrapped.readUInt16BE(0) : 0);
    if (blobEnd === 2 || wrapped.length < blobEnd + 28) throw new Error("wrapped key is malformed");
    const kek = await this.openDataKey(wrapped.subarray(2, blobEnd));
    try {
      const d = createDecipheriv("aes-256-gcm", kek, wrapped.subarray(blobEnd, blobEnd + 12));
      d.setAAD(aad);
      d.setAuthTag(wrapped.subarray(blobEnd + 12, blobEnd + 28));
      return Buffer.concat([d.update(wrapped.subarray(blobEnd + 28)), d.final()]);
    } finally {
      kek.fill(0);
    }
  }

  /** A full round trip (generate, then decrypt from KMS, bypassing the cache). Throws if the key cannot be used. */
  async check(): Promise<void> {
    const fresh = await this.generate();
    const opened = await this.decrypt(fresh.blob);
    const same = opened.equals(fresh.plain);
    opened.fill(0);
    fresh.plain.fill(0);
    if (!same) throw new Error("KMS returned a different data key");
  }

  private async wrappingKey(): Promise<DataKey> {
    let key = this.current;
    if (!key || key.expires <= this.now() || key.uses >= this.maxUses) {
      // One call however many values are being sealed at once. A failure is not kept.
      this.generating ??= this.generate().finally(() => (this.generating = undefined));
      key = await this.generating;
      this.current = key;
    }
    key.uses += 1;
    return key;
  }

  private async generate(): Promise<DataKey> {
    const out = await this.client.send(new GenerateDataKeyCommand({ KeyId: this.keyArn, KeySpec: "AES_256", EncryptionContext: ENCRYPTION_CONTEXT }));
    if (!out.Plaintext || !out.CiphertextBlob || out.Plaintext.length !== 32) throw new Error("KMS returned no data key");
    const plain = Buffer.from(out.Plaintext);
    out.Plaintext.fill(0);
    return { plain, blob: Buffer.from(out.CiphertextBlob), expires: this.now() + this.ttlMs, uses: 0 };
  }

  private async decrypt(blob: Buffer): Promise<Buffer> {
    // KeyId pins the master key: a blob encrypted under any other key is refused by KMS.
    const out = await this.client.send(new DecryptCommand({ KeyId: this.keyArn, CiphertextBlob: blob, EncryptionContext: ENCRYPTION_CONTEXT }));
    if (!out.Plaintext || out.Plaintext.length !== 32) throw new Error("KMS returned no data key");
    const plain = Buffer.from(out.Plaintext);
    out.Plaintext.fill(0);
    return plain;
  }

  /** A copy the caller owns, so eviction can zero the cached one at any time. */
  private async openDataKey(blob: Buffer): Promise<Buffer> {
    const id = createHash("sha256").update(blob).digest("base64");
    this.evictExpired();
    const hit = this.opened.get(id);
    if (hit) return Buffer.from(hit.plain);
    let pending = this.opening.get(id);
    if (!pending) {
      pending = this.decrypt(Buffer.from(blob))
        .then((plain) => {
          while (this.opened.size >= this.maxCached) this.drop(this.opened.keys().next().value as string);
          this.opened.set(id, { plain, expires: this.now() + this.ttlMs });
          return Buffer.from(plain);
        })
        .finally(() => this.opening.delete(id));
      this.opening.set(id, pending);
    }
    return Buffer.from(await pending);
  }

  private drop(id: string): void {
    this.opened.get(id)?.plain.fill(0);
    this.opened.delete(id);
  }

  private evictExpired(): void {
    const t = this.now();
    for (const [id, v] of this.opened) if (v.expires <= t) this.drop(id);
    // Dropped, not zeroed: a wrap that just received it may still be about to use it.
    if (this.current && this.current.expires <= t) this.current = undefined;
  }
}
