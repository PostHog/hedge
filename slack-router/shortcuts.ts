import { randomBytes } from "node:crypto";
import type { createAllowRevokes } from "./allow-revokes.ts";
import type { Counts } from "./counts.ts";
import { allowEventPrefix, shortcutEventPrefix } from "./events.ts";
import { clickDeadlineMs, homeText, type createHome } from "./home.ts";
import type { BufferedHub, ShortcutHub } from "./hub-connection.ts";
import { channelPostsText, type createChannelPosts } from "./channel-posts.ts";
import type { createMuteClicks } from "./mute.ts";
import { eventKey, type createRoutes, type Person } from "./routes.ts";
import { retrySecondsOf, type SlackCall } from "./slack-api.ts";
import type { SlackSignatures } from "./slack-signature.ts";
import { allowTargetPattern, markLifetimeMs, type After, type AllowMode, type MarkPlace, type Store } from "./store.ts";
import { threadOptionLimits, type ThreadOption } from "./wire.ts";
import { isSlackTs, mayHaveSent, notAfter } from "./writes.ts";

export const shortcutCallback = "hedge_route_to_thread";
export const broadcastReplyCallback = "hedge_broadcast_reply";
export const allowCallback = "hedge_allow_thread";
const shortcutFields = { targetBlock: "hedge_target_block", targetAction: "hedge_target_thread", instructionBlock: "hedge_instruction_block", instructionAction: "hedge_instruction" };
const allowFields = { modeBlock: "hedge_allow_mode_block", modeAction: "hedge_allow_mode" };
const shortcutLimits = { pendingMs: 30 * 60_000, pendingPerPerson: 10, pending: 500, pendingChars: 4_000_000, submittedMs: 60 * 60_000, submitted: 5_000, messageText: 40_000, instruction: 3_000, query: 200, preview: 140, settingsMs: 1_000, opensPerPerson: 12, opensWindowMs: 60_000 };
const shortcutText = {
  offline: "Your Hedge hub is offline. Start your hub and try again.",
  older: "Update your Hedge hub with `hedge update` and set `slack.shortcuts` to this router's address, then try again.",
  unchecked: "Hedge could not check your hub right now. Try again in a minute.",
  expired: "This dialog expired. Close it and choose Send to Hedge thread again.",
  notSent: "Your Hedge hub could not receive this request right now. Check that it is running and try again.",
  pairedAgain: "Your Hedge hub was paired again. Close this dialog and choose Send to Hedge thread again.",
  pickThread: "Pick an open thread.",
  longInstruction: `Keep the instructions to ${shortcutLimits.instruction} characters.`,
  noText: "Selected message (no text)",
};
export const allowText = {
  older: "Update your Hedge hub with `hedge update` so it can take Allow Hedge to post here, then try again.",
  expired: "This dialog expired. Close it and choose Allow Hedge to post here again.",
  pairedAgain: "Your Hedge hub was paired again. Close this dialog and choose Allow Hedge to post here again.",
  directMessage: "Direct messages are not supported. Use this shortcut in a public or private channel.",
  externalShared: "External shared channels are not supported for Allow Hedge to post here.",
  pickMode: "Choose where Hedge may post.",
  muted: "This thread is muted. Unmute it first, or choose Top-level posts in this channel.",
  mutedWithThreads: "This thread is muted. Unmute it first, or choose This channel and its threads.",
};

type PendingKind = "route" | "allow";
type Pending = Person & { kind: PendingKind; inFlight?: boolean; channelThreads?: boolean; channel: string; ts: string; threadTs: string; messageText: string; messageUser?: string; messageBotId?: string; messageTruncated: boolean; generation: number; createdAt: number };
type Selected = Omit<Pending, keyof Person | "kind" | "inFlight" | "generation" | "createdAt"> & { triggerId: string };
type AllowSelected = { triggerId: string; channel: string; ts: string; threadTs: string; extShared: boolean };
type Opened = { kind: string; view: Record<string, unknown>; nonce?: string };
type Hubs = {
  shortcutHubOf: (person: Person) => ShortcutHub;
  bufferedHubOf: (person: Person, generation: number) => BufferedHub;
  allowHubOf: (person: Person) => ShortcutHub;
  bufferedAllowHubOf: (person: Person, generation: number, requireChannelThreads?: boolean) => BufferedHub;
  listThreads: (person: Person, query: string, generation: number, replyableOnly?: true) => Promise<ThreadOption[]>;
};
type ShortcutOptions = {
  signatures: SlackSignatures;
  team: string;
  store: Store;
  slack: SlackCall;
  counts: Counts;
  routes: Pick<ReturnType<typeof createRoutes>, "deliver">;
  hubs: Hubs;
  home: Pick<ReturnType<typeof createHome>, "click">;
  mute: Pick<ReturnType<typeof createMuteClicks>, "click"> & { handles: (payload: Record<string, unknown>) => boolean };
  channelPosts: Pick<ReturnType<typeof createChannelPosts>, "handles" | "click" | "shortcut">;
  allowRevokes: Pick<ReturnType<typeof createAllowRevokes>, "handles" | "click">;
  allowVisibleReplies: boolean;
  registerPlace: (person: Person, id: string, place: MarkPlace, generation?: number) => void;
  now: () => number;
  monotonic: () => number;
  after: After;
};

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === "string" && value !== "";
const hasControlCharacter = (text: string) => /[\u0000-\u001f\u007f-\u009f]/.test(text);
const controlCharacters = /[\u0000-\u001f\u007f-\u009f]/g;
const isSlackId = (value: unknown): value is string => typeof value === "string" && /^[A-Z0-9]{1,64}$/.test(value);
const channelPattern = /^[CDG][A-Z0-9]{1,30}$/;
const viewIdPattern = /^[A-Za-z0-9_-]{1,64}$/;
const plain = (text: string) => ({ type: "plain_text", text });
const answer = (status: number) => new Response(null, { status });
const noOptions = () => Response.json({ options: [] });

const infoModal = (title: string, text: string) => ({ type: "modal", title: plain(title), close: plain("Close"), blocks: [{ type: "section", text: { type: "mrkdwn", text, verbatim: true } }] });
const replaced = (title: string, text: string) => Response.json({ response_action: "update", view: infoModal(title, text) });
const fieldError = (block: string, text: string) => Response.json({ response_action: "errors", errors: { [block]: text } });

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function payloadOf(body: string): unknown {
  const form = new URLSearchParams(body);
  return body.startsWith("payload=") && form.size === 1 ? parseJson(form.get("payload") ?? "") : undefined;
}

const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;
export const safeSlice = (text: string, max: number) => (text.length <= max ? text : text.slice(0, isHighSurrogate(text.charCodeAt(max - 1)) ? max - 1 : max));

function previewOf(text: string) {
  const flat = text.replace(controlCharacters, " ").replace(/\s+/g, " ").trim();
  if (flat === "") return shortcutText.noText;
  return flat.length <= shortcutLimits.preview ? flat : `${safeSlice(flat, shortcutLimits.preview - 3)}...`;
}

const pickerModal = (nonce: string, messageText: string) => ({
  type: "modal",
  callback_id: shortcutCallback,
  private_metadata: nonce,
  title: plain("Send to Hedge thread"),
  submit: plain("Send"),
  close: plain("Cancel"),
  blocks: [
    { type: "context", elements: [{ type: "plain_text", text: previewOf(messageText), emoji: false }] },
    { type: "input", block_id: shortcutFields.targetBlock, label: plain("Open T3 Code thread"), element: { type: "external_select", action_id: shortcutFields.targetAction, min_query_length: 0, placeholder: plain("Search open threads...") } },
    {
      type: "input",
      block_id: shortcutFields.instructionBlock,
      optional: true,
      label: plain("Instructions"),
      element: { type: "plain_text_input", action_id: shortcutFields.instructionAction, multiline: true, max_length: shortcutLimits.instruction, placeholder: plain("Optional: what should this thread do with the message?") },
    },
  ],
});

const enterprisePattern = /^E[A-Z0-9]{1,64}$/;

function enterpriseOf(from: Record<string, unknown>, enterprise: unknown) {
  if (!isRecord(enterprise) || typeof enterprise.id !== "string" || !enterprisePattern.test(enterprise.id)) return undefined;
  return from.enterprise_id === undefined || from.enterprise_id === enterprise.id ? enterprise.id : undefined;
}

function isLocalMember(userTeam: unknown, from: Record<string, unknown>, enterprise: unknown, team: string) {
  if (isRecord(enterprise) && from.enterprise_id !== undefined && from.enterprise_id !== enterprise.id) return false;
  return userTeam === undefined || userTeam === team || (typeof userTeam === "string" && userTeam === enterpriseOf(from, enterprise));
}

export function actorOf(payload: Record<string, unknown>, team: string): Person | undefined {
  const { team: from, user, enterprise } = payload;
  if (!isRecord(from) || from.id !== team || payload.is_enterprise_install === true || !isRecord(user) || !isText(user.id) || !isLocalMember(user.team_id, from, enterprise, team)) return undefined;
  return { team, user: user.id };
}

export function trustedActorOf(payload: Record<string, unknown>, team: string): Person | undefined {
  const actor = actorOf(payload, team);
  const { user } = payload;
  if (!actor || !isRecord(user) || user.is_bot === true || user.bot_id !== undefined || payload.bot_id !== undefined) return undefined;
  return payload.is_ext_shared_channel === false || user.team_id === team ? actor : undefined;
}

function selectedOf(payload: Record<string, unknown>): Selected | undefined {
  const { trigger_id: triggerId, channel, message } = payload;
  if (!isText(triggerId) || !isRecord(channel) || typeof channel.id !== "string" || !channelPattern.test(channel.id) || !isRecord(message) || !isSlackTs(message.ts)) return undefined;
  const threadTs = message.thread_ts === undefined || message.thread_ts === message.ts ? "" : isSlackTs(message.thread_ts) && notAfter(message.thread_ts, message.ts) ? message.thread_ts : undefined;
  if (threadTs === undefined) return undefined;
  const text = typeof message.text === "string" ? message.text : "";
  const messageTruncated = text.length > shortcutLimits.messageText;
  return {
    triggerId,
    channel: channel.id,
    ts: message.ts,
    threadTs,
    messageText: safeSlice(text, shortcutLimits.messageText),
    ...(isSlackId(message.user) ? { messageUser: message.user } : {}),
    ...(isSlackId(message.bot_id) ? { messageBotId: message.bot_id } : {}),
    messageTruncated,
  };
}

function fieldOf(view: Record<string, unknown>, block: string, action: string) {
  const values = isRecord(view.state) ? view.state.values : undefined;
  const blockValues = isRecord(values) ? values[block] : undefined;
  const field = isRecord(blockValues) ? blockValues[action] : undefined;
  return isRecord(field) ? field : undefined;
}

function targetOf(view: Record<string, unknown>) {
  const option = fieldOf(view, shortcutFields.targetBlock, shortcutFields.targetAction)?.selected_option;
  const value = isRecord(option) ? option.value : undefined;
  return isText(value) && value.length <= threadOptionLimits.value && !hasControlCharacter(value) ? value : undefined;
}

function instructionOf(view: Record<string, unknown>) {
  const value = fieldOf(view, shortcutFields.instructionBlock, shortcutFields.instructionAction)?.value;
  if (value === undefined || value === null) return "";
  return typeof value === "string" && value.length <= shortcutLimits.instruction ? value.trim() : undefined;
}

const isShortcutView = (view: unknown): view is Record<string, unknown> => isRecord(view) && view.type === "modal" && view.callback_id === shortcutCallback;
const isAllowView = (view: unknown): view is Record<string, unknown> => isRecord(view) && view.type === "modal" && view.callback_id === allowCallback;
const sharedChannelPattern = /^[CG][A-Z0-9]{1,30}$/;

function allowSelectedOf(payload: Record<string, unknown>): AllowSelected | undefined {
  const { trigger_id: triggerId, channel, message } = payload;
  if (!isText(triggerId) || !isRecord(channel) || typeof channel.id !== "string" || !channelPattern.test(channel.id) || !isRecord(message) || !isSlackTs(message.ts)) return undefined;
  const threadTs = message.thread_ts === undefined || message.thread_ts === message.ts ? "" : isSlackTs(message.thread_ts) && notAfter(message.thread_ts, message.ts) ? message.thread_ts : undefined;
  if (threadTs === undefined) return undefined;
  const extShared = payload.is_ext_shared_channel === true || channel.is_ext_shared === true;
  return { triggerId, channel: channel.id, ts: message.ts, threadTs, extShared };
}

function allowTargetOf(view: Record<string, unknown>) {
  const target = targetOf(view);
  return target !== undefined && allowTargetPattern.test(target) ? target : undefined;
}

function allowModeOf(view: Record<string, unknown>): AllowMode | undefined {
  const option = fieldOf(view, allowFields.modeBlock, allowFields.modeAction)?.selected_option;
  const value = isRecord(option) ? option.value : undefined;
  return value === "thread" || value === "channel" ? value : undefined;
}

const allowModal = (nonce: string, selected: AllowSelected, channelThreads: boolean) => ({
  type: "modal",
  callback_id: allowCallback,
  private_metadata: nonce,
  title: plain("Allow Hedge to post here"),
  submit: plain("Allow for 25h"),
  close: plain("Close"),
  blocks: [
    {
      type: "section",
      text: {
        type: "mrkdwn",
        verbatim: true,
        text: [
          `*Where:* <#${selected.channel}>`,
          selected.threadTs ? `*Thread:* the whole thread of message ${selected.threadTs}` : `*Message:* ${selected.ts}`,
          "*For:* 25 hours",
          "Anything Hedge posts there is visible to everyone in this channel.",
          "Hedge does not send the text of the clicked message to your hub.",
        ].join("\n"),
      },
    },
    { type: "input", block_id: shortcutFields.targetBlock, label: plain("Open T3 Code thread"), element: { type: "external_select", action_id: shortcutFields.targetAction, min_query_length: 0, placeholder: plain("Search open threads...") } },
    {
      type: "input",
      block_id: allowFields.modeBlock,
      optional: false,
      label: plain("Where may Hedge post?"),
      element: {
        type: "radio_buttons",
        action_id: allowFields.modeAction,
        options: [
          { text: plain("This Slack thread"), value: "thread" },
          { text: plain(channelThreads ? "This channel and its threads" : "Top-level posts in this channel"), value: "channel" },
        ],
      },
    },
  ],
});

export function createShortcuts({ signatures, team, store, slack, counts, routes, hubs, home, mute, channelPosts, allowRevokes, allowVisibleReplies, registerPlace, now, monotonic, after }: ShortcutOptions) {
  const pending = new Map<string, Pending>();
  const submitted = new Map<string, number>();
  const inFlightSubmits = new Set<string>();
  const opens = new Map<string, number[]>();
  let pendingChars = 0;
  let openBlockedUntil = Number.NEGATIVE_INFINITY;
  const isOld = (since: number, lifetimeMs: number) => monotonic() - since >= lifetimeMs;

  const drop = (nonce: string) => {
    const entry = pending.get(nonce);
    if (!entry) return;
    pending.delete(nonce);
    pendingChars -= entry.messageText.length;
  };

  const forgetOld = () => {
    for (const [nonce, entry] of pending) {
      if (entry.inFlight) continue;
      if (!isOld(entry.createdAt, shortcutLimits.pendingMs)) break;
      drop(nonce);
    }
    for (const [key, at] of submitted) {
      if (!isOld(at, shortcutLimits.submittedMs)) break;
      submitted.delete(key);
    }
    for (const [key, times] of opens) {
      const recent = times.filter((at) => !isOld(at, shortcutLimits.opensWindowMs));
      if (recent.length === 0) opens.delete(key);
      else opens.set(key, recent);
    }
  };

  const mayOpen = (person: Person) => {
    forgetOld();
    const key = eventKey(person, "");
    const times = opens.get(key) ?? [];
    if (times.length >= shortcutLimits.opensPerPerson) return false;
    opens.set(key, [...times, monotonic()]);
    return true;
  };

  const remember = (person: Person, generation: number, kind: PendingKind, { triggerId: _triggerId, ...selected }: Selected) => {
    forgetOld();
    const theirs = [...pending].filter(([, entry]) => entry.team === person.team && entry.user === person.user && !entry.inFlight);
    if (theirs.length >= shortcutLimits.pendingPerPerson && theirs[0]) drop(theirs[0][0]);
    for (const [oldest, entry] of pending) {
      if (pending.size < shortcutLimits.pending && pendingChars + selected.messageText.length <= shortcutLimits.pendingChars) break;
      if (!entry.inFlight) drop(oldest);
    }
    const nonce = randomBytes(24).toString("base64url");
    pending.set(nonce, { ...person, ...selected, kind, generation, createdAt: monotonic() });
    pendingChars += selected.messageText.length;
    return nonce;
  };

  const pendingOf = (person: Person, nonce: unknown, kind: PendingKind) => {
    forgetOld();
    const entry = typeof nonce === "string" ? pending.get(nonce) : undefined;
    return entry && entry.team === person.team && entry.user === person.user && entry.kind === kind && !entry.inFlight ? entry : undefined;
  };

  const hubAway = async (person: Person): Promise<Opened> => {
    const settings = await store.answered(store.settingsOf(person), shortcutLimits.settingsMs).catch(() => undefined);
    if (!settings) return { kind: "unchecked", view: infoModal("Hedge", shortcutText.unchecked) };
    return settings.paired || settings.issued ? { kind: "offline", view: infoModal("Hedge", shortcutText.offline) } : { kind: "unpaired", view: infoModal("Hedge", homeText.unpaired) };
  };

  const viewFor = async (person: Person, selected: Selected): Promise<Opened> => {
    const hub = hubs.shortcutHubOf(person);
    if (hub.state === "ready") {
      const nonce = remember(person, hub.generation, "route", selected);
      return { kind: "picker", view: pickerModal(nonce, selected.messageText), nonce };
    }
    if (hub.state === "older") return { kind: "older", view: infoModal("Hedge", shortcutText.older) };
    return hubAway(person);
  };

  const allowViewFor = async (person: Person, selected: AllowSelected): Promise<Opened> => {
    if (!sharedChannelPattern.test(selected.channel)) return { kind: "unsupported", view: infoModal("Not supported", allowText.directMessage) };
    if (selected.extShared) return { kind: "unsupported", view: infoModal("Not supported", allowText.externalShared) };
    if (!allowVisibleReplies) return { kind: "notAllowed", view: infoModal("Hedge", channelPostsText.notAllowed) };
    const hub = hubs.allowHubOf(person);
    if (hub.state !== "ready") return hub.state === "older" ? { kind: "older", view: infoModal("Hedge", allowText.older) } : hubAway(person);
    const state = await store.answered(store.allowOpenState(person, hub.generation), shortcutLimits.settingsMs).catch(() => undefined);
    if (!state) return { kind: "unchecked", view: infoModal("Hedge", shortcutText.unchecked) };
    if (!state.paired) return state.issued ? { kind: "offline", view: infoModal("Hedge", shortcutText.offline) } : { kind: "unpaired", view: infoModal("Hedge", homeText.unpaired) };
    if (!state.generationAllowed) return { kind: "pairedAgain", view: infoModal("Hedge", allowText.pairedAgain) };
    if (!state.visibleReplies) return { kind: "optedOut", view: infoModal("Hedge", channelPostsText.optedOut) };
    const again = hubs.allowHubOf(person);
    if (again.state !== "ready") return again.state === "older" ? { kind: "older", view: infoModal("Hedge", allowText.older) } : { kind: "offline", view: infoModal("Hedge", shortcutText.offline) };
    if (again.generation !== hub.generation) return { kind: "pairedAgain", view: infoModal("Hedge", allowText.pairedAgain) };
    const channelThreads = again.channelThreads === true;
    const nonce = remember(person, hub.generation, "allow", { triggerId: selected.triggerId, channel: selected.channel, ts: selected.ts, threadTs: selected.threadTs, messageText: "", messageTruncated: false, ...(channelThreads ? { channelThreads: true } : {}) });
    return { kind: "picker", view: allowModal(nonce, selected, channelThreads), nonce };
  };

  const open = async (person: Person, triggerId: string, label: string, viewOf: () => Promise<Opened>) => {
    if (monotonic() < openBlockedUntil || !mayOpen(person)) {
      counts.wrote(label, "limited");
      return answer(200);
    }
    const budget = new AbortController();
    const stop = after(clickDeadlineMs, () => budget.abort());
    try {
      const { kind, view, nonce } = await viewOf();
      if (monotonic() < openBlockedUntil || budget.signal.aborted) {
        if (nonce) drop(nonce);
        counts.wrote(label, budget.signal.aborted ? "failed" : "limited");
        return answer(200);
      }
      const opened = await slack("views.open", { trigger_id: triggerId, view }, budget.signal);
      if (!opened.ok && opened.error === "ratelimited") {
        openBlockedUntil = Math.max(openBlockedUntil, monotonic() + retrySecondsOf(opened.retryAfter) * 1000);
        counts.add("slackRateLimited");
      }
      if (!opened.ok && nonce && !mayHaveSent(opened) && opened.error !== "budget") drop(nonce);
      counts.wrote(label, opened.ok ? kind : "failed");
    } finally {
      stop();
    }
    return answer(200);
  };

  const queryOf = (payload: Record<string, unknown>) => (typeof payload.value === "string" ? safeSlice(payload.value.replace(controlCharacters, " ").trim(), shortcutLimits.query).toWellFormed() : "");
  const optionsOf = (options: ThreadOption[]) => Response.json({ options: options.map(({ value, label }) => ({ text: { type: "plain_text", text: label, emoji: true }, value })) });

  const suggest = async (payload: Record<string, unknown>) => {
    const person = actorOf(payload, team);
    const entry = person && payload.action_id === shortcutFields.targetAction && isShortcutView(payload.view) ? pendingOf(person, payload.view.private_metadata, "route") : undefined;
    if (!person || !entry) return noOptions();
    const options = await hubs.listThreads(person, queryOf(payload), entry.generation);
    return optionsOf(options);
  };

  const suggestAllow = async (payload: Record<string, unknown>) => {
    const person = trustedActorOf(payload, team);
    const entry = person && payload.action_id === shortcutFields.targetAction && isAllowView(payload.view) ? pendingOf(person, payload.view.private_metadata, "allow") : undefined;
    if (!person || !entry) return noOptions();
    return optionsOf(await hubs.listThreads(person, queryOf(payload), entry.generation, true));
  };

  const submit = (payload: Record<string, unknown>) => {
    const person = actorOf(payload, team);
    const { view } = payload;
    if (!person || !isShortcutView(view) || typeof view.id !== "string" || !viewIdPattern.test(view.id)) return answer(400);
    forgetOld();
    const submission = eventKey(person, view.id);
    if (submitted.has(submission)) return answer(200);
    const nonce = view.private_metadata;
    const entry = pendingOf(person, nonce, "route");
    if (!entry || typeof nonce !== "string") return replaced("Expired", shortcutText.expired);
    const hub = hubs.bufferedHubOf(person, entry.generation);
    if (hub === "replaced") {
      drop(nonce);
      return replaced("Hub paired again", shortcutText.pairedAgain);
    }
    const target = targetOf(view);
    if (!target) return fieldError(shortcutFields.targetBlock, shortcutText.pickThread);
    const instruction = instructionOf(view);
    if (instruction === undefined) return fieldError(shortcutFields.instructionBlock, shortcutText.longInstruction);
    drop(nonce);
    if (hub !== "ready") return replaced("Hedge", hub === "older" ? shortcutText.older : shortcutText.offline);
    const id = `${shortcutEventPrefix}${view.id}`;
    const event = {
      type: shortcutCallback,
      team,
      user: person.user,
      channel: entry.channel,
      ts: entry.ts,
      ...(entry.threadTs ? { thread_ts: entry.threadTs } : {}),
      message: {
        text: entry.messageText,
        ...(entry.messageUser ? { user: entry.messageUser } : {}),
        ...(entry.messageBotId ? { bot_id: entry.messageBotId } : {}),
        ...(entry.messageTruncated ? { truncated: true } : {}),
      },
      target,
      ...(instruction ? { instruction } : {}),
      submitted_at: Math.floor(now() / 1000),
    };
    const place = { channel: entry.channel, ts: entry.ts, threadTs: entry.threadTs };
    if (!routes.deliver(person.user, { type: "event", id, team, event }, { generation: entry.generation, requireShortcuts: true, place })) return replaced("Could not send", shortcutText.notSent);
    registerPlace(person, id, place, entry.generation);
    remembered(submission);
    counts.received(shortcutCallback);
    return answer(200);
  };

  const remembered = (submission: string) => {
    const oldest = submitted.keys().next();
    if (submitted.size >= shortcutLimits.submitted && !oldest.done) submitted.delete(oldest.value);
    submitted.set(submission, monotonic());
  };

  const hubRefusal = (hub: BufferedHub, nonce: string) => {
    drop(nonce);
    if (hub === "replaced") return replaced("Hub paired again", allowText.pairedAgain);
    return replaced("Hedge", hub === "older" ? allowText.older : shortcutText.offline);
  };

  const submitAllow = async (payload: Record<string, unknown>) => {
    const person = trustedActorOf(payload, team);
    const { view } = payload;
    if (!person || !isAllowView(view) || typeof view.id !== "string" || !viewIdPattern.test(view.id)) return answer(400);
    forgetOld();
    const submission = eventKey(person, view.id);
    if (submitted.has(submission) || inFlightSubmits.has(submission)) return answer(200);
    const nonce = view.private_metadata;
    const entry = pendingOf(person, nonce, "allow");
    if (!entry || typeof nonce !== "string") return replaced("Expired", allowText.expired);
    const target = allowTargetOf(view);
    if (!target) return fieldError(shortcutFields.targetBlock, shortcutText.pickThread);
    const mode = allowModeOf(view);
    if (!mode) return fieldError(allowFields.modeBlock, allowText.pickMode);
    if (!allowVisibleReplies) {
      drop(nonce);
      return replaced("Hedge", channelPostsText.notAllowed);
    }
    const includeThreads = mode === "channel" && entry.channelThreads === true;
    const hub = hubs.bufferedAllowHubOf(person, entry.generation, includeThreads);
    if (hub !== "ready") return hubRefusal(hub, nonce);
    inFlightSubmits.add(submission);
    entry.inFlight = true;
    try {
      const state = await store.answered(store.allowOpenState(person, entry.generation, mode === "thread" ? { channel: entry.channel, rootTs: entry.threadTs || entry.ts } : undefined), shortcutLimits.settingsMs).catch(() => undefined);
      if (!allowVisibleReplies) return replaced("Hedge", channelPostsText.notAllowed);
      if (!state) return replaced("Hedge", shortcutText.unchecked);
      if (!state.paired) return replaced("Hedge", state.issued ? shortcutText.offline : homeText.unpaired);
      if (!state.generationAllowed) return replaced("Hub paired again", allowText.pairedAgain);
      if (!state.visibleReplies) return replaced("Hedge", channelPostsText.optedOut);
      if (mode === "thread" && state.muted) return replaced("Thread is muted", entry.channelThreads ? allowText.mutedWithThreads : allowText.muted);
      const again = hubs.bufferedAllowHubOf(person, entry.generation, includeThreads);
      if (again !== "ready") return hubRefusal(again, nonce);
      const submittedAt = Math.floor(now() / 1000);
      const expiresAt = submittedAt * 1000 + markLifetimeMs;
      const placeThreadTs = mode === "channel" ? "" : entry.threadTs;
      const id = `${allowEventPrefix}${view.id}`;
      const event = { type: allowCallback, team, user: person.user, channel: entry.channel, ts: entry.ts, ...(placeThreadTs ? { thread_ts: placeThreadTs } : {}), mode, ...(includeThreads ? { include_threads: true } : {}), target, submitted_at: submittedAt, expires_at: expiresAt };
      const place: MarkPlace = { channel: entry.channel, ts: entry.ts, threadTs: placeThreadTs, allow: { mode, target, expiresAt, ...(includeThreads ? { includeThreads: true } : {}) } };
      if (!routes.deliver(person.user, { type: "event", id, team, event }, { generation: entry.generation, requireShortcuts: true, requireAllowTargets: true, ...(includeThreads ? { requireChannelThreads: true } : {}), place })) return replaced("Could not send", shortcutText.notSent);
      registerPlace(person, id, place, entry.generation);
      remembered(submission);
      counts.received(allowCallback);
      return answer(200);
    } finally {
      entry.inFlight = false;
      drop(nonce);
      forgetOld();
      inFlightSubmits.delete(submission);
    }
  };

  return {
    async interact(request: Request) {
      const body = await request.text();
      if (!signatures.isSigned(request.headers, body)) return answer(401);
      const payload = payloadOf(body);
      if (!isRecord(payload)) return answer(400);
      if (!signatures.takeOnce(request.headers)) return payload.type === "block_suggestion" ? noOptions() : answer(401);
      if (payload.type === "message_action" && payload.callback_id === broadcastReplyCallback) return channelPosts.shortcut(payload);
      if (payload.type === "message_action" && payload.callback_id === shortcutCallback) {
        const person = actorOf(payload, team);
        const selected = selectedOf(payload);
        return person && selected ? open(person, selected.triggerId, "shortcut", () => viewFor(person, selected)) : answer(400);
      }
      if (payload.type === "message_action" && payload.callback_id === allowCallback) {
        const person = trustedActorOf(payload, team);
        const selected = allowSelectedOf(payload);
        return person && selected ? open(person, selected.triggerId, "allowShortcut", () => allowViewFor(person, selected)) : answer(400);
      }
      if (payload.type === "block_suggestion" && isAllowView(payload.view)) return suggestAllow(payload);
      if (payload.type === "view_submission" && isAllowView(payload.view)) return submitAllow(payload);
      if (payload.type === "block_suggestion") return suggest(payload);
      if (payload.type === "view_submission") return submit(payload);
      if (mute.handles(payload)) return mute.click(payload);
      if (channelPosts.handles(payload)) return channelPosts.click(payload);
      if (allowRevokes.handles(payload)) return allowRevokes.click(payload);
      return home.click(payload);
    },
    sweep: forgetOld,
  };
}
