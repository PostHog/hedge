import { fromBase64Url, toBase64Url, type SealedToken } from "./wire.ts";

const p256 = { name: "ECDH", namedCurve: "P-256" } as const;
const info = new TextEncoder().encode("hedge-slack-token-v1");

export async function sealToken(encryptionKey: string, token: string): Promise<SealedToken> {
  const recipient = await crypto.subtle.importKey("spki", fromBase64Url(encryptionKey), p256, false, []);
  const ephemeral = await crypto.subtle.generateKey(p256, true, ["deriveBits"]);
  const shared = await crypto.subtle.deriveBits({ name: "ECDH", public: recipient }, ephemeral.privateKey, 256);
  const hkdf = await crypto.subtle.importKey("raw", shared, "HKDF", false, ["deriveKey"]);
  const key = await crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info }, hkdf, { name: "AES-GCM", length: 256 }, false, ["encrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(token));
  return { epk: toBase64Url(await crypto.subtle.exportKey("spki", ephemeral.publicKey)), iv: toBase64Url(iv), ciphertext: toBase64Url(ciphertext) };
}
