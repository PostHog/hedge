import { channelPostsAction, channelPostsElement, channelPostsKeyOf, readChannelPosts, type ChannelPostsButton } from "./channel-posts-button.ts";
import type { Counts } from "./counts.ts";
import { actionTsOf, clickDeadlineMs } from "./home.ts";
import type { MessageMenuClick } from "./message-menu.ts";
import { isLocal, isThreaded, muteButtonLifetimeMs, muteButtonSkewMs, muteClickLimits, whereOf } from "./mute.ts";
import { eventKey, type Person } from "./routes.ts";
import { retrySecondsOf, type SlackAnswer, type SlackCall } from "./slack-api.ts";
import { trustedActorOf } from "./shortcuts.ts";
import type { After, BotPostKind, ChannelPostsToggle, RepliesTable, Store } from "./store.ts";
import { isSlackTs, mayHaveSent, quiet, within, writeBudgetMs, type QueueStatus } from "./writes.ts";

export const channelPostsText = {
  notOwner: "Only the person who started this Hedge thread can allow or stop its channel posts.",
  allowed: "Hedge may now send its replies in this thread to the channel too.",
  stopped: "Hedge keeps its replies in this thread again.",
  muted: "Unmute this thread before allowing channel posts.",
  stale: "That button is from before a later change. Use the newest one.",
  expired: "That button has expired.",
  optedOut: "Turn on visible replies in the Hedge App Home first.",
  notAllowed: "This Hedge router does not post visible replies, so it cannot post to the channel.",
  notOwnReply: "Only the person whose Hedge posted this reply can send it to the channel (within 32 days).",
  notReply: "Hedge can send only its own replies to the channel, and this message does not look like one.",
  failed: "Hedge could not send this reply to the channel. Try again in a minute.",
  unconfirmed: "Slack did not confirm whether this reply reached the channel. Check the channel before you try again.",
  alreadyBroadcast: "This reply is already shown in the channel.",
  gone: "That reply is gone from Slack.",
  cantBroadcast: "Slack could not send this reply to the channel. It may already be shown there.",
  notOwnMessage: "Only the person whose Hedge posted this message can remove it (within 32 days).",
  removeFailed: "Hedge could not remove this message. Try again in a minute.",
  removeUnconfirmed: "Slack did not confirm whether this message was removed. Check the thread before you try again.",
};
export const channelPostsLimits = { perPerson: 20, windowMs: 60_000, people: 10_000, inFlight: 10, cooldownMs: 60_000, handledMs: 10 * 60_000, remembered: 10_000 };

type ChannelPostsOptions = { team: string; muteKey: Buffer; store: Store; slack: SlackCall; counts: Counts; now: () => number; monotonic: () => number; after: After; allowVisibleReplies: boolean; queueStatus: QueueStatus };
type Click = { clicker: Person; button: ChannelPostsButton; local: boolean; threaded: boolean; where?: string };
type Picked = { channel: string; ts: string; threadTs?: string; once: string };
type Reply = { channel: string; user: string; rootTs: string; kind: BotPostKind; broadcast: boolean; table: RepliesTable };
type Action = "broadcastReply" | "removeMessage";

const isInThread = ({ ts, threadTs }: Picked, rootTs: string) => threadTs === undefined || threadTs === (rootTs === "" ? ts : rootTs);

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const channelPattern = /^[CDG][A-Z0-9]{1,30}$/;
const answer = (status: number) => new Response(null, { status });

export const isChannelPostsClick = (payload: Record<string, unknown>) => payload.type === "block_actions" && Array.isArray(payload.actions) && payload.actions.some((action) => isRecord(action) && action.action_id === channelPostsAction);

function clickOf(payload: Record<string, unknown>, team: string, key: Buffer, now: number): Click | undefined {
  const clicker = trustedActorOf(payload, team);
  const { actions } = payload;
  const action: unknown = Array.isArray(actions) && actions.length === 1 ? actions[0] : undefined;
  if (!clicker || !isRecord(action) || action.type !== "button" || action.action_id !== channelPostsAction || actionTsOf(action.action_ts) === undefined) return undefined;
  const button = readChannelPosts(key, team, action.value);
  const located = whereOf(payload);
  if (!button || !located || button.issuedAt * 1000 > now + muteButtonSkewMs) return undefined;
  const { where } = located;
  return { clicker, button, local: isLocal(payload, team), threaded: isThreaded(payload), ...(where ? { where } : {}) };
}

function pickedOf(payload: Record<string, unknown>): Picked | undefined {
  const { channel, message, trigger_id: triggerId, action_ts: actionTs } = payload;
  const once = typeof triggerId === "string" && triggerId !== "" ? triggerId : typeof actionTs === "string" && actionTs !== "" ? actionTs : undefined;
  if (!once || once.length > 200 || !isRecord(channel) || typeof channel.id !== "string" || !channelPattern.test(channel.id) || !isRecord(message) || !isSlackTs(message.ts)) return undefined;
  if (message.thread_ts !== undefined && !isSlackTs(message.thread_ts)) return undefined;
  return { channel: channel.id, ts: message.ts, ...(isSlackTs(message.thread_ts) ? { threadTs: message.thread_ts } : {}), once };
}

export function createChannelPosts({ team, muteKey, store, slack, counts, now, monotonic, after, allowVisibleReplies, queueStatus }: ChannelPostsOptions) {
  type CooldownSlot = { key: string; at: number };
  const key = channelPostsKeyOf(muteKey);
  const acts = new Map<string, number[]>();
  const handled = new Map<string, number>();
  const cooling = new Map<string, Set<CooldownSlot>>();
  const channelMoves = new Map<string, { to: string; at: number }>();
  const inFlight: Record<Action, number> = { broadcastReply: 0, removeMessage: 0 };
  let feedbackInFlight = 0;
  let updateBlockedUntil = Number.NEGATIVE_INFINITY;
  let deleteBlockedUntil = Number.NEGATIVE_INFINITY;
  let ephemeralBlockedUntil = Number.NEGATIVE_INFINITY;

  const recentOf = (times: number[]) => times.filter((at) => monotonic() - at < channelPostsLimits.windowMs);
  const putBounded = <V>(map: Map<string, V>, id: string, value: V) => {
    map.delete(id);
    const oldest = map.keys().next();
    if (map.size >= channelPostsLimits.remembered && !oldest.done) map.delete(oldest.value);
    map.set(id, value);
  };
  const bounded = (map: Map<string, number>, id: string) => putBounded(map, id, monotonic());
  const holds = (map: Map<string, number>, id: string, ms: number) => {
    const at = map.get(id);
    if (at === undefined) return false;
    if (monotonic() - at < ms) return true;
    map.delete(id);
    return false;
  };
  const currentChannel = (channel: string) => {
    const entry = channelMoves.get(channel);
    if (!entry) return channel;
    if (monotonic() - entry.at < channelPostsLimits.cooldownMs) return entry.to;
    channelMoves.delete(channel);
    return channel;
  };
  const pruneCooldown = (id: string, slots: Set<CooldownSlot>) => {
    for (const slot of slots) if (monotonic() - slot.at >= channelPostsLimits.cooldownMs) slots.delete(slot);
    if (slots.size === 0) cooling.delete(id);
    return slots.size > 0;
  };
  const holdsCooldown = (id: string) => {
    const slots = cooling.get(id);
    return slots !== undefined && pruneCooldown(id, slots);
  };
  const dropCooldown = (slot: CooldownSlot) => {
    const slots = cooling.get(slot.key);
    if (!slots) return;
    slots.delete(slot);
    if (slots.size === 0) cooling.delete(slot.key);
  };

  const mayAct = (person: Person) => {
    const id = eventKey(person, "");
    const times = recentOf(acts.get(id) ?? []);
    if (times.length >= channelPostsLimits.perPerson) return false;
    acts.delete(id);
    const oldest = acts.keys().next();
    if (acts.size >= channelPostsLimits.people && !oldest.done) acts.delete(oldest.value);
    acts.set(id, [...times, monotonic()]);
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

  const noteLimit = (method: "update" | "delete" | "ephemeral", answered: SlackAnswer) => {
    if (answered.ok || answered.error !== "ratelimited") return;
    const until = monotonic() + retrySecondsOf(answered.retryAfter) * 1000;
    if (method === "update") updateBlockedUntil = Math.max(updateBlockedUntil, until);
    else if (method === "delete") deleteBlockedUntil = Math.max(deleteBlockedUntil, until);
    else ephemeralBlockedUntil = Math.max(ephemeralBlockedUntil, until);
    counts.add("slackRateLimited");
  };

  const call = async (method: string, args: Record<string, unknown>, signal: AbortSignal): Promise<SlackAnswer | undefined> => {
    if (monotonic() < ephemeralBlockedUntil) return undefined;
    try {
      const answered = await slack(method, args, signal);
      noteLimit("ephemeral", answered);
      return answered;
    } catch {
      return undefined;
    }
  };

  const optional = (work: (signal: AbortSignal) => Promise<unknown>) => {
    if (feedbackInFlight >= muteClickLimits.feedbackInFlight || monotonic() < ephemeralBlockedUntil) return counts.wrote("channelPostsNote", "skipped");
    feedbackInFlight += 1;
    void withBudget(work)
      .catch(() => undefined)
      .finally(() => (feedbackInFlight -= 1));
  };

  const privately = (channel: string | undefined, user: string, threadTs: string | undefined, text: string, extra: Record<string, unknown> = {}) =>
    channel === undefined ? undefined : optional((signal) => call("chat.postEphemeral", { channel, user, text, ...extra, ...(threadTs ? { thread_ts: threadTs } : {}), ...quiet }, signal));

  const tell = (click: Click, canonical: string | undefined, user: string, text: string, extra: Record<string, unknown> = {}) => {
    const where = click.where === undefined || click.where.startsWith("D") || canonical === undefined ? click.where : canonical;
    privately(where, user, where !== undefined && where === canonical && click.threaded ? click.button.place.rootTs : undefined, text, extra);
  };

  const confirm = (click: Click, { allowed, epoch, muteEpoch, channel }: ChannelPostsToggle) => {
    const text = allowed ? channelPostsText.allowed : channelPostsText.stopped;
    const next: ChannelPostsButton = { place: { ...click.button.place, channel }, epoch, muteEpoch, allow: !allowed, issuedAt: Math.floor(now() / 1000) };
    tell(click, channel, click.button.place.user, text, allowVisibleReplies ? { blocks: [{ type: "section", text: { type: "mrkdwn", text, verbatim: true } }, { type: "actions", elements: [channelPostsElement(key, next)] }] } : {});
  };

  const settle = (click: Click, toggle: ChannelPostsToggle) => {
    if (toggle.outcome === "allowed" || toggle.outcome === "stopped" || toggle.outcome === "already") return confirm(click, toggle);
    if (toggle.outcome === "stale") return tell(click, toggle.channel, click.button.place.user, channelPostsText.stale);
    if (toggle.outcome === "muted") return tell(click, toggle.channel, click.button.place.user, channelPostsText.muted);
    if (toggle.outcome === "optedOut") return tell(click, toggle.channel, click.button.place.user, channelPostsText.optedOut);
  };

  const outcomeOf = (toggle: ChannelPostsToggle) => (toggle.outcome === "allowed" || toggle.outcome === "stopped" ? "ok" : toggle.outcome === "already" ? "unchanged" : toggle.outcome);

  const canonicalOf = async (click: Click, deadlineMs: number) => {
    const { where, button } = click;
    const asked = where === undefined || where.startsWith("D") ? [button.place.channel] : [button.place.channel, where];
    const found = await store.answered(Promise.all(asked.map((channel) => store.canonicalChannelOf(team, channel))), deadlineMs).catch(() => undefined);
    if (!found) return { failed: true as const };
    const [canonical, here] = found;
    return { failed: false as const, canonical: canonical ?? button.place.channel, matches: here === undefined || here === canonical };
  };

  const replyOf = async ({ channel, ts }: Picked): Promise<Reply | undefined> => {
    const post = await store.botPostOf(team, channel, ts);
    if (post) return { ...post, table: "bot_posts" };
    const grantPost = await store.allowPostOf(team, channel, ts);
    return grantPost && { ...grantPost, kind: "post", table: "allow_posts" };
  };

  const broadcast = async (actor: Person, picked: Picked, signal: AbortSignal) => {
    const once = eventKey(actor, picked.once);
    let cooldown: CooldownSlot | undefined;
    const refuse = (text: string, outcome: string, channel = picked.channel) => {
      handled.delete(once);
      if (cooldown !== undefined) dropCooldown(cooldown);
      privately(currentChannel(channel), actor.user, picked.threadTs, text);
      return outcome;
    };
    if (!allowVisibleReplies) return refuse(channelPostsText.notAllowed, "denied");
    const row = await store.answered(replyOf(picked)).catch(() => null);
    if (row === null) return refuse(channelPostsText.failed, "failed");
    if (!row || row.user !== actor.user || !isSlackTs(row.rootTs) || picked.ts === row.rootTs || (picked.threadTs !== undefined && picked.threadTs !== row.rootTs)) return refuse(channelPostsText.notOwnReply, "denied");
    if (row.kind !== "post") return refuse(channelPostsText.notReply, "denied");
    const targetChannel = currentChannel(row.channel);
    const coolingKey = JSON.stringify([team, actor.user, targetChannel, picked.ts]);
    if (holdsCooldown(coolingKey)) return "duplicate";
    cooldown = { key: coolingKey, at: monotonic() };
    putBounded(cooling, coolingKey, new Set([cooldown]));
    const settings = await store.answered(store.settingsOf(actor)).catch(() => undefined);
    if (!settings) return refuse(channelPostsText.failed, "failed", row.channel);
    if (!settings.paired || !settings.visibleReplies) return refuse(channelPostsText.optedOut, "denied", row.channel);
    if (row.kind !== "post") return refuse(channelPostsText.notReply, "invalid", row.channel);
    if (row.broadcast) return refuse(channelPostsText.alreadyBroadcast, "already", row.channel);
    if (monotonic() < updateBlockedUntil) return refuse(channelPostsText.failed, "limited", row.channel);
    const sendChannel = currentChannel(row.channel);
    let activeChannel = sendChannel;
    let sent: SlackAnswer | undefined;
    let state: "already" | "missing" | "limited" | undefined;
    const promote = async () => {
      activeChannel = currentChannel(row.channel);
      if (monotonic() < updateBlockedUntil) {
        state = "limited";
        return;
      }
      if (signal.aborted) return;
      let abandoned = false;
      let released = false;
      const releaseFence = () => {
        if (released) return;
        released = true;
        return store.answered(store.clearReplyBroadcast(team, currentChannel(activeChannel), picked.ts, row.table)).catch(() => counts.wrote("botPost", "failed"));
      };
      const claiming = store.markReplyBroadcast(team, activeChannel, picked.ts, row.table);
      void claiming.then(
        (result) => {
          if (result === "marked" && abandoned) void releaseFence();
        },
        () => undefined,
      );
      const claimed = await within(signal, store.answered(claiming)).catch(() => {
        abandoned = true;
        return undefined;
      });
      if (claimed !== "marked") {
        if (claimed === "already" || claimed === "missing") state = claimed;
        return;
      }
      if (signal.aborted) {
        abandoned = true;
        await releaseFence();
        return;
      }
      activeChannel = currentChannel(row.channel);
      sent = { ok: false, error: "ambiguous" };
      sent = await slack("chat.update", { channel: activeChannel, ts: picked.ts, reply_broadcast: true }, signal).catch((): SlackAnswer => ({ ok: false, error: "ambiguous" }));
      noteLimit("update", sent);
      if (sent.ok || mayHaveSent(sent) || sent.error === "cant_broadcast_message") return;
      if (sent.error === "message_not_found") {
        const forget = row.table === "allow_posts" ? store.deleteAllowPost : store.deleteBotPost;
        await store.answered(forget(team, currentChannel(activeChannel), picked.ts)).catch(() => undefined);
        return;
      }
      await releaseFence();
    };
    await queueStatus({ team, user: actor.user, channel: sendChannel, rootTs: row.rootTs }, signal, promote).catch(() => undefined);
    if (state === "already") return refuse(channelPostsText.alreadyBroadcast, "already", activeChannel);
    if (state === "missing") return refuse(channelPostsText.gone, "gone", activeChannel);
    if (state === "limited") return refuse(channelPostsText.failed, "limited", activeChannel);
    const answered: SlackAnswer = sent ?? { ok: false, error: "not_sent" };
    if (answered.ok) return "ok";
    if (mayHaveSent(answered)) {
      privately(currentChannel(activeChannel), actor.user, row.rootTs, channelPostsText.unconfirmed);
      return "unknown";
    }
    if (answered.error === "message_not_found") return refuse(channelPostsText.gone, "gone", activeChannel);
    if (answered.error === "cant_broadcast_message") return refuse(channelPostsText.cantBroadcast, "denied", activeChannel);
    return refuse(channelPostsText.failed, "failed", activeChannel);
  };

  const ownMessageOf = async (picked: Picked) => (await replyOf(picked)) ?? (await store.liveStatusByTs(team, picked.channel, picked.ts));

  const remove = async (actor: Person, picked: Picked, signal: AbortSignal) => {
    const tellActor = (text: string, outcome: string) => {
      privately(currentChannel(picked.channel), actor.user, picked.threadTs, text);
      return outcome;
    };
    const message = await store.answered(ownMessageOf(picked)).catch(() => null);
    if (message === null) return tellActor(channelPostsText.removeFailed, "failed");
    if (!message || message.user !== actor.user || !isInThread(picked, message.rootTs)) return tellActor(channelPostsText.notOwnMessage, "denied");
    let deleted: SlackAnswer | undefined;
    await queueStatus({ team, user: actor.user, channel: currentChannel(message.channel), rootTs: message.rootTs }, signal, async () => {
      if (signal.aborted || monotonic() < deleteBlockedUntil) return;
      deleted = await slack("chat.delete", { channel: currentChannel(message.channel), ts: picked.ts }, signal).catch((): SlackAnswer => ({ ok: false, error: "ambiguous" }));
      noteLimit("delete", deleted);
    }).catch(() => undefined);
    if (deleted === undefined) return tellActor(channelPostsText.removeFailed, monotonic() < deleteBlockedUntil ? "limited" : "failed");
    if (deleted.ok) return "ok";
    if (deleted.error === "message_not_found") return "gone";
    if (mayHaveSent(deleted)) return tellActor(channelPostsText.removeUnconfirmed, "unknown");
    return tellActor(channelPostsText.removeFailed, "failed");
  };

  const forgetOld = () => {
    for (const [id, times] of acts) {
      const recent = recentOf(times);
      if (recent.length === 0) acts.delete(id);
      else acts.set(id, recent);
    }
    for (const [id, at] of handled) if (monotonic() - at >= channelPostsLimits.handledMs) handled.delete(id);
    for (const [id, slots] of [...cooling]) pruneCooldown(id, slots);
    for (const [id, entry] of channelMoves) if (monotonic() - entry.at >= channelPostsLimits.cooldownMs) channelMoves.delete(id);
  };

  const moved = (movedTeam: string, from: string, to: string) => {
    if (movedTeam !== team || from === to) return;
    channelMoves.delete(to);
    for (const entry of channelMoves.values()) if (entry.to === from) entry.to = to;
    putBounded(channelMoves, from, { to, at: monotonic() });
    for (const [id, slots] of [...cooling]) pruneCooldown(id, slots);
    for (const [id, slots] of [...cooling]) {
      const [keyTeam, user, channel, messageTs] = JSON.parse(id) as string[];
      if (keyTeam !== movedTeam || channel !== from) continue;
      cooling.delete(id);
      const into = JSON.stringify([movedTeam, user, to, messageTs]);
      const existing = cooling.get(into) ?? new Set<CooldownSlot>();
      for (const slot of slots) {
        slot.key = into;
        existing.add(slot);
      }
      putBounded(cooling, into, existing);
    }
  };

  const trigger = (action: Action, work: typeof broadcast, actor: Person, picked: Picked) => {
    const once = eventKey(actor, picked.once);
    if (holds(handled, once, channelPostsLimits.handledMs)) {
      counts.wrote(action, "duplicate");
      return answer(200);
    }
    if (!mayAct(actor) || inFlight[action] >= channelPostsLimits.inFlight) {
      counts.wrote(action, "limited");
      return answer(200);
    }
    bounded(handled, once);
    inFlight[action] += 1;
    void withBudget((signal) => work(actor, picked, signal))
      .catch(() => "failed")
      .then((outcome) => counts.wrote(action, outcome))
      .finally(() => (inFlight[action] -= 1));
    return answer(200);
  };
  const pickedFrom = (clicked: MessageMenuClick): Picked => ({ channel: clicked.channel, ts: clicked.ts, ...(clicked.threadTs ? { threadTs: clicked.threadTs } : {}), once: clicked.once });

  return {
    handles: isChannelPostsClick,
    async click(payload: Record<string, unknown>) {
      const click = clickOf(payload, team, key, now());
      if (!click) return answer(400);
      if (!mayAct(click.clicker)) {
        counts.wrote("channelPosts", "limited");
        return answer(200);
      }
      const startedAt = monotonic();
      const resolved = await canonicalOf(click, clickDeadlineMs);
      if (resolved.failed) {
        counts.wrote("channelPosts", "failed");
        return answer(500);
      }
      if (!resolved.matches) return answer(400);
      const { canonical } = resolved;
      const { place, epoch, muteEpoch, allow, issuedAt } = click.button;
      if (click.clicker.user !== place.user) {
        counts.wrote("channelPosts", "denied");
        if (click.local) tell(click, canonical, click.clicker.user, channelPostsText.notOwner);
        return answer(200);
      }
      if (now() - issuedAt * 1000 > muteButtonLifetimeMs) {
        counts.wrote("channelPosts", "expired");
        tell(click, canonical, place.user, channelPostsText.expired);
        return answer(200);
      }
      if (allow && !allowVisibleReplies) {
        counts.wrote("channelPosts", "denied");
        tell(click, canonical, place.user, channelPostsText.notAllowed);
        return answer(200);
      }
      const update = store.toggleChannelPosts(place, epoch, muteEpoch, allow);
      const stored = await store.answered(update, Math.max(1, clickDeadlineMs - (monotonic() - startedAt))).then(
        (toggle) => ({ toggle }),
        () => undefined,
      );
      if (!stored) {
        counts.wrote("channelPosts", "failed");
        update.then(
          (toggle) => settle(click, toggle),
          () => undefined,
        );
        return answer(500);
      }
      counts.wrote("channelPosts", outcomeOf(stored.toggle));
      settle(click, stored.toggle);
      return answer(200);
    },
    shortcut(payload: Record<string, unknown>) {
      const actor = trustedActorOf(payload, team);
      const picked = pickedOf(payload);
      return actor && picked ? trigger("broadcastReply", broadcast, actor, picked) : answer(400);
    },
    overflow(payload: Record<string, unknown>, clicked: MessageMenuClick) {
      const actor = trustedActorOf(payload, team);
      if (!actor) return answer(400);
      return clicked.verb === "remove" ? trigger("removeMessage", remove, actor, pickedFrom(clicked)) : trigger("broadcastReply", broadcast, actor, pickedFrom(clicked));
    },
    moved,
    sweep: forgetOld,
  };
}
