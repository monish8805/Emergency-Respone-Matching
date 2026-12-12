import { randomUUID } from "node:crypto";
import { SignJWT, importPKCS8, importSPKI, jwtVerify, type CryptoKey, type KeyObject } from "jose";
import { ROLES, type Principal, type Role } from "./roles";

// Access tokens: short-lived JWTs signed with an asymmetric key (EdDSA). Only the auth service holds
// the private key; every other service verifies with the public key, so a compromised request
// service cannot mint tokens. Issuer, audience, expiry and algorithm are all checked.

const ALG = "EdDSA";
export type SigningKey = CryptoKey | KeyObject | Uint8Array;

export interface TokenSettings {
  issuer: string;
  audience: string;
}

export const DEFAULT_TOKEN_SETTINGS: TokenSettings = { issuer: "emergency-auth", audience: "emergency-api" };
export const ACCESS_TTL_SECONDS = 10 * 60;

export class AuthError extends Error {
  constructor(
    readonly status: 401 | 403,
    message: string,
    readonly code: string = "unauthorized",
  ) {
    super(message);
  }
}

// Keys come from the environment, either as a PEM or as base64 of a PEM (easier in an env var or Secret).
export function pemFromEnv(value: string): string {
  const text = value.includes("-----BEGIN") ? value : Buffer.from(value, "base64").toString("utf8");
  return text.replace(/\\n/g, "\n");
}

export const loadPrivateKey = (value: string) => importPKCS8(pemFromEnv(value), ALG);
export const loadPublicKey = (value: string) => importSPKI(pemFromEnv(value), ALG);

export async function signAccessToken(
  key: SigningKey,
  claims: Principal,
  settings: TokenSettings = DEFAULT_TOKEN_SETTINGS,
  ttlSeconds = ACCESS_TTL_SECONDS,
): Promise<string> {
  return new SignJWT({ role: claims.role, sid: claims.sid })
    .setProtectedHeader({ alg: ALG })
    .setSubject(claims.sub)
    .setIssuer(settings.issuer)
    .setAudience(settings.audience)
    .setIssuedAt()
    .setExpirationTime(`${ttlSeconds}s`)
    .setJti(randomUUID())
    .sign(key);
}

export interface VerifierOptions {
  publicKey: SigningKey;
  settings?: TokenSettings;
  // Optional extra check, e.g. "has this session been revoked or the account suspended?".
  // Returns false to refuse the token.
  isActive?: (principal: Principal) => Promise<boolean>;
}

export type TokenVerifier = (token: string) => Promise<Principal>;

export function createVerifier({ publicKey, settings = DEFAULT_TOKEN_SETTINGS, isActive }: VerifierOptions): TokenVerifier {
  return async (token) => {
    let payload;
    try {
      ({ payload } = await jwtVerify(token, publicKey, {
        algorithms: [ALG],
        issuer: settings.issuer,
        audience: settings.audience,
        clockTolerance: 5,
      }));
    } catch (err) {
      const expired = (err as { code?: string }).code === "ERR_JWT_EXPIRED";
      throw new AuthError(401, expired ? "token expired" : "invalid token", expired ? "token_expired" : "invalid_token");
    }
    const { sub, role, sid } = payload as { sub?: string; role?: string; sid?: string };
    if (!sub || !sid || !ROLES.includes(role as Role)) throw new AuthError(401, "invalid token", "invalid_token");
    const principal: Principal = { sub, role: role as Role, sid };
    if (isActive && !(await isActive(principal))) throw new AuthError(401, "session is no longer active", "session_revoked");
    return principal;
  };
}
