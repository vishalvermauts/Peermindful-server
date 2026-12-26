import { describe, expect, it } from "vitest";
import { exportJWK, generateKeyPair, createLocalJWKSet, SignJWT } from "jose";
import { loadConfig, ConfigError, DevAuthVerifier, FirebaseEmulatorVerifier, FirebaseIdTokenVerifier, JwksVerifier, DevKeyProvider, EnvelopeCrypto, createAuthVerifier } from "../src/index.js";
import { AppError } from "../src/errors.js";
import { InMemoryRateLimiter } from "../src/http/rate-limit.js";
import { compareSemver } from "../src/http/semver.js";

const base = { NODE_ENV: "development", AUTH_MODE: "dev", AUTH_DEV_ENABLED: "true" };

describe("config", () => {
  it("accepts dev auth outside production only when explicitly enabled", () => {
    expect(loadConfig(base).authMode).toBe("dev");
    expect(() => loadConfig({ ...base, AUTH_DEV_ENABLED: "false" })).toThrow(ConfigError);
    expect(() => loadConfig({ NODE_ENV: "development", AUTH_MODE: "dev" })).toThrow(/AUTH_DEV_ENABLED/);
  });
  it("dev auth cannot run in production, with or without the flag", () => {
    const prod = { NODE_ENV: "production", LOG_PSEUDONYM_SALT: "a-long-random-salt", DATABASE_DIR: "/data" };
    expect(() => loadConfig({ ...prod, AUTH_MODE: "dev", AUTH_DEV_ENABLED: "true" })).toThrow(/forbidden when NODE_ENV=production/);
    expect(() => loadConfig({ ...prod, AUTH_MODE: "dev" })).toThrow(ConfigError);
    // the default mode in production is jwks and demands full provider settings
    expect(() => loadConfig(prod)).toThrow(/AUTH_JWKS_URL/);
    expect(() => loadConfig({ ...prod, AUTH_DEV_ENABLED: "true", AUTH_JWKS_URL: "https://idp.example/jwks", AUTH_ISSUER: "i", AUTH_AUDIENCE: "a" })).toThrow(/must not be set/);
  });
  it("the verifier and key provider refuse to be constructed in production (defence in depth)", () => {
    expect(() => new DevAuthVerifier("production", true)).toThrow();
    expect(() => new DevAuthVerifier("development", false)).toThrow();
    expect(() => new DevKeyProvider(undefined, "production")).toThrow();
    const prodCfg = { ...loadConfig(base), nodeEnv: "production" as const };
    expect(() => createAuthVerifier(prodCfg)).toThrow();
  });
  it("production needs a real key provider decision, salt and jwks settings", () => {
    const ok = { NODE_ENV: "production", AUTH_JWKS_URL: "https://idp.example/jwks", AUTH_ISSUER: "https://idp.example/", AUTH_AUDIENCE: "pm", LOG_PSEUDONYM_SALT: "a-long-random-salt", DATABASE_DIR: "/data", KEY_PROVIDER: "aws_kms", AWS_KMS_KEY_ID: "arn:aws:kms:ap-southeast-2:111111111111:key/test", PGLITE_PRODUCTION_ACKNOWLEDGED: "true" };
    expect(loadConfig(ok).authMode).toBe("jwks");
    expect(() => loadConfig({ ...ok, KEY_PROVIDER: "dev" })).toThrow(/dev key provider/);
    expect(() => loadConfig({ ...ok, LOG_PSEUDONYM_SALT: "" })).toThrow(/LOG_PSEUDONYM_SALT/);
  });
  it("rejects bad min client versions and does not echo values", () => {
    expect(() => loadConfig({ ...base, MIN_CLIENT_VERSIONS: "nope" })).toThrow(/MIN_CLIENT_VERSIONS/);
    try { loadConfig({ ...base, PORT: "secret-looking-value" }); } catch (e) { expect(String(e)).not.toContain("secret-looking-value"); }
  });
});

describe("dev verifier", () => {
  it("accepts dev tokens only in the exact format", async () => {
    const v = new DevAuthVerifier("test", true);
    await expect(v.verify("dev:alice")).resolves.toMatchObject({ subject: "dev|alice" });
    await expect(v.verify("alice")).rejects.toThrow();
    await expect(v.verify("dev:a b")).rejects.toThrow();
  });
});

describe("jwks verifier", () => {
  const issuer = "https://idp.example/";
  const audience = "peermindful";
  async function setup() {
    const { publicKey, privateKey } = await generateKeyPair("ES256");
    const jwk = { ...(await exportJWK(publicKey)), kid: "k1", alg: "ES256" };
    const verifier = new JwksVerifier({ issuer, audience, keys: createLocalJWKSet({ keys: [jwk] }) });
    const sign = (o: { iss?: string; aud?: string; exp?: string; sub?: string; key?: CryptoKey | undefined } = {}) =>
      new SignJWT({ email_verified: true })
        .setProtectedHeader({ alg: "ES256", kid: "k1" })
        .setIssuer(o.iss ?? issuer).setAudience(o.aud ?? audience).setSubject(o.sub ?? "user-1")
        .setIssuedAt().setExpirationTime(o.exp ?? "5m").sign((o.key ?? privateKey) as CryptoKey);
    return { verifier, sign };
  }
  it("accepts a valid token", async () => {
    const { verifier, sign } = await setup();
    await expect(verifier.verify(await sign())).resolves.toEqual({ subject: "user-1", emailVerified: true });
  });
  it("rejects wrong audience, issuer, expiry, signer and unsigned tokens", async () => {
    const { verifier, sign } = await setup();
    await expect(verifier.verify(await sign({ aud: "other" }))).rejects.toThrow();
    await expect(verifier.verify(await sign({ iss: "https://evil/" }))).rejects.toThrow();
    await expect(verifier.verify(await sign({ exp: "-1m" }))).rejects.toThrow();
    const other = await generateKeyPair("ES256");
    await expect(verifier.verify(await sign({ key: other.privateKey }))).rejects.toThrow();
    const none = `${Buffer.from('{"alg":"none"}').toString("base64url")}.${Buffer.from(JSON.stringify({ sub: "x", iss: issuer, aud: audience, exp: 9999999999 })).toString("base64url")}.`;
    await expect(verifier.verify(none)).rejects.toThrow();
  });
});

describe("firebase verifier (locally signed RS256 tokens, no network)", () => {
  const project = "peermindful-app";
  const NOW = 1_800_000_000;
  async function setup() {
    const { publicKey, privateKey } = await generateKeyPair("RS256");
    const jwk = { ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256" };
    const verifier = new FirebaseIdTokenVerifier({ projectId: project, keys: createLocalJWKSet({ keys: [jwk] }), now: () => NOW });
    const sign = (o: { claims?: Record<string, unknown>; iss?: string; aud?: string; sub?: string | null; iat?: number; exp?: number; key?: CryptoKey; alg?: "RS256" } = {}) => {
      const jwt = new SignJWT({ auth_time: NOW - 60, email: "a@example.com", email_verified: true, ...(o.claims ?? {}) })
        .setProtectedHeader({ alg: "RS256", kid: "k1" })
        .setIssuer(o.iss ?? `https://securetoken.google.com/${project}`).setAudience(o.aud ?? project)
        .setIssuedAt(o.iat ?? NOW - 60).setExpirationTime(o.exp ?? NOW + 3600);
      if (o.sub !== null) jwt.setSubject(o.sub ?? "uid-123");
      return jwt.sign((o.key ?? privateKey) as CryptoKey);
    };
    return { verifier, sign };
  }
  it("accepts a valid token and uses sub as the subject", async () => {
    const { verifier, sign } = await setup();
    await expect(verifier.verify(await sign())).resolves.toEqual({ subject: "uid-123", emailVerified: true });
  });
  it("accepts identities without an email claim", async () => {
    const { verifier, sign } = await setup();
    await expect(verifier.verify(await sign({ claims: { email: undefined, email_verified: undefined } }))).resolves.toMatchObject({ subject: "uid-123" });
  });
  it("rejects wrong audience, wrong issuer, expired, future iat, future auth_time, missing sub", async () => {
    const { verifier, sign } = await setup();
    await expect(verifier.verify(await sign({ aud: "other-project" }))).rejects.toThrow();
    await expect(verifier.verify(await sign({ iss: "https://securetoken.google.com/other-project" }))).rejects.toThrow();
    await expect(verifier.verify(await sign({ exp: NOW - 10 }))).rejects.toThrow();
    await expect(verifier.verify(await sign({ iat: NOW + 600 }))).rejects.toThrow();
    await expect(verifier.verify(await sign({ claims: { auth_time: NOW + 600 } }))).rejects.toThrow();
    await expect(verifier.verify(await sign({ claims: { auth_time: undefined } }))).rejects.toThrow();
    await expect(verifier.verify(await sign({ sub: null }))).rejects.toThrow();
    await expect(verifier.verify(await sign({ sub: "" }))).rejects.toThrow();
  });
  it("rejects an unverified email, an unknown signer and non-RS256 tokens", async () => {
    const { verifier, sign } = await setup();
    await expect(verifier.verify(await sign({ claims: { email_verified: false } }))).rejects.toThrow();
    const other = await generateKeyPair("RS256");
    await expect(verifier.verify(await sign({ key: other.privateKey }))).rejects.toThrow();
    const es = await generateKeyPair("ES256");
    const esToken = await new SignJWT({ auth_time: NOW - 60 }).setProtectedHeader({ alg: "ES256", kid: "k1" })
      .setIssuer(`https://securetoken.google.com/${project}`).setAudience(project).setSubject("u").setIssuedAt(NOW - 60).setExpirationTime(NOW + 600).sign(es.privateKey);
    await expect(verifier.verify(esToken)).rejects.toThrow();
  });
  it("config: firebase mode needs a project id and never allows the dev flag", () => {
    const prod = { NODE_ENV: "production", LOG_PSEUDONYM_SALT: "a-long-random-salt", DATABASE_DIR: "/data", AUTH_MODE: "firebase", KEY_PROVIDER: "aws_kms", AWS_KMS_KEY_ID: "arn:aws:kms:ap-southeast-2:111111111111:key/test", PGLITE_PRODUCTION_ACKNOWLEDGED: "true" };
    expect(() => loadConfig(prod)).toThrow(/AUTH_FIREBASE_PROJECT_ID/);
    expect(() => loadConfig({ ...prod, AUTH_FIREBASE_PROJECT_ID: project, AUTH_DEV_ENABLED: "true" })).toThrow(/AUTH_DEV_ENABLED/);
    const ok = loadConfig({ ...prod, AUTH_FIREBASE_PROJECT_ID: project });
    expect(ok.authMode).toBe("firebase");
    expect(createAuthVerifier(ok)).toBeInstanceOf(FirebaseIdTokenVerifier);
  });
});

describe("Firebase Auth emulator verifier (local end-to-end sign-in only)", () => {
  const project = "demo-peermindful";
  const NOW = 1_800_000_000;
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  // The emulator's token shape: unsigned, empty signature.
  const token = (claims: Record<string, unknown> = {}) =>
    `${b64({ alg: "none", typ: "JWT" })}.${b64({ iss: `https://securetoken.google.com/${project}`, aud: project, sub: "emu-uid", iat: NOW - 60, exp: NOW + 3600, auth_time: NOW - 60, email: "tester@example.test", email_verified: true, ...claims })}.`;
  const verifier = new FirebaseEmulatorVerifier("development", project, () => NOW);
  it("accepts the emulator's unsigned token for the demo project", async () => {
    await expect(verifier.verify(token())).resolves.toEqual({ subject: "emu-uid", emailVerified: true });
  });
  it("keeps the real verifier's checks: project, expiry, subject, times and verified email", async () => {
    await expect(verifier.verify(token({ aud: "peermindful-app" }))).rejects.toThrow();
    await expect(verifier.verify(token({ iss: "https://securetoken.google.com/peermindful-app" }))).rejects.toThrow();
    await expect(verifier.verify(token({ exp: NOW - 10 }))).rejects.toThrow();
    await expect(verifier.verify(token({ sub: "" }))).rejects.toThrow();
    await expect(verifier.verify(token({ iat: NOW + 600 }))).rejects.toThrow();
    await expect(verifier.verify(token({ auth_time: undefined }))).rejects.toThrow();
    await expect(verifier.verify(token({ email_verified: false }))).rejects.toThrow();
  });
  it("refuses signed tokens: only the emulator's alg none", async () => {
    const { privateKey } = await generateKeyPair("RS256");
    const signed = await new SignJWT({ auth_time: NOW - 60 }).setProtectedHeader({ alg: "RS256" }).setIssuer(`https://securetoken.google.com/${project}`).setAudience(project).setSubject("u").setIssuedAt(NOW - 60).setExpirationTime(NOW + 600).sign(privateKey);
    await expect(verifier.verify(signed)).rejects.toThrow();
  });
  it("cannot exist in production or for a real project, and the config enforces the same", () => {
    expect(() => new FirebaseEmulatorVerifier("production", project)).toThrow(/production/);
    expect(() => new FirebaseEmulatorVerifier("development", "peermindful-app")).toThrow(/demo-/);
    const dev = { NODE_ENV: "development", AUTH_MODE: "firebase", AUTH_FIREBASE_EMULATOR: "true" };
    expect(() => loadConfig({ ...dev, AUTH_FIREBASE_PROJECT_ID: "peermindful-app" })).toThrow(/demo- project id/);
    expect(() => loadConfig({ ...dev, AUTH_MODE: "dev", AUTH_DEV_ENABLED: "true" })).toThrow(/needs AUTH_MODE=firebase/);
    expect(() => loadConfig({ NODE_ENV: "production", LOG_PSEUDONYM_SALT: "a-long-random-salt", DATABASE_DIR: "/data", AUTH_MODE: "firebase", AUTH_FIREBASE_PROJECT_ID: project, AUTH_FIREBASE_EMULATOR: "true" })).toThrow(/forbidden when NODE_ENV=production/);
    expect(createAuthVerifier(loadConfig({ ...dev, AUTH_FIREBASE_PROJECT_ID: project }))).toBeInstanceOf(FirebaseEmulatorVerifier);
  });
});

describe("envelope encryption", () => {
  const kek = Buffer.alloc(32, 1).toString("base64");
  const crypto = new EnvelopeCrypto(new DevKeyProvider(kek, "test"));
  const u1 = "00000000-0000-4000-8000-000000000001";
  const u2 = "00000000-0000-4000-8000-000000000002";
  it("round-trips and never stores plaintext", async () => {
    const sealed = await crypto.seal({ birth_date: "1990-05-17" }, u1, "p");
    expect(JSON.stringify(sealed)).not.toContain("1990");
    await expect(crypto.open(sealed, u1, "p")).resolves.toEqual({ birth_date: "1990-05-17" });
  });
  it("uses a fresh data key and nonce each time", async () => {
    const a = await crypto.seal({ x: 1 }, u1, "p");
    const b = await crypto.seal({ x: 1 }, u1, "p");
    expect(a.ct).not.toBe(b.ct);
    expect(a.wdek).not.toBe(b.wdek);
  });
  it("binds ciphertext to user and purpose, and detects tampering", async () => {
    const sealed = await crypto.seal({ x: 1 }, u1, "p");
    await expect(crypto.open(sealed, u2, "p")).rejects.toThrow();
    await expect(crypto.open(sealed, u1, "other")).rejects.toThrow();
    const ct = Buffer.from(sealed.ct, "base64"); ct[0] = (ct[0] ?? 0) ^ 1;
    await expect(crypto.open({ ...sealed, ct: ct.toString("base64") }, u1, "p")).rejects.toThrow();
  });
  it("fails closed with a clear error when no key provider is configured", async () => {
    await expect(new EnvelopeCrypto(undefined).seal({}, u1, "p")).rejects.toMatchObject({ code: "unavailable" } satisfies Partial<AppError>);
  });
});

describe("helpers", () => {
  it("rate limiter enforces the window", async () => {
    let t = 0;
    const l = new InMemoryRateLimiter(2, () => t);
    expect((await l.consume("k", "r")).allowed).toBe(true);
    expect((await l.consume("k", "r")).allowed).toBe(true);
    expect((await l.consume("k", "r")).allowed).toBe(false);
    t = 61_000;
    expect((await l.consume("k", "r")).allowed).toBe(true);
  });
  it("compares semver", () => {
    expect(compareSemver("1.2.3", "1.10.0")).toBeLessThan(0);
    expect(compareSemver("2.0.0", "2.0.0")).toBe(0);
  });
});
