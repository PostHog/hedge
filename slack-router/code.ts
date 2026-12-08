import { randomBytes, timingSafeEqual } from "node:crypto";

export const codePrefix = "hsp_";
const codeBytes = 24;
const codeShape = new RegExp(`^${codePrefix}[A-Za-z0-9_-]{32}$`);

export const pairingCode = () => `${codePrefix}${randomBytes(codeBytes).toString("base64url")}`;

export const trimmedCode = (pasted: string) => pasted.trim();

export const couldBeCode = (code: string) => codeShape.test(code);

export function isSameCode(expected: string, pasted: string) {
  const submitted = trimmedCode(pasted);
  if (!couldBeCode(expected) || !couldBeCode(submitted)) return false;
  return timingSafeEqual(Buffer.from(expected, "utf8"), Buffer.from(submitted, "utf8"));
}
