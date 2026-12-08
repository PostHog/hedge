import { randomBytes, timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import { defaultLinkHosts, isDnsHostname, linkLabelLimit, postLengthLimit, renderPost, renderPostLink, type PostLink } from "../../../slack-router/slack-text.ts";
import { markLifetimeMs } from "../../../slack-router/store.ts";
import { secretKinds } from "../../base/hooks/secret-guard.ts";
import type { Mark } from "./marker.ts";

export type ReplyToken = { eventId: string; team: string; user: string; expiresAt: number; threadUrl?: string; threadTitle?: string; statusKey?: string };
export type ReplyTokens = Record<string, ReplyToken>;
export type ReplyGrant = { token: string; expiresAt: number; fresh: boolean };
export const verbosities = ["quiet", "updates", "live"] as const;
export type Verbosity = (typeof verbosities)[number];
export type AgentWrite = "react" | "status";
export type AgentAbilities = { agentReactions: boolean; status: boolean };
export type Owned = { team: string; user: string };
export type SecretScan = (text: string) => string[];

export const replySocketName = "reply.sock";
export const replyBodyLimit = 16 * 1024;
export const replyWaitMs = 20_000;
export const unknownOutcome = "outcome unknown — check the Slack thread before posting again";
export const untitledThread = "Open thread";

const tokenPattern = /^[0-9a-f]{64}$/;
const statusKeyPattern = /^[a-f0-9]{16,64}$/;
const controlCharacters = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;
const allControlCharacters = /[\x00-\x1f\x7f]/g;
const anyControlCharacter = /[\x00-\x1f\x7f]/;
const statusControlCharacters = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;
const loneSurrogates = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const threadHosts = ["app.t3.codes"];
const percentEscape = /%[0-9a-fA-F]{2}/;
const anyPercent = /%([0-9a-fA-F]{2})/g;
const barePercent = /%(?![0-9a-fA-F]{2})/g;
const decodePasses = 5;

export const isReplyToken = (value: unknown): value is string => typeof value === "string" && tokenPattern.test(value);
export const newReplyToken = () => randomBytes(32).toString("hex");
export const isStatusKey = (value: unknown): value is string => typeof value === "string" && statusKeyPattern.test(value);
export const newStatusKey = () => randomBytes(16).toString("hex");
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
  };
}

export const wellFormed = (text: string) => text.replace(loneSurrogates, "");

function linkLabel(title: string | undefined) {
  const plain = wellFormed((title ?? "").replace(allControlCharacters, " ")).trim();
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

export function threadLink({ threadUrl, threadTitle }: ReplyToken, clean: (text: string) => boolean): PostLink | undefined {
  const safe = (text: string, strict = false) => percentDecoded(text, strict)?.every(clean) === true;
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

const stopsHttpsScan = /[\s<>|[\]`"']/;
const slackLabeledLink = /<https:\/\/[^<>|\s]+\|([^<>]*)>/gi;
const slackBareUrl = /<(https:\/\/[^<>|\s]+)>/gi;
const markdownLabeledLink = /\[([^[\]\n]+)\]\(https:\/\/(?:[^\s<>|[\]`()]|\([^\s<>|[\]`()]*\))+\)/gi;
const unescapeSlack = (value: string) => value.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
const visibleSlack = (mrkdwn: string) => unescapeSlack(mrkdwn.replace(slackLabeledLink, "$1").replace(slackBareUrl, "$1"));
const visibleMarkdown = (text: string) =>
  unescapeSlack(
    text
      .replace(markdownLabeledLink, (_, label: string) => label.replaceAll("\t", ""))
      .replace(slackLabeledLink, (_, label: string) => label.replaceAll("\t", "")),
  );

function decodedUrlForms(url: string): string[] | undefined {
  const full = percentDecoded(url, false);
  if (full) return full;
  const forms = [url];
  for (let pass = 0; pass <= decodePasses; pass += 1) {
    const current = forms.at(-1)!;
    const next = current.replace(anyPercent, (_, hex: string) => {
      const byte = Number.parseInt(hex, 16);
      return byte < 0x80 ? String.fromCharCode(byte) : "\ufffd";
    });
    if (next === current) return forms;
    forms.push(next);
  }
  return undefined;
}

function renderedVariants(text: string, base: string | undefined): string[] | undefined {
  const variants = new Set<string>([text, visibleMarkdown(text)]);
  if (base !== undefined) {
    variants.add(base);
    variants.add(visibleSlack(base));
    variants.add(visibleMarkdown(base));
  }
  const hosts = new Set(defaultLinkHosts);
  const scheme = /https:\/\//gi;
  for (let match = scheme.exec(text); match !== null; match = scheme.exec(text)) {
    const at = match.index;
    let end = at + 8;
    let balance = 0;
    for (; end < text.length; end += 1) {
      const char = text[end]!;
      if (stopsHttpsScan.test(char)) break;
      if (char === "(") balance += 1;
      else if (char === ")") {
        if (balance === 0) break;
        balance -= 1;
      }
    }
    const raw = text.slice(at, end).replaceAll("&amp;", "&");
    const parsed = URL.parse(raw);
    const sources = parsed && parsed.href !== raw ? [raw, parsed.href] : [raw];
    for (const source of sources) {
      const forms = decodedUrlForms(source);
      if (!forms) return undefined;
      for (const form of forms) {
        variants.add(form);
        if (form !== source) {
          const normalized = URL.parse(form);
          if (normalized) variants.add(normalized.href);
        }
      }
    }
    if (parsed && isDnsHostname(parsed.hostname)) hosts.add(parsed.hostname);
    scheme.lastIndex = end;
  }
  if (hosts.size > defaultLinkHosts.length) {
    const wide = renderPost(text, [...hosts]);
    if (wide !== undefined) {
      variants.add(wide);
      variants.add(visibleSlack(wide));
    }
  }
  return [...variants];
}

const containsToken = (text: string, tokens: string[]) => {
  const lower = text.toLowerCase();
  return tokens.some((token) => lower.includes(token));
};

export function holdsToken(text: string, tokens: string[]) {
  if (tokens.length === 0) return false;
  const variants = renderedVariants(text, renderPost(text));
  return !variants || variants.some((candidate) => containsToken(candidate, tokens));
}

function secretsIn(text: string, scan: SecretScan): string[] | undefined {
  try {
    return scan(text);
  } catch {
    return undefined;
  }
}

export const holdsSecret = (text: string, scan: SecretScan = secretKinds) => secretsIn(text, scan)?.length !== 0;

export function replyProblem(text: string, scan: SecretScan = secretKinds): string | undefined {
  if (controlCharacters.test(text)) return "it holds control characters";
  const rendered = renderPost(text);
  if (!rendered) return `it is empty, or longer than ${postLengthLimit} characters once rendered for Slack`;
  const variants = renderedVariants(text, rendered);
  if (!variants) return "Hedge could not check it for secrets";
  const found = new Set<string>();
  for (const candidate of variants) {
    const kinds = secretsIn(candidate, scan);
    if (!kinds) return "Hedge could not check it for secrets";
    for (const kind of kinds) found.add(kind);
  }
  if (found.size) return `it looks like it holds a ${[...found].join(", ")}`;
  return undefined;
}

export const statusProblem = (text: string, scan: SecretScan = secretKinds): string | undefined => (statusControlCharacters.test(text) ? "it holds control characters" : replyProblem(text, scan));
