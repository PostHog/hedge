import { createHmac, timingSafeEqual } from "node:crypto";

const maxSkewSeconds = 5 * 60;

export type SlackSignatures = ReturnType<typeof createSlackSignatures>;

const timestampOf = (headers: Headers) => headers.get("x-slack-request-timestamp") ?? "";
const signatureOf = (headers: Headers) => headers.get("x-slack-signature") ?? "";

function isSignedBySlack(headers: Headers, body: string, signingSecret: string, now: number) {
  const timestamp = timestampOf(headers);
  if (!/^\d{1,12}$/.test(timestamp) || Math.abs(now / 1000 - Number(timestamp)) > maxSkewSeconds) return false;
  const expected = Buffer.from(`v0=${createHmac("sha256", signingSecret).update(`v0:${timestamp}:${body}`).digest("hex")}`);
  const given = Buffer.from(signatureOf(headers));
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export function createSlackSignatures(signingSecret: string, now: () => number) {
  const taken = new Map<string, number>();
  let forgottenBefore = 0;
  const isStale = (timestamp: number) => now() / 1000 - timestamp > maxSkewSeconds;
  return {
    isSigned(headers: Headers, body: string) {
      return Number(timestampOf(headers)) >= forgottenBefore && isSignedBySlack(headers, body, signingSecret, now());
    },
    takeOnce(headers: Headers) {
      const signature = signatureOf(headers);
      if (taken.has(signature)) return false;
      taken.set(signature, Number(timestampOf(headers)));
      return true;
    },
    giveBack(headers: Headers) {
      taken.delete(signatureOf(headers));
    },
    sweep() {
      forgottenBefore = Math.max(forgottenBefore, now() / 1000 - maxSkewSeconds);
      for (const [signature, timestamp] of taken) if (isStale(timestamp)) taken.delete(signature);
    },
  };
}
