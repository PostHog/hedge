import { randomUUID } from "node:crypto";
import type { Counts } from "./counts.ts";
import { shortcutEventPrefix } from "./events.ts";
import { issuedAtOf, muteActions, type MuteButton } from "./mute-button.ts";
import { eventKey, type createRoutes, type Person } from "./routes.ts";
import type { SlackAnswer, SlackCall } from "./slack-api.ts";
import { renderEphemeral, renderPost, renderPostLink } from "./slack-text.ts";
import { type After, type ClaimedEdit, markLifetimeMs, type StatusPlace, type StatusRow, type Store, type ThreadPlace, type WriteMark } from "./store.ts";
import type { AgentReaction, BotReaction, FrameSocket, RouterWriteAction, WriteFrame, Written } from "./wire.ts";

export const writeBudgetMs = 12_000;
export const movedChannelsLimit = 10_000;
export const writeLimits = { perSocket: 5, app: 20, perPersonPerMinute: 20, feedbackPerMark: 10, postsPerMark: 5, agentReactionsPerMark: 10 };
export const statusLimits = { editsPerStatus: 30, editCooldownMs: 5_000, updatesPerMinute: 30 };
export type StatusLimits = typeof statusLimits;
export const hedgeSite = "https://posthog.github.io/hedge/";
export const siteLink = (path: "" | "slack/", content: "intro" | "home" | "reply") => `${hedgeSite}${path}?utm_source=slack&utm_content=${content}`;
export const hedgeLink = `<${siteLink("slack/", "reply").replaceAll("&", "&amp;")}|Hedge>`;
export const inviteHint = "\n_Invite Hedge to that channel for in-channel feedback._";
export const unknownDelivery: Failure = { ok: false, code: "unavailable", unknown: true, message: "Slack did not answer cleanly; check the thread before posting again" };
export const statusUnknown: Failure = { ok: false, code: "unavailable", unknown: true, message: "Slack may hold this status message already, so the router does not post it again" };
export const statusDeleted: Failure = { ok: false, code: "denied", message: "the status message is gone from Slack, so the router does not post it again" };
export const mutedByOwner: Failure = { ok: false, code: "denied", message: "muted by owner" };
export const mutedAgain: Failure = { ok: false, code: "denied", message: "thread was muted again after this unmute" };
export const unmuteUnknown: Failure = { ok: false, code: "unavailable", unknown: true, message: "the router did not get the database answer for unmute; retry with the same unmuteKey" };

const minute = 60_000;
const ok: Written = { ok: true };
const denied: Failure = { ok: false, code: "denied" };
const unavailable: Failure = { ok: false, code: "unavailable" };
const rateLimited: Failure = { ok: false, code: "rate_limited" };
export const quiet = { unfurl_links: false, unfurl_media: false, link_names: false, parse: "none" };
const maybeSent = new Set(["ambiguous", "internal_error", "fatal_error"]);
export const mayHaveSent = (answer: SlackAnswer) => answer.ok || maybeSent.has(answer.error);

type Writer = Person & { generation: number };
export type WriteFeatures = { threadMute: boolean };
export type QueueStatus = <T>(thread: ThreadPlace, signal: AbortSignal, work: () => Promise<T>) => Promise<T>;
type WriteOptions = { store: Store; slack: SlackCall; counts: Counts; routes: Pick<ReturnType<typeof createRoutes>, "isActive" | "isFenced">; now: () => number; monotonic: () => number; after: After; allowVisibleReplies: boolean; linkHosts: readonly string[]; statusLimits: StatusLimits; muteKey: Buffer };
type Failure = Extract<Written, { ok: false }>;
type Thread = string | Failure;
type Prepared =
  | { action: "react" | "unreact"; emoji: BotReaction }
  | { action: "agent-react"; emoji: AgentReaction }
  | { action: "ephemeral"; text: string; muteButton: boolean }
  | { action: "post"; text: string; link: string }
  | { action: "status"; statusKey: string; text: string; link: string }
  | { action: "unmute"; unmuteKey: string };
type Live = (mark: WriteMark) => boolean;
type Quota = "feedback" | "posts" | "agentReactions";
type Used = Record<Quota, number> & { expiresAt: number; since: number; ended: boolean };
type Message = { text: string; blocks: Record<string, unknown>[] };
type Attempt = { sent?: Failure };
type ButtonChoice = { button: MuteButton } | { none: true } | { failure: Failure };

const controlInStatus = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;
const quotas: Record<Quota, number> = { feedback: writeLimits.feedbackPerMark, posts: writeLimits.postsPerMark, agentReactions: writeLimits.agentReactionsPerMark };
const quotaOf = (prepared: Prepared): Quota => (prepared.action === "post" ? "posts" : prepared.action === "agent-react" ? "agentReactions" : "feedback");

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isNotInChannel = (answer: SlackAnswer) => !answer.ok && (answer.error === "not_in_channel" || answer.error === "channel_not_found");

function failureOf(answer: Extract<SlackAnswer, { ok: false }>): Failure {
  if (answer.error === "ratelimited") return { ok: false, code: "rate_limited", ...(answer.retryAfter ? { message: `Slack asked to wait ${answer.retryAfter} seconds` } : {}) };
  if (isNotInChannel(answer)) return { ok: false, code: "not_in_channel" };
  return unavailable;
}

const sentOrNot = (answer: SlackAnswer): Written => (answer.ok ? ok : maybeSent.has(answer.error) ? unknownDelivery : failureOf(answer));

const messageOf = (text: string, footer: string, actions: Record<string, unknown>[] = []): Message => ({
  text: `${text}\n${footer}`,
  blocks: [
    { type: "section", expand: true, text: { type: "mrkdwn", text, verbatim: true } },
    { type: "context", elements: [{ type: "mrkdwn", text: footer, verbatim: true }] },
    ...actions,
  ],
});

const threadPlaceOf = (writer: Person, mark: WriteMark, thread: string): ThreadPlace => ({ team: writer.team, user: writer.user, channel: mark.channel, rootTs: thread || mark.ts });
const threadQueueKey = ({ team, user, channel, rootTs }: ThreadPlace) => JSON.stringify([team, user, channel, rootTs]);
const channelKey = (team: string, channel: string) => JSON.stringify([team, channel]);

function refusedEdit(row: StatusRow | undefined, limits: StatusLimits): Failure {
  if (!row) return unavailable;
  if (row.state === "posting" || row.state === "ambiguous") return statusUnknown;
  if (row.state === "deleted") return statusDeleted;
  if (row.edits >= limits.editsPerStatus) return { ok: false, code: "rate_limited", message: `the status took its ${limits.editsPerStatus} edits` };
  return { ok: false, code: "rate_limited", message: `wait ${limits.editCooldownMs / 1000} seconds between status edits` };
}

export const isSlackTs = (value: unknown): value is string => typeof value === "string" && /^\d{1,13}\.\d{6}$/.test(value);
export const notAfter = (earlier: string, later: string) => earlier.padStart(20, "0") <= later.padStart(20, "0");

function parentOf(answer: Extract<SlackAnswer, { ok: true }>, mark: WriteMark) {
  const message = answer.body.message;
  if (answer.body.channel !== mark.muteChannel || !isRecord(message) || message.ts !== mark.ts) return undefined;
  if (message.thread_ts === undefined || message.thread_ts === mark.ts) return "";
  return isSlackTs(message.thread_ts) && notAfter(message.thread_ts, mark.ts) ? message.thread_ts : undefined;
}

function within<T>(signal: AbortSignal, work: Promise<T>) {
  return new Promise<T>((resolve, reject) => {
    const abandon = () => reject(new Error("the write ran out of time"));
    if (signal.aborted) return abandon();
    signal.addEventListener("abort", abandon, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abandon));
  });
}

export function createWrites({ store, slack, counts, routes, now, monotonic, after, allowVisibleReplies, linkHosts, statusLimits: limits, muteKey }: WriteOptions) {
  const running = new Map<FrameSocket, number>();
  let runningInApp = 0;
  const recent = new Map<string, number[]>();
  const perMark = new Map<string, Used>();
  const resolving = new Map<string, Promise<Thread>>();
  const statusQueues = new Map<string, Promise<void>>();
  const movedChannels = new Map<string, { team: string; to: string; at: number }>();
  let statusUpdates: { at: number }[] = [];
  let statusBlockedUntil = 0;

  const isLive = (socket: FrameSocket, writer: Writer) => routes.isActive(writer, socket) && !routes.isFenced(writer);

  const prepare = (write: RouterWriteAction | undefined): Prepared | undefined => {
    if (!write) return undefined;
    if (write.action === "react" || write.action === "unreact" || write.action === "agent-react" || write.action === "unmute") return write;
    if (write.action === "ephemeral") {
      const text = renderEphemeral(write.parts, linkHosts);
      return text === undefined ? undefined : { action: "ephemeral", text, muteButton: write.muteButton === true };
    }
    const text = renderPost(write.text, linkHosts);
    const link = write.link ? renderPostLink(write.link, linkHosts) : "";
    if (text === undefined || link === undefined || (write.action === "status" && controlInStatus.test(write.text))) return undefined;
    return write.action === "status" ? { action: "status", statusKey: write.statusKey, text, link } : { action: "post", text, link };
  };

  const admit = (socket: FrameSocket, writer: Writer) => {
    const personKey = eventKey(writer, "");
    const times = (recent.get(personKey) ?? []).filter((time) => monotonic() - time < minute);
    if ((running.get(socket) ?? 0) >= writeLimits.perSocket || runningInApp >= writeLimits.app || times.length >= writeLimits.perPersonPerMinute) return undefined;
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

  const unused = (mark: WriteMark): Used => ({ feedback: 0, posts: 0, agentReactions: 0, expiresAt: mark.expiresAt, since: monotonic(), ended: false });

  const hasRoom = (writer: Writer, id: string, mark: WriteMark, quota: Quota) => (perMark.get(eventKey(writer, id)) ?? unused(mark))[quota] < quotas[quota];

  const charge = (writer: Writer, id: string, mark: WriteMark, quota: Quota) => {
    const key = eventKey(writer, id);
    const used = perMark.get(key) ?? unused(mark);
    if (!hasRoom(writer, id, mark, quota)) return false;
    perMark.set(key, { ...used, [quota]: used[quota] + 1 });
    return true;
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

  const lookUpThread = async (writer: Writer, id: string, mark: WriteMark, signal: AbortSignal): Promise<Thread> => {
    const answer = await slack("reactions.get", { channel: mark.muteChannel, timestamp: mark.ts }, signal);
    if (!answer.ok) return failureOf(answer);
    const parent = parentOf(answer, mark);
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

  const buttonOf = async (writer: Writer, id: string, mark: WriteMark, thread: Thread, signal: AbortSignal): Promise<ButtonChoice> => {
    if (!allowVisibleReplies || typeof thread !== "string") return { none: true };
    const place = threadPlaceOf(writer, mark, thread);
    const gate = await gateOf(writer, id, place.rootTs, signal).catch(() => null);
    if (gate === null) return { failure: unavailable };
    if (!gate) return { failure: denied };
    return gate.visibleReplies && !gate.muted ? { button: { place: { ...place, channel: gate.muteChannel }, epoch: gate.epoch, issuedAt: issuedAtOf(now()) } } : { none: true };
  };

  const withMute = (button: MuteButton | undefined) => (text: string) => (button ? { text, blocks: [{ type: "section", text: { type: "mrkdwn", text, verbatim: true } }, muteActions(muteKey, button)] } : { text });

  const ephemeral = async (writer: Writer, id: string, mark: WriteMark, thread: Thread, { text, muteButton }: Extract<Prepared, { action: "ephemeral" }>, signal: AbortSignal, live: Live): Promise<Written> => {
    if (typeof thread !== "string" && thread.code !== "not_in_channel") return thread;
    const choice: ButtonChoice = muteButton ? await buttonOf(writer, id, mark, thread, signal) : { none: true };
    if ("failure" in choice) return choice.failure;
    if (!live(mark)) return denied;
    const content = withMute("button" in choice ? choice.button : undefined);
    if (typeof thread === "string") {
      const answer = await slack("chat.postEphemeral", { channel: "button" in choice ? choice.button.place.channel : mark.muteChannel, user: writer.user, ...content(text), ...(thread ? { thread_ts: thread } : {}), ...quiet }, signal);
      if (answer.ok) return ok;
      if (answer.error === "user_not_in_channel") await end(writer, id, mark, signal);
      if (!isNotInChannel(answer)) return failureOf(answer);
    }
    if (!live(mark)) return denied;
    const sent = sentOrNot(await slack("chat.postMessage", { channel: writer.user, ...content(text + (mark.channel.startsWith("D") ? "" : inviteHint)), ...quiet }, signal));
    if (sent.ok) counts.add("dmFallback");
    return sent;
  };

  const visibleGate = async (writer: Writer, id: string, mark: WriteMark, thread: string, signal: AbortSignal, live: Live): Promise<WriteMark | Failure> => {
    const gate = await gateOf(writer, id, threadPlaceOf(writer, mark, thread).rootTs, signal);
    if (!gate?.visibleReplies || !live(gate)) return denied;
    if (gate.muted) return mutedByOwner;
    return signal.aborted ? denied : gate;
  };

  const post = async (writer: Writer, id: string, mark: WriteMark, thread: Thread, { text, link }: Extract<Prepared, { action: "post" }>, signal: AbortSignal, live: Live): Promise<Written> => {
    if (typeof thread !== "string") return thread;
    const gate = await visibleGate(writer, id, mark, thread, signal, live);
    if ("ok" in gate) return gate;
    if (!charge(writer, id, gate, "posts")) return rateLimited;
    const message = messageOf(text, `Sent from <@${writer.user}>'s ${hedgeLink}${link ? ` · ${link}` : ""}`);
    return sentOrNot(await slack("chat.postMessage", { channel: gate.muteChannel, thread_ts: thread || gate.ts, reply_broadcast: false, ...quiet, ...message }, signal));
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

  const statusMessage = (writer: Writer, { text, link }: Extract<Prepared, { action: "status" }>, place: StatusPlace, button: MuteButton | undefined) => {
    const seconds = Math.floor(now() / 1000);
    const asOf = `<!date^${seconds}^{time}|${new Date(seconds * 1000).toISOString()}>`;
    return messageOf(text, `Sent from <@${writer.user}>'s ${hedgeLink}${link ? ` · ${link}` : ""} · as of ${asOf}`, button ? [muteActions(muteKey, button)] : []);
  };

  const threadOfStatus = ({ team, user, channel, rootTs }: StatusPlace): ThreadPlace => ({ team, user, channel, rootTs });

  const mayWrite = (mark: WriteMark | undefined, signal: AbortSignal, live: Live): mark is WriteMark => mark !== undefined && mark.visibleReplies && !signal.aborted && live(mark);

  const firstStatus = async (writer: Writer, id: string, place: StatusPlace, compose: (button?: MuteButton) => Message, threadMute: boolean, signal: AbortSignal, live: Live, attempt: Attempt, mark: WriteMark): Promise<Written | undefined> => {
    if (!hasRoom(writer, id, mark, "posts")) return rateLimited;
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
    if (!charge(writer, id, again, "posts")) return refuse(rateLimited);
    const message = compose(threadMute ? { place: { ...threadOfStatus(place), channel: again.muteChannel }, epoch: again.epoch, revision: 0, issuedAt: issuedAtOf(now()) } : undefined);
    attempt.sent = statusUnknown;
    const answer = await slack("chat.postMessage", { channel: again.muteChannel, thread_ts: place.rootTs, reply_broadcast: false, ...quiet, ...message }, signal);
    if (!answer.ok && !maybeSent.has(answer.error)) {
      await dropReservation();
      return failureOf(answer);
    }
    const statusTs = answer.ok ? answer.body.ts : undefined;
    const saved = isSlackTs(statusTs) && (await store.answered(store.postedStatus(place, token, statusTs)).then(() => true, () => false));
    if (saved) return ok;
    await store.answered(store.doubtStatus(place, token)).catch(() => undefined);
    return statusUnknown;
  };

  const claimEdit = async (writer: Writer, id: string, place: StatusPlace, signal: AbortSignal, live: Live): Promise<ClaimedEdit | Failure> => {
    const claimed = await within(signal, store.answered(store.claimStatusEdit(place, limits.editsPerStatus, limits.editCooldownMs, { ...writer, id })));
    if (claimed) return claimed;
    const gate = await gateOf(writer, id, place.rootTs, signal);
    if (!mayWrite(gate, signal, live)) return denied;
    if (gate.muted) return mutedByOwner;
    return refusedEdit(await within(signal, store.answered(store.statusOf(place))), limits);
  };

  const editStatus = async (writer: Writer, id: string, place: StatusPlace, compose: (button?: MuteButton) => Message, threadMute: boolean, signal: AbortSignal, live: Live, attempt: Attempt): Promise<Written> => {
    statusUpdates = statusUpdates.filter((update) => monotonic() - update.at < minute);
    if (monotonic() < statusBlockedUntil || statusUpdates.length >= limits.updatesPerMinute) return rateLimited;
    const update = { at: monotonic() };
    statusUpdates.push(update);
    const giveBack = () => (statusUpdates = statusUpdates.filter((one) => one !== update));
    const claimed = await claimEdit(writer, id, place, signal, live).catch((error: unknown) => {
      giveBack();
      throw error;
    });
    if ("ok" in claimed) {
      giveBack();
      return claimed;
    }
    const fresh = await gateOf(writer, id, place.rootTs, signal).catch(() => null);
    if (fresh === null || !mayWrite(fresh, signal, live) || fresh.muted) {
      giveBack();
      return fresh === null ? unavailable : mayWrite(fresh, signal, live) ? mutedByOwner : denied;
    }
    if (monotonic() < statusBlockedUntil) {
      giveBack();
      return rateLimited;
    }
    update.at = monotonic();
    attempt.sent = unknownDelivery;
    const message = compose(threadMute ? { place: { ...threadOfStatus(place), channel: fresh.muteChannel }, epoch: fresh.epoch, revision: claimed.edits, issuedAt: issuedAtOf(now()) } : undefined);
    const answer = await slack("chat.update", { channel: fresh.muteChannel, ts: claimed.statusTs, link_names: false, parse: "none", ...message }, signal);
    if (!answer.ok && answer.error === "message_not_found") return store.answered(store.deletedStatus(place)).then(() => statusDeleted, () => unavailable);
    if (!answer.ok && answer.error === "ratelimited") statusBlockedUntil = Math.max(statusBlockedUntil, monotonic() + (Number(answer.retryAfter) || 5) * 1000);
    return sentOrNot(answer);
  };

  const status = async (writer: Writer, id: string, mark: WriteMark, prepared: Extract<Prepared, { action: "status" }>, threadMute: boolean, signal: AbortSignal, live: Live, attempt: Attempt): Promise<Written> => {
    if (!(allowVisibleReplies && mark.visibleReplies)) return denied;
    const thread = await threadOf(writer, id, mark, signal);
    if (typeof thread !== "string") return thread;
    if (!live(mark)) return denied;
    const place: StatusPlace = { team: writer.team, user: writer.user, channel: mark.channel, rootTs: thread || mark.ts, statusKey: prepared.statusKey };
    return inOrder({ ...threadOfStatus(place), channel: mark.muteChannel }, signal, async () => {
      const fresh = await gateOf(writer, id, place.rootTs, signal);
      if (!mayWrite(fresh, signal, live)) return denied;
      if (fresh.muted) return mutedByOwner;
      const compose = (button?: MuteButton) => statusMessage(writer, prepared, place, button);
      const first = (await within(signal, store.answered(store.statusOf(place)))) ? undefined : await firstStatus(writer, id, place, compose, threadMute, signal, live, attempt, fresh);
      return first ?? editStatus(writer, id, place, compose, threadMute, signal, live, attempt);
    });
  };

  const perform = async (socket: FrameSocket, writer: Writer, id: string, prepared: Prepared, threadMute: boolean, signal: AbortSignal, attempt: Attempt): Promise<Written> => {
    const live: Live = (mark) => isLive(socket, writer) && now() < mark.expiresAt && !perMark.get(eventKey(writer, id))?.ended;
    if (perMark.get(eventKey(writer, id))?.ended) return denied;
    const mark = await within(signal, store.answered(store.writeMark(writer, writer.generation, id)));
    if (!mark || !live(mark)) return denied;
    if (prepared.action === "status") return status(writer, id, mark, prepared, threadMute, signal, live, attempt);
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
    if (prepared.action !== "post" && !charge(writer, id, mark, quotaOf(prepared))) return rateLimited;
    if ("emoji" in prepared) {
      const adds = prepared.action !== "unreact";
      const answer = await slack(adds ? "reactions.add" : "reactions.remove", { channel: reactionChannel, timestamp: mark.ts, name: prepared.emoji }, signal);
      return answer.ok || answer.error === (adds ? "already_reacted" : "no_reaction") ? ok : failureOf(answer);
    }
    if (prepared.action === "post" && !(allowVisibleReplies && mark.visibleReplies)) return denied;
    const thread = await threadOf(writer, id, mark, signal);
    if (!live(mark)) return denied;
    return prepared.action === "ephemeral" ? ephemeral(writer, id, mark, thread, prepared, signal, live) : post(writer, id, mark, thread, prepared, signal, live);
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
    if (!charge(writer, id, mark, "feedback")) return rateLimited;
    const written = await unmuteNow(writer, id, mark, unmuteKey, signal, live, attempt).catch(() => attempt.sent ?? unavailable);
    if (!written.ok && !written.unknown) refund(writer, id, "feedback");
    return written;
  };

  return {
    queueStatus: inOrder,
    moved,
    write(socket: FrameSocket, writer: Writer, frame: WriteFrame, reply: (written: Written) => void, { threadMute }: WriteFeatures = { threadMute: false }) {
      const answer = (action: string, written: Written) => {
        counts.wrote(action, written.ok ? "ok" : written.unknown ? "unknown" : written.code);
        reply(written);
      };
      const prepared = prepare(frame.write);
      if (!prepared) return answer(frame.write?.action ?? "invalid", { ok: false, code: "invalid" });
      if (frame.id.startsWith(shortcutEventPrefix) && (prepared.action !== "ephemeral" || prepared.muteButton)) return answer(prepared.action, denied);
      if (!threadMute && (prepared.action === "unmute" || (prepared.action === "ephemeral" && prepared.muteButton))) return answer(prepared.action, { ok: false, code: "invalid" });
      if (!isLive(socket, writer)) return answer(prepared.action, denied);
      const release = admit(socket, writer);
      if (!release) return answer(prepared.action, rateLimited);
      const budget = new AbortController();
      const stop = after(writeBudgetMs, () => budget.abort());
      const attempt: Attempt = {};
      void perform(socket, writer, frame.id, prepared, threadMute, budget.signal, attempt)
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
