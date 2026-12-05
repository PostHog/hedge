import type { SlackApi } from "./slack.ts";
import type { Owner, Trigger } from "./trigger.ts";

export type Paired = { team: string; user: string; botId: string };
export type Mark = { team: string; user: string; marker: "reaction"; emoji: string } | { team: string; user: string; marker: "mention" };
export type Marked = { channel: string; ts: string; mark: Mark };
type Reaction = { name?: string; users?: string[] };
type Message = { user?: string; text?: string; ts?: string; thread_ts?: string };

export const withoutSkinTone = (reaction: string) => reaction.split("::")[0];

const goneFromSlack = /message_not_found|thread_not_found|channel_not_found|not_in_channel|is_archived/;
const text = (value: unknown) => (typeof value === "string" ? value : undefined);
const fields = (value: unknown): Record<string, unknown> => (typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {});
const isOwnersEmoji = (emoji: string, owner: Owner) => emoji === owner.emoji || emoji === owner.captureEmoji;

export function markOf(event: Record<string, unknown>, owner: Owner, paired: Paired): Marked | undefined {
  if (event.user !== paired.user) return undefined;
  const team = paired.team;
  const user = paired.user;
  if (event.type === "app_mention") {
    const [channel, ts] = [text(event.channel), text(event.ts)];
    return channel && ts ? { channel, ts, mark: { team, user, marker: "mention" } } : undefined;
  }
  const item = fields(event.item);
  const [channel, ts, reaction] = [text(item.channel), text(item.ts), text(event.reaction)];
  if (event.type !== "reaction_added" || item.type !== "message" || !channel || !ts || !reaction) return undefined;
  const emoji = withoutSkinTone(reaction);
  return isOwnersEmoji(emoji, owner) ? { channel, ts, mark: { team, user, marker: "reaction", emoji } } : undefined;
}

export async function confirmedKind({ channel, ts, mark }: Marked, owner: Owner, paired: Paired, slack: SlackApi): Promise<Trigger["kind"] | undefined> {
  try {
    if (mark.marker === "mention") {
      const message = await messageAt(slack, channel, ts);
      return message?.user === paired.user && (message.text ?? "").includes(`<@${paired.botId}>`) ? "message" : undefined;
    }
    if (!isOwnersEmoji(mark.emoji, owner)) return undefined;
    const found = await slack("reactions.get", { channel, timestamp: ts, full: "true" });
    const message = found.message as (Message & { reactions?: Reaction[] }) | undefined;
    const marked = (message?.reactions ?? []).some((reaction) => withoutSkinTone(String(reaction.name ?? "")) === mark.emoji && (reaction.users ?? []).includes(paired.user));
    if (found.type !== "message" || !marked) return undefined;
    if (mark.emoji === owner.captureEmoji) return "capture";
    return message?.user === paired.user ? "message" : "reaction";
  } catch (error) {
    if (goneFromSlack.test((error as Error).message)) return undefined;
    throw error;
  }
}

async function messageAt(slack: SlackApi, channel: string, ts: string): Promise<Message | undefined> {
  const first = ((await slack("conversations.replies", { channel, ts, limit: "1" })).messages as Message[] | undefined)?.[0];
  if (!first || first.ts === ts) return first;
  return exactMessage(slack, channel, first.thread_ts ?? first.ts ?? ts, ts);
}

export async function exactMessage<Found extends { ts?: string }>(slack: SlackApi, channel: string, threadTs: string, ts: string): Promise<Found | undefined> {
  const page = await slack("conversations.replies", { channel, ts: threadTs, oldest: ts, latest: ts, inclusive: "true", limit: "1" });
  return (page.messages as Found[] | undefined)?.find((candidate) => candidate.ts === ts);
}
