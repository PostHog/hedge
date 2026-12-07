import type { Counts } from "./counts.ts";
import { eventKey, type createRoutes, type Person } from "./routes.ts";
import type { SlackAnswer, SlackCall } from "./slack-api.ts";
import { renderEphemeral, renderPost, renderPostLink } from "./slack-text.ts";
import { type After, markLifetimeMs, type Store, type WriteMark } from "./store.ts";
import type { BotReaction, FrameSocket, WriteAction, WriteFrame, Written } from "./wire.ts";

export const writeBudgetMs = 12_000;
export const writeLimits = { perSocket: 5, app: 20, perPersonPerMinute: 20, feedbackPerMark: 10, postsPerMark: 5 };
export const hedgeSite = "https://posthog.github.io/hedge/";
export const siteLink = (path: "" | "slack/", content: "intro" | "home" | "reply") => `${hedgeSite}${path}?utm_source=slack&utm_content=${content}`;
export const growYourOwn = `. Grow your own <${siteLink("slack/", "reply")}|Hedge>.`;
export const inviteHint = "\n_Invite Hedge to that channel for in-channel feedback._";
export const unknownDelivery: Failure = { ok: false, code: "unavailable", unknown: true, message: "Slack did not answer cleanly; check the thread before posting again" };

const minute = 60_000;
const ok: Written = { ok: true };
const denied: Failure = { ok: false, code: "denied" };
const unavailable: Failure = { ok: false, code: "unavailable" };
const rateLimited: Failure = { ok: false, code: "rate_limited" };
export const quiet = { unfurl_links: false, unfurl_media: false, link_names: false, parse: "none" };
const maybeSent = new Set(["ambiguous", "internal_error", "fatal_error"]);
export const mayHaveSent = (answer: SlackAnswer) => answer.ok || maybeSent.has(answer.error);

type Writer = Person & { generation: number };
type WriteOptions = { store: Store; slack: SlackCall; counts: Counts; routes: ReturnType<typeof createRoutes>; now: () => number; monotonic: () => number; after: After; allowVisibleReplies: boolean; linkHosts: readonly string[] };
type Failure = Extract<Written, { ok: false }>;
type Thread = string | Failure;
type Prepared = { action: "react" | "unreact"; emoji: BotReaction } | { action: "ephemeral"; text: string } | { action: "post"; text: string; link: string };
type Live = (mark: WriteMark) => boolean;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isNotInChannel = (answer: SlackAnswer) => !answer.ok && (answer.error === "not_in_channel" || answer.error === "channel_not_found");

function failureOf(answer: Extract<SlackAnswer, { ok: false }>): Failure {
  if (answer.error === "ratelimited") return { ok: false, code: "rate_limited", ...(answer.retryAfter ? { message: `Slack asked to wait ${answer.retryAfter} seconds` } : {}) };
  if (isNotInChannel(answer)) return { ok: false, code: "not_in_channel" };
  return unavailable;
}

const sentOrNot = (answer: SlackAnswer): Written => (answer.ok ? ok : maybeSent.has(answer.error) ? unknownDelivery : failureOf(answer));

const isSlackTs = (value: unknown): value is string => typeof value === "string" && /^\d{1,13}\.\d{6}$/.test(value);
const notAfter = (earlier: string, later: string) => earlier.padStart(20, "0") <= later.padStart(20, "0");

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

export function createWrites({ store, slack, counts, routes, now, monotonic, after, allowVisibleReplies, linkHosts }: WriteOptions) {
  const running = new Map<FrameSocket, number>();
  let runningInApp = 0;
  const recent = new Map<string, number[]>();
  const perMark = new Map<string, { feedback: number; posts: number; expiresAt: number; since: number; ended: boolean }>();
  const resolving = new Map<string, Promise<Thread>>();

  const isLive = (socket: FrameSocket, writer: Writer) => routes.isActive(writer, socket) && !routes.isFenced(writer);

  const prepare = (write: WriteAction | undefined): Prepared | undefined => {
    if (!write) return undefined;
    if (write.action === "react" || write.action === "unreact") return write;
    if (write.action === "ephemeral") {
      const text = renderEphemeral(write.parts, linkHosts);
      return text === undefined ? undefined : { action: "ephemeral", text };
    }
    const text = renderPost(write.text);
    const link = write.link ? renderPostLink(write.link, linkHosts) : "";
    return text === undefined || link === undefined ? undefined : { action: "post", text, link };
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

  const charge = (writer: Writer, id: string, mark: WriteMark, isPost: boolean) => {
    const key = eventKey(writer, id);
    const used = perMark.get(key) ?? { feedback: 0, posts: 0, expiresAt: mark.expiresAt, since: monotonic(), ended: false };
    if (isPost ? used.posts >= writeLimits.postsPerMark : used.feedback >= writeLimits.feedbackPerMark) return false;
    perMark.set(key, isPost ? { ...used, posts: used.posts + 1 } : { ...used, feedback: used.feedback + 1 });
    return true;
  };

  const end = async (writer: Writer, id: string, mark: WriteMark, signal: AbortSignal) => {
    const key = eventKey(writer, id);
    perMark.set(key, { ...(perMark.get(key) ?? { feedback: 0, posts: 0, expiresAt: mark.expiresAt, since: monotonic() }), ended: true });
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

  const ephemeral = async (writer: Writer, id: string, mark: WriteMark, thread: Thread, text: string, signal: AbortSignal, live: Live): Promise<Written> => {
    if (typeof thread !== "string" && thread.code !== "not_in_channel") return thread;
    if (typeof thread === "string") {
      const answer = await slack("chat.postEphemeral", { channel: mark.channel, user: writer.user, text, ...(thread ? { thread_ts: thread } : {}), ...quiet }, signal);
      if (answer.ok) return ok;
      if (answer.error === "user_not_in_channel") await end(writer, id, mark, signal);
      if (!isNotInChannel(answer)) return failureOf(answer);
    }
    if (!live(mark)) return denied;
    const sent = sentOrNot(await slack("chat.postMessage", { channel: writer.user, text: text + (mark.channel.startsWith("D") ? "" : inviteHint), ...quiet }, signal));
    if (sent.ok) counts.add("dmFallback");
    return sent;
  };

  const post = async (writer: Writer, id: string, thread: Thread, { text, link }: Extract<Prepared, { action: "post" }>, signal: AbortSignal, live: Live): Promise<Written> => {
    if (typeof thread !== "string") return thread;
    const mark = await within(signal, store.answered(store.writeMark(writer, writer.generation, id)));
    if (!mark?.visibleReplies || !live(mark)) return denied;
    const footer = `Sent from <@${writer.user}>'s Hedge${link ? ` · ${link}` : ""}${growYourOwn}`;
    const blocks = [
      { type: "section", expand: true, text: { type: "mrkdwn", text, verbatim: true } },
      { type: "context", elements: [{ type: "mrkdwn", text: footer, verbatim: true }] },
    ];
    return sentOrNot(await slack("chat.postMessage", { channel: mark.channel, thread_ts: thread || mark.ts, reply_broadcast: false, ...quiet, text: `${text}\n${footer}`, blocks }, signal));
  };

  const perform = async (socket: FrameSocket, writer: Writer, id: string, prepared: Prepared, signal: AbortSignal): Promise<Written> => {
    const live: Live = (mark) => isLive(socket, writer) && now() < mark.expiresAt && !perMark.get(eventKey(writer, id))?.ended;
    if (perMark.get(eventKey(writer, id))?.ended) return denied;
    const mark = await within(signal, store.answered(store.writeMark(writer, writer.generation, id)));
    if (!mark || !live(mark)) return denied;
    if (!charge(writer, id, mark, prepared.action === "post")) return rateLimited;
    if ("emoji" in prepared) {
      const answer = await slack(prepared.action === "react" ? "reactions.add" : "reactions.remove", { channel: mark.channel, timestamp: mark.ts, name: prepared.emoji }, signal);
      return answer.ok || answer.error === (prepared.action === "react" ? "already_reacted" : "no_reaction") ? ok : failureOf(answer);
    }
    if (prepared.action === "post" && !(allowVisibleReplies && mark.visibleReplies)) return denied;
    const thread = await threadOf(writer, id, mark, signal);
    if (!live(mark)) return denied;
    return prepared.action === "ephemeral" ? ephemeral(writer, id, mark, thread, prepared.text, signal, live) : post(writer, id, thread, prepared, signal, live);
  };

  return {
    write(socket: FrameSocket, writer: Writer, frame: WriteFrame, reply: (written: Written) => void) {
      const answer = (action: string, written: Written) => {
        counts.wrote(action, written.ok ? "ok" : written.unknown ? "unknown" : written.code);
        reply(written);
      };
      const prepared = prepare(frame.write);
      if (!prepared) return answer(frame.write?.action ?? "invalid", { ok: false, code: "invalid" });
      if (!isLive(socket, writer)) return answer(prepared.action, denied);
      const release = admit(socket, writer);
      if (!release) return answer(prepared.action, rateLimited);
      const budget = new AbortController();
      const stop = after(writeBudgetMs, () => budget.abort());
      void perform(socket, writer, frame.id, prepared, budget.signal)
        .catch(() => unavailable)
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
