import { randomBytes } from "node:crypto";
import type { createAllowRevokes } from "./allow-revokes.ts";
import type { Counts } from "./counts.ts";
import { allowEventPrefix, dmShortcutEventPrefix, shortcutEventPrefix } from "./events.ts";
import { clickDeadlineMs, homeText, type createHome } from "./home.ts";
import type { BufferedHub, ShortcutHub } from "./hub-connection.ts";
import { channelPostsText, type createChannelPosts } from "./channel-posts.ts";
import { isMessageMenuPayload, messageMenuClickOf } from "./message-menu.ts";
import type { createMuteClicks } from "./mute.ts";
import { eventKey, type createRoutes, type Person } from "./routes.ts";
import { retrySecondsOf, type SlackCall } from "./slack-api.ts";
import type { SlackSignatures } from "./slack-signature.ts";
import { allowTargetPattern, markLifetimeMs, type After, type AllowMode, type MarkPlace, type Store } from "./store.ts";
import { threadOptionLimits, type ThreadOption } from "./wire.ts";
import { isSlackTs, mayHaveSent, notAfter, quiet, writeBudgetMs } from "./writes.ts";

export const shortcutCallback = "hedge_route_to_thread";
export const dmForwardOpenAction = "hedge_dm_forward_open";
export const newThreadTarget = "new";
const dmForwardStartAction = "hedge_dm_forward_start";
export const dmForwardSendAction = "hedge_dm_forward_send";
export const broadcastReplyCallback = "hedge_broadcast_reply";
export const allowCallback = "hedge_allow_thread";
const dmMetadataPrefix = "dm:";
const dmForwardInFlightLimit = 10;
const recentTargetLimits = { perPerson: 2, people: 500 };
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
const dmForwardText = {
  prompt: "Choose a T3 Code thread for this forwarded message.",
  startPrompt: "Choose a T3 Code thread or start a new one for this forwarded message.",
  recentStartPrompt: "Click a recent thread to send immediately, choose another thread, or start a new one.",
  recentPrompt: "Send this forwarded message to a recent T3 Code thread, or choose another.",
  button: "Choose thread",
  otherButton: "Choose another thread",
  threadNote: "Sending also includes replies from the original Slack thread when readable.",
  multiple: "Forward one Slack message at a time.",
  unreadable: "Hedge could not read that forwarded message. Use Send to Hedge thread on the original message instead.",
  missingText: "Slack did not include the forwarded message's text, so Hedge could not check it. Use Send to Hedge thread on the original message instead.",
  expired: "This request expired. Forward the message to Hedge again.",
  pairedAgain: "Your Hedge hub was paired again. Forward the message to Hedge again.",
  notSent: "Your Hedge hub could not receive this request right now. Check that it is running and forward the message again.",
  accepted: "Queued for Hedge. The delivery confirmation appears in this thread.",
  startQueued: "Queued for Hedge. Check T3 Code for the new thread.",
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
type DmForward = { place: MarkPlace; instruction: string; promptTs?: string; forwardStarts?: boolean; recent?: ThreadOption[] };
type DmMethod = "chat.postMessage" | "chat.update";
type Stored = { channelThreads?: boolean; channel: string; ts: string; threadTs: string; messageText: string; messageUser?: string; messageBotId?: string; messageTruncated: boolean; forward?: DmForward };
type Pending = Person & Stored & { kind: PendingKind; inFlight?: boolean; generation: number; createdAt: number };
type Selected = Omit<Stored, "forward"> & { triggerId: string };
type AllowSelected = { triggerId: string; channel: string; ts: string; threadTs: string; extShared: boolean };
type Opened = { kind: string; view?: Record<string, unknown>; nonce?: string };
type Hubs = {
  shortcutHubOf: (person: Person) => ShortcutHub;
  bufferedHubOf: (person: Person, generation: number, requireForwardStarts?: boolean) => BufferedHub;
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
  home: Pick<ReturnType<typeof createHome>, "click" | "directMessaged">;
  mute: Pick<ReturnType<typeof createMuteClicks>, "click" | "overflow"> & { handles: (payload: Record<string, unknown>) => boolean };
  channelPosts: Pick<ReturnType<typeof createChannelPosts>, "handles" | "click" | "shortcut" | "overflow">;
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

const pickerModal = (nonce: string, messageText: string, instruction = "", fromDm = false) => ({
  type: "modal",
  callback_id: shortcutCallback,
  private_metadata: nonce,
  title: plain("Send to Hedge thread"),
  submit: plain("Send"),
  close: plain("Cancel"),
  blocks: [
    {
      type: "context",
      elements: [
        { type: "plain_text", text: previewOf(messageText), emoji: false },
        ...(fromDm ? [{ type: "plain_text", text: dmForwardText.threadNote, emoji: false }] : []),
      ],
    },
    { type: "input", block_id: shortcutFields.targetBlock, label: plain("Open T3 Code thread"), element: { type: "external_select", action_id: shortcutFields.targetAction, min_query_length: 0, placeholder: plain("Search open threads...") } },
    {
      type: "input",
      block_id: shortcutFields.instructionBlock,
      optional: true,
      label: plain("Instructions"),
      element: { type: "plain_text_input", action_id: shortcutFields.instructionAction, multiline: true, max_length: shortcutLimits.instruction, ...(instruction ? { initial_value: instruction } : {}), placeholder: plain("Optional: what should this thread do with the message?") },
    },
  ],
});

type Forwarded = { channel: string; ts: string; text: string; instruction: string } | { kind: string; refusal: string };

const slackLink = /<(https?:\/\/[^<>|\s]+)(?:\|([^<>]*))?>/gi;
const decodeSlackInstruction = (text: string) =>
  text
    .replace(slackLink, (_, url: string, label?: string) => (label ? `${label} (${url})` : url))
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&")
    .trim();

function forwardedOf(shared: Record<string, unknown>[], rawText: unknown): Forwarded {
  if (shared.length > 1) return { kind: "multiple", refusal: dmForwardText.multiple };
  const attachment = shared[0]!;
  if (typeof attachment.channel_id !== "string" || !channelPattern.test(attachment.channel_id) || !isSlackTs(attachment.ts)) return { kind: "unreadable", refusal: dmForwardText.unreadable };
  if (typeof attachment.text !== "string") return { kind: "missingText", refusal: dmForwardText.missingText };
  if (attachment.text.length > shortcutLimits.messageText) return { kind: "unreadable", refusal: dmForwardText.unreadable };
  const instruction = typeof rawText === "string" ? decodeSlackInstruction(rawText) : "";
  if (instruction.length > shortcutLimits.instruction) return { kind: "longInstruction", refusal: shortcutText.longInstruction };
  return { channel: attachment.channel_id, ts: attachment.ts, text: attachment.text, instruction };
}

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

export function humanActorOf(payload: Record<string, unknown>, team: string): Person | undefined {
  const actor = actorOf(payload, team);
  const { user } = payload;
  return actor && isRecord(user) && user.is_bot !== true && user.bot_id === undefined && payload.bot_id === undefined ? actor : undefined;
}

export function trustedActorOf(payload: Record<string, unknown>, team: string): Person | undefined {
  const actor = humanActorOf(payload, team);
  const { user } = payload;
  if (!actor || !isRecord(user)) return undefined;
  return payload.is_ext_shared_channel === false || user.team_id === team ? actor : undefined;
}

const dmSendActionOf = (index: number) => `${dmForwardSendAction}_${index}`;
type DmDestination = number | typeof newThreadTarget;
const dmForwardActions = new Map<unknown, DmDestination | undefined>([[dmForwardOpenAction, undefined], [dmForwardStartAction, newThreadTarget], ...Array.from({ length: recentTargetLimits.perPerson }, (_, index) => [dmSendActionOf(index), index] as const)]);

const isDmForwardClick = (payload: Record<string, unknown>) =>
  payload.type === "block_actions" && Array.isArray(payload.actions) && payload.actions.some((action) => isRecord(action) && dmForwardActions.has(action.action_id));

function dmForwardClickOf(payload: Record<string, unknown>, team: string) {
  const person = humanActorOf(payload, team);
  const action: unknown = Array.isArray(payload.actions) && payload.actions.length === 1 ? payload.actions[0] : undefined;
  const { trigger_id: triggerId, container } = payload;
  if (!person || !isRecord(action) || !dmForwardActions.has(action.action_id) || typeof action.value !== "string") return undefined;
  if (!isText(triggerId) || !isRecord(container) || container.type !== "message" || typeof container.channel_id !== "string" || !isSlackTs(container.message_ts)) return undefined;
  return { person, triggerId, nonce: action.value, destination: dmForwardActions.get(action.action_id), channel: container.channel_id, messageTs: container.message_ts };
}

type DmForwardClick = NonNullable<ReturnType<typeof dmForwardClickOf>>;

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
  return isText(value) && value !== newThreadTarget && value.length <= threadOptionLimits.value && !hasControlCharacter(value) ? value : undefined;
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
  const dmPrompts = new Map<string, number[]>();
  const recentTargets = new Map<string, string[]>();
  let pendingChars = 0;
  let openBlockedUntil = Number.NEGATIVE_INFINITY;
  let dmInFlight = 0;
  const dmBlockedUntil: Record<DmMethod, number> = { "chat.postMessage": Number.NEGATIVE_INFINITY, "chat.update": Number.NEGATIVE_INFINITY };
  const isOld = (since: number, lifetimeMs: number) => monotonic() - since >= lifetimeMs;

  const charsOf = (entry: Stored) => entry.messageText.length + (entry.forward?.instruction.length ?? 0);

  const drop = (nonce: string) => {
    const entry = pending.get(nonce);
    if (!entry) return;
    pending.delete(nonce);
    pendingChars -= charsOf(entry);
  };

  const pruneBuckets = (buckets: Map<string, number[]>) => {
    for (const [key, times] of buckets) {
      const recent = times.filter((at) => !isOld(at, shortcutLimits.opensWindowMs));
      if (recent.length === 0) buckets.delete(key);
      else buckets.set(key, recent);
    }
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
    pruneBuckets(opens);
    pruneBuckets(dmPrompts);
  };

  const takeSlot = (buckets: Map<string, number[]>, person: Person) => {
    forgetOld();
    const key = eventKey(person, "");
    const times = buckets.get(key) ?? [];
    if (times.length >= shortcutLimits.opensPerPerson) return false;
    buckets.set(key, [...times, monotonic()]);
    return true;
  };

  const remember = (person: Person, generation: number, kind: PendingKind, selected: Stored) => {
    forgetOld();
    const chars = charsOf(selected);
    const theirs = [...pending].filter(([, entry]) => entry.team === person.team && entry.user === person.user && !entry.inFlight);
    if (theirs.length >= shortcutLimits.pendingPerPerson && theirs[0]) drop(theirs[0][0]);
    for (const [oldest, entry] of pending) {
      if (pending.size < shortcutLimits.pending && pendingChars + chars <= shortcutLimits.pendingChars) break;
      if (!entry.inFlight) drop(oldest);
    }
    const nonce = randomBytes(24).toString("base64url");
    pending.set(nonce, { ...person, ...selected, kind, generation, createdAt: monotonic() });
    pendingChars += chars;
    return nonce;
  };

  const pendingOf = (person: Person, nonce: unknown, kind: PendingKind) => {
    forgetOld();
    const entry = typeof nonce === "string" ? pending.get(nonce) : undefined;
    return entry && entry.team === person.team && entry.user === person.user && entry.kind === kind && !entry.inFlight ? entry : undefined;
  };

  const routeEntryOf = (person: Person, metadata: unknown) => {
    if (typeof metadata !== "string") return { isDm: false, nonce: undefined, entry: undefined };
    const isDm = metadata.startsWith(dmMetadataPrefix);
    const nonce = isDm ? metadata.slice(dmMetadataPrefix.length) : metadata;
    const entry = pendingOf(person, nonce, "route");
    return { isDm, nonce, entry: entry && Boolean(entry.forward) === isDm ? entry : undefined };
  };

  const hubAwayStatus = async (person: Person) => {
    const settings = await store.answered(store.settingsOf(person), shortcutLimits.settingsMs).catch(() => undefined);
    if (!settings) return { kind: "unchecked", text: shortcutText.unchecked };
    return settings.paired || settings.issued ? { kind: "offline", text: shortcutText.offline } : { kind: "unpaired", text: homeText.unpaired };
  };

  const hubAway = async (person: Person): Promise<Opened> => {
    const status = await hubAwayStatus(person);
    return { kind: status.kind, view: infoModal("Hedge", status.text) };
  };

  const viewFor = async (person: Person, { triggerId: _triggerId, ...selected }: Selected): Promise<Opened> => {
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
    const nonce = remember(person, hub.generation, "allow", { channel: selected.channel, ts: selected.ts, threadTs: selected.threadTs, messageText: "", messageTruncated: false, ...(channelThreads ? { channelThreads: true } : {}) });
    return { kind: "picker", view: allowModal(nonce, selected, channelThreads), nonce };
  };

  const open = async (person: Person, triggerId: string, label: string, viewOf: () => Promise<Opened>, { mayNeedNoView = false } = {}) => {
    if ((!mayNeedNoView && monotonic() < openBlockedUntil) || !takeSlot(opens, person)) {
      counts.wrote(label, "limited");
      return answer(200);
    }
    const budget = new AbortController();
    const stop = after(clickDeadlineMs, () => budget.abort());
    try {
      const { kind, view, nonce } = await viewOf();
      if (!view) return counts.wrote(label, kind), answer(200);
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

  const dmForwardOf = ({ person, nonce, channel, messageTs }: DmForwardClick) => {
    const entry = pendingOf(person, nonce, "route");
    const forward = entry?.forward;
    if (!entry || !forward || forward.place.channel !== channel) return undefined;
    forward.promptTs = messageTs;
    return { entry, forward };
  };

  const startKey = ({ person, nonce, channel, messageTs }: DmForwardClick) => eventKey(person, `${dmShortcutEventPrefix}${nonce}:${channel}:${messageTs}`);
  const dmForwardExpired = (click: DmForwardClick): Opened => submitted.has(startKey(click))
    ? { kind: "requested", view: infoModal("Start requested", "If your hub stayed offline, delivery may have expired. Check T3 Code before forwarding again.") }
    : { kind: "expired", view: infoModal("Expired", dmForwardText.expired) };

  const dmForwardViewFor = async (click: DmForwardClick): Promise<Opened> => {
    const { person, nonce } = click;
    const found = dmForwardOf(click);
    if (!found) return dmForwardExpired(click);
    const { entry, forward } = found;
    const hub = hubs.shortcutHubOf(person);
    if (hub.state !== "ready") return hub.state === "older" ? { kind: "older", view: infoModal("Hedge", shortcutText.older) } : hubAway(person);
    if (hub.generation !== entry.generation) {
      drop(nonce);
      return { kind: "pairedAgain", view: infoModal("Hub paired again", dmForwardText.pairedAgain) };
    }
    return { kind: "picker", view: pickerModal(`${dmMetadataPrefix}${nonce}`, entry.messageText, forward.instruction, true) };
  };

  const dmForwardSendFor = async (click: DmForwardClick, destination: DmDestination): Promise<Opened> => {
    const { person, nonce } = click;
    const found = dmForwardOf(click);
    if (!found) return dmForwardExpired(click);
    const { entry, forward } = found;
    const target = destination === newThreadTarget ? newThreadTarget : forward.recent?.[destination]?.value;
    if (!target || (target === newThreadTarget && !forward.forwardStarts)) return dmForwardExpired(click);
    const hub = hubs.bufferedHubOf(person, entry.generation, target === newThreadTarget);
    if (hub === "replaced") {
      drop(nonce);
      return { kind: "pairedAgain", view: infoModal("Hub paired again", dmForwardText.pairedAgain) };
    }
    if (hub === "older" && target === newThreadTarget) return { kind: "older", view: infoModal("Hedge", "Update your hub with `hedge update` and set `slack.shortcuts` and `slack.forwardStarts` to this router's address.") };
    if (hub !== "ready") return hub === "older" ? { kind: "older", view: infoModal("Hedge", shortcutText.older) } : hubAway(person);
    drop(nonce);
    if (!deliverRoute(person, entry, target, forward.instruction, `${dmShortcutEventPrefix}${nonce}`)) return { kind: "notSent", view: infoModal("Could not send", dmForwardText.notSent) };
    if (target === newThreadTarget) remembered(startKey(click));
    return { kind: "sent" };
  };

  const rememberTarget = (person: Person, target: string) => {
    const key = eventKey(person, "");
    const before = recentTargets.get(key) ?? [];
    recentTargets.delete(key);
    recentTargets.set(key, [target, ...before.filter((value) => value !== target)].slice(0, recentTargetLimits.perPerson));
    const oldest = recentTargets.keys().next();
    if (recentTargets.size > recentTargetLimits.people && !oldest.done) recentTargets.delete(oldest.value);
  };

  const recentOpenTargets = async (person: Person, generation: number) => {
    const recent = recentTargets.get(eventKey(person, "")) ?? [];
    if (recent.length === 0) return [];
    const open = await hubs.listThreads(person, "", generation).catch(() => []);
    return recent.flatMap((value) => open.filter((option) => option.value === value));
  };

  const deliverRoute = (person: Person, entry: Pending, target: string, instruction: string, id: string) => {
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
    const place = entry.forward?.place ?? { channel: entry.channel, ts: entry.ts, threadTs: entry.threadTs };
    if (!routes.deliver(person.user, { type: "event", id, team, event }, { generation: entry.generation, requireShortcuts: true, ...(target === newThreadTarget ? { requireForwardStarts: true } : {}), place })) return false;
    registerPlace(person, id, place, entry.generation);
    if (target !== newThreadTarget) rememberTarget(person, target);
    counts.received(shortcutCallback);
    if (entry.forward?.promptTs) clearPrompt(entry.forward.place.channel, entry.forward.promptTs, target);
    return true;
  };

  type DmWrite = { args: Record<string, unknown>; kind: string; nonce?: string };

  const runDmWrite = (method: DmMethod, label: string, work: () => Promise<DmWrite>, onRateLimit?: () => void) => {
    if (monotonic() < dmBlockedUntil[method]) {
      onRateLimit?.();
      return counts.wrote(label, "limited");
    }
    if (dmInFlight >= dmForwardInFlightLimit) return counts.wrote(label, "limited");
    dmInFlight += 1;
    const budget = new AbortController();
    const stop = after(writeBudgetMs, () => budget.abort());
    void (async () => {
      const call = await work();
      if (monotonic() < dmBlockedUntil[method] || budget.signal.aborted) {
        if (call.nonce) drop(call.nonce);
        if (!budget.signal.aborted) onRateLimit?.();
        return counts.wrote(label, budget.signal.aborted ? "failed" : "limited");
      }
      const sent = await slack(method, call.args, budget.signal);
      if (!sent.ok && sent.error === "ratelimited") {
        const delay = retrySecondsOf(sent.retryAfter, onRateLimit ? Infinity : undefined) * 1000;
        dmBlockedUntil[method] = Math.max(dmBlockedUntil[method], monotonic() + Math.min(delay, shortcutLimits.pendingMs));
        if (delay <= shortcutLimits.pendingMs) onRateLimit?.();
        counts.add("slackRateLimited");
      }
      if (!sent.ok && !mayHaveSent(sent) && sent.error !== "budget" && call.nonce) drop(call.nonce);
      counts.wrote(label, sent.ok ? call.kind : "failed");
    })()
      .catch(() => counts.wrote(label, "failed"))
      .finally(() => {
        stop();
        dmInFlight -= 1;
      });
  };

  const pendingEdits = new Set<() => void>();
  let stopped = false;

  const clearPrompt = (channel: string, ts: string, target: string) => {
    const start = target === newThreadTarget;
    const text = start ? dmForwardText.startQueued : dmForwardText.accepted;
    const edit = async () => ({ args: { channel, ts, text, blocks: [], link_names: false, parse: "none" }, kind: "ok" });
    const expires = monotonic() + shortcutLimits.pendingMs;
    const retry = () => {
      if (stopped || pendingEdits.size >= dmForwardInFlightLimit || dmBlockedUntil["chat.update"] > expires) return;
      const delay = Math.max(1, Math.ceil(dmBlockedUntil["chat.update"] - monotonic()));
      const cancel = after(delay, () => {
        pendingEdits.delete(cancel);
        if (monotonic() < dmBlockedUntil["chat.update"]) return retry();
        runDmWrite("chat.update", "dmForwardUpdate", edit);
      });
      pendingEdits.add(cancel);
    };
    runDmWrite("chat.update", "dmForwardUpdate", edit, start ? retry : undefined);
  };

  const suggest = async (payload: Record<string, unknown>) => {
    const person = actorOf(payload, team);
    const found = person && payload.action_id === shortcutFields.targetAction && isShortcutView(payload.view) ? routeEntryOf(person, payload.view.private_metadata) : undefined;
    if (!person || !found?.entry) return noOptions();
    const options = await hubs.listThreads(person, queryOf(payload), found.entry.generation);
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
    const { isDm, nonce, entry } = routeEntryOf(person, view.private_metadata);
    if (!isDm && view.id.startsWith("dm_")) return answer(400);
    const copy = isDm ? dmForwardText : shortcutText;
    const submission = eventKey(person, view.id);
    if (submitted.has(submission)) return answer(200);
    if (!entry || !nonce) return replaced("Expired", copy.expired);
    const hub = hubs.bufferedHubOf(person, entry.generation);
    if (hub === "replaced") {
      drop(nonce);
      return replaced("Hub paired again", copy.pairedAgain);
    }
    const target = targetOf(view);
    if (!target) return fieldError(shortcutFields.targetBlock, shortcutText.pickThread);
    const instruction = instructionOf(view);
    if (instruction === undefined) return fieldError(shortcutFields.instructionBlock, shortcutText.longInstruction);
    if (hub !== "ready") {
      if (!isDm) drop(nonce);
      return replaced("Hedge", hub === "older" ? shortcutText.older : shortcutText.offline);
    }
    drop(nonce);
    const id = isDm ? `${dmShortcutEventPrefix}${nonce}` : `${shortcutEventPrefix}${view.id}`;
    if (!deliverRoute(person, entry, target, instruction, id)) return replaced("Could not send", copy.notSent);
    remembered(submission);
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
      if (isMessageMenuPayload(payload)) {
        const clicked = messageMenuClickOf(payload);
        if (!clicked) return answer(400);
        return clicked.verb === "mute" ? mute.overflow(payload, clicked) : channelPosts.overflow(payload, clicked);
      }
      if (isDmForwardClick(payload)) {
        const click = dmForwardClickOf(payload, team);
        if (!click) return answer(400);
        const { destination } = click;
        return destination === undefined ? open(click.person, click.triggerId, "dmForwardModal", () => dmForwardViewFor(click)) : open(click.person, click.triggerId, "dmForwardSend", () => dmForwardSendFor(click, destination), { mayNeedNoView: true });
      }
      if (mute.handles(payload)) return mute.click(payload);
      if (channelPosts.handles(payload)) return channelPosts.click(payload);
      if (allowRevokes.handles(payload)) return allowRevokes.click(payload);
      return home.click(payload);
    },
    directMessage(person: Person, channel: string, ts: string, event: Record<string, unknown>) {
      const shared = Array.isArray(event.attachments) ? event.attachments.filter((item): item is Record<string, unknown> => isRecord(item) && item.is_share === true) : [];
      if (shared.length === 0) return home.directMessaged(person, channel, ts);
      if (!takeSlot(dmPrompts, person)) return counts.wrote("dmForward", "limited");
      const post = (kind: string, text: string, extra: Record<string, unknown> = {}, nonce?: string): DmWrite => ({
        args: { channel, thread_ts: ts, text, ...extra, ...quiet },
        kind,
        nonce,
      });
      const parsed = forwardedOf(shared, event.text);
      if ("refusal" in parsed) return runDmWrite("chat.postMessage", "dmForward", async () => post(parsed.kind, parsed.refusal));
      runDmWrite("chat.postMessage", "dmForward", async () => {
        const hub = hubs.shortcutHubOf(person);
        if (hub.state !== "ready") {
          if (hub.state === "older") return post("older", shortcutText.older);
          const status = await hubAwayStatus(person);
          return post(status.kind, status.text);
        }
        const recent = await recentOpenTargets(person, hub.generation);
        const nonce = remember(person, hub.generation, "route", { channel: parsed.channel, ts: parsed.ts, threadTs: "", messageText: parsed.text, messageTruncated: false, forward: { place: { channel, ts, threadTs: ts }, instruction: parsed.instruction, forwardStarts: hub.forwardStarts, ...(recent.length > 0 ? { recent } : {}) } });
        const prompt = recent.length > 0
          ? hub.forwardStarts ? dmForwardText.recentStartPrompt : dmForwardText.recentPrompt
          : hub.forwardStarts ? dmForwardText.startPrompt : dmForwardText.prompt;
        const buttons = recent.map((option, index) => ({ type: "button", action_id: dmSendActionOf(index), value: nonce, text: plain(option.label) }));
        buttons.push({ type: "button", action_id: dmForwardOpenAction, value: nonce, text: plain(recent.length > 0 ? dmForwardText.otherButton : dmForwardText.button) });
        if (hub.forwardStarts) buttons.push({ type: "button", action_id: dmForwardStartAction, value: nonce, text: plain("Start new thread") });
        const blocks = [
          { type: "section", text: { type: "mrkdwn", text: prompt, verbatim: true } },
          { type: "actions", elements: buttons },
        ];
        return post("prompt", prompt, { blocks }, nonce);
      });
    },
    sweep: forgetOld,
    stop() {
      stopped = true;
      for (const cancel of pendingEdits) cancel();
      pendingEdits.clear();
    },
  };
}
