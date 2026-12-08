import { createHash } from "node:crypto";
import { refusedWith, type SlackApi } from "./slack.ts";
import type { Owner, Trigger } from "./trigger.ts";

export const ackEmoji = "eyes";
export const capturingEmoji = "hourglass_flowing_sand";
export const capturedEmoji = "white_check_mark";
export type Paired = { team: string; user: string; botId: string; fingerprint?: string };
export type Mark = { team: string; user: string; at: string; marker: "reaction"; emoji: string } | { team: string; user: string; at: string; marker: "mention"; botId: string };
export type Marked = { channel: string; ts: string; mark: Mark };
export type Confirmed = { kind: Trigger["kind"]; seen: string; revision: string };
export type MarkedMessage = { ts: string; text?: string; user?: string; thread_ts?: string; permalink?: string };
export type Shown = Confirmed & { message: MarkedMessage };
type Reaction = { name?: string; users?: string[]; count?: number };
type Found = { user?: string; text?: string; bot_id?: unknown; app_id?: unknown; subtype?: unknown; thread_ts?: unknown; permalink?: unknown; edited?: { ts?: string }; reactions?: Reaction[] };

const withoutSkinTone = (reaction: string) => reaction.split("::")[0];
export const seenOf = (text: string | undefined) => createHash("sha256").update(text ?? "").digest("hex");
const mentions = (text: string | undefined, botId: string) => (text ?? "").includes(`<@${botId}>`);
const ownSubtypes = new Set(["thread_broadcast", "me_message", "file_share"]);
const present = (value: unknown) => value !== undefined && value !== null;
const postedByApp = (message: Found) => present(message.bot_id) || present(message.app_id) || (present(message.subtype) && !(typeof message.subtype === "string" && ownSubtypes.has(message.subtype)));
const kindOf = (message: Found, paired: Paired) => (message.user === paired.user && !postedByApp(message) ? "message" : "reaction");

const slackId = /^[A-Z0-9]{1,24}$/;
const slackTs = /^\d{1,12}\.\d{1,9}$/;
export const clockSkewMs = 300_000;
const isHttps = (value: unknown): value is string => typeof value === "string" && URL.parse(value)?.protocol === "https:";
const goneFromSlack = ["message_not_found", "channel_not_found", "bad_timestamp"];
const text = (value: unknown) => (typeof value === "string" ? value : undefined);
const fields = (value: unknown): Record<string, unknown> => (typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {});
const isOwnersEmoji = (emoji: string, owner: Owner) => emoji !== ackEmoji && (emoji === owner.emoji || emoji === owner.captureEmoji);
const isPaired = (mark: Mark, paired: Paired) => mark.team === paired.team && mark.user === paired.user && (mark.marker === "reaction" || mark.botId === paired.botId);

export function markOf(event: Record<string, unknown>, owner: Owner, paired: Paired, now: number): Marked | undefined {
  if (event.user !== paired.user) return undefined;
  const { team, user, botId } = paired;
  const item = event.type === "app_mention" ? event : fields(event.item);
  const [channel, ts, at] = [text(item.channel), text(item.ts), text(event.event_ts)];
  if (!channel || !ts || !at || !slackId.test(channel) || !slackTs.test(ts) || !slackTs.test(at) || Number(at) * 1000 > now + clockSkewMs) return undefined;
  if (event.type === "app_mention") return { channel, ts, mark: { team, user, at, marker: "mention", botId } };
  const reaction = text(event.reaction);
  if (event.type !== "reaction_added" || item.type !== "message" || !reaction) return undefined;
  const emoji = withoutSkinTone(reaction);
  return isOwnersEmoji(emoji, owner) ? { channel, ts, mark: { team, user, at, marker: "reaction", emoji } } : undefined;
}

export type MarkLookup = { shown: Shown } | { removed: true } | { edited: true } | { unsure: string } | { unconfirmed: true };

const listsEveryone = (reaction: Reaction) => Array.isArray(reaction.users) && typeof reaction.count === "number" && reaction.users.length >= reaction.count;

export async function lookUpMark({ channel, ts, mark }: Marked, owner: Owner, paired: Paired, slack: SlackApi): Promise<MarkLookup> {
  if (!isPaired(mark, paired) || (mark.marker === "reaction" && !isOwnersEmoji(mark.emoji, owner))) return { unconfirmed: true };
  let found: Record<string, unknown>;
  try {
    found = await slack("reactions.get", { channel, timestamp: ts, full: "true" });
  } catch (error) {
    if (refusedWith(error, "reactions.get", ["message_not_found"])) return { removed: true };
    if (refusedWith(error, "reactions.get", goneFromSlack)) return { unconfirmed: true };
    throw error;
  }
  const message = found.message as Found | undefined;
  if (found.type !== "message" || !message) return { unconfirmed: true };
  const seen = seenOf(message.text);
  const revision = message.edited?.ts ?? "0";
  const shown = { ts, text: message.text, user: message.user, ...(typeof message.thread_ts === "string" && slackTs.test(message.thread_ts) ? { thread_ts: message.thread_ts } : {}), ...(isHttps(message.permalink) ? { permalink: message.permalink } : {}) };
  if (mark.marker === "mention") {
    if (message.edited) return { edited: true };
    return message.user === paired.user && mentions(message.text, mark.botId) ? { shown: { kind: kindOf(message, paired), seen, revision, message: shown } } : { unconfirmed: true };
  }
  const capturing = mark.emoji === owner.captureEmoji;
  if (!capturing && message.edited) return { edited: true };
  const listed = (message.reactions ?? []).filter((reaction) => withoutSkinTone(String(reaction.name ?? "")) === mark.emoji);
  if (!listed.some((reaction) => (reaction.users ?? []).includes(paired.user))) return listed.every(listsEveryone) ? { removed: true } : { unsure: "Slack listed only some of the people who reacted" };
  if (capturing) return { shown: { kind: "capture", seen, revision, message: shown } };
  return { shown: { kind: kindOf(message, paired), seen, revision, message: shown } };
}

export async function confirmed(marked: Marked, owner: Owner, paired: Paired, slack: SlackApi): Promise<Shown | undefined> {
  const looked = await lookUpMark(marked, owner, paired, slack);
  return "shown" in looked ? looked.shown : undefined;
}
