import { randomUUID } from "node:crypto";
import { SlackTrouble } from "./slack.ts";
import { safeSlice } from "../../../slack-router/shortcuts.ts";
import { fromBase64Url, threadOptionLimits, toBase64Url, type HubToRouter, type RouterWriteAction, type ThreadOption, type UserPermissions, type WriteAction, type WriteErrorCode, type Written } from "../../../slack-router/wire.ts";
import type { AgentAbilities } from "./reply.ts";

export type RouterPairing = { router: string; team: string; credential: string; signingKey: string; signingPrivateKey: string };
export type RouterFollow = {
  pairing: RouterPairing;
  admit: (event: Record<string, unknown>, ended: AbortSignal, claim: () => Promise<boolean>, eventId: string) => Promise<(() => void) | void>;
  link?: RouterLink;
  listThreads?: (query: string, replyableOnly?: boolean) => Promise<ThreadOption[] | undefined>;
  listAllowed?: () => Promise<boolean>;
  allowTargets?: boolean;
  forwardStarts?: boolean;
  ready?: () => void;
  onPermissions?: () => void;
  onTerminalEnd?: (reason: "superseded" | "re-pair") => void;
  renew: (credential: string) => Promise<boolean>;
  grant?: () => Promise<"ok" | "retry" | "refused">;
  log: (line: string) => void;
  now: () => number;
  every: (work: () => void, ms: number) => () => void;
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  stop: AbortSignal;
  halt?: AbortSignal;
};
export type RouterEnd = "stopped" | "refused" | "re-pair" | "superseded" | "no-claims";
export type RouterWrite = (eventId: string, write: WriteAction) => Promise<Written | undefined>;
export type AgentRouterWrite = (eventId: string, write: RouterWriteAction) => Promise<Written | undefined>;
export type RouterLink = ReturnType<typeof routerLink>;

export const writeWaitMs = 18_000;
export const claimSettleMs = 5_000;
const unknownOutcome: Written = { ok: false, code: "unavailable", unknown: true };
export const notConnected: Extract<Written, { ok: false }> = { ok: false, code: "unavailable", message: "the hub is not connected to the router" };
const writeErrors: WriteErrorCode[] = ["denied", "not_in_channel", "rate_limited", "invalid", "unavailable"];
const noAbilities: AgentAbilities = { agentReactions: false, status: false };
const tooOld = (what: string): Written => ({ ok: false, code: "unavailable", message: `the router is too old to take ${what}, so Hedge sent nothing; its operator must update it` });
export const noThreadMute: Written = { ok: false, code: "denied", message: "the router does not support unmuting threads yet" };
export const noReplyEdit: Written = { ok: false, code: "denied", message: "the router does not support editing replies yet" };
export const noBroadcast: Written = { ok: false, code: "denied", message: "the router does not support channel posts yet" };
export const noAllowTargets: Extract<Written, { ok: false }> = { ok: false, code: "denied", message: "the router does not support additional destinations yet" };
export const noChannelThreads: Extract<Written, { ok: false }> = { ok: false, code: "denied", message: "the router does not support replying to threads under a channel grant yet" };
export type RouterFeatures = { threadMute: boolean; replyEdit: boolean; broadcast: boolean; statusRetire: boolean; allowTargets: boolean; channelThreads: boolean };
const noFeatures: RouterFeatures = { threadMute: false, replyEdit: false, broadcast: false, statusRetire: false, allowTargets: false, channelThreads: false };
export const isSlackTs = (value: unknown): value is string => typeof value === "string" && /^\d{1,13}\.\d{6}$/.test(value);
export const notAfter = (earlier: string, later: string) => earlier.padStart(20, "0") <= later.padStart(20, "0");

function unsupported(action: RouterWriteAction, can: AgentAbilities, features: RouterFeatures): Written | undefined {
  if (action.action === "agent-react" && !can.agentReactions) return tooOld("reactions from T3 threads");
  if (action.action === "status" && !can.status) return tooOld("status messages");
  if (action.action === "unmute" && !features.threadMute) return noThreadMute;
  if (action.action === "edit" && !features.replyEdit) return noReplyEdit;
  if (action.action === "post" && action.broadcast === true && !features.broadcast) return noBroadcast;
  if (action.action === "post" && action.threadTs !== undefined && !features.channelThreads) return noChannelThreads;
  if (action.action === "ephemeral" && action.broadcastButton === true && !features.broadcast) return noBroadcast;
  if (action.action === "ephemeral" && action.revokeButton === true && !features.allowTargets) return noAllowTargets;
  if (action.action === "retire-status" && !features.statusRetire) return tooOld("retiring status messages");
  return undefined;
}

function wireAction(action: RouterWriteAction, features: RouterFeatures): RouterWriteAction {
  if (action.action === "post") return { action: "post", text: action.text, ...(action.link ? { link: action.link } : {}), ...(action.broadcast === true ? { broadcast: true } : {}), ...(action.retireStatusKey !== undefined && features.statusRetire ? { retireStatusKey: action.retireStatusKey } : {}), ...(action.threadTs !== undefined ? { threadTs: action.threadTs } : {}) };
  if (action.action === "ephemeral") return { action: "ephemeral", parts: action.parts, ...(action.muteButton === true && features.threadMute ? { muteButton: true } : {}), ...(action.broadcastButton === true ? { broadcastButton: true } : {}), ...(action.revokeButton === true && features.allowTargets ? { revokeButton: true as const } : {}) };
  return action;
}

export function routerLink() {
  let send: ((frame: string) => boolean) | undefined;
  let takesWrites = false;
  let visibleReplies = false;
  let permissionsKnown = false;
  let toldOld = false;
  let abilities = noAbilities;
  let features = noFeatures;
  const waiting = new Map<string, { resolve: (written: Written) => void; limit: ReturnType<typeof setTimeout> }>();
  const settle = (requestId: string, written: Written) => {
    const waiter = waiting.get(requestId);
    if (!waiter) return;
    waiting.delete(requestId);
    clearTimeout(waiter.limit);
    waiter.resolve(written);
  };
  const write: AgentRouterWrite = (eventId, action) => {
    if (send && !takesWrites) return Promise.resolve(undefined);
    const sending = send;
    if (!sending) return Promise.resolve(notConnected);
    const refused = unsupported(action, abilities, features);
    if (refused) return Promise.resolve(refused);
    const sent = wireAction(action, features);
    const requestId = randomUUID();
    return new Promise((resolve) => {
      waiting.set(requestId, { resolve, limit: setTimeout(() => settle(requestId, unknownOutcome), writeWaitMs) });
      if (!sending(JSON.stringify({ type: "write", requestId, id: eventId, ...sent }))) settle(requestId, notConnected);
    });
  };
  return {
    write,
    takesWrites: () => takesWrites,
    visibleReplies: () => takesWrites && visibleReplies,
    abilities: (): AgentAbilities => abilities,
    threadMute: () => takesWrites && features.threadMute,
    replyEdit: () => takesWrites && features.replyEdit,
    broadcast: () => takesWrites && features.broadcast,
    statusRetire: () => takesWrites && features.statusRetire,
    allowTargets: () => takesWrites && features.allowTargets,
    channelThreads: () => takesWrites && features.channelThreads,
    permissionsKnown: () => takesWrites && permissionsKnown,
    permitted(permissions: UserPermissions) {
      const changed = visibleReplies !== permissions.visibleReplies;
      visibleReplies = permissions.visibleReplies;
      permissionsKnown = true;
      return changed;
    },
    opened(sender: (frame: string) => boolean, writes: boolean, can: AgentAbilities = noAbilities, offered: Partial<RouterFeatures> = {}) {
      [send, takesWrites, visibleReplies, permissionsKnown, abilities, features] = [sender, writes, false, false, writes ? can : noAbilities, writes ? { ...noFeatures, ...offered } : noFeatures];
      const tell = !writes && !toldOld;
      toldOld ||= !writes;
      return tell;
    },
    closed() {
      [send, takesWrites, visibleReplies, permissionsKnown, abilities, features] = [undefined, false, false, false, noAbilities, noFeatures];
      for (const requestId of [...waiting.keys()]) settle(requestId, unknownOutcome);
    },
    answered: (requestId: string, written: Written) => settle(requestId, written.ok && !features.replyEdit ? { ok: true } : written),
  };
}

const knownRouterMessages = new Set([
  "Slack did not answer cleanly; check the thread before posting again",
  "Slack may hold this status message already, so the router does not post it again",
  "the status message is gone from Slack, so the router does not post it again",
  "the status message was retired after your reply; pass --keep-status on an interim reply to keep updating it",
  "muted by owner",
  "thread was muted again after this unmute",
  "the router did not get the database answer for unmute; retry with the same unmuteKey",
  "that message was not posted by Hedge in this thread (or is older than 32 days)",
  "the message is gone from Slack",
  "that status message is no longer live, so the router does not edit it",
  "channel posts are not allowed for this thread",
  "channel posts are not allowed for this thread, so this channel-shared reply cannot be edited",
  "Slack rate-limited status edits; wait before retrying",
  "Slack rate-limited edits; wait before retrying",
  "Slack rate-limited this write; wait before retrying",
  "access revoked by owner",
  "this grant only allows posting and editing replies",
  "that message was not posted by this Hedge thread under a grant here (or is older than 32 days)",
  "this token only allows posting in its own Slack thread",
  "this grant only allows posting in its own Slack thread; omit --thread-ts, pass the thread's root ts, or use a channel grant token to post elsewhere",
  "this channel grant only allows top-level posts; request a new channel grant to reply in threads",
]);
const knownRouterMessagePatterns = [
  /^the router allows at most \d{1,6} (?:posts|reply edits|agent reactions|feedback writes|people mentioned) per Slack mark$/,
  /^the router allows at most \d{1,6} writes per minute per person$/,
  /^the router allows at most \d{1,6} writes at once per hub$/,
  /^the router is at its \d{1,6} in-flight writes limit$/,
  /^the router allows at most \d{1,6} status edits per minute(?: per person)?$/,
  /^the status took its \d{1,6} edits$/,
  /^wait \d{1,6}(?:\.\d{1,3})? seconds between status edits$/,
  /^Slack rate-limited this write; wait \d{1,6} seconds before retrying$/,
];
const knownRouterMessage = (value: unknown): string | undefined =>
  typeof value === "string" && (knownRouterMessages.has(value) || knownRouterMessagePatterns.some((pattern) => pattern.test(value))) ? value : undefined;

function writtenOf(frame: Record<string, unknown>): Written {
  if (frame.ok === true && frame.unknown !== true) return isSlackTs(frame.ts) ? { ok: true, ts: frame.ts } : { ok: true };
  const code = writeErrors.find((known) => known === frame.code);
  if (frame.ok !== false || !code) return unknownOutcome;
  const message = knownRouterMessage(frame.message);
  return { ok: false, code, ...(message ? { message } : {}), ...(frame.unknown === true ? { unknown: true } : {}) };
}

const quietLimitMs = 120_000;
const queueLimit = 1_000;
const queueBytesLimit = 16 * 1024 * 1024;
const healthyAfterMs = 30_000;
const firstRetryMs = 1_000;
const lastRetryMs = 5 * 60_000;
const terminal = {
  "re-pair": "the router no longer accepts this hub's pairing, so this hub stops taking its marks. Run hedge slack-trigger pair on this hub to pair it again.",
  superseded: "another pairing of your Slack account took over, so this hub stops taking its marks. Run hedge slack-trigger pair on this hub to pair it again.",
  "no-claims": "the router is too old to hand each mark to one hub, so this hub starts nothing from it until the router is updated.",
} as const;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === "string" && value.length > 0;

const requestIdPattern = /^[A-Za-z0-9_.:-]{1,64}$/;
export const threadListLimits = { running: 2, query: 200 };
const controlCharacters = /[\u0000-\u001f\u007f-\u009f]/g;
const optionText = (value: unknown, max: number, gap: string) => (typeof value === "string" ? safeSlice(value.replace(controlCharacters, gap).toWellFormed(), max).trim() : "");

export function sanitizedOptions(options: unknown): ThreadOption[] {
  const kept = new Map<string, ThreadOption>();
  for (const option of Array.isArray(options) ? options : []) {
    if (kept.size >= threadOptionLimits.options) break;
    const value = isRecord(option) ? optionText(option.value, threadOptionLimits.value, "") : "";
    const label = isRecord(option) ? optionText(option.label, threadOptionLimits.label, " ") : "";
    if (value && label && !kept.has(value)) kept.set(value, { value, label });
  }
  return [...kept.values()];
}

function readFrame(text: string): Record<string, unknown> | undefined {
  try {
    const frame: unknown = JSON.parse(text);
    return isRecord(frame) && isText(frame.type) ? frame : undefined;
  } catch {
    return undefined;
  }
}

type Session = { ready: boolean; healthy: boolean; end?: keyof typeof terminal };

function connect(deps: RouterFollow, signing: CryptoKey, credential: () => string, renewed: (credential: string) => void): Promise<Session> {
  const { pairing, log, now } = deps;
  const session: Session = { ready: false, healthy: false };
  const socket = new WebSocket(new URL("/hub", pairing.router));
  const ended = new AbortController();
  let challenged = false;
  let proved = false;
  let heard = now();
  let readyAt: number | undefined;
  let busySince: number | undefined;
  let waiting = 0;
  let waitingBytes = 0;
  let queue = Promise.resolve();
  let claiming: { id: string; answer: (granted: boolean) => void; refuse: (error: Error) => void } | undefined;
  let fenced = false;
  let serverShortcuts = false;
  let listing = 0;
  let refusing = 0;
  const answerClaim = (granted: boolean | Error) => {
    const held = claiming;
    claiming = undefined;
    if (granted instanceof Error) held?.refuse(granted);
    else held?.answer(granted);
  };
  ended.signal.addEventListener("abort", () => answerClaim(false));
  const claim = (id: string) => () =>
    new Promise<boolean>((resolve, reject) => {
      if (ended.signal.aborted || claiming || fenced) return resolve(false);
      claiming = { id, answer: resolve, refuse: reject };
      send({ type: "claim", id });
    });
  const send = (frame: HubToRouter) => socket.readyState === WebSocket.OPEN && socket.send(JSON.stringify(frame));
  function end() {
    ended.abort();
    socket.close();
  }
  const drain = new AbortController();
  const terminate = () => {
    ended.abort();
    (socket as WebSocket & { terminate(): void }).terminate();
  };
  const drop = (why: string) => {
    if (!ended.signal.aborted) log(`shared Slack app: ${why}; connecting again`);
    end();
  };
  let settle = () => {};
  const inOrder = (work: () => Promise<void>, bytes: number) => {
    if (waiting >= queueLimit) return drop(`more than ${queueLimit} marks wait for their check`);
    if (waitingBytes + bytes > queueBytesLimit) return drop("the marks that wait for their check hold more than 16 MiB");
    waiting += 1;
    waitingBytes += bytes;
    queue = queue
      .then(async () => {
        if (ended.signal.aborted) return;
        busySince = now();
        await work();
      })
      .catch((error) => drop(error instanceof SlackTrouble ? error.message : "Hedge could not check a mark"))
      .finally(() => {
        waiting -= 1;
        waitingBytes -= bytes;
        busySince = undefined;
        settle();
      });
  };
  const onEvent = async (frame: Record<string, unknown>) => {
    if (!isText(frame.id) || !isText(frame.team) || !isRecord(frame.event)) return drop("the router sent an event Hedge cannot read");
    const afterAck = frame.team === pairing.team ? await deps.admit(frame.event, ended.signal, claim(frame.id), frame.id) : undefined;
    send({ type: "ack", id: frame.id });
    afterAck?.();
    if (fenced) end();
  };
  const listThreads = deps.link ? deps.listThreads : undefined;
  const refuseList = async (requestId: string) => {
    if (refusing >= threadListLimits.running) return;
    refusing += 1;
    try {
      const allowed = !ended.signal.aborted && (await Promise.resolve().then(() => deps.listAllowed?.() ?? true).catch(() => false));
      if (allowed && !ended.signal.aborted) send({ type: "threads-list", requestId, options: [] });
    } finally {
      refusing -= 1;
    }
  };
  const warm = async (list: (query: string) => Promise<ThreadOption[] | undefined>) => {
    if (listing >= threadListLimits.running) return;
    listing += 1;
    try {
      await list("");
    } catch {
    } finally {
      listing -= 1;
    }
  };
  const answerThreads = async (requestId: string, query: string, replyableOnly: boolean, list: (query: string, replyableOnly?: boolean) => Promise<ThreadOption[] | undefined>) => {
    if (listing >= threadListLimits.running || query.length > threadListLimits.query) return refuseList(requestId);
    listing += 1;
    try {
      const options = await Promise.resolve().then(() => list(query, replyableOnly)).then((listed) => (listed === undefined ? undefined : sanitizedOptions(listed)), () => []);
      if (options !== undefined && !ended.signal.aborted) send({ type: "threads-list", requestId, options });
    } finally {
      listing -= 1;
    }
  };
  const onRenewed = async (frame: Record<string, unknown>) => {
    if (isText(frame.credential) && (await deps.renew(frame.credential))) return renewed(frame.credential);
    log("shared Slack app: the router sent a renewed credential that is not for this hub, so the hub keeps the one it has");
  };
  const stalled = () => busySince !== undefined && now() - busySince >= quietLimitMs;
  const watch = () => {
    if (stalled()) drop("a mark's check took more than 2 minutes");
    else if (now() - heard >= quietLimitMs) drop("the router stopped answering");
    settle();
  };
  const stopWatching = deps.every(watch, 30_000);
  const opened = (writes: boolean, can: AgentAbilities, offered: RouterFeatures) => {
    if (deps.link?.opened((frame) => socket.readyState === WebSocket.OPEN && (socket.send(frame), true), writes, can, offered)) log("shared Slack app: the router is too old to send Hedge's feedback, so this hub takes its marks without :eyes: or replies until the router is updated");
  };
  const permitted = (permissions: UserPermissions) => {
    if (deps.link?.permitted(permissions)) log(`shared Slack app: replies from T3 threads in Slack are ${permissions.visibleReplies ? "on" : "off"}`);
    deps.onPermissions?.();
  };
  const stopped = () => {
    fenced = true;
    if (deps.halt?.aborted) return terminate();
    deps.halt?.addEventListener("abort", terminate, { once: true });
    deps.sleep(claimSettleMs, drain.signal).then(terminate, () => {});
    if (!claiming) end();
  };
  deps.stop.addEventListener("abort", stopped);
  socket.addEventListener("ping" as keyof WebSocketEventMap, () => void (heard = now()));
  socket.onopen = () => send({ type: "hello", credential: credential(), signingKey: pairing.signingKey, ...(deps.link ? { writes: true as const, threadMute: true as const, replyEdit: true as const, broadcast: true as const, statusRetire: true as const } : {}), ...(listThreads ? { shortcuts: true as const } : {}), ...(listThreads && deps.forwardStarts ? { forwardStarts: true as const } : {}), ...(deps.link && listThreads && deps.allowTargets ? { allowTargets: true as const, channelThreads: true as const } : {}) });
  socket.onmessage = (message) => {
    heard = now();
    const text = String(message.data);
    const bytes = Buffer.byteLength(text);
    const frame = readFrame(text);
    if (!frame) return drop("the router sent a message Hedge cannot read");
    if (frame.type === "re-pair" || frame.type === "superseded") return void ((session.end = frame.type), deps.onTerminalEnd?.(frame.type), end());
    if (frame.type === "challenge" && !challenged && isText(frame.nonce)) {
      const nonce = frame.nonce;
      challenged = true;
      return inOrder(async () => {
        send({ type: "proof", signature: toBase64Url(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, signing, fromBase64Url(nonce))) });
        proved = true;
      }, bytes);
    }
    if (frame.type === "ready" && proved && !session.ready && frame.claims !== true) return void ((session.end = "no-claims"), end());
    if (frame.type === "ready" && proved && !session.ready) {
      session.ready = true;
      readyAt = now();
      serverShortcuts = frame.shortcuts === true && !!listThreads;
      log(`shared Slack app: connected to the shared Slack app at ${new URL(pairing.router).origin}`);
      const allowTargets = frame.allowTargets === true && frame.writes === true && frame.replyEdit === true && serverShortcuts && deps.allowTargets === true;
      opened(frame.writes === true, { agentReactions: frame.agentReactions === true, status: frame.status === true }, { threadMute: frame.threadMute === true, replyEdit: frame.replyEdit === true, broadcast: frame.broadcast === true, statusRetire: frame.statusRetire === true, allowTargets, channelThreads: allowTargets && frame.channelThreads === true });
      if (serverShortcuts && listThreads) void warm(listThreads);
      return void deps.ready?.();
    }
    if (frame.type === "claimed" && session.ready && frame.id === claiming?.id && frame.granted === false && frame.retryable === true) return answerClaim(new Error("the router could not record the mark's claim, so it hands the mark over again"));
    if (frame.type === "claimed" && session.ready && frame.id === claiming?.id && typeof frame.granted === "boolean") return answerClaim(frame.granted);
    if (frame.type === "written" && session.ready && isText(frame.requestId)) return deps.link?.answered(frame.requestId, writtenOf(frame));
    if (frame.type === "permissions" && session.ready && !!deps.link?.takesWrites() && isPermissions(frame.permissions)) return permitted(frame.permissions);
    if (frame.type === "list-threads" && session.ready && listThreads && serverShortcuts && (frame.replyableOnly === undefined || (frame.replyableOnly === true && Boolean(deps.link?.allowTargets())))) return void (typeof frame.requestId === "string" && requestIdPattern.test(frame.requestId) && typeof frame.query === "string" && answerThreads(frame.requestId, frame.query, frame.replyableOnly === true, listThreads));
    if (frame.type === "event" && session.ready) return inOrder(() => onEvent(frame), bytes);
    if (frame.type === "renewed" && session.ready) return inOrder(() => onRenewed(frame), bytes);
    drop("the router answered out of order");
  };
  return new Promise((resolve) => {
    let closed = false;
    settle = () => {
      if (!closed || (waiting > 0 && !stalled() && !deps.stop.aborted)) return;
      stopWatching();
      resolve(session);
    };
    socket.onclose = () => {
      deps.link?.closed();
      session.healthy = readyAt !== undefined && now() - readyAt >= healthyAfterMs;
      deps.stop.removeEventListener("abort", stopped);
      deps.halt?.removeEventListener("abort", terminate);
      drain.abort();
      if (!ended.signal.aborted && session.ready) log("shared Slack app: the router closed the connection; connecting again");
      ended.abort();
      closed = true;
      settle();
    };
  });
}

function pause(deps: RouterFollow, ms: number) {
  return new Promise<void>((resolve) => {
    const done = () => resolve();
    deps.stop.addEventListener("abort", done, { once: true });
    void deps.sleep(ms).then(() => {
      deps.stop.removeEventListener("abort", done);
      resolve();
    });
  });
}

const isPermissions = (value: unknown): value is UserPermissions => isRecord(value) && Object.keys(value).length === 1 && typeof value.visibleReplies === "boolean";

export async function followRouter(deps: RouterFollow): Promise<RouterEnd> {
  const signing = await crypto.subtle.importKey("pkcs8", fromBase64Url(deps.pairing.signingPrivateKey), { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  let credential = deps.pairing.credential;
  let failures = 0;
  let unreachable = false;
  let checked = true;
  while (!deps.stop.aborted) {
    const grant = checked ? "ok" : ((await deps.grant?.()) ?? "ok");
    if (grant === "refused") return "refused";
    if (deps.stop.aborted) break;
    checked = false;
    if (grant === "retry") {
      failures += 1;
      await pause(deps, Math.min(lastRetryMs, firstRetryMs * 2 ** (failures - 1)));
      continue;
    }
    const session = await connect(deps, signing, () => credential, (renewed) => void (credential = renewed));
    if (session.end) {
      deps.log(`shared Slack app: ${terminal[session.end]}`);
      return session.end;
    }
    if (deps.stop.aborted) break;
    failures = session.healthy ? 1 : failures + 1;
    if (!session.ready && !unreachable) deps.log(`shared Slack app: could not connect to the router at ${new URL(deps.pairing.router).origin}; trying again`);
    unreachable = !session.ready;
    const ceiling = Math.min(lastRetryMs, firstRetryMs * 2 ** (failures - 1));
    await pause(deps, Math.round(ceiling / 2 + (ceiling / 2) * Math.random()));
  }
  return "stopped";
}
