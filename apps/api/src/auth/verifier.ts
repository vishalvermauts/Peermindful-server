import { UnsecuredJWT, createRemoteJWKSet, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from "jose";
import type { Config } from "../config.js";

export interface VerifiedIdentity {
  /** Stable subject from the identity provider. */
  subject: string;
  emailVerified: boolean;
}

export class AuthError extends Error {}

/** Provider-neutral bearer token verification (DEC-005 is OPEN). */
export interface AuthVerifier {
  verify(token: string): Promise<VerifiedIdentity>;
}

export interface JwksVerifierOptions {
  issuer: string;
  audience: string;
  /** A remote or local JWKS key resolver. */
  keys: JWTVerifyGetKey;
}

/** Verifies RS256/ES256/EdDSA JWTs against a JWKS. `alg: none` and HMAC algorithms are never accepted. */
export class JwksVerifier implements AuthVerifier {
  constructor(private readonly o: JwksVerifierOptions) {}
  static fromUrl(url: string, issuer: string, audience: string): JwksVerifier {
    return new JwksVerifier({ issuer, audience, keys: createRemoteJWKSet(new URL(url)) });
  }
  async verify(token: string): Promise<VerifiedIdentity> {
    try {
      const { payload } = await jwtVerify(token, this.o.keys, {
        issuer: this.o.issuer,
        audience: this.o.audience,
        algorithms: ["RS256", "ES256", "EdDSA"],
        requiredClaims: ["sub", "exp"],
      });
      if (typeof payload.sub !== "string" || payload.sub.length === 0 || payload.sub.length > 256) throw new AuthError("bad subject");
      return { subject: payload.sub, emailVerified: payload["email_verified"] === true };
    } catch {
      throw new AuthError("invalid token");
    }
  }
}

/** Public keys for Firebase ID tokens, in JWK format (Google "securetoken" service account). */
export const FIREBASE_JWKS_URL = "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com";

export interface FirebaseVerifierOptions {
  projectId: string;
  keys: JWTVerifyGetKey;
  /** Clock override for tests (seconds since epoch). */
  now?: () => number;
}

/**
 * Verifies Firebase Authentication ID tokens per "Verify ID tokens using a third-party JWT library":
 * RS256 only, iss = https://securetoken.google.com/<project>, aud = <project>, non-empty `sub`, `exp` in the
 * future, `iat` and `auth_time` not in the future. Identities with an email must have it verified.
 * The `sub` claim (the Firebase uid) is the external subject.
 */
export class FirebaseIdTokenVerifier implements AuthVerifier {
  constructor(private readonly o: FirebaseVerifierOptions) {}
  static fromProjectId(projectId: string, jwksUrl: string = FIREBASE_JWKS_URL): FirebaseIdTokenVerifier {
    return new FirebaseIdTokenVerifier({ projectId, keys: createRemoteJWKSet(new URL(jwksUrl)) });
  }
  async verify(token: string): Promise<VerifiedIdentity> {
    try {
      const nowSec = this.o.now?.() ?? Math.floor(Date.now() / 1000);
      const { payload } = await jwtVerify(token, this.o.keys, {
        issuer: `https://securetoken.google.com/${this.o.projectId}`,
        audience: this.o.projectId,
        algorithms: ["RS256"],
        requiredClaims: ["sub", "exp", "iat", "auth_time"],
        currentDate: new Date(nowSec * 1000),
      });
      return firebaseIdentity(payload, nowSec);
    } catch {
      throw new AuthError("invalid token");
    }
  }
}

/** The claim checks shared by the Firebase verifiers, after issuer, audience and expiry have been checked. */
function firebaseIdentity(payload: JWTPayload, nowSec: number): VerifiedIdentity {
  if (typeof payload.sub !== "string" || payload.sub.length === 0 || payload.sub.length > 128) throw new AuthError("bad subject");
  if (typeof payload.iat !== "number" || payload.iat > nowSec) throw new AuthError("iat in the future");
  const authTime = payload["auth_time"];
  if (typeof authTime !== "number" || authTime > nowSec) throw new AuthError("auth_time in the future");
  const hasEmail = typeof payload["email"] === "string" && payload["email"].length > 0;
  const emailVerified = payload["email_verified"] === true;
  if (hasEmail && !emailVerified) throw new AuthError("email not verified");
  return { subject: payload.sub, emailVerified };
}

/**
 * Local end-to-end testing only: the Firebase Auth emulator issues unsigned ID tokens (`alg: none`). This verifier
 * accepts them only for a `demo-` project (Firebase's reserved prefix for emulator-only projects, which real Firebase
 * never issues tokens for), with the same issuer, audience and claim checks as FirebaseIdTokenVerifier. Constructing it
 * in production throws, and the config refuses AUTH_FIREBASE_EMULATOR there.
 */
export class FirebaseEmulatorVerifier implements AuthVerifier {
  constructor(nodeEnv: string, private readonly projectId: string, private readonly now?: () => number) {
    if (nodeEnv === "production") throw new Error("FirebaseEmulatorVerifier cannot be constructed when NODE_ENV=production");
    if (!projectId.startsWith("demo-")) throw new Error("FirebaseEmulatorVerifier needs a demo- project id");
  }
  async verify(token: string): Promise<VerifiedIdentity> {
    try {
      const nowSec = this.now?.() ?? Math.floor(Date.now() / 1000);
      const { payload } = UnsecuredJWT.decode(token, {
        issuer: `https://securetoken.google.com/${this.projectId}`,
        audience: this.projectId,
        requiredClaims: ["sub", "exp", "iat", "auth_time"],
        currentDate: new Date(nowSec * 1000),
      });
      return firebaseIdentity(payload, nowSec);
    } catch {
      throw new AuthError("invalid token");
    }
  }
}

/** Local development verifier: `Bearer dev:<subject>`. Constructing it in production throws. */
export class DevAuthVerifier implements AuthVerifier {
  constructor(nodeEnv: string, enabledFlag: boolean) {
    if (nodeEnv === "production") throw new Error("DevAuthVerifier cannot be constructed when NODE_ENV=production");
    if (!enabledFlag) throw new Error("DevAuthVerifier requires AUTH_DEV_ENABLED=true");
  }
  async verify(token: string): Promise<VerifiedIdentity> {
    const m = /^dev:([A-Za-z0-9_-]{1,64})$/.exec(token);
    if (!m?.[1]) throw new AuthError("invalid dev token");
    return { subject: `dev|${m[1]}`, emailVerified: true };
  }
}

export function createAuthVerifier(config: Config): AuthVerifier {
  if (config.authMode === "dev") return new DevAuthVerifier(config.nodeEnv, config.authDevEnabled);
  if (config.authMode === "firebase") {
    if (!config.firebaseProjectId) throw new Error("Firebase project ID missing");
    if (config.firebaseEmulator) return new FirebaseEmulatorVerifier(config.nodeEnv, config.firebaseProjectId);
    return FirebaseIdTokenVerifier.fromProjectId(config.firebaseProjectId);
  }
  if (!config.jwks) throw new Error("JWKS configuration missing");
  return JwksVerifier.fromUrl(config.jwks.url, config.jwks.issuer, config.jwks.audience);
}
