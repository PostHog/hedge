import { randomUUID } from "node:crypto";
import type { Counts } from "./counts.ts";
import { shortcutEventPrefix } from "./events.ts";
import { muteActions } from "./mute-button.ts";
import { eventKey, type createRoutes, type Person } from "./routes.ts";
import type { SlackAnswer, SlackCall } from "./slack-api.ts";
import { renderEphemeral, renderPost, renderPostLink } from "./slack-text.ts";
import { type After, markLifetimeMs, type StatusPlace, type StatusRow, type Store, type ThreadPlace, type WriteMark } from "./store.ts";
import type { AgentReaction, BotReaction, FrameSocket, RouterWriteAction, WriteFrame, Written } from "./wire.ts";

export const writeBudgetMs = 12_000;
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

const minute = 60_000;
const ok: Written = { ok: true };
const denied: Failure = { ok: false, code: "denied" };
const unavailable: Failure = { ok: false, code: "unavailable" };
const rateLimited: Failure = { ok: false, code: "rate_limited" };
export const quiet = { unfurl_links: false, unfurl_media: false, link_names: false, parse: "none" };
const maybeSent = new Set(["ambiguous", "internal_error", "fatal_error"]);
export const mayHaveSent = (answer: SlackAnswer) => answer.ok || maybeSent.has(answer.error);

type Writer = Person & { generation: number };
type WriteOptions = { store: Store; slack: SlackCall; counts: Counts; routes: Pick<ReturnType<typeof createRoutes>, "isActive" | "isFenced">; now: () => number; monotonic: () => number; after: After; allowVisibleReplies: boolean; linkHosts: readonly string[]; statusLimits: StatusLimits; muteKey: Buffer };
type Failure = Extract<Written, { ok: false }>;
type Thread = string | Failure;
type Prepared =
  | { action: "react" | "unreact"; emoji: BotReaction }
  | { action: "agent-react"; emoji: AgentReaction }
  | { action: "ephemeral"; text: string; muteButton: boolean }
  | { action: "post"; text: string; link: string }
  | { action: "status"; statusKey: string; text: string; link: string }
  | { action: "unmute" };
type Live = (mark: WriteMark) => boolean;
type Quota = "feedback" | "posts" | "agentReactions";
type Used = Record<Quota, number> & { expiresAt: number; since: number; ended: boolean };
type Message = { text: string; blocks: Record<string, unknown>[] };
type Attempt = { sent?: Failure };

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
  if (answer.body.channel !== mark.channel || !isRecord(message) || message.ts !== mark.ts) return undefined;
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

  const end = async (writer: Writer, id: string, mark: WriteMark, signal: AbortSignal) => {
    const key = eventKey(writer, id);
    perMark.set(key, { ...(perMark.get(key) ?? unused(mark)), ended: true });
    await within(signal, store.answered(store.endMark(writer, id))).catch(() => undefined);
  };

  const lookUpThread = async (writer: Writer, id: string, mark: WriteMark, signal: AbortSignal): Promise<Thread> => {
    const answer = await slack("reactions.get", { channel: mark.channel, timestamp: mark.ts }, signal);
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

  const silenced = (place: ThreadPlace, signal: AbortSignal) => within(signal, store.answered(store.isMuted(place)));

  const withMute = (writer: Writer, mark: WriteMark, thread: Thread, muteButton: boolean) => (text: string) => {
    if (!muteButton || !allowVisibleReplies || !mark.visibleReplies || typeof thread !== "string") return { text };
    return { text, blocks: [{ type: "section", text: { type: "mrkdwn", text, verbatim: true } }, muteActions(muteKey, threadPlaceOf(writer, mark, thread))] };
  };

  const ephemeral = async (writer: Writer, id: string, mark: WriteMark, thread: Thread, { text, muteButton }: Extract<Prepared, { action: "ephemeral" }>, signal: AbortSignal, live: Live): Promise<Written> => {
    if (typeof thread !== "string" && thread.code !== "not_in_channel") return thread;
    const content = withMute(writer, mark, thread, muteButton);
    if (typeof thread === "string") {
      const answer = await slack("chat.postEphemeral", { channel: mark.channel, user: writer.user, ...content(text), ...(thread ? { thread_ts: thread } : {}), ...quiet }, signal);
      if (answer.ok) return ok;
      if (answer.error === "user_not_in_channel") await end(writer, id, mark, signal);
      if (!isNotInChannel(answer)) return failureOf(answer);
    }
    if (!live(mark)) return denied;
    const sent = sentOrNot(await slack("chat.postMessage", { channel: writer.user, ...content(text + (mark.channel.startsWith("D") ? "" : inviteHint)), ...quiet }, signal));
    if (sent.ok) counts.add("dmFallback");
    return sent;
  };

  const post = async (writer: Writer, id: string, thread: Thread, { text, link }: Extract<Prepared, { action: "post" }>, signal: AbortSignal, live: Live): Promise<Written> => {
    if (typeof thread !== "string") return thread;
    const mark = await within(signal, store.answered(store.writeMark(writer, writer.generation, id)));
    if (!mark?.visibleReplies || !live(mark)) return denied;
    if (await silenced(threadPlaceOf(writer, mark, thread), signal)) return mutedByOwner;
    if (signal.aborted || !live(mark)) return denied;
    const message = messageOf(text, `Sent from <@${writer.user}>'s ${hedgeLink}${link ? ` · ${link}` : ""}`);
    return sentOrNot(await slack("chat.postMessage", { channel: mark.channel, thread_ts: thread || mark.ts, reply_broadcast: false, ...quiet, ...message }, signal));
  };

  const inOrder = <T>(key: string, signal: AbortSignal, work: () => Promise<T>) => {
    const run = (statusQueues.get(key) ?? Promise.resolve()).then(() => (signal.aborted ? Promise.reject(new Error("the write ran out of time")) : work()));
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    statusQueues.set(key, settled);
    void settled.then(() => statusQueues.get(key) === settled && statusQueues.delete(key));
    return within(signal, run);
  };

  const statusMessage = (writer: Writer, { text, link }: Extract<Prepared, { action: "status" }>, place: StatusPlace) => {
    const seconds = Math.floor(now() / 1000);
    const asOf = `<!date^${seconds}^{time}|${new Date(seconds * 1000).toISOString()}>`;
    return messageOf(text, `Sent from <@${writer.user}>'s ${hedgeLink}${link ? ` · ${link}` : ""} · as of ${asOf}`, [muteActions(muteKey, place)]);
  };

  const reread = (writer: Writer, id: string, signal: AbortSignal) => within(signal, store.answered(store.writeMark(writer, writer.generation, id)));

  const mayWrite = (mark: WriteMark | undefined, signal: AbortSignal, live: Live): mark is WriteMark => mark !== undefined && mark.visibleReplies && !signal.aborted && live(mark);

  const firstStatus = async (writer: Writer, id: string, place: StatusPlace, message: Message, signal: AbortSignal, live: Live, attempt: Attempt, mark: WriteMark): Promise<Written | undefined> => {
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
    const again = await reread(writer, id, signal).catch(() => null);
    if (again === null) return refuse(unavailable);
    const muted = again === undefined ? false : await silenced(place, signal).catch(() => null);
    if (muted === null) return refuse(unavailable);
    if (muted) return refuse(mutedByOwner);
    if (!mayWrite(again, signal, live)) return refuse(denied);
    if (!charge(writer, id, again, "posts")) return refuse(rateLimited);
    attempt.sent = statusUnknown;
    const answer = await slack("chat.postMessage", { channel: place.channel, thread_ts: place.rootTs, reply_broadcast: false, ...quiet, ...message }, signal);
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

  const claimEdit = async (writer: Writer, id: string, place: StatusPlace, signal: AbortSignal): Promise<{ statusTs: string; mark: WriteMark | undefined; muted: boolean } | Failure> => {
    const statusTs = await within(signal, store.answered(store.claimStatusEdit(place, limits.editsPerStatus, limits.editCooldownMs)));
    if (statusTs === undefined) return refusedEdit(await within(signal, store.answered(store.statusOf(place))), limits);
    return { statusTs, mark: await reread(writer, id, signal), muted: await silenced(place, signal) };
  };

  const editStatus = async (writer: Writer, id: string, place: StatusPlace, message: Message, signal: AbortSignal, live: Live, attempt: Attempt): Promise<Written> => {
    statusUpdates = statusUpdates.filter((update) => monotonic() - update.at < minute);
    if (monotonic() < statusBlockedUntil || statusUpdates.length >= limits.updatesPerMinute) return rateLimited;
    const update = { at: monotonic() };
    statusUpdates.push(update);
    const giveBack = () => (statusUpdates = statusUpdates.filter((one) => one !== update));
    const claimed = await claimEdit(writer, id, place, signal).catch((error: unknown) => {
      giveBack();
      throw error;
    });
    if ("ok" in claimed) {
      giveBack();
      return claimed;
    }
    if (claimed.muted) {
      giveBack();
      return mutedByOwner;
    }
    if (!mayWrite(claimed.mark, signal, live)) {
      giveBack();
      return denied;
    }
    if (monotonic() < statusBlockedUntil) {
      giveBack();
      return rateLimited;
    }
    update.at = monotonic();
    attempt.sent = unknownDelivery;
    const answer = await slack("chat.update", { channel: place.channel, ts: claimed.statusTs, link_names: false, parse: "none", ...message }, signal);
    if (!answer.ok && answer.error === "message_not_found") return store.answered(store.deletedStatus(place)).then(() => statusDeleted, () => unavailable);
    if (!answer.ok && answer.error === "ratelimited") statusBlockedUntil = Math.max(statusBlockedUntil, monotonic() + (Number(answer.retryAfter) || 5) * 1000);
    return sentOrNot(answer);
  };

  const status = async (writer: Writer, id: string, mark: WriteMark, prepared: Extract<Prepared, { action: "status" }>, signal: AbortSignal, live: Live, attempt: Attempt): Promise<Written> => {
    if (!(allowVisibleReplies && mark.visibleReplies)) return denied;
    const thread = await threadOf(writer, id, mark, signal);
    if (typeof thread !== "string") return thread;
    if (!live(mark)) return denied;
    const place: StatusPlace = { team: writer.team, user: writer.user, channel: mark.channel, rootTs: thread || mark.ts, statusKey: prepared.statusKey };
    return inOrder(JSON.stringify(place), signal, async () => {
      const fresh = await reread(writer, id, signal);
      if (!mayWrite(fresh, signal, live)) return denied;
      const message = statusMessage(writer, prepared, place);
      const first = (await within(signal, store.answered(store.statusOf(place)))) ? undefined : await firstStatus(writer, id, place, message, signal, live, attempt, fresh);
      return first ?? editStatus(writer, id, place, message, signal, live, attempt);
    });
  };

  const perform = async (socket: FrameSocket, writer: Writer, id: string, prepared: Prepared, signal: AbortSignal, attempt: Attempt): Promise<Written> => {
    const live: Live = (mark) => isLive(socket, writer) && now() < mark.expiresAt && !perMark.get(eventKey(writer, id))?.ended;
    if (perMark.get(eventKey(writer, id))?.ended) return denied;
    const mark = await within(signal, store.answered(store.writeMark(writer, writer.generation, id)));
    if (!mark || !live(mark)) return denied;
    if (prepared.action === "status") return status(writer, id, mark, prepared, signal, live, attempt);
    if (prepared.action === "unmute") return unmute(writer, id, mark, signal, live);
    if (prepared.action === "agent-react") {
      if (!(allowVisibleReplies && mark.visibleReplies)) return denied;
      const thread = await threadOf(writer, id, mark, signal);
      if (typeof thread !== "string") return thread;
      if (await silenced(threadPlaceOf(writer, mark, thread), signal)) return mutedByOwner;
      if (signal.aborted || !live(mark)) return denied;
    }
    if (!charge(writer, id, mark, quotaOf(prepared))) return rateLimited;
    if ("emoji" in prepared) {
      const adds = prepared.action !== "unreact";
      const answer = await slack(adds ? "reactions.add" : "reactions.remove", { channel: mark.channel, timestamp: mark.ts, name: prepared.emoji }, signal);
      return answer.ok || answer.error === (adds ? "already_reacted" : "no_reaction") ? ok : failureOf(answer);
    }
    if (prepared.action === "post" && !(allowVisibleReplies && mark.visibleReplies)) return denied;
    const thread = await threadOf(writer, id, mark, signal);
    if (!live(mark)) return denied;
    return prepared.action === "ephemeral" ? ephemeral(writer, id, mark, thread, prepared, signal, live) : post(writer, id, thread, prepared, signal, live);
  };

  const unmute = async (writer: Writer, id: string, mark: WriteMark, signal: AbortSignal, live: Live): Promise<Written> => {
    if (!(allowVisibleReplies && mark.visibleReplies)) return denied;
    if (!charge(writer, id, mark, "feedback")) return rateLimited;
    const thread = await threadOf(writer, id, mark, signal);
    if (typeof thread !== "string") return thread;
    if (!live(mark)) return denied;
    await within(signal, store.answered(store.unmuteThread(threadPlaceOf(writer, mark, thread), now() * 1000)));
    return ok;
  };

  return {
    write(socket: FrameSocket, writer: Writer, frame: WriteFrame, reply: (written: Written) => void) {
      const answer = (action: string, written: Written) => {
        counts.wrote(action, written.ok ? "ok" : written.unknown ? "unknown" : written.code);
        reply(written);
      };
      const prepared = prepare(frame.write);
      if (!prepared) return answer(frame.write?.action ?? "invalid", { ok: false, code: "invalid" });
      if (frame.id.startsWith(shortcutEventPrefix) && (prepared.action !== "ephemeral" || prepared.muteButton)) return answer(prepared.action, denied);
      if (!isLive(socket, writer)) return answer(prepared.action, denied);
      const release = admit(socket, writer);
      if (!release) return answer(prepared.action, rateLimited);
      const budget = new AbortController();
      const stop = after(writeBudgetMs, () => budget.abort());
      const attempt: Attempt = {};
      void perform(socket, writer, frame.id, prepared, budget.signal, attempt)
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
    },
  };
}
