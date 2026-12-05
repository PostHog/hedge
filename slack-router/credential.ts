import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { fromBase64Url, toBase64Url } from "./wire.ts";

const day = 24 * 60 * 60_000;
export const credentialLifetime = 90 * day;
export const renewalWindow = 30 * day;

export type CredentialClaims = { team: string; user: string; fingerprint: string; generation: number; issuedAt: number; expiresAt: number };

const mac = (key: string, payload: string) => createHmac("sha256", key).update(payload).digest();

export const fingerprintOf = (signingKey: string) => toBase64Url(createHash("sha256").update(fromBase64Url(signingKey)).digest());

export const credentialClaims = (identity: Omit<CredentialClaims, "issuedAt" | "expiresAt">, now: number): CredentialClaims => ({ ...identity, issuedAt: now, expiresAt: now + credentialLifetime });

export function issueCredential(key: string, claims: CredentialClaims) {
  const payload = toBase64Url(Buffer.from(JSON.stringify(claims)));
  return `${payload}.${toBase64Url(mac(key, payload))}`;
}

export function readCredential(key: string, credential: string, now: number): CredentialClaims | undefined {
  const [payload, signature, ...rest] = credential.split(".");
  if (!payload || !signature || rest.length > 0) return undefined;
  let given: Uint8Array;
  try {
    given = fromBase64Url(signature);
  } catch {
    return undefined;
  }
  const expected = mac(key, payload);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return undefined;
  const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as CredentialClaims;
  return claims.expiresAt > now ? claims : undefined;
}

export const isRenewalDue = (claims: CredentialClaims, now: number) => claims.expiresAt - renewalWindow <= now;
