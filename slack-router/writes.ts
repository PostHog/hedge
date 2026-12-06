import type { Counts } from "./counts.ts";
import { eventKey, type createRoutes, type Person } from "./routes.ts";
import type { SlackAnswer, SlackCall } from "./slack-api.ts";
import { renderEphemeral, renderPost } from "./slack-text.ts";
import { markLifetimeMs, type After, type Store, type WriteMark } from "./store.ts";
import type { FrameSocket, HubToRouter, WriteFrame, Written } from "./wire.ts";

export const writeBudgetMs = 12_000;
export const writeLimits = { perSocket: 5, app: 20, perPersonPerMinute: 20, feedbackPerMark: 10, postsPerMark: 5 };
export const inviteHint = "\n_Invite Hedge to that channel for in-channel feedback._";
export const unknownDelivery: Failure = { ok: false, code: "unavailable", unknown: true, message: "Slack did not answer cleanly; check the thread before posting again" };

const minute = 60_000;
const ok: Written = { ok: true };
const denied: Failure = { ok: false, code: "denied" };
const unavailable: Failure = { ok: false, code: "unavailable" };
const quiet = { unfurl_links: false, unfurl_media: false, link_names: false };

type Writer = Person & { generation: number };
type WriteOptions = { store: Store; slack: SlackCall; counts: Counts; routes: ReturnType<typeof createRoutes>; monotonic: () => number; after: After; allowVisibleReplies: boolean; linkHosts: readonly string[] };
type Failure = Extract<Written, { ok: false }>;
type Thread = string | Failure;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isNotInChannel = (answer: SlackAnswer) => !answer.ok && (answer.error === "not_in_channel" || answer.error === "channel_not_found");

function failureOf(answer: Extract<SlackAnswer, { ok: false }>): Failure {
  if (answer.error === "ratelimited") return { ok: false, code: "rate_limited", ...("retryAfter" in answer && answer.retryAfter ? { message: `Slack asked to wait ${answer.retryAfter} seconds` } : {}) };
  if (isNotInChannel(answer)) return { ok: false, code: "not_in_channel" };
  return unavailable;
}

function within<T>(signal: AbortSignal, work: Promise<T>) {
  return new Promise<T>((resolve, reject) => {
    const abandon = () => reject(new Error("the write ran out of time"));
    if (signal.aborted) return abandon();
    signal.addEventListener("abort", abandon, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abandon));
  });
}

export function createWrites({ store, slack, counts, routes, monotonic, after, allowVisibleReplies, linkHosts }: WriteOptions) {
  const running = new Map<FrameSocket, number>();
  let runningInApp = 0;
  const recent = new Map<string, number[]>();
  const perMark = new Map<string, { feedback: number; posts: number; since: number }>();
  const resolving = new Map<string, Promise<Thread>>();

  const isLive = (socket: FrameSocket, writer: Writer) => routes.isActive(writer, socket) && !routes.isFenced(writer);

  const admit = (socket: FrameSocket, writer: Writer, frame: WriteFrame) => {
    const personKey = eventKey(writer, "");
    const markKey = eventKey(writer, frame.id);
    const times = (recent.get(personKey) ?? []).filter((time) => monotonic() - time < minute);
    const mark = perMark.get(markKey) ?? { feedback: 0, posts: 0, since: monotonic() };
    const isPost = frame.action === "post";
    const full = (running.get(socket) ?? 0) >= writeLimits.perSocket || runningInApp >= writeLimits.app || times.length >= writeLimits.perPersonPerMinute;
    if (full || (isPost ? mark.posts >= writeLimits.postsPerMark : mark.feedback >= writeLimits.feedbackPerMark)) return undefined;
    recent.set(personKey, [...times, monotonic()]);
    perMark.set(markKey, isPost ? { ...mark, posts: mark.posts + 1 } : { ...mark, feedback: mark.feedback + 1 });
    running.set(socket, (running.get(socket) ?? 0) + 1);
    runningInApp += 1;
    return () => {
      runningInApp -= 1;
      const left = (running.get(socket) ?? 1) - 1;
      if (left > 0) running.set(socket, left);
      else running.delete(socket);
    };
  };

  const lookUpThread = async (writer: Writer, id: string, mark: WriteMark, signal: AbortSignal): Promise<Thread> => {
    const answer = await slack("reactions.get", { channel: mark.channel, timestamp: mark.ts }, signal);
    if (!answer.ok) return failureOf(answer);
    const message = answer.body.message;
    const parent = isRecord(message) && typeof message.thread_ts === "string" && message.thread_ts !== mark.ts ? message.thread_ts : "";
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

  const ephemeral = async (writer: Writer, mark: WriteMark, thread: Thread, text: string, signal: AbortSignal, active: () => boolean): Promise<Written> => {
    if (typeof thread !== "string" && thread.code !== "not_in_channel") return thread;
    if (typeof thread === "string") {
      const answer = await slack("chat.postEphemeral", { channel: mark.channel, user: writer.user, text, ...(thread ? { thread_ts: thread } : {}), ...quiet }, signal);
      if (answer.ok) return ok;
      if (!isNotInChannel(answer)) return failureOf(answer);
    }
    if (!active()) return denied;
    const direct = await slack("chat.postMessage", { channel: writer.user, text: text + (mark.channel.startsWith("D") ? "" : inviteHint), ...quiet }, signal);
    if (!direct.ok) return direct.error === "ambiguous" ? unknownDelivery : failureOf(direct);
    counts.add("dmFallback");
    return ok;
  };

  const post = async (writer: Writer, mark: WriteMark, thread: Thread, text: string, signal: AbortSignal, active: () => boolean): Promise<Written> => {
    if (typeof thread !== "string") return thread;
    if (!(await within(signal, store.answered(store.mayPost(writer, writer.generation)))) || !active()) return denied;
    const answer = await slack(
      "chat.postMessage",
      {
        channel: mark.channel,
        thread_ts: thread || mark.ts,
        reply_broadcast: false,
        ...quiet,
        text: `${text}\n— via Hedge`,
        blocks: [
          { type: "section", text: { type: "mrkdwn", text } },
          { type: "context", elements: [{ type: "mrkdwn", text: `Sent via Hedge for <@${writer.user}>` }] },
        ],
      },
      signal,
    );
    if (answer.ok) return ok;
    return answer.error === "ambiguous" ? unknownDelivery : failureOf(answer);
  };

  const perform = async (socket: FrameSocket, writer: Writer, frame: WriteFrame, text: string, signal: AbortSignal): Promise<Written> => {
    const active = () => isLive(socket, writer);
    const mark = await within(signal, store.answered(store.writeMark(writer, writer.generation, frame.id)));
    if (!mark || !active()) return denied;
    if (frame.action === "react" || frame.action === "unreact") {
      const answer = await slack(frame.action === "react" ? "reactions.add" : "reactions.remove", { channel: mark.channel, timestamp: mark.ts, name: frame.emoji }, signal);
      return answer.ok || (!answer.ok && answer.error === (frame.action === "react" ? "already_reacted" : "no_reaction")) ? ok : failureOf(answer);
    }
    if (frame.action === "post" && !(allowVisibleReplies && mark.visibleReplies)) return denied;
    const thread = await threadOf(writer, frame.id, mark, signal);
    if (!active()) return denied;
    return frame.action === "ephemeral" ? ephemeral(writer, mark, thread, text, signal, active) : post(writer, mark, thread, text, signal, active);
  };

  const textOf = (frame: WriteFrame) => (frame.action === "ephemeral" ? renderEphemeral(frame.parts, linkHosts) : frame.action === "post" ? renderPost(frame.text) : "");

  return {
    write(socket: FrameSocket, writer: Writer, frame: Extract<HubToRouter, { type: "write" }>, reply: (written: Written) => void) {
      const answer = (action: string, written: Written) => {
        counts.wrote(action, written.ok ? "ok" : written.unknown ? "unknown" : written.code);
        reply(written);
      };
      if (frame.action === "invalid") return answer("invalid", { ok: false, code: "invalid" });
      const text = textOf(frame);
      if (text === undefined) return answer(frame.action, { ok: false, code: "invalid" });
      if (!isLive(socket, writer)) return answer(frame.action, denied);
      const release = admit(socket, writer, frame);
      if (!release) return answer(frame.action, { ok: false, code: "rate_limited" });
      const budget = new AbortController();
      const stop = after(writeBudgetMs, () => budget.abort());
      void perform(socket, writer, frame, text, budget.signal)
        .catch(() => unavailable)
        .then((written) => {
          stop();
          release();
          answer(frame.action, written);
        });
    },
    sweep() {
      for (const [key, times] of recent) if (times.every((time) => monotonic() - time >= minute)) recent.delete(key);
      for (const [key, mark] of perMark) if (monotonic() - mark.since >= markLifetimeMs) perMark.delete(key);
    },
  };
}
