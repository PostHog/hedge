import { randomUUID } from "node:crypto";
import type { Counts } from "./counts.ts";
import { allowRevokeElement, allowRevokeKeyOf } from "./allow-button.ts";
import { allowEventPrefix, dmShortcutEventPrefix, isSlackTs, shortcutEventPrefix } from "./events.ts";
import { channelPostsElement, channelPostsKeyOf } from "./channel-posts-button.ts";
import { messageMenuAccessory, removeOnlyMenu, statusBlockId } from "./message-menu.ts";
import { issuedAtOf, muteElement } from "./mute-button.ts";
import { eventKey, type createRoutes, type Person } from "./routes.ts";
import { retrySecondsOf, type SlackAnswer, type SlackCall } from "./slack-api.ts";
import { renderEphemeral, renderedPost, renderPostLink } from "./slack-text.ts";
import { type After, type AllowPost, type BotPost, type ClaimedEdit, isAllowMark, markLifetimeMs, type RecordedAllowPost, type RecordedBotPost, statusLifetimeMs, type StatusPlace, type StatusRow, type Store, type ThreadPlace, type WriteMark } from "./store.ts";
import type { AgentReaction, BotReaction, FrameSocket, RouterWriteAction, WriteFrame, Written } from "./wire.ts";

export const writeBudgetMs = 12_000;
export const movedChannelsLimit = 10_000;
export const writeLimits = { perSocket: 5, app: 20, perPersonPerMinute: 20, feedbackPerMark: 10, postsPerMark: 50, editsPerMark: 120, agentReactionsPerMark: 10, mentionsPerMark: 10 };
export const statusLimits = { editsPerStatus: 120, editCooldownMs: 5_000, updatesPerMinute: 30, updatesPerPersonPerMinute: 12 };
export type StatusLimits = typeof statusLimits;
export const hedgeSite = "https://posthog.github.io/hedge/";
export const siteLink = (path: "" | "slack/", content: "intro" | "home" | "reply") => `${hedgeSite}${path}?utm_source=slack&utm_content=${content}`;
export const hedgeLink = `<${siteLink("slack/", "reply").replaceAll("&", "&amp;")}|Hedge>`;
export const inviteHint = "\n_Invite Hedge to that channel for in-channel feedback._";
export const unknownDelivery: Failure = { ok: false, code: "unavailable", unknown: true, message: "Slack did not answer cleanly; check the thread before posting again" };
export const statusUnknown: Failure = { ok: false, code: "unavailable", unknown: true, message: "Slack may hold this status message already, so the router does not post it again" };
export const statusDeleted: Failure = { ok: false, code: "denied", message: "the status message is gone from Slack, so the router does not post it again" };
export const statusRetired: Failure = { ok: false, code: "denied", message: "the status message was retired after your reply; pass --keep-status on an interim reply to keep updating it" };
export const mutedByOwner: Failure = { ok: false, code: "denied", message: "muted by owner" };
export const mutedAgain: Failure = { ok: false, code: "denied", message: "thread was muted again after this unmute" };
export const unmuteUnknown: Failure = { ok: false, code: "unavailable", unknown: true, message: "the router did not get the database answer for unmute; retry with the same unmuteKey" };
export const notHedgePost: Failure = { ok: false, code: "denied", message: "that message was not posted by Hedge in this thread (or is older than 32 days)" };
export const messageGone: Failure = { ok: false, code: "denied", message: "the message is gone from Slack" };
export const statusNotLive: Failure = { ok: false, code: "denied", message: "that status message is no longer live, so the router does not edit it" };
export const channelPostsDenied: Failure = { ok: false, code: "denied", message: "channel posts are not allowed for this thread" };
export const broadcastEditDenied: Failure = { ok: false, code: "denied", message: "channel posts are not allowed for this thread, so this channel-shared reply cannot be edited" };
export const revokedByOwnerMessage = "access revoked by owner";
export const allowActionDeniedMessage = "this grant only allows posting and editing replies";
export const allowNotOwnedPostMessage = "that message was not posted by this Hedge thread under a grant here (or is older than 32 days)";
export const threadTargetDeniedMessage = "this token only allows posting in its own Slack thread";
export const allowThreadOnlyMessage = "this grant only allows posting in its own Slack thread; omit --thread-ts, pass the thread's root ts, or use a channel grant token to post elsewhere";
export const allowTopLevelOnlyMessage = "this channel grant only allows top-level posts; request a new channel grant to reply in threads";
export const revokedByOwner: Failure = { ok: false, code: "denied", message: revokedByOwnerMessage };
export const allowActionDenied: Failure = { ok: false, code: "denied", message: allowActionDeniedMessage };
export const allowNotOwnedPost: Failure = { ok: false, code: "denied", message: allowNotOwnedPostMessage };
export const threadTargetDenied: Failure = { ok: false, code: "denied", message: threadTargetDeniedMessage };
export const allowThreadOnly: Failure = { ok: false, code: "denied", message: allowThreadOnlyMessage };
export const allowTopLevelOnly: Failure = { ok: false, code: "denied", message: allowTopLevelOnlyMessage };
export const allowReceiptMs = 2_500;
export const rememberCapMs = 2_000;
const limited = (message: string): Failure => ({ ok: false, code: "rate_limited", message });
const ownRefusals = new WeakSet<Written>();
const own = (failure: Failure) => {
  ownRefusals.add(failure);
  return failure;
};
export const routerLimits = {
  posts: limited(`the router allows at most ${writeLimits.postsPerMark} posts per Slack mark`),
  edits: limited(`the router allows at most ${writeLimits.editsPerMark} reply edits per Slack mark`),
  agentReactions: limited(`the router allows at most ${writeLimits.agentReactionsPerMark} agent reactions per Slack mark`),
  feedback: limited(`the router allows at most ${writeLimits.feedbackPerMark} feedback writes per Slack mark`),
  mentions: limited(`the router allows at most ${writeLimits.mentionsPerMark} people mentioned per Slack mark`),
  perPersonPerMinute: own(limited(`the router allows at most ${writeLimits.perPersonPerMinute} writes per minute per person`)),
  perSocket: own(limited(`the router allows at most ${writeLimits.perSocket} writes at once per hub`)),
  app: limited(`the router is at its ${writeLimits.app} in-flight writes limit`),
};
export const isOwnRefusal = (written: Written) => !written.ok && (written.code === "invalid" || ownRefusals.has(written));
export const statusEditsPerMinute = (perMinute: number) => limited(`the router allows at most ${perMinute} status edits per minute`);
export const statusEditsPerPersonPerMinute = (perMinute: number) => own(limited(`the router allows at most ${perMinute} status edits per minute per person`));
export const slackHeldStatusEdits = limited("Slack rate-limited status edits; wait before retrying");
export const slackHeldEdits = limited("Slack rate-limited edits; wait before retrying");
export const slackRateLimited = (retryAfter: string | undefined) => limited(retryAfter && /^\d+$/.test(retryAfter) ? `Slack rate-limited this write; wait ${retrySecondsOf(retryAfter)} seconds before retrying` : "Slack rate-limited this write; wait before retrying");

const minute = 60_000;
const ok: Written = { ok: true };
const denied: Failure = { ok: false, code: "denied" };
const unavailable: Failure = { ok: false, code: "unavailable" };
const invalid: Failure = { ok: false, code: "invalid" };
export const quiet = { unfurl_links: false, unfurl_media: false, link_names: false, parse: "none" };
const maybeSent = new Set(["ambiguous", "internal_error", "fatal_error"]);
export const mayHaveSent = (answer: SlackAnswer) => answer.ok || maybeSent.has(answer.error);

type Writer = Person & { generation: number };
export type WriteFeatures = { threadMute: boolean; replyEdit?: boolean; broadcast?: boolean; statusRetire?: boolean; allowTargets?: boolean; channelThreads?: boolean };
export type QueueStatus = <T>(thread: ThreadPlace, signal: AbortSignal, work: () => Promise<T>) => Promise<T>;
type WriteOptions = { store: Store; slack: SlackCall; counts: Counts; routes: Pick<ReturnType<typeof createRoutes>, "isActive" | "isFenced">; now: () => number; monotonic: () => number; after: After; allowVisibleReplies: boolean; linkHosts: readonly string[]; statusLimits: StatusLimits; muteKey: Buffer; allowRevokeKey?: Buffer };
type Failure = Extract<Written, { ok: false }>;
type Thread = string | Failure;
type Prepared =
  | { action: "react" | "unreact"; emoji: BotReaction }
  | { action: "agent-react"; emoji: AgentReaction }
  | { action: "ephemeral"; text: string; muteButton: boolean; broadcastButton: boolean; revokeButton: boolean }
  | { action: "post"; text: string; link: string; broadcast: boolean; retireStatusKey?: string; threadTs?: string; mentions: string[] }
  | { action: "status"; statusKey: string; text: string; link: string; mentions: string[] }
  | { action: "retire-status"; statusKey: string }
  | { action: "edit"; ts: string; text: string; link: string; mentions: string[] }
  | { action: "unmute"; unmuteKey: string };
type Live = ((mark: WriteMark) => boolean) & { lapsed: () => Failure; gone: (signal: AbortSignal) => Promise<Failure> };
type Quota = "feedback" | "posts" | "edits" | "agentReactions";
type Used = Record<Quota, number> & { mentioned: ReadonlySet<string>; expiresAt: number; since: number; ended: boolean; revoked?: boolean };
type Message = { text: string; blocks: Record<string, unknown>[] };
type Attempt = { sent?: Written };
type EditTarget = { ts: string; markChannel: string; hasMute: boolean; createdAt: number };
type Buttons = { elements: Record<string, unknown>[]; channel?: string } | { failure: Failure };

const controlInStatus = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;
const quotas: Record<Quota, number> = { feedback: writeLimits.feedbackPerMark, posts: writeLimits.postsPerMark, edits: writeLimits.editsPerMark, agentReactions: writeLimits.agentReactionsPerMark };
const quotaOf = (prepared: Prepared): Quota => (prepared.action === "post" ? "posts" : prepared.action === "agent-react" ? "agentReactions" : "feedback");

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isNotInChannel = (answer: SlackAnswer) => !answer.ok && (answer.error === "not_in_channel" || answer.error === "channel_not_found");

function failureOf(answer: Extract<SlackAnswer, { ok: false }>): Failure {
  if (answer.error === "ratelimited") return slackRateLimited(answer.retryAfter);
  if (isNotInChannel(answer)) return { ok: false, code: "not_in_channel" };
  return unavailable;
}

const sentOrNot = (answer: SlackAnswer): Written => (answer.ok ? ok : maybeSent.has(answer.error) ? unknownDelivery : failureOf(answer));

export const messageOf = (text: string, footer: string, accessory?: Record<string, unknown>, blockId?: string): Message => ({
  text: `${text}\n${footer}`,
  blocks: [
    { type: "section", ...(blockId ? { block_id: blockId } : {}), expand: true, text: { type: "mrkdwn", text, verbatim: true }, ...(accessory ? { accessory } : {}) },
    { type: "context", elements: [{ type: "mrkdwn", text: footer, verbatim: true }] },
  ],
});

const replyMenu = (features: WriteFeatures, broadcast: boolean, hadMute = false) =>
  messageMenuAccessory({ broadcast: features.broadcast === true && !broadcast, mute: features.threadMute || hadMute });

const threadPlaceOf = (writer: Person, mark: WriteMark, thread: string): ThreadPlace => ({ team: writer.team, user: writer.user, channel: mark.channel, rootTs: thread || mark.ts });
const targetRootOf = (mark: WriteMark, thread: string) => (mark.mode === "channel" ? "" : thread || mark.ts);
const allowsUnderGrant = (prepared: Prepared) => (prepared.action === "post" && !prepared.broadcast && prepared.retireStatusKey === undefined) || prepared.action === "edit" || (prepared.action === "ephemeral" && !prepared.muteButton && !prepared.broadcastButton);
const threadQueueKey = ({ team, user, channel, rootTs }: ThreadPlace) => JSON.stringify([team, user, channel, rootTs]);
const channelKey = (team: string, channel: string) => JSON.stringify([team, channel]);

function refusedEdit(row: StatusRow | undefined, limits: StatusLimits): Failure {
  if (!row) return unavailable;
  if (row.state === "posting" || row.state === "ambiguous") return statusUnknown;
  if (row.state === "deleted") return statusDeleted;
  if (row.state === "retired") return statusRetired;
  if (row.edits >= limits.editsPerStatus) return { ok: false, code: "rate_limited", message: `the status took its ${limits.editsPerStatus} edits` };
  return { ok: false, code: "rate_limited", message: `wait ${limits.editCooldownMs / 1000} seconds between status edits` };
}

export { isSlackTs };
export const notAfter = (earlier: string, later: string) => earlier.padStart(20, "0") <= later.padStart(20, "0");

function parentOf(answer: Extract<SlackAnswer, { ok: true }>, channel: string, ts: string) {
  const message = answer.body.message;
  if (answer.body.channel !== channel || !isRecord(message) || message.ts !== ts) return undefined;
  if (message.thread_ts === undefined || message.thread_ts === ts) return "";
  return isSlackTs(message.thread_ts) && notAfter(message.thread_ts, ts) ? message.thread_ts : undefined;
}

export function within<T>(signal: AbortSignal, work: Promise<T>) {
  return new Promise<T>((resolve, reject) => {
    const abandon = () => reject(new Error("the write ran out of time"));
    if (signal.aborted) return abandon();
    signal.addEventListener("abort", abandon, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abandon));
  });
}

export function createWrites({ store, slack, counts, routes, now, monotonic, after, allowVisibleReplies, linkHosts, statusLimits: limits, muteKey, allowRevokeKey = allowRevokeKeyOf(muteKey) }: WriteOptions) {
  const channelPostsKey = channelPostsKeyOf(muteKey);
  const running = new Map<FrameSocket, number>();
  let runningInApp = 0;
  const recent = new Map<string, number[]>();
  const perMark = new Map<string, Used>();
  const resolving = new Map<string, Promise<Thread>>();
  const statusQueues = new Map<string, Promise<void>>();
  const movedChannels = new Map<string, { team: string; to: string; at: number }>();
  let statusUpdates: { at: number; person: string }[] = [];
  let statusBlockedUntil = 0;

  const holdEdits = (retryAfter: string | undefined) => (statusBlockedUntil = Math.max(statusBlockedUntil, monotonic() + retrySecondsOf(retryAfter) * 1000));

  const isLive = (socket: FrameSocket, writer: Writer) => routes.isActive(writer, socket) && !routes.isFenced(writer);

  const prepare = (write: RouterWriteAction | undefined): Prepared | undefined => {
    if (!write) return undefined;
    if (write.action === "react" || write.action === "unreact" || write.action === "agent-react" || write.action === "retire-status" || write.action === "unmute") return write;
    if (write.action === "ephemeral") {
      const text = renderEphemeral(write.parts, linkHosts);
      return text === undefined ? undefined : { action: "ephemeral", text, muteButton: write.muteButton === true, broadcastButton: write.broadcastButton === true, revokeButton: write.revokeButton === true };
    }
    const rendered = renderedPost(write.text, linkHosts);
    const link = write.link ? renderPostLink(write.link, linkHosts) : "";
    if (rendered === undefined || link === undefined || (write.action === "status" && controlInStatus.test(write.text))) return undefined;
    const { text, mentions } = rendered;
    if (write.action === "status") return { action: "status", statusKey: write.statusKey, text, link, mentions };
    if (write.action === "edit") return { action: "edit", ts: write.ts, text, link, mentions };
    return { action: "post", text, link, broadcast: write.broadcast === true, ...(write.retireStatusKey !== undefined ? { retireStatusKey: write.retireStatusKey } : {}), ...(write.threadTs !== undefined ? { threadTs: write.threadTs } : {}), mentions };
  };

  const admit = (socket: FrameSocket, writer: Writer) => {
    const personKey = eventKey(writer, "");
    const times = (recent.get(personKey) ?? []).filter((time) => monotonic() - time < minute);
    if ((running.get(socket) ?? 0) >= writeLimits.perSocket) return routerLimits.perSocket;
    if (runningInApp >= writeLimits.app) return routerLimits.app;
    if (times.length >= writeLimits.perPersonPerMinute) return routerLimits.perPersonPerMinute;
    recent.set(personKey, [...times, monotonic()]);
    running.set(socket, (running.get(socket) ?? 0) + 1);
    runningInApp += 1;
    return () => {
      runningInApp -= 1;
      const left = (running.get(socket) ?? 1) - 1;
      if (left > 0) running.set(socket, left);
      else running.delete(socket);
    };
  };

  const unused = (mark: WriteMark): Used => ({ feedback: 0, posts: 0, edits: 0, agentReactions: 0, mentioned: new Set(), expiresAt: mark.expiresAt, since: monotonic(), ended: false });

  const hasRoom = (writer: Writer, id: string, mark: WriteMark, quota: Quota) => (perMark.get(eventKey(writer, id)) ?? unused(mark))[quota] < quotas[quota];

  const charge = (writer: Writer, id: string, mark: WriteMark, quota: Quota) => {
    const key = eventKey(writer, id);
    const used = perMark.get(key) ?? unused(mark);
    if (!hasRoom(writer, id, mark, quota)) return false;
    perMark.set(key, { ...used, [quota]: used[quota] + 1 });
    return true;
  };

  const refusedMentions = (writer: Writer, id: string, mark: WriteMark, mentions: readonly string[], record = true): Failure | undefined => {
    const key = eventKey(writer, id);
    const used = perMark.get(key) ?? unused(mark);
    const added = mentions.filter((mention) => mention !== writer.user && !used.mentioned.has(mention));
    if (added.length === 0) return undefined;
    if (used.mentioned.size + added.length > writeLimits.mentionsPerMark) return routerLimits.mentions;
    if (record) perMark.set(key, { ...used, mentioned: new Set([...used.mentioned, ...added]) });
    return undefined;
  };

  const refund = (writer: Writer, id: string, quota: Quota) => {
    const key = eventKey(writer, id);
    const used = perMark.get(key);
    if (used) perMark.set(key, { ...used, [quota]: Math.max(0, used[quota] - 1) });
  };

  const end = async (writer: Writer, id: string, mark: WriteMark, signal: AbortSignal) => {
    const key = eventKey(writer, id);
    perMark.set(key, { ...(perMark.get(key) ?? unused(mark)), ended: true });
    await within(signal, store.answered(store.endMark(writer, id))).catch(() => undefined);
  };

  const endLocal = (person: Person, id: string, revoked = false) => {
    const key = eventKey(person, id);
    const existing = perMark.get(key);
    const base: Used = existing ?? { feedback: 0, posts: 0, edits: 0, agentReactions: 0, mentioned: new Set(), expiresAt: 0, since: monotonic(), ended: false };
    perMark.set(key, { ...base, ended: true, revoked: existing?.revoked === true || revoked, since: existing?.since ?? monotonic(), expiresAt: Math.max(existing?.expiresAt ?? 0, now() + markLifetimeMs) });
  };

  const deniedFor = async (socket: FrameSocket, writer: Writer, id: string, signal: AbortSignal): Promise<Failure> => {
    if (!isAllowMark(id) || !isLive(socket, writer)) return denied;
    if (perMark.get(eventKey(writer, id))?.revoked === true) return revokedByOwner;
    const revoked = await within(signal, store.answered(store.isRevokedAllowMark(writer, writer.generation, id))).catch(() => false);
    return revoked && isLive(socket, writer) ? revokedByOwner : denied;
  };

  const lookUpThread = async (writer: Writer, id: string, mark: WriteMark, signal: AbortSignal): Promise<Thread> => {
    const answer = await slack("reactions.get", { channel: mark.muteChannel, timestamp: mark.ts }, signal);
    if (!answer.ok) return failureOf(answer);
    const parent = parentOf(answer, mark.muteChannel, mark.ts);
    if (parent === undefined) return unavailable;
    await store.answered(store.resolveThread(writer, id, parent)).catch(() => undefined);
    return parent;
  };

  const threadOf = (writer: Writer, id: string, mark: WriteMark, signal: AbortSignal) => {
    if (mark.threadTs !== null) return Promise.resolve(mark.threadTs);
    const key = eventKey(writer, id);
    const pending = resolving.get(key) ?? lookUpThread(writer, id, mark, signal).finally(() => resolving.delete(key));
    resolving.set(key, pending);
    return within(signal, pending);
  };

  const gateOf = (writer: Writer, id: string, rootTs: string, signal: AbortSignal) => within(signal, store.answered(store.writeMark(writer, writer.generation, id, rootTs)));

  const revokeButtonOf = async (writer: Writer, id: string, features: WriteFeatures, signal: AbortSignal, live: Live): Promise<Buttons> => {
    if (features.allowTargets !== true || !isAllowMark(id)) return { failure: invalid };
    const gate = await gateOf(writer, id, "", signal).catch(() => null);
    if (gate === null) return { failure: unavailable };
    if (!gate) return { failure: await live.gone(signal) };
    return { channel: gate.muteChannel, elements: [allowRevokeElement(allowRevokeKey, { team: writer.team, user: writer.user, channel: gate.muteChannel, suffix: id.slice(allowEventPrefix.length), issuedAt: issuedAtOf(now()) })] };
  };

  const buttonsOf = async (writer: Writer, id: string, mark: WriteMark, thread: Thread, { muteButton, broadcastButton, revokeButton }: Extract<Prepared, { action: "ephemeral" }>, features: WriteFeatures, signal: AbortSignal, live: Live): Promise<Buttons> => {
    if (revokeButton) return revokeButtonOf(writer, id, features, signal, live);
    if (!(muteButton || broadcastButton) || !allowVisibleReplies || typeof thread !== "string") return { elements: [] };
    const place = threadPlaceOf(writer, mark, thread);
    const gate = await gateOf(writer, id, place.rootTs, signal).catch(() => null);
    if (gate === null) return { failure: unavailable };
    if (!gate) return { failure: await live.gone(signal) };
    if (!gate.visibleReplies || gate.muted) return { elements: [] };
    const canonical = { ...place, channel: gate.muteChannel };
    const issuedAt = issuedAtOf(now());
    return {
      channel: gate.muteChannel,
      elements: [...(muteButton ? [muteElement(muteKey, { place: canonical, epoch: gate.epoch, issuedAt })] : []), ...(broadcastButton ? [channelPostsElement(channelPostsKey, { place: canonical, epoch: gate.broadcastEpoch, muteEpoch: gate.epoch, allow: !gate.broadcastAllowed, issuedAt })] : [])],
    };
  };

  const withActions = (elements: Record<string, unknown>[]) => (text: string) => (elements.length > 0 ? { text, blocks: [{ type: "section", text: { type: "mrkdwn", text, verbatim: true } }, { type: "actions", elements }] } : { text });

  const receipt = async (writer: Writer, message: Record<string, unknown>, signal: AbortSignal) => {
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal.addEventListener("abort", abort, { once: true });
    const stop = after(allowReceiptMs, abort);
    try {
      const sent = await slack("chat.postMessage", { channel: writer.user, ...message, ...quiet }, controller.signal).catch(() => undefined);
      counts.wrote("allowReceipt", sent?.ok ? "ok" : "failed");
    } finally {
      stop();
      signal.removeEventListener("abort", abort);
    }
  };

  const ephemeral = async (writer: Writer, id: string, mark: WriteMark, thread: Thread, prepared: Extract<Prepared, { action: "ephemeral" }>, features: WriteFeatures, signal: AbortSignal, live: Live): Promise<Written> => {
    if (typeof thread !== "string" && thread.code !== "not_in_channel") return thread;
    const { text } = prepared;
    const buttons = await buttonsOf(writer, id, mark, thread, prepared, features, signal, live);
    if ("failure" in buttons) return buttons.failure;
    if (!live(mark)) return live.lapsed();
    const content = withActions(buttons.elements);
    const directText = prepared.revokeButton ? `For <#${buttons.channel ?? mark.muteChannel}>:\n${text}` : text;
    if (typeof thread === "string") {
      if (id.startsWith(dmShortcutEventPrefix)) {
        return sentOrNot(await slack("chat.postMessage", { channel: mark.muteChannel, thread_ts: thread, ...content(text), ...quiet }, signal));
      }
      const answer = await slack("chat.postEphemeral", { channel: buttons.channel ?? mark.muteChannel, user: writer.user, ...content(text), ...(thread ? { thread_ts: thread } : {}), ...quiet }, signal);
      if (answer.ok) {
        if (prepared.revokeButton && !mark.channel.startsWith("D") && !signal.aborted) await receipt(writer, content(directText), signal);
        return ok;
      }
      if (answer.error === "user_not_in_channel") await end(writer, id, mark, signal);
      if (!isNotInChannel(answer)) return failureOf(answer);
    }
    if (!live(mark)) return live.lapsed();
    const sent = sentOrNot(await slack("chat.postMessage", { channel: writer.user, ...content(directText + (mark.channel.startsWith("D") ? "" : inviteHint)), ...quiet }, signal));
    if (sent.ok) counts.add("dmFallback");
    return sent;
  };

  const visibleGateAt = async (writer: Writer, id: string, rootTs: string, signal: AbortSignal, live: Live): Promise<WriteMark | Failure> => {
    const gate = await gateOf(writer, id, rootTs, signal);
    if (!gate) return live.gone(signal);
    if (!gate.visibleReplies) return denied;
    if (!live(gate)) return live.lapsed();
    if (gate.muted) return mutedByOwner;
    return signal.aborted ? denied : gate;
  };

  const visibleGate = (writer: Writer, id: string, mark: WriteMark, thread: string, signal: AbortSignal, live: Live) => visibleGateAt(writer, id, targetRootOf(mark, thread), signal, live);

  const resolveChannelThread = async (channel: string, ts: string, signal: AbortSignal): Promise<{ rootTs: string } | { failure: Failure; retryableOnMove: boolean }> => {
    const answer = await slack("reactions.get", { channel, timestamp: ts }, signal);
    if (!answer.ok) {
      if (answer.error === "message_not_found") return { failure: messageGone, retryableOnMove: true };
      return { failure: failureOf(answer), retryableOnMove: isNotInChannel(answer) };
    }
    const parent = parentOf(answer, channel, ts);
    if (parent === undefined) return { failure: unavailable, retryableOnMove: true };
    return { rootTs: parent === "" ? ts : parent };
  };

  const channelThreadGate = async (writer: Writer, id: string, requestedTs: string, signal: AbortSignal, live: Live): Promise<{ gate: WriteMark; rootTs: string } | Failure> => {
    let initial = await visibleGateAt(writer, id, "", signal, live);
    if ("ok" in initial) return initial;
    if (!initial.includeThreads) return allowTopLevelOnly;
    for (let tryIndex = 0; tryIndex < 2; tryIndex += 1) {
      const lookIn = initial.muteChannel;
      const resolved = await resolveChannelThread(lookIn, requestedTs, signal);
      if ("failure" in resolved) {
        if (!resolved.retryableOnMove || tryIndex === 1) return resolved.failure;
        const moved = await visibleGateAt(writer, id, "", signal, live);
        if ("ok" in moved) return moved;
        if (moved.muteChannel === lookIn) return resolved.failure;
        initial = moved;
        continue;
      }
      const gate = await visibleGateAt(writer, id, resolved.rootTs, signal, live);
      if ("ok" in gate) return gate;
      if (gate.muteChannel === lookIn) return { gate, rootTs: resolved.rootTs };
      initial = gate;
    }
    return unavailable;
  };

  const postGate = async (writer: Writer, id: string, mark: WriteMark, thread: string, threadTs: string | undefined, signal: AbortSignal, live: Live): Promise<{ gate: WriteMark; rootTs: string } | Failure> => {
    const ownRootTs = targetRootOf(mark, thread);
    if (threadTs !== undefined && mark.mode === "channel") return channelThreadGate(writer, id, threadTs, signal, live);
    if (threadTs !== undefined && threadTs !== ownRootTs) {
      const checked = await visibleGateAt(writer, id, "", signal, live);
      return "ok" in checked ? checked : allowThreadOnly;
    }
    const gate = await visibleGateAt(writer, id, ownRootTs, signal, live);
    return "ok" in gate ? gate : { gate, rootTs: ownRootTs };
  };

  const withTs = (features: WriteFeatures, ts: unknown): Written => (features.replyEdit && isSlackTs(ts) ? { ok: true, ts } : ok);

  const young = (createdAt: number) => createdAt > now() - statusLifetimeMs;

  const capped = (work: Promise<unknown>, signal: AbortSignal) => {
    const recording = store.answered(work).then(
      () => true,
      () => {
        counts.wrote("botPost", "failed");
        return false;
      },
    );
    return new Promise<boolean>((resolve) => {
      const give = () => resolve(false);
      if (signal.aborted) return give();
      const stop = after(rememberCapMs, give);
      signal.addEventListener("abort", give, { once: true });
      void recording.then((saved) => {
        stop();
        signal.removeEventListener("abort", give);
        resolve(saved);
      });
    });
  };

  const remember = (post: BotPost, signal: AbortSignal) => capped(store.recordBotPost(post), signal);

  const rememberAllow = (post: AllowPost, signal: AbortSignal) => capped(store.recordAllowPost(post), signal);

  const footerOf = (writer: Writer, link: string) => `Sent from <@${writer.user}>'s ${hedgeLink}${link ? ` · ${link}` : ""}`;

  const retireLiveStatus = async (writer: Writer, channel: string, rootTs: string, statusKey: string, signal: AbortSignal): Promise<Written> => {
    if (signal.aborted) return unavailable;
    const budget = new AbortController();
    const abort = () => budget.abort();
    const stop = after(rememberCapMs, abort);
    signal.addEventListener("abort", abort, { once: true });
    try {
      const liveStatus = await within(budget.signal, store.answered(store.liveStatusByKey({ team: writer.team, user: writer.user, channel, rootTs, statusKey })));
      if (!liveStatus) return ok;
      const deleted = await slack("chat.delete", { channel, ts: liveStatus.statusTs }, budget.signal);
      if (deleted.ok || deleted.error === "message_not_found") {
        await within(budget.signal, store.answered(store.retireStatus({ team: writer.team, user: writer.user, channel: liveStatus.channel, rootTs, statusKey }, liveStatus.statusTs))).catch(() => undefined);
        await within(budget.signal, store.answered(store.deleteBotPost(writer.team, channel, liveStatus.statusTs))).catch(() => undefined);
        counts.wrote("statusRetire", "ok");
        return ok;
      }
      if (deleted.error === "ratelimited") counts.add("slackRateLimited");
      counts.wrote("statusRetire", "failed");
      return failureOf(deleted);
    } catch {
      counts.wrote("statusRetire", "failed");
      return unavailable;
    } finally {
      stop();
      signal.removeEventListener("abort", abort);
    }
  };

  const retireStatusAction = async (writer: Writer, id: string, mark: WriteMark, statusKey: string, signal: AbortSignal, live: Live): Promise<Written> => {
    if (!(allowVisibleReplies && mark.visibleReplies)) return denied;
    const thread = await threadOf(writer, id, mark, signal);
    if (typeof thread !== "string") return thread;
    if (!live(mark)) return live.lapsed();
    return inOrder({ ...threadPlaceOf(writer, mark, thread), channel: mark.muteChannel }, signal, async () => {
      const gate = await visibleGate(writer, id, mark, thread, signal, live);
      if ("ok" in gate) return gate;
      return retireLiveStatus(writer, gate.muteChannel, targetRootOf(gate, thread), statusKey, signal);
    });
  };

  const sendPost = async (writer: Writer, id: string, mark: WriteMark, thread: string, { text, link, broadcast, retireStatusKey, threadTs, mentions }: Extract<Prepared, { action: "post" }>, features: WriteFeatures, signal: AbortSignal, live: Live, attempt: Attempt): Promise<Written> => {
    const gated = await postGate(writer, id, mark, thread, threadTs, signal, live);
    if ("ok" in gated) return gated;
    const { gate, rootTs } = gated;
    if (broadcast && !gate.broadcastAllowed) return channelPostsDenied;
    if (!charge(writer, id, gate, "posts")) return routerLimits.posts;
    const mentionRefusal = refusedMentions(writer, id, gate, mentions);
    if (mentionRefusal) {
      refund(writer, id, "posts");
      return mentionRefusal;
    }
    if (!live(gate)) {
      refund(writer, id, "posts");
      return live.lapsed();
    }
    const isAllow = isAllowMark(id);
    const accessory = isAllow ? removeOnlyMenu() : replyMenu(features, broadcast);
    attempt.sent = unknownDelivery;
    const answer = await slack("chat.postMessage", { channel: gate.muteChannel, ...(rootTs ? { thread_ts: rootTs, reply_broadcast: broadcast } : {}), ...quiet, ...messageOf(text, footerOf(writer, link), accessory) }, signal);
    if (!answer.ok) return (attempt.sent = sentOrNot(answer));
    const ts = answer.body.ts;
    attempt.sent = withTs(features, ts);
    if (!isSlackTs(ts)) return attempt.sent;
    if (!isAllow) {
      await remember({ team: writer.team, channel: gate.muteChannel, messageTs: ts, user: writer.user, rootTs, kind: "post", statusKey: null, broadcast, hasMute: features.threadMute }, signal);
      if (retireStatusKey !== undefined) await retireLiveStatus(writer, gate.muteChannel, rootTs, retireStatusKey, signal);
    } else if (gate.mode && gate.target) {
      await rememberAllow({ team: writer.team, channel: gate.muteChannel, messageTs: ts, user: writer.user, mode: rootTs ? "thread" : "channel", rootTs, target: gate.target }, signal);
    }
    return attempt.sent;
  };

  const post = async (writer: Writer, id: string, mark: WriteMark, thread: Thread, prepared: Extract<Prepared, { action: "post" }>, features: WriteFeatures, signal: AbortSignal, live: Live, attempt: Attempt): Promise<Written> => {
    if (typeof thread !== "string") return thread;
    if (!prepared.broadcast && prepared.retireStatusKey === undefined) return sendPost(writer, id, mark, thread, prepared, features, signal, live, attempt);
    return inOrder({ ...threadPlaceOf(writer, mark, thread), channel: mark.muteChannel }, signal, () => sendPost(writer, id, mark, thread, prepared, features, signal, live, attempt));
  };

  const followed = (team: string, channel: string) => movedChannels.get(channelKey(team, channel))?.to ?? channel;

  const queueBehind = (key: string, before: Promise<unknown>) => {
    const settled = before.then(
      () => undefined,
      () => undefined,
    );
    statusQueues.set(key, settled);
    void settled.then(() => statusQueues.get(key) === settled && statusQueues.delete(key));
  };

  const inOrder: QueueStatus = <T>(thread: ThreadPlace, signal: AbortSignal, work: () => Promise<T>) => {
    const key = threadQueueKey({ ...thread, channel: followed(thread.team, thread.channel) });
    const run = (statusQueues.get(key) ?? Promise.resolve()).then(() => (signal.aborted ? Promise.reject(new Error("the write ran out of time")) : work()));
    queueBehind(key, run);
    return within(signal, run);
  };

  const moved = (team: string, from: string, to: string) => {
    if (from === to) return;
    movedChannels.delete(channelKey(team, to));
    for (const entry of movedChannels.values()) if (entry.team === team && entry.to === from) entry.to = to;
    movedChannels.delete(channelKey(team, from));
    movedChannels.set(channelKey(team, from), { team, to, at: monotonic() });
    const oldest = movedChannels.keys().next();
    if (movedChannels.size > movedChannelsLimit && !oldest.done) movedChannels.delete(oldest.value);
    for (const [key, tail] of statusQueues) {
      const [keyTeam, user, channel, rootTs] = JSON.parse(key) as string[];
      if (keyTeam !== team || channel !== from || user === undefined || rootTs === undefined) continue;
      statusQueues.delete(key);
      const into = threadQueueKey({ team, user, channel: to, rootTs });
      queueBehind(into, Promise.all([statusQueues.get(into), tail]));
    }
  };

  const statusMessage = (writer: Writer, { text, link }: { text: string; link: string }, revision: number | undefined) => {
    const seconds = Math.floor(now() / 1000);
    const asOf = `<!date^${seconds}^{time}|${new Date(seconds * 1000).toISOString()}>`;
    return messageOf(text, `Sent from <@${writer.user}>'s ${hedgeLink}${link ? ` · ${link}` : ""} · as of ${asOf}`, messageMenuAccessory({ broadcast: false, mute: revision !== undefined }), revision === undefined ? undefined : statusBlockId(revision));
  };

  const threadOfStatus = ({ team, user, channel, rootTs }: StatusPlace): ThreadPlace => ({ team, user, channel, rootTs });

  const mayWrite = (mark: WriteMark | undefined, signal: AbortSignal, live: Live): mark is WriteMark => mark !== undefined && mark.visibleReplies && !signal.aborted && live(mark);

  const firstStatus = async (writer: Writer, id: string, place: StatusPlace, compose: (revision?: number) => Message, features: WriteFeatures, signal: AbortSignal, live: Live, attempt: Attempt, mark: WriteMark, mentions: readonly string[]): Promise<Written | undefined> => {
    if (!hasRoom(writer, id, mark, "posts")) return routerLimits.posts;
    const token = randomUUID();
    const unreserve = () => store.answered(store.unreserveStatus(place, token)).then(
      () => true,
      () => false,
    );
    const dropReservation = async () => (await unreserve()) || (await unreserve());
    const refuse = async (refusal: Failure) => ((await dropReservation()) ? refusal : unavailable);
    const reserving = store.reserveStatus(place, token);
    const reserved = await within(signal, store.answered(reserving)).catch((error: unknown) => {
      void reserving.then(dropReservation, dropReservation);
      throw error;
    });
    if (!reserved) return undefined;
    const again = await gateOf(writer, id, place.rootTs, signal).catch(() => null);
    if (again === null) return refuse(unavailable);
    if (again?.muted) return refuse(mutedByOwner);
    if (!mayWrite(again, signal, live)) return refuse(denied);
    if (!charge(writer, id, again, "posts")) return refuse(routerLimits.posts);
    const mentionRefusal = refusedMentions(writer, id, again, mentions);
    if (mentionRefusal) {
      refund(writer, id, "posts");
      return refuse(mentionRefusal);
    }
    const message = compose(features.threadMute ? 0 : undefined);
    attempt.sent = statusUnknown;
    const answer = await slack("chat.postMessage", { channel: again.muteChannel, thread_ts: place.rootTs, reply_broadcast: false, ...quiet, ...message }, signal);
    if (!answer.ok && !maybeSent.has(answer.error)) {
      await dropReservation();
      return failureOf(answer);
    }
    const statusTs = answer.ok ? answer.body.ts : undefined;
    const saved = isSlackTs(statusTs) && (await store.answered(store.postedStatus(place, token, statusTs)).then(() => true, () => false));
    if (saved) {
      await remember({ team: place.team, channel: again.muteChannel, messageTs: statusTs, user: place.user, rootTs: place.rootTs, kind: "status", statusKey: place.statusKey, broadcast: false, hasMute: features.threadMute }, signal);
      return withTs(features, statusTs);
    }
    await store.answered(store.doubtStatus(place, token)).catch(() => undefined);
    return statusUnknown;
  };

  const claimEdit = async (writer: Writer, id: string, place: StatusPlace, signal: AbortSignal, live: Live, markChannel?: string): Promise<ClaimedEdit | Failure> => {
    const claiming = store.claimStatusEdit(place, limits.editsPerStatus, limits.editCooldownMs, { ...writer, id, ...(markChannel ? { channel: markChannel } : {}) });
    const giveBackLate = (late: ClaimedEdit) => void store.answered(store.releaseStatusEdit(place, late)).catch(() => undefined);
    let abandoned = false;
    let early: ClaimedEdit | undefined;
    void claiming.then(
      (late) => {
        if (late && abandoned) giveBackLate(late);
        else early = late;
      },
      () => undefined,
    );
    const claimed = await within(signal, store.answered(claiming)).catch((error: unknown) => {
      abandoned = true;
      if (early) giveBackLate(early);
      throw error;
    });
    if (claimed && signal.aborted) {
      giveBackLate(claimed);
      throw new Error("the write ran out of time");
    }
    if (claimed) return claimed;
    const gate = await gateOf(writer, id, place.rootTs, signal);
    if (!mayWrite(gate, signal, live)) return denied;
    if (gate.muted) return mutedByOwner;
    return refusedEdit(await within(signal, store.answered(store.statusOf(place))), limits);
  };

  const editStatus = async (writer: Writer, id: string, place: StatusPlace, compose: (revision?: number) => Message, features: WriteFeatures, signal: AbortSignal, live: Live, attempt: Attempt, mentions: readonly string[], target?: EditTarget): Promise<Written> => {
    statusUpdates = statusUpdates.filter((update) => monotonic() - update.at < minute);
    if (monotonic() < statusBlockedUntil) return slackHeldStatusEdits;
    const person = eventKey(writer, "");
    if (statusUpdates.filter((update) => update.person === person).length >= limits.updatesPerPersonPerMinute) return statusEditsPerPersonPerMinute(limits.updatesPerPersonPerMinute);
    if (statusUpdates.length >= limits.updatesPerMinute) return statusEditsPerMinute(limits.updatesPerMinute);
    const update = { at: monotonic(), person };
    statusUpdates.push(update);
    const giveBack = () => (statusUpdates = statusUpdates.filter((one) => one !== update));
    const claimed = await claimEdit(writer, id, place, signal, live, target?.markChannel).catch((error: unknown) => {
      giveBack();
      throw error;
    });
    if ("ok" in claimed) {
      giveBack();
      return claimed;
    }
    const release = async (refusal: Failure) => {
      giveBack();
      await within(signal, store.answered(store.releaseStatusEdit(place, claimed))).catch(() => undefined);
      return refusal;
    };
    if (target !== undefined && claimed.statusTs !== target.ts) return release(notHedgePost);
    const refusalOf = (gate: WriteMark | null | undefined): Failure | undefined => {
      if (gate === null || !mayWrite(gate, signal, live) || gate.muted) return gate === null ? unavailable : mayWrite(gate, signal, live) ? mutedByOwner : denied;
      if (target !== undefined && !young(target.createdAt)) return notHedgePost;
      if (monotonic() < statusBlockedUntil) return slackHeldStatusEdits;
      return undefined;
    };
    let fresh = await gateOf(writer, id, place.rootTs, signal).catch(() => null);
    const initial = refusalOf(fresh);
    if (initial || !fresh) return release(initial ?? unavailable);
    const mentionRefusal = refusedMentions(writer, id, fresh, mentions);
    if (mentionRefusal) return release(mentionRefusal);
    const hadMute = claimed.hasMute || target?.hasMute === true;
    const withMute = features.threadMute || hadMute;
    if (withMute && !hadMute) {
      const marked = await within(signal, store.answered(store.markBotPostHasMute(place.team, fresh.muteChannel, claimed.statusTs))).then(() => true, () => false);
      if (!marked) return release(unavailable);
      fresh = await gateOf(writer, id, place.rootTs, signal).catch(() => null);
      const afterMark = refusalOf(fresh);
      if (afterMark || !fresh) return release(afterMark ?? unavailable);
    }
    update.at = monotonic();
    attempt.sent = unknownDelivery;
    const message = compose(withMute ? claimed.edits : undefined);
    const answer = await slack("chat.update", { channel: fresh.muteChannel, ts: claimed.statusTs, link_names: false, parse: "none", ...message }, signal);
    if (answer.ok) attempt.sent = withTs(features, claimed.statusTs);
    if (!answer.ok && answer.error === "message_not_found") return store.answered(store.deletedStatus(place)).then(() => statusDeleted, () => unavailable);
    if (!answer.ok && answer.error === "ratelimited") holdEdits(answer.retryAfter);
    return answer.ok ? withTs(features, claimed.statusTs) : sentOrNot(answer);
  };

  const status = async (writer: Writer, id: string, mark: WriteMark, prepared: Extract<Prepared, { action: "status" }>, features: WriteFeatures, signal: AbortSignal, live: Live, attempt: Attempt): Promise<Written> => {
    if (!(allowVisibleReplies && mark.visibleReplies)) return denied;
    const thread = await threadOf(writer, id, mark, signal);
    if (typeof thread !== "string") return thread;
    if (!live(mark)) return denied;
    const place: StatusPlace = { team: writer.team, user: writer.user, channel: mark.channel, rootTs: thread || mark.ts, statusKey: prepared.statusKey };
    return inOrder({ ...threadOfStatus(place), channel: mark.muteChannel }, signal, async () => {
      const fresh = await gateOf(writer, id, place.rootTs, signal);
      if (!mayWrite(fresh, signal, live)) return denied;
      if (fresh.muted) return mutedByOwner;
      const overCap = refusedMentions(writer, id, fresh, prepared.mentions, false);
      if (overCap) return overCap;
      const compose = (revision?: number) => statusMessage(writer, prepared, revision);
      const first = (await within(signal, store.answered(store.statusOf(place)))) ? undefined : await firstStatus(writer, id, place, compose, features, signal, live, attempt, fresh, prepared.mentions);
      return first ?? editStatus(writer, id, place, compose, features, signal, live, attempt, prepared.mentions);
    });
  };

  const editPost = async (writer: Writer, id: string, fresh: WriteMark, target: Pick<RecordedBotPost, "broadcast" | "createdAt">, { ts, text, link, mentions }: Extract<Prepared, { action: "edit" }>, signal: AbortSignal, attempt: Attempt, live: Live, accessory?: Record<string, unknown>): Promise<Written> => {
    if (target.broadcast && !fresh.broadcastAllowed) return broadcastEditDenied;
    if (monotonic() < statusBlockedUntil) return slackHeldEdits;
    if (!young(target.createdAt)) return notHedgePost;
    if (!charge(writer, id, fresh, "edits")) return routerLimits.edits;
    const mentionRefusal = refusedMentions(writer, id, fresh, mentions);
    if (mentionRefusal) {
      refund(writer, id, "edits");
      return mentionRefusal;
    }
    if (!live(fresh)) {
      refund(writer, id, "edits");
      return live.lapsed();
    }
    attempt.sent = unknownDelivery;
    const answer = await slack("chat.update", { channel: fresh.muteChannel, ts, link_names: false, parse: "none", ...messageOf(text, footerOf(writer, link), accessory) }, signal);
    if (answer.ok) return { ok: true, ts };
    if (answer.error === "ratelimited") holdEdits(answer.retryAfter);
    if (answer.error !== "message_not_found") return sentOrNot(answer);
    await store.answered(isAllowMark(id) ? store.deleteAllowPost(writer.team, fresh.muteChannel, ts) : store.deleteBotPost(writer.team, fresh.muteChannel, ts)).catch(() => undefined);
    return messageGone;
  };

  const ownsAllowPost = (writer: Person, gate: WriteMark, ownRootTs: string, target: RecordedAllowPost | undefined): target is RecordedAllowPost =>
    target !== undefined &&
    target.user === writer.user &&
    target.target === gate.target &&
    young(target.createdAt) &&
    (gate.mode === "channel" ? gate.includeThreads === true || (target.mode === "channel" && target.rootTs === "") : target.mode === "thread" && target.rootTs === ownRootTs);

  const editAllowTarget = async (writer: Writer, id: string, ownRootTs: string, queuedChannel: string, queuedRoot: string, prepared: Extract<Prepared, { action: "edit" }>, signal: AbortSignal, live: Live, attempt: Attempt): Promise<Written> => {
    const target = await within(signal, store.answered(store.allowPostOf(writer.team, queuedChannel, prepared.ts)));
    const fresh = await visibleGateAt(writer, id, "", signal, live);
    if ("ok" in fresh) return fresh;
    if (fresh.muteChannel !== queuedChannel) return unavailable;
    if (!ownsAllowPost(writer, fresh, ownRootTs, target) || target.rootTs !== queuedRoot) return allowNotOwnedPost;
    const gate = target.rootTs ? await visibleGateAt(writer, id, target.rootTs, signal, live) : fresh;
    if ("ok" in gate) return gate;
    if (gate.muteChannel !== queuedChannel) return unavailable;
    return editPost(writer, id, gate, target, prepared, signal, attempt, live, removeOnlyMenu());
  };

  const editTarget = async (writer: Writer, id: string, mark: WriteMark, thread: string, lookIn: string, prepared: Extract<Prepared, { action: "edit" }>, features: WriteFeatures, signal: AbortSignal, live: Live, attempt: Attempt): Promise<Written> => {
    const target = await within(signal, store.answered(store.botPostOf(writer.team, lookIn, prepared.ts)));
    const fresh = await visibleGate(writer, id, mark, thread, signal, live);
    if ("ok" in fresh) return fresh;
    const here: ThreadPlace = { team: writer.team, user: writer.user, channel: fresh.muteChannel, rootTs: targetRootOf(fresh, thread) };
    if (!target || target.user !== writer.user || target.rootTs !== here.rootTs || !young(target.createdAt)) return notHedgePost;
    if (target.kind === "post") return editPost(writer, id, fresh, target, prepared, signal, attempt, live, replyMenu(features, target.broadcast, target.hasMute));
    const liveStatus = await within(signal, store.answered(store.liveStatusKeyOf(here, prepared.ts)));
    if (!liveStatus || liveStatus.statusKey !== target.statusKey) return statusNotLive;
    const overCap = refusedMentions(writer, id, fresh, prepared.mentions, false);
    if (overCap) return overCap;
    const place: StatusPlace = { ...here, channel: liveStatus.channel, statusKey: liveStatus.statusKey };
    const compose = (revision?: number) => statusMessage(writer, prepared, revision);
    return editStatus(writer, id, place, compose, features, signal, live, attempt, prepared.mentions, { ts: prepared.ts, markChannel: mark.channel, hasMute: target.hasMute, createdAt: target.createdAt });
  };

  const edit = async (writer: Writer, id: string, mark: WriteMark, prepared: Extract<Prepared, { action: "edit" }>, features: WriteFeatures, signal: AbortSignal, live: Live, attempt: Attempt): Promise<Written> => {
    if (!(allowVisibleReplies && mark.visibleReplies)) return denied;
    const thread = await threadOf(writer, id, mark, signal);
    if (typeof thread !== "string") return thread;
    if (!live(mark)) return live.lapsed();
    if (isAllowMark(id)) {
      const gate = await visibleGateAt(writer, id, "", signal, live);
      if ("ok" in gate) return gate;
      const ownRootTs = targetRootOf(gate, thread);
      const queuedChannel = gate.muteChannel;
      const pre = await within(signal, store.answered(store.allowPostOf(writer.team, queuedChannel, prepared.ts)));
      if (!ownsAllowPost(writer, gate, ownRootTs, pre)) return allowNotOwnedPost;
      return inOrder({ team: writer.team, user: writer.user, channel: queuedChannel, rootTs: pre.rootTs }, signal, () => editAllowTarget(writer, id, ownRootTs, queuedChannel, pre.rootTs, prepared, signal, live, attempt));
    }
    const gate = await visibleGate(writer, id, mark, thread, signal, live);
    if ("ok" in gate) return gate;
    const here: ThreadPlace = { team: writer.team, user: writer.user, channel: gate.muteChannel, rootTs: targetRootOf(gate, thread) };
    return inOrder(here, signal, () => editTarget(writer, id, mark, thread, gate.muteChannel, prepared, features, signal, live, attempt));
  };

  const perform = async (socket: FrameSocket, writer: Writer, id: string, prepared: Prepared, features: WriteFeatures, signal: AbortSignal, attempt: Attempt): Promise<Written> => {
    const key = eventKey(writer, id);
    const live: Live = Object.assign((mark: WriteMark) => isLive(socket, writer) && now() < mark.expiresAt && !perMark.get(key)?.ended, {
      lapsed: () => (isLive(socket, writer) && perMark.get(key)?.revoked ? revokedByOwner : denied),
      gone: (signal: AbortSignal) => deniedFor(socket, writer, id, signal),
    });
    if (!isLive(socket, writer)) return denied;
    const used = perMark.get(key);
    if (used?.ended) return used.revoked ? revokedByOwner : denied;
    const mark = await within(signal, store.answered(store.writeMark(writer, writer.generation, id)));
    if (!mark) return live.gone(signal);
    if (!live(mark)) return live.lapsed();
    if (prepared.action === "status") return status(writer, id, mark, prepared, features, signal, live, attempt);
    if (prepared.action === "retire-status") return retireStatusAction(writer, id, mark, prepared.statusKey, signal, live);
    if (prepared.action === "edit") return edit(writer, id, mark, prepared, features, signal, live, attempt);
    if (prepared.action === "unmute") return unmute(writer, id, mark, prepared.unmuteKey, signal, live, attempt);
    let reactionChannel = mark.muteChannel;
    if (prepared.action === "agent-react") {
      if (!(allowVisibleReplies && mark.visibleReplies)) return denied;
      const thread = await threadOf(writer, id, mark, signal);
      if (typeof thread !== "string") return thread;
      const gate = await visibleGate(writer, id, mark, thread, signal, live);
      if ("ok" in gate) return gate;
      reactionChannel = gate.muteChannel;
    }
    if (prepared.action !== "post" && !charge(writer, id, mark, quotaOf(prepared))) return routerLimits[quotaOf(prepared)];
    if ("emoji" in prepared) {
      const adds = prepared.action !== "unreact";
      const answer = await slack(adds ? "reactions.add" : "reactions.remove", { channel: reactionChannel, timestamp: mark.ts, name: prepared.emoji }, signal);
      return answer.ok || answer.error === (adds ? "already_reacted" : "no_reaction") ? ok : failureOf(answer);
    }
    if (prepared.action === "post" && !(allowVisibleReplies && mark.visibleReplies)) return denied;
    if (prepared.action === "post" && prepared.threadTs !== undefined && !isAllowMark(id)) return threadTargetDenied;
    const thread = await threadOf(writer, id, mark, signal);
    if (!live(mark)) return live.lapsed();
    return prepared.action === "ephemeral" ? ephemeral(writer, id, mark, thread, prepared, features, signal, live) : post(writer, id, mark, thread, prepared, features, signal, live, attempt);
  };

  const unmuteNow = async (writer: Writer, id: string, mark: WriteMark, unmuteKey: string, signal: AbortSignal, live: Live, attempt: Attempt): Promise<Written> => {
    const thread = await threadOf(writer, id, mark, signal);
    if (typeof thread !== "string") return thread;
    if (!live(mark)) return denied;
    const place = threadPlaceOf(writer, mark, thread);
    return inOrder({ ...place, channel: mark.muteChannel }, signal, async () => {
      if (signal.aborted || !live(mark)) return denied;
      attempt.sent = unmuteUnknown;
      const unmuted = await within(signal, store.answered(store.unmuteThread({ ...writer, id }, place, unmuteKey)));
      return unmuted === "unmuted" ? ok : unmuted === "remuted" ? mutedAgain : denied;
    });
  };

  const unmute = async (writer: Writer, id: string, mark: WriteMark, unmuteKey: string, signal: AbortSignal, live: Live, attempt: Attempt): Promise<Written> => {
    if (!(allowVisibleReplies && mark.visibleReplies)) return denied;
    if (!charge(writer, id, mark, "feedback")) return routerLimits.feedback;
    const written = await unmuteNow(writer, id, mark, unmuteKey, signal, live, attempt).catch(() => attempt.sent ?? unavailable);
    if (!written.ok && !written.unknown) refund(writer, id, "feedback");
    return written;
  };

  return {
    queueStatus: inOrder,
    moved,
    endLocal,
    write(socket: FrameSocket, writer: Writer, frame: WriteFrame, reply: (written: Written) => void, features: WriteFeatures = { threadMute: false }) {
      const { threadMute } = features;
      const answer = (action: string, written: Written) => {
        counts.wrote(action, written.ok ? "ok" : written.unknown ? "unknown" : written.code);
        reply(written);
      };
      if (!isLive(socket, writer)) return answer(frame.write?.action ?? "invalid", denied);
      const release = admit(socket, writer);
      if (typeof release !== "function") return answer(frame.write?.action ?? "invalid", release);
      const refuse = (action: string, written: Written) => {
        release();
        answer(action, written);
      };
      const prepared = prepare(frame.write);
      if (!prepared) return refuse(frame.write?.action ?? "invalid", { ok: false, code: "invalid" });
      if (frame.id.startsWith(shortcutEventPrefix) && (prepared.action !== "ephemeral" || prepared.muteButton || prepared.broadcastButton)) return refuse(prepared.action, denied);
      if (isAllowMark(frame.id) && !features.allowTargets) return refuse(prepared.action, invalid);
      if (prepared.action === "ephemeral" && prepared.revokeButton && (!isAllowMark(frame.id) || !features.allowTargets)) return refuse(prepared.action, invalid);
      if (!threadMute && (prepared.action === "unmute" || (prepared.action === "ephemeral" && prepared.muteButton))) return refuse(prepared.action, { ok: false, code: "invalid" });
      if (!features.replyEdit && prepared.action === "edit") return refuse(prepared.action, { ok: false, code: "invalid" });
      if (!features.broadcast && ((prepared.action === "post" && prepared.broadcast) || (prepared.action === "ephemeral" && prepared.broadcastButton))) return refuse(prepared.action, { ok: false, code: "invalid" });
      if (!features.statusRetire && (prepared.action === "retire-status" || (prepared.action === "post" && prepared.retireStatusKey !== undefined))) return refuse(prepared.action, invalid);
      if (!features.channelThreads && prepared.action === "post" && prepared.threadTs !== undefined) return refuse(prepared.action, invalid);
      if (isAllowMark(frame.id) && !allowsUnderGrant(prepared)) return refuse(prepared.action, allowActionDenied);
      const budget = new AbortController();
      const stop = after(writeBudgetMs, () => budget.abort());
      const attempt: Attempt = {};
      void perform(socket, writer, frame.id, prepared, features, budget.signal, attempt)
        .catch(() => attempt.sent ?? unavailable)
        .then((written) => {
          stop();
          release();
          answer(prepared.action, written);
        });
    },
    sweep() {
      for (const [key, times] of recent) if (times.every((time) => monotonic() - time >= minute)) recent.delete(key);
      for (const [key, used] of perMark) if (now() >= used.expiresAt && monotonic() - used.since >= markLifetimeMs) perMark.delete(key);
      for (const [key, entry] of movedChannels) if (monotonic() - entry.at >= writeBudgetMs) movedChannels.delete(key);
    },
  };
}
