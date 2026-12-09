import { createHash, randomBytes, randomInt } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

export type ValueDigest = { length: number; fingerprint: number; digest: string };
export type ValueDigests = { salt: string; base: number; values: ValueDigest[] };

export const modulus = 1_048_573;
export const secretDigestsDir = (home: string) => join(home, ".local/share/hedge/secret-digests");
export const slackDigestsFile = "slack.json";

const power = (base: number, exponent: number) => {
  let result = 1;
  for (let step = 0; step < exponent; step++) result = (result * base) % modulus;
  return result;
};

export const fingerprintOf = (text: string, base: number) => {
  let hash = 0;
  for (let at = 0; at < text.length; at++) hash = (hash * base + text.charCodeAt(at)) % modulus;
  return hash;
};

const digestOf = (salt: string, text: string) => createHash("sha256").update(Buffer.from(salt, "base64")).update(text).digest("hex");

export type DigestKey = Pick<ValueDigests, "salt" | "base">;

export const freshDigestKey = (): DigestKey => ({ salt: randomBytes(32).toString("base64"), base: randomInt(256, modulus) });

export function digestsOf(values: string[], { salt, base }: DigestKey = freshDigestKey()): ValueDigests {
  const forms = new Set(values.flatMap((value) => [value, Buffer.from(value).toString("latin1")]));
  return { salt, base, values: [...forms].map((form) => ({ length: form.length, fingerprint: fingerprintOf(form, base), digest: digestOf(salt, form) })) };
}

function holdsAny(candidate: string, length: number, wanted: ValueDigest[], digests: ValueDigests) {
  if (candidate.length < length) return false;
  const top = power(digests.base, length - 1);
  let hash = fingerprintOf(candidate.slice(0, length), digests.base);
  for (let at = 0; ; at++) {
    if (wanted.some((value) => value.fingerprint === hash && value.digest === digestOf(digests.salt, candidate.slice(at, at + length)))) return true;
    if (at + length >= candidate.length) return false;
    hash = (((hash - ((candidate.charCodeAt(at) * top) % modulus) + modulus) % modulus) * digests.base + candidate.charCodeAt(at + length)) % modulus;
  }
}

export function holdsDigest(candidates: string[], digests: ValueDigests) {
  const byLength = Map.groupBy(digests.values, (value) => value.length);
  return candidates.some((candidate) => [...byLength].some(([length, wanted]) => holdsAny(candidate, length, wanted, digests)));
}

const isDigest = (value: unknown): value is ValueDigest => {
  const entry = value as ValueDigest;
  return typeof entry === "object" && entry !== null && Number.isInteger(entry.length) && entry.length > 0 && Number.isInteger(entry.fingerprint) && entry.fingerprint >= 0 && entry.fingerprint < modulus && /^[0-9a-f]{64}$/.test(String(entry.digest));
};

export function parseDigests(text: string): ValueDigests | undefined {
  try {
    const parsed = JSON.parse(text) as ValueDigests;
    const valid = typeof parsed.salt === "string" && Buffer.from(parsed.salt, "base64").length === 32 && Number.isInteger(parsed.base) && parsed.base >= 256 && parsed.base < modulus && Array.isArray(parsed.values) && parsed.values.every(isDigest);
    return valid ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export const readDigests = (dir: string) => readFile(join(dir, slackDigestsFile), "utf8").then(parseDigests, () => undefined);
