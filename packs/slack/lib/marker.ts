import { createHash } from "node:crypto";
import { refusedWith, type SlackApi } from "./slack.ts";
import type { Owner, Trigger } from "./trigger.ts";

export const ackEmoji = "eyes";
export const capturingEmoji = "hourglass_flowing_sand";
export const capturedEmoji = "white_check_mark";
export type Paired = { team: string; user: string; botId: string };
export type Mark = { team: string; user: string; at: string; marker: "reaction"; emoji: string } | { team: string; user: string; at: string; marker: "mention"; botId: string };
export type Marked = { channel: string; ts: string; mark: Mark };
export type Confirmed = { kind: Trigger["kind"]; seen: string; revision: string };
export type MarkedMessage = { ts: string; text?: string; user?: string; thread_ts?: string; permalink?: string };
export type Shown = Confirmed & { acked: boolean; message: MarkedMessage };
type Reaction = { name?: string; users?: string[] };
type Found = { user?: string; text?: string; thread_ts?: unknown; permalink?: unknown; edited?: { ts?: string }; reactions?: Reaction[] };

export const withoutSkinTone = (reaction: string) => reaction.split("::")[0];
export const seenOf = (text: string | undefined) => createHash("sha256").update(text ?? "").digest("hex");
const mentions = (text: string | undefined, botId: string) => (text ?? "").includes(`<@${botId}>`);

const slackId = /^[A-Z0-9]{1,24}$/;
const slackTs = /^\d{1,12}\.\d{1,9}$/;
const clockSkewMs = 300_000;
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

export async function confirmed({ channel, ts, mark }: Marked, owner: Owner, paired: Paired, slack: SlackApi): Promise<Shown | undefined> {
  if (!isPaired(mark, paired) || (mark.marker === "reaction" && !isOwnersEmoji(mark.emoji, owner))) return undefined;
  try {
    const found = await slack("reactions.get", { channel, timestamp: ts, full: "true" });
    const message = found.message as Found | undefined;
    if (found.type !== "message" || !message) return undefined;
    const seen = seenOf(message.text);
    const revision = message.edited?.ts ?? "0";
    const acked = (message.reactions ?? []).some((reaction) => reaction.name === ackEmoji && (reaction.users ?? []).includes(paired.user));
    const shown = { ts, text: message.text, user: message.user, ...(typeof message.thread_ts === "string" && slackTs.test(message.thread_ts) ? { thread_ts: message.thread_ts } : {}), ...(isHttps(message.permalink) ? { permalink: message.permalink } : {}) };
    if (mark.marker === "mention") return !message.edited && message.user === paired.user && mentions(message.text, mark.botId) ? { kind: "message", seen, revision, acked, message: shown } : undefined;
    const marked = (message.reactions ?? []).some((reaction) => withoutSkinTone(String(reaction.name ?? "")) === mark.emoji && (reaction.users ?? []).includes(paired.user));
    if (!marked) return undefined;
    if (mark.emoji === owner.captureEmoji) return { kind: "capture", seen, revision, acked, message: shown };
    if (message.edited) return undefined;
    return { kind: message.user === paired.user ? "message" : "reaction", seen, revision, acked, message: shown };
  } catch (error) {
    if (refusedWith(error, "reactions.get", goneFromSlack)) return undefined;
    throw error;
  }
}
