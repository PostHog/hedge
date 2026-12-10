import type { Counts } from "./counts.ts";
import { actionTsOf, clickDeadlineMs } from "./home.ts";
import { messageMenuAccessory, statusBlockId, statusRevisionOf, type MessageMenuClick } from "./message-menu.ts";
import { issuedAtOf, muteAction, readMute, unmuteAction, unmuteElement, unmuteKeyOf, type MuteButton } from "./mute-button.ts";
import { eventKey, type Person } from "./routes.ts";
import { retrySecondsOf, type SlackAnswer, type SlackCall } from "./slack-api.ts";
import { actorOf } from "./shortcuts.ts";
import type { After, ClickUnmuting, Mute, Muting, Store, ThreadPlace } from "./store.ts";
import { isSlackTs, messageOf, quiet, writeBudgetMs, type QueueStatus } from "./writes.ts";

export const muteText = {
  notOwner: "Only the person who started this Hedge thread can mute it.",
  muted: "Muted Hedge in this thread. Click Unmute to turn updates back on. If this note is gone, choose Mute in this thread from the ... menu of a Hedge reply here to get the button back.",
  stale: "That Mute button is from before you unmuted. Use Mute on the latest status message.",
  expired: "That Mute button has expired.",
};
export const unmuteText = {
  notOwner: "Only the person who started this Hedge thread can unmute it.",
  unmuted: "Unmuted Hedge in this thread. Mention Hedge in the thread to have its T3 thread post again.",
  expired: "That Unmute button has expired. Choose Mute in this thread from the ... menu of a Hedge reply here to get a new one.",
};
export const mutedSuffix = " · Muted";
export const muteClickLimits = { perClicker: 20, windowMs: 60_000, clickers: 10_000, section: 3_000, footer: 2_600, feedbackInFlight: 10 };
export const muteButtonLifetimeMs = 31 * 24 * 60 * 60_000;
export const muteButtonSkewMs = 5 * 60_000;

type MuteOptions = { team: string; key: Buffer; store: Store; slack: SlackCall; counts: Counts; now: () => number; monotonic: () => number; after: After; allowVisibleReplies: boolean; queueStatus: QueueStatus };
type Clicked = { ts: string; blocks: unknown };
type Click = { clicker: Person; button: MuteButton; unmute: boolean; once: string; local: boolean; threaded: boolean; where?: string; message?: Clicked };
type Keys = { mute: Buffer; unmute: Buffer };

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isBotPayload = (payload: Record<string, unknown>) => payload.bot_id !== undefined || (isRecord(payload.user) && (payload.user.is_bot === true || payload.user.bot_id !== undefined));
const channelPattern = /^[CDG][A-Z0-9]{1,30}$/;
const answer = (status: number) => new Response(null, { status });

export const isMuteClick = (payload: Record<string, unknown>) => payload.type === "block_actions" && Array.isArray(payload.actions) && payload.actions.some((action) => isRecord(action) && (action.action_id === muteAction || action.action_id === unmuteAction));

export function whereOf(payload: Record<string, unknown>) {
  if (payload.channel === undefined || payload.channel === null) return { where: undefined };
  const id = isRecord(payload.channel) ? payload.channel.id : undefined;
  return typeof id === "string" && channelPattern.test(id) ? { where: id } : undefined;
}

export const isLocal = (payload: Record<string, unknown>, team: string) => {
  const user = isRecord(payload.user) ? payload.user : {};
  return user.team_id === team || (user.team_id === undefined && payload.is_ext_shared_channel === false);
};

export const isThreaded = (payload: Record<string, unknown>) => [payload.container, payload.message].some((part) => isRecord(part) && isSlackTs(part.thread_ts));

function clickOf(payload: Record<string, unknown>, team: string, keys: Keys, now: number): Click | undefined {
  const clicker = actorOf(payload, team);
  const { actions } = payload;
  const action: unknown = Array.isArray(actions) && actions.length === 1 ? actions[0] : undefined;
  if (!clicker || !isRecord(action) || action.type !== "button" || (action.action_id !== muteAction && action.action_id !== unmuteAction) || actionTsOf(action.action_ts) === undefined) return undefined;
  const unmute = action.action_id === unmuteAction;
  const once = typeof payload.trigger_id === "string" && payload.trigger_id !== "" && payload.trigger_id.length <= 200 ? payload.trigger_id : String(action.action_ts);
  const button = readMute(unmute ? keys.unmute : keys.mute, team, action.value);
  const located = whereOf(payload);
  if (!button || !located || button.issuedAt * 1000 > now + muteButtonSkewMs) return undefined;
  const { where } = located;
  const ephemeral = isRecord(payload.container) && payload.container.is_ephemeral === true;
  const message = !ephemeral && isRecord(payload.message) && isSlackTs(payload.message.ts) ? { ts: payload.message.ts, blocks: payload.message.blocks } : undefined;
  return { clicker, button, unmute, once, local: isLocal(payload, team), threaded: isThreaded(payload), ...(where ? { where } : {}), ...(message ? { message } : {}) };
}

const mrkdwnOf = (value: unknown, limit: number) => (isRecord(value) && value.type === "mrkdwn" && typeof value.text === "string" && value.text !== "" && value.text.length <= limit ? value.text : undefined);

function shownOf(blocks: unknown) {
  if (!Array.isArray(blocks)) return undefined;
  const section = blocks.find((block) => isRecord(block) && block.type === "section");
  const context = blocks.find((block) => isRecord(block) && block.type === "context");
  const text = isRecord(section) ? mrkdwnOf(section.text, muteClickLimits.section) : undefined;
  const elements = isRecord(context) && Array.isArray(context.elements) && context.elements.length === 1 ? context.elements : undefined;
  const shown = elements ? mrkdwnOf(elements[0], muteClickLimits.footer) : undefined;
  return text === undefined || shown === undefined ? undefined : { text, footer: shown };
}

export function mutedMessageOf(blocks: unknown, unmute: Record<string, unknown>) {
  const shown = shownOf(blocks);
  return shown && messageOf(shown.text, shown.footer.endsWith(mutedSuffix) ? shown.footer : `${shown.footer}${mutedSuffix}`, unmute);
}

export function unmutedMessageOf(blocks: unknown, revision: number) {
  const shown = shownOf(blocks);
  return shown?.footer.endsWith(mutedSuffix) ? messageOf(shown.text, shown.footer.slice(0, -mutedSuffix.length), messageMenuAccessory({ broadcast: false, mute: true }), statusBlockId(revision)) : undefined;
}

export function createMuteClicks({ team, key, store, slack, counts, now, monotonic, after, allowVisibleReplies, queueStatus }: MuteOptions) {
  const keys: Keys = { mute: key, unmute: unmuteKeyOf(key) };
  const clicks = new Map<string, number[]>();
  let feedbackInFlight = 0;
  let feedbackBlockedUntil = Number.NEGATIVE_INFINITY;

  const recentOf = (times: number[]) => times.filter((at) => monotonic() - at < muteClickLimits.windowMs);

  const mayClick = (clicker: Person) => {
    const id = eventKey(clicker, "");
    const times = recentOf(clicks.get(id) ?? []);
    if (times.length >= muteClickLimits.perClicker) return false;
    clicks.delete(id);
    const oldest = clicks.keys().next();
    if (clicks.size >= muteClickLimits.clickers && !oldest.done) clicks.delete(oldest.value);
    clicks.set(id, [...times, monotonic()]);
    return true;
  };

  const withBudget = async <T>(work: (signal: AbortSignal) => Promise<T>) => {
    const budget = new AbortController();
    const stop = after(writeBudgetMs, () => budget.abort());
    try {
      return await work(budget.signal);
    } finally {
      stop();
    }
  };

  const optional = (work: (signal: AbortSignal) => Promise<unknown>) => {
    if (feedbackInFlight >= muteClickLimits.feedbackInFlight || monotonic() < feedbackBlockedUntil) return counts.wrote("muteNote", "skipped");
    feedbackInFlight += 1;
    void withBudget(work)
      .catch(() => undefined)
      .finally(() => (feedbackInFlight -= 1));
  };

  const feedback = async (method: string, args: Record<string, unknown>, signal: AbortSignal): Promise<SlackAnswer | undefined> => {
    if (monotonic() < feedbackBlockedUntil) return undefined;
    try {
      const answered = await slack(method, args, signal);
      if (!answered.ok && answered.error === "ratelimited") {
        feedbackBlockedUntil = Math.max(feedbackBlockedUntil, monotonic() + retrySecondsOf(answered.retryAfter) * 1000);
        counts.add("slackRateLimited");
      }
      return answered;
    } catch {
      return undefined;
    }
  };

  const say = async (click: Click, user: string, text: string, signal: AbortSignal, accessory?: Record<string, unknown>) => {
    const { where, button } = click;
    if (where === undefined) return;
    const place = button.place;
    const threaded = where === place.channel && (click.threaded || (await store.answered(store.hasLiveStatus(place)).catch(() => false)));
    const blocks = accessory ? { blocks: [{ type: "section", text: { type: "mrkdwn", text, verbatim: true }, accessory }] } : {};
    await feedback("chat.postEphemeral", { channel: where, user, text, ...blocks, ...(threaded ? { thread_ts: place.rootTs } : {}), ...quiet }, signal);
  };

  const tell = (click: Click, user: string, text: string) => optional((signal) => say(click, user, text, signal));

  const unmuteButton = (place: ThreadPlace, epoch: number, revision?: number) => unmuteElement(keys.unmute, { place, epoch, ...(revision === undefined ? {} : { revision }), issuedAt: issuedAtOf(now()) });

  const redraw = (click: Click, mute: Mute, signal: AbortSignal) => {
    const { button, message, where } = click;
    const { place, revision } = button;
    if (!allowVisibleReplies || !message || revision === undefined || where !== place.channel) return Promise.resolve(false);
    const shown = mute.muted ? mutedMessageOf(message.blocks, unmuteButton(place, mute.epoch, revision)) : unmutedMessageOf(message.blocks, revision);
    if (!shown) return Promise.resolve(false);
    return store
      .answered(store.liveStatusKeyOf(place, message.ts))
      .then((live) =>
        live === undefined
          ? false
          : queueStatus({ ...place, channel: live.muteChannel }, signal, async () => {
              const current = await store.answered(store.statusShows(place, message.ts, revision, mute));
              if (!current || signal.aborted) return false;
              const updated = await feedback("chat.update", { channel: live.muteChannel, ts: message.ts, link_names: false, parse: "none", ...shown }, signal);
              return updated?.ok === true;
            }),
      )
      .catch(() => false);
  };

  const confirm = (click: Click) =>
    optional(async (signal) => {
      const { place, epoch } = click.button;
      if (await redraw(click, { muted: true, epoch }, signal)) return;
      const mute = await store.answered(store.muteOf(place)).catch(() => undefined);
      if (mute?.muted) await say(click, place.user, muteText.muted, signal, unmuteButton(place, mute.epoch));
    });

  const confirmUnmute = (click: Click, unmuting: ClickUnmuting, epoch: number) => {
    if (unmuting === "unpaired" || unmuting === "duplicate") return;
    optional(async (signal) => {
      await redraw(click, { muted: false, epoch }, signal);
      await say(click, click.button.place.user, unmuteText.unmuted, signal);
    });
  };

  const unmute = async (click: Click, deadlineMs: number) => {
    const update = store.unmuteClicked(click.button.place, click.once);
    const stored = await store.answered(update, deadlineMs).catch(() => undefined);
    if (!stored) {
      counts.wrote("unmuteClick", "failed");
      update.then(
        ({ unmuting, epoch }) => confirmUnmute(click, unmuting, epoch),
        () => undefined,
      );
      return answer(500);
    }
    counts.wrote("unmuteClick", stored.unmuting === "unmuted" ? "ok" : stored.unmuting === "unpaired" ? "denied" : stored.unmuting === "duplicate" ? "duplicate" : "unchanged");
    confirmUnmute(click, stored.unmuting, stored.epoch);
    return answer(200);
  };

  const located = async (click: Click): Promise<Click | "failed" | "elsewhere"> => {
    const { where, button } = click;
    if (where === undefined || where === button.place.channel) return click;
    const direct = where.startsWith("D");
    const found = await store.answered(Promise.all([store.canonicalChannelOf(team, button.place.channel), direct ? where : store.canonicalChannelOf(team, where)]), clickDeadlineMs).catch(() => undefined);
    if (!found) return "failed";
    const [canonical, here] = found;
    const moved = { ...button, place: { ...button.place, channel: canonical } };
    if (direct) return { ...click, button: moved };
    return canonical === here ? { ...click, where: canonical, button: moved } : "elsewhere";
  };

  const settle = (click: Click, muting: Muting) => {
    if (muting === "muted" || muting === "already") confirm(click);
    if (muting === "stale") tell(click, click.button.place.user, muteText.stale);
  };

  const outcomeOf = (muting: Muting) => (muting === "muted" ? "ok" : muting === "unpaired" ? "denied" : "unchanged");

  return {
    async click(payload: Record<string, unknown>) {
      const parsed = clickOf(payload, team, keys, now());
      if (!parsed) return answer(400);
      const action = parsed.unmute ? "unmuteClick" : "mute";
      const texts = parsed.unmute ? unmuteText : muteText;
      if (!mayClick(parsed.clicker)) {
        counts.wrote(action, "limited");
        return answer(200);
      }
      const startedAt = monotonic();
      const click = await located(parsed);
      if (click === "failed") {
        counts.wrote(action, "failed");
        return answer(500);
      }
      if (click === "elsewhere") return answer(400);
      const { place, epoch } = click.button;
      if (click.clicker.user !== place.user) {
        counts.wrote(action, "denied");
        if (click.local) tell(click, click.clicker.user, texts.notOwner);
        return answer(200);
      }
      if (now() - click.button.issuedAt * 1000 > muteButtonLifetimeMs) {
        counts.wrote(action, "expired");
        tell(click, place.user, texts.expired);
        return answer(200);
      }
      const deadlineMs = Math.max(1, clickDeadlineMs - (monotonic() - startedAt));
      if (click.unmute) return unmute(click, deadlineMs);
      const update = store.muteThread(place, epoch);
      const stored = await store.answered(update, deadlineMs).then(
        (muting) => ({ muting }),
        () => undefined,
      );
      if (!stored) {
        counts.wrote("mute", "failed");
        update.then(
          (muting) => settle(click, muting),
          () => undefined,
        );
        return answer(500);
      }
      counts.wrote("mute", outcomeOf(stored.muting));
      settle(click, stored.muting);
      return answer(200);
    },
    async overflow(payload: Record<string, unknown>, clicked: MessageMenuClick) {
      const clicker = actorOf(payload, team);
      if (!clicker || isBotPayload(payload)) return answer(400);
      if (!mayClick(clicker)) {
        counts.wrote("mute", "limited");
        return answer(200);
      }
      const startedAt = monotonic();
      const lookup = (async () => (await store.botPostOf(team, clicked.channel, clicked.ts)) ?? (await store.liveStatusByTs(team, clicked.channel, clicked.ts)))();
      const row = await store.answered(lookup, clickDeadlineMs).then(
        (found) => ({ found }),
        () => undefined,
      );
      if (!row) {
        counts.wrote("mute", "failed");
        return answer(500);
      }
      const post = row.found;
      if (!post || !isSlackTs(post.rootTs)) {
        counts.wrote("mute", "denied");
        return answer(200);
      }
      if (clicked.threadTs !== undefined && clicked.threadTs !== post.rootTs) return answer(400);
      const place: ThreadPlace = { team, user: post.user, channel: post.channel, rootTs: post.rootTs };
      const local = isLocal(payload, team);
      const threaded = isThreaded(payload);
      const revision = post.kind === "status" ? statusRevisionOf(clicked.blocks) : undefined;
      const clickFor = (epoch: number): Click => ({ clicker, button: { place, epoch, ...(revision === undefined ? {} : { revision }), issuedAt: 0 }, unmute: false, once: clicked.once, local, threaded, where: post.channel, message: { ts: clicked.ts, blocks: clicked.blocks } });
      if (clicker.user !== post.user) {
        counts.wrote("mute", "denied");
        if (local) tell(clickFor(0), clicker.user, muteText.notOwner);
        return answer(200);
      }
      const update = store.muteThreadCurrent(place, clicked.once);
      const stored = await store.answered(update, Math.max(1, clickDeadlineMs - (monotonic() - startedAt))).catch(() => undefined);
      if (!stored) {
        counts.wrote("mute", "failed");
        update.then(
          ({ muting, epoch }) => muting !== "duplicate" && settle(clickFor(epoch), muting),
          () => undefined,
        );
        return answer(500);
      }
      if (stored.muting === "duplicate") {
        counts.wrote("mute", "duplicate");
        return answer(200);
      }
      counts.wrote("mute", outcomeOf(stored.muting));
      settle(clickFor(stored.epoch), stored.muting);
      return answer(200);
    },
    sweep() {
      for (const [id, times] of clicks) {
        const recent = recentOf(times);
        if (recent.length === 0) clicks.delete(id);
        else clicks.set(id, recent);
      }
    },
  };
}
