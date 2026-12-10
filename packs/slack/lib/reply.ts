import { createHash, randomBytes } from "node:crypto";
import { join } from "node:path";
import { inspectPost, linkLabelLimit, postLengthLimit, renderPost, renderPostLink, type PostLink } from "../../../slack-router/slack-text.ts";
import { markLifetimeMs } from "../../../slack-router/wire.ts";
import { secretKinds } from "../../base/hooks/secret-guard.ts";
import type { Mark } from "./marker.ts";

export type ReplyToken = { eventId: string; team: string; user: string; expiresAt: number; threadUrl?: string; threadTitle?: string; statusKey?: string; threadKey?: string; seq?: number; pairing?: string };
export type ReplyTokens = Record<string, ReplyToken>;
export type ReplyGrant = { token: string; expiresAt: number; fresh: boolean };
export const verbosities = ["quiet", "updates", "live"] as const;
export type Verbosity = (typeof verbosities)[number];
export type AgentWrite = "react" | "status";
export type AgentAbilities = { agentReactions: boolean; status: boolean };
export type Owned = { team: string; user: string; fingerprint?: string };
export type SecretScan = (text: string) => string[];

export const replySocketName = "reply.sock";
export const replyBodyLimit = 16 * 1024;
export const replyWaitMs = 20_000;
export const unknownOutcome = "outcome unknown — check the Slack thread before posting again";
export const untitledThread = "Open thread";
export const mutedByOwner = "muted by owner";
export const mutedAgain = "thread was muted again after this unmute";
export const tokenFreeRefusals = [
  mutedByOwner,
  mutedAgain,
  "channel posts are not allowed for this thread",
  "channel posts are not allowed for this thread, so this channel-shared reply cannot be edited",
  "that message was not posted by Hedge in this thread (or is older than 32 days)",
  "the message is gone from Slack",
  "the status message is gone from Slack, so the router does not post it again",
  "the status message was retired after your reply; pass --keep-status on an interim reply to keep updating it",
  "that status message is no longer live, so the router does not edit it",
  "access revoked by owner",
  "this grant only allows posting and editing replies",
  "that message was not posted by this Hedge thread under a grant here (or is older than 32 days)",
  "this token only allows posting in its own Slack thread",
  "this grant only allows posting in its own Slack thread; omit --thread-ts, pass the thread's root ts, or use a channel grant token to post elsewhere",
  "this channel grant only allows top-level posts; request a new channel grant to reply in threads",
  "the router does not support replying to threads under a channel grant yet",
];
const tokenFreeLimits = [
  /^Slack rate-limited /,
  /^the router allows at most \d{1,6} writes per minute per person$/,
  /^the router allows at most \d{1,6} writes at once per hub$/,
  /^the router is at its \d{1,6} in-flight writes limit$/,
  /^the router allows at most \d{1,6} status edits per minute(?: per person)?$/,
  /^the status took its \d{1,6} edits$/,
  /^wait \d{1,6}(?:\.\d{1,3})? seconds between status edits$/,
];
export const tokenFree = (message: string | undefined) => message !== undefined && (tokenFreeRefusals.includes(message) || tokenFreeLimits.some((limit) => limit.test(message)));
export const replyTokenFolder = ".local/state/hedge/reply-tokens";
export const newerTokenHint = "a newer reply token exists for this thread; use the token from the latest Slack follow-up prompt";
export const writeCauses: Record<string, string> = {
  denied: "the router refused it: the mark is older than 25 hours, the hub was paired again, or visible replies are off for you",
  not_in_channel: "Hedge's Slack app is not in that channel. Invite Hedge to the channel first",
  rate_limited: "Slack or the router limits how often Hedge posts. Read the Slack thread before you try again",
  invalid: "the router found it not valid",
  unavailable: "the router could not reach Slack",
};

const tokenPattern = /^[0-9a-f]{64}$/;
const statusKeyPattern = /^[a-f0-9]{16,64}$/;
const unmuteKeyPattern = /^[a-f0-9]{32}$/;
const controlCharacters = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;
const allControlCharacters = /[\x00-\x1f\x7f]/g;
const formatCharacters = /(?![\u200C\u200D])\p{Cf}/gu;
const anyControlCharacter = /[\x00-\x1f\x7f]/;
const statusControlCharacters = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;
const loneSurrogates = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const threadHosts = ["app.t3.codes"];
const percentEscape = /%[0-9a-fA-F]{2}/;
const barePercent = /%(?![0-9a-fA-F]{2})/g;
const decodePasses = 5;

export const isReplyToken = (value: unknown): value is string => typeof value === "string" && tokenPattern.test(value);
export const newReplyToken = () => randomBytes(32).toString("hex");
export const isStatusKey = (value: unknown): value is string => typeof value === "string" && statusKeyPattern.test(value);
export const newStatusKey = () => randomBytes(16).toString("hex");
export const isUnmuteKey = (value: unknown): value is string => typeof value === "string" && unmuteKeyPattern.test(value);
export const newUnmuteKey = () => randomBytes(16).toString("hex");
export const unmuteKeyShape = "32 lowercase hexadecimal characters";
export const replySocketPath = (stateDir: string) => join(stateDir, replySocketName);
export const isVerbosity = (value: unknown): value is Verbosity => verbosities.some((verbosity) => verbosity === value);

const lowestVerbosity: Record<AgentWrite, Verbosity> = { react: "updates", status: "live" };
export const verbosityAllows = (verbosity: Verbosity, write: AgentWrite) => verbosities.indexOf(verbosity) >= verbosities.indexOf(lowestVerbosity[write]);

export function effectiveVerbosity(asked: Verbosity, can: AgentAbilities): Verbosity {
  if (asked === "live" && can.agentReactions && can.status) return "live";
  return asked !== "quiet" && can.agentReactions ? "updates" : "quiet";
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === "string" && value.length > 0;

function tokenOf(value: unknown): ReplyToken | undefined {
  if (!isRecord(value) || !isText(value.eventId) || !isText(value.team) || !isText(value.user) || typeof value.expiresAt !== "number" || !Number.isFinite(value.expiresAt)) return undefined;
  return {
    eventId: value.eventId, team: value.team, user: value.user, expiresAt: value.expiresAt,
    ...(isText(value.threadUrl) ? { threadUrl: value.threadUrl } : {}),
    ...(isText(value.threadTitle) ? { threadTitle: value.threadTitle } : {}),
    ...(isStatusKey(value.statusKey) ? { statusKey: value.statusKey } : {}),
    ...(isText(value.threadKey) ? { threadKey: value.threadKey } : {}),
    ...(isTokenSeq(value.seq) ? { seq: value.seq } : {}),
    ...(isText(value.pairing) ? { pairing: value.pairing } : {}),
  };
}

export const isTokenSeq = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;

export function newerToken(tokens: ReplyTokens, entry: ReplyToken, now: number, activePairing?: string): boolean {
  const { threadKey, seq, pairing } = entry;
  if (!threadKey || seq === undefined || !pairing) return false;
  if (activePairing !== undefined && pairing !== activePairing) return false;
  return Object.values(tokens).some((other) => other.threadKey === threadKey && other.pairing === pairing && other.team === entry.team && other.user === entry.user && other.expiresAt > now && other.seq !== undefined && other.seq > seq);
}

export const wellFormed = (text: string) => text.replace(loneSurrogates, "");

function linkLabel(title: string | undefined) {
  const plain = wellFormed((title ?? "").replace(allControlCharacters, " ").replace(formatCharacters, "")).trim();
  if (!plain) return untitledThread;
  return plain.length <= linkLabelLimit ? plain : `${wellFormed(plain.slice(0, linkLabelLimit - 1))}…`;
}

function percentDecoded(text: string, strict: boolean): string[] | undefined {
  const forms = [text];
  for (let pass = 0; pass <= decodePasses; pass += 1) {
    const current = forms.at(-1)!;
    if (!strict && !percentEscape.test(current)) return forms;
    let next: string;
    try {
      next = decodeURIComponent(strict ? current : current.replace(barePercent, "%25"));
    } catch {
      return undefined;
    }
    if (next === current) return forms;
    forms.push(next);
  }
  return undefined;
}

export const cleanText = (text: string, clean: (text: string) => boolean, strict = false) => percentDecoded(text, strict)?.every(clean) === true;

export function threadLink({ threadUrl, threadTitle }: Pick<ReplyToken, "threadUrl" | "threadTitle">, clean: (text: string) => boolean): PostLink | undefined {
  const safe = (text: string, strict = false) => cleanText(text, clean, strict);
  if (!threadUrl || anyControlCharacter.test(threadUrl)) return undefined;
  const parsed = URL.parse(threadUrl);
  if (!parsed || !safe(threadUrl, true) || !safe(parsed.href, true)) return undefined;
  const label = linkLabel(threadTitle);
  const link = { url: parsed.href, label: threadTitle && safe(threadTitle) && safe(label) ? label : untitledThread };
  return renderPostLink(link, threadHosts) ? link : undefined;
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

export const tokenHash = (token: string) => createHash("sha256").update(token.toLowerCase()).digest("hex");

export function tokenEntry(tokens: ReplyTokens, token: string): ReplyToken | undefined {
  const hash = tokenHash(token);
  return Object.hasOwn(tokens, hash) ? tokens[hash] : undefined;
}

export async function boundedText(stdin: ReadableStream<Uint8Array>, limit = replyBodyLimit): Promise<string | undefined> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = stdin.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) return undefined;
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
}

const slackLabeledLink = /<https:\/\/[^<>|\s]+\|([^<>]*)>/gi;
const slackBareUrl = /<(https:\/\/[^<>|\s]+)>/gi;
const unescapeSlack = (value: string) => value.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
const visibleSlack = (mrkdwn: string, before = "", after = "") =>
  unescapeSlack(mrkdwn.replace(slackLabeledLink, `${before}$1${after}`).replace(slackBareUrl, `${before}$1${after}`));

function renderedVariants(text: string, base: string | undefined): string[] | undefined {
  const variants = new Set<string>([text]);
  if (base !== undefined) {
    variants.add(base);
    variants.add(visibleSlack(base));
  }
  const inspected = inspectPost(text);
  if (inspected) {
    variants.add(inspected.mrkdwn);
    variants.add(visibleSlack(inspected.mrkdwn));
    variants.add(visibleSlack(inspected.mrkdwn, " ", ""));
    variants.add(visibleSlack(inspected.mrkdwn, "", " "));
    for (const source of inspected.urls) {
      const forms = percentDecoded(source, false);
      if (!forms) return undefined;
      for (const form of forms) {
        variants.add(form);
        if (form !== source) {
          const normalized = URL.parse(form);
          if (normalized) variants.add(normalized.href);
        }
      }
    }
  }
  return [...variants];
}

const everyFormatCharacter = /\p{Cf}/gu;
const base64Run = /[A-Za-z0-9+/_-]{11,}/g;
const hexRun = /[0-9a-fA-F]{16,}/g;
const reversed = (text: string) => [...text].reverse().join("");
const decodedRuns = (text: string) => [
  ...[...text.matchAll(base64Run)].flatMap(([run]) => [0, 1, 2, 3].map((shift) => Buffer.from(run.slice(shift), "base64").toString("latin1"))),
  ...[...text.matchAll(hexRun)].flatMap(([run]) => [0, 1].map((shift) => Buffer.from(run.slice(shift), "hex").toString("latin1"))),
];

function inspectedForms(text: string): string[] {
  const visible = text.replace(everyFormatCharacter, "");
  return [...new Set([text, visible, ...decodedRuns(visible), ...decodedRuns(visible.replace(/\s+/g, ""))])];
}

const formsOf = (text: string) => {
  const variants = renderedVariants(text, renderPost(text));
  return variants && [...new Set(variants.flatMap(inspectedForms))];
};

const tokenForms = (text: string) => {
  const forms = formsOf(text);
  return forms && [...forms, ...forms.map(reversed)];
};

const containsToken = (text: string, tokens: string[]) => {
  const lower = text.toLowerCase();
  return tokens.some((token) => lower.includes(token));
};

export function valueCandidates(text: string): string[] | undefined {
  const forms = formsOf(text);
  return forms && [...forms, ...forms.map((form) => reversed(form))];
}

export function holdsValue(text: string, values: string[]) {
  if (values.length === 0) return false;
  const candidates = valueCandidates(text);
  if (!candidates) return true;
  return values.some((value) => {
    const bytes = Buffer.from(value).toString("latin1");
    return candidates.some((candidate) => candidate.includes(value) || candidate.includes(bytes));
  });
}

const longHex = /[0-9a-fA-F]{64,}/g;

export function holdsTokenOf(text: string, hashes: string[]) {
  if (hashes.length === 0) return false;
  const forms = tokenForms(text);
  if (!forms) return true;
  const wanted = new Set(hashes);
  return forms.some((candidate) => [...candidate.matchAll(longHex)].some(([run]) => {
    for (let at = 0; at + 64 <= run.length; at++) {
      const window = run.slice(at, at + 64).toLowerCase();
      if (wanted.has(window) || wanted.has(tokenHash(window))) return true;
    }
    return false;
  }));
}

export function holdsToken(text: string, tokens: string[]) {
  if (tokens.length === 0) return false;
  const forms = tokenForms(text);
  return !forms || forms.some((candidate) => containsToken(candidate, tokens));
}

function secretsIn(text: string, scan: SecretScan): string[] | undefined {
  try {
    return scan(text);
  } catch {
    return undefined;
  }
}

export const holdsSecret = (text: string, scan: SecretScan = secretKinds) => inspectedForms(text).some((form) => secretsIn(form, scan)?.length !== 0);

export function replyProblem(text: string, scan: SecretScan = secretKinds): string | undefined {
  if (controlCharacters.test(text)) return "it holds control characters";
  const rendered = renderPost(text);
  if (!rendered) return `it is empty, or longer than ${postLengthLimit} characters once rendered for Slack`;
  const variants = renderedVariants(text, rendered);
  if (!variants) return "Hedge could not check it for secrets";
  const found = new Set<string>();
  for (const candidate of new Set(variants.flatMap(inspectedForms))) {
    const kinds = secretsIn(candidate, scan);
    if (!kinds) return "Hedge could not check it for secrets";
    for (const kind of kinds) found.add(kind);
  }
  if (found.size) return `it looks like it holds a ${[...found].join(", ")}`;
  return undefined;
}

export const statusProblem = (text: string, scan: SecretScan = secretKinds): string | undefined => (statusControlCharacters.test(text) ? "it holds control characters" : replyProblem(text, scan));
