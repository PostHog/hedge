import { chmodSync, lstatSync, mkdirSync, unlinkSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { agentReactions, type AgentReaction, type RouterWriteAction, type WriteErrorCode, type Written } from "../../../slack-router/wire.ts";
import type { PostLink } from "../../../slack-router/slack-text.ts";
import { boundedText, holdsSecret, holdsToken, holdsTokenOf, holdsValue, isReplyToken, isStatusKey, isUnmuteKey, newerToken, newerTokenHint, replyBodyLimit, replyProblem, replySocketPath, statusProblem, threadLink, tokenEntry, tokenHash, tokenFree, unmuteKeyShape, verbosityAllows, writeCauses, type AgentWrite, type Owned, type ReplyToken, type ReplyTokens, type SecretScan, type Verbosity } from "./reply.ts";
import { allowEventPrefix } from "../../../slack-router/events.ts";
import { isSlackTs, noAllowTargets, noBroadcast, noChannelThreads, noReplyEdit, noThreadMute, type AgentRouterWrite } from "./router-source.ts";
import { hubSecretValues } from "./hub-secrets.ts";
import { replyGrantsOf, replyTokensOf, trustStoredTokens } from "./trigger.ts";

export type ReplyLink = { write: AgentRouterWrite; takesWrites: () => boolean; visibleReplies: () => boolean; threadMute?: () => boolean; replyEdit?: () => boolean; broadcast?: () => boolean; statusRetire?: () => boolean; allowTargets?: () => boolean; channelThreads?: () => boolean };
export type ReplyServerDeps = { home: string; stateDir: string; statePath: string; paired: Owned; stillPaired: () => Promise<boolean>; link: ReplyLink; now: () => number; log: (line: string) => void; scan?: SecretScan; verbosity?: Verbosity; allowConsented?: () => Promise<boolean> };
export type ReplyServer = { path: string; stop(): void };

const socketPathLimit = 104;
const idleSeconds = 25;

export class ReplySocketRefused extends Error {}

export function refuseLinks(home: string, target: string) {
  const inside = relative(home, target);
  if (!inside || inside.startsWith("..") || isAbsolute(inside)) throw new ReplySocketRefused(`${target} is not inside ${home}`);
  let path = home;
  for (const part of inside.split("/")) {
    path = join(path, part);
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) throw new ReplySocketRefused(`${path} is a link`);
  }
}

function privateFolder(home: string, stateDir: string, path: string) {
  if (Buffer.byteLength(path) > socketPathLimit) throw new ReplySocketRefused(`${path} is longer than a socket path may be`);
  refuseLinks(home, path);
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  refuseLinks(home, path);
  chmodSync(stateDir, 0o700);
  const folder = lstatSync(stateDir);
  if (!folder.isDirectory() || folder.uid !== process.getuid?.() || (folder.mode & 0o777) !== 0o700) throw new ReplySocketRefused(`${stateDir} is not a folder only you can open`);
}

async function connectError(path: string): Promise<string | undefined> {
  try {
    (await Bun.connect({ unix: path, socket: { data() {} } })).end();
    return undefined;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code ?? String(error);
  }
}

async function clearStale(path: string) {
  const found = lstatSync(path, { throwIfNoEntry: false });
  if (!found) return;
  if (!found.isSocket()) throw new ReplySocketRefused(`${path} is not a socket, so Hedge leaves it alone`);
  const error = await connectError(path);
  if (error === undefined) throw new ReplySocketRefused(`another program answers on ${path}`);
  if (error === "ENOENT") return;
  if (error !== "ECONNREFUSED") throw new ReplySocketRefused(`Hedge could not tell whether a program answers on ${path} (${error}), so it leaves it alone`);
  unlinkSync(path);
}

const refusal = (status: number, message: string) => Response.json({ ok: false, code: "invalid", message }, { status });
const refused = (code: WriteErrorCode, message: string): Written => ({ ok: false, code, message });
const noWrites = refused("unavailable", "the hub is not connected to a router that takes writes");

type Kind = "reply" | "unmute" | "edit" | AgentWrite;
type Field = "text" | "emoji" | "unmuteKey";
type Asked = { token: string; value: string; ts?: string; broadcast?: true; keepStatus?: true; threadTs?: string };

const kinds: Record<string, Kind> = { "/reply": "reply", "/react": "react", "/status": "status", "/unmute": "unmute", "/edit": "edit" };
const fieldOf: Record<Kind, Field> = { reply: "text", react: "emoji", status: "text", unmute: "unmuteKey", edit: "text" };
const fieldName: Record<Field, string> = { text: "a text", emoji: "an emoji", unmuteKey: "an unmuteKey" };
const answered = "Hedge answers only POST /reply, /react, /status, /unmute and /edit";
const doneWord: Record<Kind, string> = { reply: "posted", react: "added", status: "written", unmute: "unmuted", edit: "edited" };
const logName: Record<Kind, string> = { reply: "slack-reply", react: "slack-reply react", status: "slack-reply status", unmute: "slack-reply unmute", edit: "slack-reply edit" };
const isAgentWrite = (kind: Kind): kind is AgentWrite => kind === "react" || kind === "status";
const hintedCodes: WriteErrorCode[] = ["denied", "rate_limited"];
const isAgentReaction = (value: string): value is AgentReaction => agentReactions.some((reaction) => reaction === value);
const verbosityRefusal = (kind: AgentWrite, verbosity: Verbosity) =>
  kind === "react" ? `slack.verbosity is ${verbosity}, so T3 threads add no reactions in Slack; it must be updates or live` : `slack.verbosity is ${verbosity}, so T3 threads write no status message in Slack; it must be live`;

const replyKeys = new Set(["token", "text", "broadcast", "keepStatus", "threadTs"]);

function keysProblem(kind: Kind, value: Record<string, unknown>): string | undefined {
  const field = fieldOf[kind];
  const names = Object.keys(value);
  const keys = names.sort().join(",");
  if (kind === "edit") return keys === ["text", "token", "ts"].sort().join(",") ? undefined : "the request must hold a token, a ts and a text and nothing else";
  if (kind === "reply" && Object.hasOwn(value, "broadcast") && Object.hasOwn(value, "threadTs")) return "the request cannot hold both broadcast and threadTs";
  if (kind === "reply" && (Object.hasOwn(value, "broadcast") || Object.hasOwn(value, "keepStatus") || Object.hasOwn(value, "threadTs"))) {
    return Object.hasOwn(value, "token") && Object.hasOwn(value, "text") && names.every((name) => replyKeys.has(name))
      ? undefined
      : "the request must hold a token, a text, and optional broadcast, keepStatus or threadTs fields and nothing else";
  }
  return keys === [field, "token"].sort().join(",") ? undefined : `the request must hold a token and ${fieldName[field]} and nothing else`;
}

async function askedOf(request: Request, kind: Kind): Promise<Asked | string> {
  const field = fieldOf[kind];
  let body: string | undefined;
  try {
    body = request.body ? await boundedText(request.body) : "";
  } catch {
    return "Hedge could not read the request";
  }
  if (body === undefined) return `the request is larger than ${replyBodyLimit / 1024} KiB`;
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    return "the request is not JSON";
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return `the request must hold a token and ${fieldName[field]} and nothing else`;
  const fields = value as Record<string, unknown>;
  const keys = keysProblem(kind, fields);
  if (keys) return keys;
  const { token, [field]: asked, ts, broadcast, keepStatus, threadTs } = fields;
  if (!isReplyToken(token)) return "the token is not 64 lowercase hexadecimal characters";
  if (typeof asked !== "string") return `the ${field} is not a string`;
  if (kind === "edit" && !isSlackTs(ts)) return "the ts is not a Slack message timestamp, such as 1700000000.123456";
  if (Object.hasOwn(fields, "broadcast") && broadcast !== true) return "broadcast must be true when it is given";
  if (Object.hasOwn(fields, "keepStatus") && keepStatus !== true) return "keepStatus must be true when it is given";
  if (Object.hasOwn(fields, "threadTs") && !isSlackTs(threadTs)) return "the threadTs is not a Slack message timestamp, such as 1700000000.123456";
  return { token, value: asked, ...(isSlackTs(ts) ? { ts } : {}), ...(broadcast === true ? { broadcast: true as const } : {}), ...(keepStatus === true ? { keepStatus: true as const } : {}), ...(isSlackTs(threadTs) ? { threadTs } : {}) };
}

const mediaType = (request: Request) => (request.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();

function shapeProblem(kind: Kind, { token, value }: Asked, deps: ReplyServerDeps): string | undefined {
  if (kind === "react") return isAgentReaction(value) ? undefined : `the emoji is not one of ${agentReactions.join(", ")}`;
  if (kind === "unmute") return !isUnmuteKey(value) ? `the unmuteKey is not ${unmuteKeyShape}` : token.toLowerCase().includes(value) ? "the unmuteKey is part of a reply token" : undefined;
  if (holdsToken(value, [token])) return "it holds a reply token";
  return kind === "status" || kind === "edit" ? statusProblem(value, deps.scan) : replyProblem(value, deps.scan);
}

function storedTokenProblem(kind: Kind, value: string, stored: string[]): string | undefined {
  if (kind === "react" || kind === "unmute") return undefined;
  return holdsTokenOf(value, stored) ? "it holds a reply token" : undefined;
}

async function answer(request: Request, deps: ReplyServerDeps, stopping: () => boolean): Promise<Response> {
  const path = new URL(request.url).pathname;
  const kind = Object.hasOwn(kinds, path) ? kinds[path] : undefined;
  if (!kind) return refusal(404, answered);
  if (request.method !== "POST") return refusal(405, answered);
  if (mediaType(request) !== "application/json") return refusal(415, "the request must be application/json");
  const verbosity = deps.verbosity ?? "quiet";
  if (isAgentWrite(kind) && !verbosityAllows(verbosity, kind)) return Response.json(refused("denied", verbosityRefusal(kind, verbosity)), { status: 403 });
  const asked = await askedOf(request, kind);
  if (typeof asked === "string") return refusal(400, asked);
  let target: WrittenFor | undefined;
  const result = await posted(kind, asked, request.signal, deps, stopping, (found) => (target = found));
  if ("rejected" in result) return deps.log(`${logName[kind]}: refused, ${result.rejected}${writtenFor(target)}`), refusal(400, result.rejected);
  deps.log(`${logName[kind]}: ${result.ok ? doneWord[kind] : `${result.code}${result.unknown ? ", outcome unknown" : ""}`}${writtenFor(target)}`);
  return Response.json(result.ok ? { ok: true, ...(isSlackTs(result.ts) ? { ts: result.ts } : {}) } : result);
}

function withHint(written: Written, held: ReplyTokens, entry: ReplyToken, now: number, activePairing?: string): Written {
  if (written.ok || !hintedCodes.includes(written.code) || tokenFree(written.message) || !newerToken(held, entry, now, activePairing)) return written;
  return { ...written, message: `${written.message || writeCauses[written.code]} (${newerTokenHint})` };
}

function hubSecretsOf(home: string): string[] | undefined {
  try {
    return hubSecretValues(home);
  } catch {
    return undefined;
  }
}

type WrittenFor = { entry: ReplyToken; link?: PostLink };

function writtenFor(target: WrittenFor | undefined) {
  if (!target) return "";
  const threads = [target.entry.threadKey && `Slack thread ${target.entry.threadKey}`, target.link && `T3 thread ${target.link.url}`].filter(Boolean);
  return `, for ${threads.length ? threads.join(" and ") : `Slack event ${target.entry.eventId}`}`;
}

async function posted(kind: Kind, { token, value, ts, broadcast, keepStatus, threadTs }: Asked, ended: AbortSignal, deps: ReplyServerDeps, stopping: () => boolean, found: (target: WrittenFor) => void): Promise<Written | { rejected: string }> {
  if (stopping()) return refused("unavailable", "the Slack trigger on the hub is stopping");
  const paired = await deps.stillPaired();
  const { trusted: held, stored } = replyGrantsOf(deps.statePath);
  const entry = tokenEntry(held, token);
  if (!entry || entry.team !== deps.paired.team || entry.user !== deps.paired.user || deps.now() >= entry.expiresAt) return refused("denied", "the token is unknown, expired, or from another pairing");
  found({ entry });
  const isAllow = entry.eventId.startsWith(allowEventPrefix);
  const needsFingerprint = kind === "edit" || (kind === "reply" && broadcast === true);
  const otherPairing = isAllow
    ? !deps.paired.fingerprint || entry.pairing !== deps.paired.fingerprint
    : deps.paired.fingerprint && (needsFingerprint ? entry.pairing !== deps.paired.fingerprint : entry.pairing && entry.pairing !== deps.paired.fingerprint);
  if (!paired || otherPairing) return refused("denied", "the hub was paired again since this token was made");
  const problem = shapeProblem(kind, { token, value, ts, broadcast }, deps);
  if (problem) return { rejected: problem };
  const leaked = storedTokenProblem(kind, value, stored);
  if (leaked) return { rejected: leaked };
  if (isAllow && ((kind !== "reply" && kind !== "edit") || (kind === "reply" && (broadcast === true || keepStatus === true)))) return refused("denied", "this additional-destination token allows only posting and editing replies");
  if (!isAllow && kind === "reply" && threadTs !== undefined) return refused("denied", "this token only allows posting in its own Slack thread");
  if (isAllow && !(await (deps.allowConsented?.() ?? Promise.resolve(false)).catch(() => false))) return refused("denied", "Send to Hedge thread is off on this hub");
  if (kind === "status" && !isStatusKey(entry.statusKey)) return refused("denied", "this token has no status message, because a Hedge before status messages made it; use the token of a newer mark");
  if (!deps.link.takesWrites()) return noWrites;
  if (!deps.link.visibleReplies()) return refused("denied", "visible replies are off for you");
  if (ended.aborted || stopping()) return refused("unavailable", "the request ended before Hedge sent it");
  if (isAllow && deps.link.allowTargets?.() !== true) return noAllowTargets;
  if (kind === "reply" && threadTs !== undefined && deps.link.channelThreads?.() !== true) return noChannelThreads;
  if (kind === "unmute" && deps.link.threadMute?.() !== true) return noThreadMute;
  if (kind === "edit" && deps.link.replyEdit?.() !== true) return noReplyEdit;
  if (kind === "reply" && broadcast && deps.link.broadcast?.() !== true) return noBroadcast;
  const write = async (action: RouterWriteAction) => withHint((await deps.link.write(entry.eventId, action)) ?? noWrites, replyTokensOf(deps.statePath), entry, deps.now(), deps.paired.fingerprint);
  const clean = (shown: string) => !holdsToken(shown, [token]) && !holdsTokenOf(shown, stored) && !holdsSecret(shown, deps.scan);
  const carriesNoText = (kind === "react" && isAgentReaction(value)) || kind === "unmute";
  const hubSecrets = carriesNoText ? [] : hubSecretsOf(deps.home);
  if (!hubSecrets) return { rejected: "Hedge could not check it for secrets" };
  const link = carriesNoText ? undefined : threadLink(entry, (shown) => clean(shown) && !holdsValue(shown, hubSecrets));
  found({ entry, ...(link ? { link } : {}) });
  if (kind === "react" && isAgentReaction(value)) return write({ action: "agent-react", emoji: value });
  if (kind === "unmute") return write({ action: "unmute", unmuteKey: tokenHash(value).slice(0, 32) });
  if (holdsValue(value, hubSecrets)) return { rejected: "it holds one of the hub's secrets" };
  const shown = link ? { link } : {};
  if (kind === "status" && isStatusKey(entry.statusKey)) return write({ action: "status", statusKey: entry.statusKey, text: value, ...shown });
  if (kind === "edit" && ts) return write({ action: "edit", ts, text: value, ...shown });
  const retire = !isAllow && !keepStatus && isStatusKey(entry.statusKey) && deps.link.statusRetire?.() === true ? { retireStatusKey: entry.statusKey } : {};
  return write({ action: "post", text: value, ...shown, ...(broadcast ? { broadcast: true as const } : {}), ...retire, ...(threadTs ? { threadTs } : {}) });
}

export async function serveReplies(deps: ReplyServerDeps): Promise<ReplyServer> {
  const path = replySocketPath(deps.stateDir);
  privateFolder(deps.home, deps.stateDir, path);
  trustStoredTokens(deps.statePath);
  await clearStale(path);
  let stopping = false;
  const mask = process.umask(0o177);
  let server: ReturnType<typeof Bun.serve>;
  try {
    server = Bun.serve({ unix: path, maxRequestBodySize: 2 * replyBodyLimit, fetch: (request, listening) => (listening.timeout(request, idleSeconds), answer(request, deps, () => stopping)) });
  } finally {
    process.umask(mask);
  }
  chmodSync(path, 0o600);
  const served = lstatSync(path).ino;
  return {
    path,
    stop() {
      if (stopping) return;
      stopping = true;
      void server.stop(true);
      const left = lstatSync(path, { throwIfNoEntry: false });
      if (left?.isSocket() && left.ino === served) unlinkSync(path);
    },
  };
}
