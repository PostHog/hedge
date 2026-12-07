import { randomBytes, timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import { postLengthLimit, renderPost } from "../../../slack-router/slack-text.ts";
import { markLifetimeMs } from "../../../slack-router/store.ts";
import { secretKinds } from "../../base/hooks/secret-guard.ts";
import type { Mark } from "./marker.ts";

export type ReplyToken = { eventId: string; team: string; user: string; expiresAt: number };
export type ReplyTokens = Record<string, ReplyToken>;
export type ReplyGrant = { token: string; expiresAt: number };
export type Owned = { team: string; user: string };
export type SecretScan = (text: string) => string[];

export const replySocketName = "reply.sock";
export const replyBodyLimit = 16 * 1024;
export const replyWaitMs = 20_000;
export const unknownOutcome = "outcome unknown — check the Slack thread before posting again";

const tokenPattern = /^[0-9a-f]{64}$/;
const controlCharacters = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;

export const isReplyToken = (value: unknown): value is string => typeof value === "string" && tokenPattern.test(value);
export const newReplyToken = () => randomBytes(32).toString("hex");
export const replySocketPath = (stateDir: string) => join(stateDir, replySocketName);

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === "string" && value.length > 0;

function tokenOf(value: unknown): ReplyToken | undefined {
  if (!isRecord(value) || !isText(value.eventId) || !isText(value.team) || !isText(value.user) || typeof value.expiresAt !== "number" || !Number.isFinite(value.expiresAt)) return undefined;
  return { eventId: value.eventId, team: value.team, user: value.user, expiresAt: value.expiresAt };
}

export function readTokens(value: unknown): ReplyTokens | undefined {
  if (!isRecord(value)) return undefined;
  const tokens: ReplyTokens = {};
  for (const [token, entry] of Object.entries(value)) {
    const read = tokenOf(entry);
    if (isReplyToken(token) && read) tokens[token] = read;
  }
  return Object.keys(tokens).length ? tokens : undefined;
}

export function keptTokens(tokens: ReplyTokens, owner: Owned | undefined, now: number): ReplyTokens {
  return Object.fromEntries(Object.entries(tokens).filter(([, entry]) => entry.expiresAt > now && (!owner || (entry.team === owner.team && entry.user === owner.user))));
}

export function replyExpiry(mark: Mark, now: number): number | undefined {
  const markedAt = Number(mark.at) * 1000;
  if (!Number.isFinite(markedAt)) return undefined;
  const expiresAt = Math.min(now, markedAt) + markLifetimeMs;
  return expiresAt > now ? expiresAt : undefined;
}

export function tokenEntry(tokens: ReplyTokens, token: string): ReplyToken | undefined {
  const asked = Buffer.from(token, "hex");
  let found: ReplyToken | undefined;
  for (const [held, entry] of Object.entries(tokens)) {
    if (isReplyToken(held) && timingSafeEqual(Buffer.from(held, "hex"), asked)) found = entry;
  }
  return found;
}

export async function boundedText(stdin: ReadableStream<Uint8Array>): Promise<string | undefined> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = stdin.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > replyBodyLimit) return undefined;
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
}

export const holdsToken = (text: string, tokens: string[]) => tokens.some((token) => text.toLowerCase().includes(token));

function secretsIn(text: string, scan: SecretScan): string[] | undefined {
  try {
    return scan(text);
  } catch {
    return undefined;
  }
}

export function replyProblem(text: string, scan: SecretScan = secretKinds): string | undefined {
  if (controlCharacters.test(text)) return "it holds control characters";
  if (!renderPost(text)) return `it is empty, or longer than ${postLengthLimit} characters once Slack's &, < and > are escaped`;
  const kinds = secretsIn(text, scan);
  if (!kinds) return "Hedge could not check it for secrets";
  if (kinds.length) return `it looks like it holds a ${kinds.join(", ")}`;
  return undefined;
}
