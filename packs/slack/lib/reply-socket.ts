import { chmodSync, lstatSync, mkdirSync, unlinkSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import type { WriteErrorCode, Written } from "../../../slack-router/wire.ts";
import { boundedText, holdsSecret, holdsToken, isReplyToken, replyBodyLimit, replyProblem, replySocketPath, threadLink, tokenEntry, type Owned, type SecretScan } from "./reply.ts";
import type { RouterWrite } from "./router-source.ts";
import { replyTokensOf } from "./trigger.ts";

export type ReplyLink = { write: RouterWrite; takesWrites: () => boolean; visibleReplies: () => boolean };
export type ReplyServerDeps = { home: string; stateDir: string; statePath: string; paired: Owned; stillPaired: () => Promise<boolean>; link: ReplyLink; now: () => number; log: (line: string) => void; scan?: SecretScan };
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

type Asked = { token: string; text: string };

async function askedOf(request: Request): Promise<Asked | string> {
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
  if (typeof value !== "object" || value === null || Array.isArray(value) || Object.keys(value).sort().join(",") !== "text,token") return "the request must hold a token and a text and nothing else";
  const { token, text } = value as Record<string, unknown>;
  if (!isReplyToken(token)) return "the token is not 64 lowercase hexadecimal characters";
  if (typeof text !== "string") return "the text is not a string";
  return { token, text };
}

const mediaType = (request: Request) => (request.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();

async function answer(request: Request, deps: ReplyServerDeps, stopping: () => boolean): Promise<Response> {
  if (new URL(request.url).pathname !== "/reply") return refusal(404, "Hedge answers only POST /reply");
  if (request.method !== "POST") return refusal(405, "Hedge answers only POST /reply");
  if (mediaType(request) !== "application/json") return refusal(415, "the request must be application/json");
  const asked = await askedOf(request);
  if (typeof asked === "string") return refusal(400, asked);
  const problem = holdsToken(asked.text, [asked.token, ...Object.keys(replyTokensOf(deps.statePath))]) ? "it holds a reply token" : replyProblem(asked.text, deps.scan);
  if (problem) return refusal(400, problem);
  const written = await posted(asked, request.signal, deps, stopping);
  deps.log(`slack-reply: ${written.ok ? "posted" : `${written.code}${written.unknown ? ", outcome unknown" : ""}`}`);
  return Response.json(written);
}

async function posted({ token, text }: Asked, ended: AbortSignal, deps: ReplyServerDeps, stopping: () => boolean): Promise<Written> {
  if (stopping()) return refused("unavailable", "the Slack trigger on the hub is stopping");
  const paired = await deps.stillPaired();
  const held = replyTokensOf(deps.statePath);
  const entry = tokenEntry(held, token);
  if (!entry || entry.team !== deps.paired.team || entry.user !== deps.paired.user || deps.now() >= entry.expiresAt) return refused("denied", "the token is unknown, expired, or from another pairing");
  if (!paired) return refused("denied", "the hub was paired again since this token was made");
  if (!deps.link.takesWrites()) return noWrites;
  if (!deps.link.visibleReplies()) return refused("denied", "visible replies are off for you");
  if (ended.aborted || stopping()) return refused("unavailable", "the request ended before Hedge sent it");
  const link = threadLink(entry, (shown) => !holdsToken(shown, [token, ...Object.keys(held)]) && !holdsSecret(shown, deps.scan));
  return (await deps.link.write(entry.eventId, { action: "post", text, ...(link ? { link } : {}) })) ?? noWrites;
}

export async function serveReplies(deps: ReplyServerDeps): Promise<ReplyServer> {
  const path = replySocketPath(deps.stateDir);
  privateFolder(deps.home, deps.stateDir, path);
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
