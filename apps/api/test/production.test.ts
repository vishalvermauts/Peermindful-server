import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DecryptCommand, GenerateDataKeyCommand } from "@aws-sdk/client-kms";
import { describe, expect, it } from "vitest";
import { EnvelopeCrypto, KMS_KEY_ID, KmsKeyProvider, loadConfig, lockDataDir, migrate, PgliteDatabase, pendingMigrations, readMigrations } from "../src/index.js";

const ARN = "arn:aws:kms:ap-southeast-2:111111111111:key/abcd";

/** Stands in for KMS: a data key's "ciphertext" is its index, so only this instance can open it. */
function fakeKms() {
  const keys: Buffer[] = [];
  const calls = { generate: 0, decrypt: 0 };
  let failing = false;
  const client = {
    async send(command: unknown): Promise<any> {
      if (failing) throw new Error("AccessDeniedException");
      if (command instanceof GenerateDataKeyCommand) {
        expect(command.input).toMatchObject({ KeyId: ARN, KeySpec: "AES_256", EncryptionContext: { app: "peermindful" } });
        calls.generate += 1;
        const key = randomBytes(32);
        keys.push(Buffer.from(key));
        return { Plaintext: new Uint8Array(key), CiphertextBlob: new Uint8Array(Buffer.from(`blob-${keys.length - 1}`)) };
      }
      if (command instanceof DecryptCommand) {
        expect(command.input).toMatchObject({ KeyId: ARN, EncryptionContext: { app: "peermindful" } });
        calls.decrypt += 1;
        const key = keys[Number(Buffer.from(command.input.CiphertextBlob as Uint8Array).toString().slice(5))];
        if (!key) throw new Error("InvalidCiphertextException");
        return { Plaintext: new Uint8Array(key) };
      }
      throw new Error("unexpected command");
    },
  };
  return { client: client as never, calls, fail: (v: boolean) => (failing = v) };
}

describe("AWS KMS key provider", () => {
  it("seals and opens in the existing format, calling KMS once per data key", async () => {
    const kms = fakeKms();
    const crypto = new EnvelopeCrypto(new KmsKeyProvider({ keyArn: ARN, client: kms.client }));
    const sealed = await Promise.all([1, 2, 3].map((n) => crypto.seal({ n }, "u1", "p")));
    expect(Object.keys(sealed[0]!).sort()).toEqual(["ct", "iv", "kid", "tag", "v", "wdek"]);
    expect(sealed[0]!.kid).toBe(KMS_KEY_ID);
    for (const [i, s] of sealed.entries()) expect(await crypto.open(s, "u1", "p")).toEqual({ n: i + 1 });
    expect(kms.calls).toEqual({ generate: 1, decrypt: 1 });
  });

  it("opens in a new process, and fails for another user, another purpose or tampering", async () => {
    const kms = fakeKms();
    const sealed = await new EnvelopeCrypto(new KmsKeyProvider({ keyArn: ARN, client: kms.client })).seal("secret", "u1", "p");
    const crypto = new EnvelopeCrypto(new KmsKeyProvider({ keyArn: ARN, client: kms.client }));
    expect(await crypto.open(sealed, "u1", "p")).toBe("secret");
    await expect(crypto.open(sealed, "u2", "p")).rejects.toThrow();
    await expect(crypto.open(sealed, "u1", "q")).rejects.toThrow();
    const bytes = Buffer.from(sealed.wdek, "base64");
    bytes[bytes.length - 1]! ^= 1;
    await expect(crypto.open({ ...sealed, wdek: bytes.toString("base64") }, "u1", "p")).rejects.toThrow();
    await expect(crypto.open({ ...sealed, wdek: "AAA=" }, "u1", "p")).rejects.toThrow(/malformed/);
    await expect(crypto.open({ ...sealed, kid: "dev-kek-1" }, "u1", "p")).rejects.toThrow(/KMS key provider/);
  });

  it("keeps data keys only for the time and number of uses allowed", async () => {
    const kms = fakeKms();
    let now = 0;
    const crypto = new EnvelopeCrypto(new KmsKeyProvider({ keyArn: ARN, client: kms.client, ttlMs: 1000, maxUses: 2, now: () => now }));
    const first = await crypto.seal(1, "u", "p");
    await crypto.seal(2, "u", "p");
    await crypto.seal(3, "u", "p");
    expect(kms.calls.generate).toBe(2);
    await crypto.open(first, "u", "p");
    await crypto.open(first, "u", "p");
    expect(kms.calls.decrypt).toBe(1);
    now = 1000;
    await crypto.open(first, "u", "p");
    await crypto.seal(4, "u", "p");
    expect(kms.calls).toEqual({ generate: 3, decrypt: 2 });
  });

  it("does not keep a failure, and check() reports an unusable key", async () => {
    const kms = fakeKms();
    const provider = new KmsKeyProvider({ keyArn: ARN, client: kms.client });
    kms.fail(true);
    await expect(provider.check()).rejects.toThrow(/AccessDenied/);
    await expect(new EnvelopeCrypto(provider).seal(1, "u", "p")).rejects.toThrow(/AccessDenied/);
    kms.fail(false);
    await expect(provider.check()).resolves.toBeUndefined();
    await expect(new EnvelopeCrypto(provider).seal(1, "u", "p")).resolves.toBeDefined();
  });
});

describe("production configuration", () => {
  const ok = {
    NODE_ENV: "production", AUTH_MODE: "firebase", AUTH_FIREBASE_PROJECT_ID: "peermindful-app", LOG_PSEUDONYM_SALT: "a-long-random-salt",
    KEY_PROVIDER: "aws_kms", AWS_KMS_KEY_ID: ARN, DATABASE_DIR: "/opt/peermindful/data/db", PGLITE_PRODUCTION_ACKNOWLEDGED: "true",
  };

  it("accepts KMS with the acknowledged embedded database", () => {
    expect(loadConfig(ok)).toMatchObject({ keyProvider: "aws_kms", awsKmsKeyArn: ARN, databaseDir: "/opt/peermindful/data/db" });
  });
  it("refuses to start without a working key provider", () => {
    expect(() => loadConfig({ ...ok, KEY_PROVIDER: "none" })).toThrow(/KEY_PROVIDER/);
    expect(() => loadConfig({ ...ok, KEY_PROVIDER: "" })).toThrow(/KEY_PROVIDER/);
    expect(() => loadConfig({ ...ok, KEY_PROVIDER: "dev" })).toThrow(/dev key provider/);
    expect(() => loadConfig({ ...ok, AWS_KMS_KEY_ID: "" })).toThrow(/AWS_KMS_KEY_ID/);
    expect(() => loadConfig({ ...ok, AWS_KMS_KEY_ID: "alias/peermindful" })).toThrow(/key ARN/);
  });
  it("needs the opt-in and a persistent directory for PGlite", () => {
    expect(() => loadConfig({ ...ok, PGLITE_PRODUCTION_ACKNOWLEDGED: "false" })).toThrow(/PGLITE_PRODUCTION_ACKNOWLEDGED/);
    for (const dir of ["", "memory://", "data/db", "/tmp/db", "/dev/shm/db", "/run/db"]) {
      expect(() => loadConfig({ ...ok, DATABASE_DIR: dir }), dir).toThrow(/persistent/);
    }
  });
});

describe("single instance and production migrations", () => {
  it("lets one holder use a data directory at a time", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pm-lock-"));
    const release = await lockDataDir(dir);
    await expect(lockDataDir(dir)).rejects.toThrow(/another process/);
    await release();
    await (await lockDataDir(dir))();
    rmSync(dir, { recursive: true, force: true });
  });
  it("lists pending migrations without applying them", async () => {
    const db = await PgliteDatabase.open();
    const all = readMigrations().map((m) => m.name);
    expect(await pendingMigrations(db)).toEqual(all);
    expect(await pendingMigrations(db)).toEqual(all);
    await migrate(db);
    expect(await pendingMigrations(db)).toEqual([]);
    await db.close();
  });
});
