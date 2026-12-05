import { fromBase64Url, toBase64Url, type SealedToken } from "./wire.ts";

const p256 = { name: "ECDH", namedCurve: "P-256" } as const;
const info = new TextEncoder().encode("hedge-slack-token-v1");

async function tokenKey(publicKey: string, privateKey: CryptoKey, usage: "encrypt" | "decrypt") {
  const other = await crypto.subtle.importKey("spki", fromBase64Url(publicKey), p256, false, []);
  const shared = await crypto.subtle.deriveBits({ name: "ECDH", public: other }, privateKey, 256);
  const hkdf = await crypto.subtle.importKey("raw", shared, "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info }, hkdf, { name: "AES-GCM", length: 256 }, false, [usage]);
}

export async function sealToken(encryptionKey: string, token: string): Promise<SealedToken> {
  const ephemeral = await crypto.subtle.generateKey(p256, true, ["deriveBits"]);
  const key = await tokenKey(encryptionKey, ephemeral.privateKey, "encrypt");
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(token));
  return { epk: toBase64Url(await crypto.subtle.exportKey("spki", ephemeral.publicKey)), iv: toBase64Url(iv), ciphertext: toBase64Url(ciphertext) };
}

export async function openToken(encryptionPrivateKey: CryptoKey, sealed: SealedToken): Promise<string> {
  const key = await tokenKey(sealed.epk, encryptionPrivateKey, "decrypt");
  return new TextDecoder().decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromBase64Url(sealed.iv) }, key, fromBase64Url(sealed.ciphertext)));
}
