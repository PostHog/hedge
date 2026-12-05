import type { SlackApi } from "./slack.ts";
import type { Owner, Trigger } from "./trigger.ts";

export type Paired = { team: string; user: string; botId: string };
export type Mark = { team: string; user: string; marker: "reaction"; emoji: string } | { team: string; user: string; marker: "mention" };
export type Marked = { channel: string; ts: string; mark: Mark };
type Reaction = { name?: string; users?: string[] };
type Message = { user?: string; text?: string; ts?: string; thread_ts?: string };

export const withoutSkinTone = (reaction: string) => reaction.split("::")[0];

const goneFromSlack = /message_not_found|thread_not_found|channel_not_found|not_in_channel|is_archived/;

export function markOf(event: Record<string, any>, owner: Owner, paired: Paired): Marked | undefined {
  if (event.user !== paired.user) return undefined;
  const at = (channel: unknown, ts: unknown) => (typeof channel === "string" && typeof ts === "string" ? { channel, ts } : undefined);
  if (event.type === "app_mention") {
    const place = at(event.channel, event.ts);
    return place && { ...place, mark: { team: paired.team, user: paired.user, marker: "mention" } };
  }
  if (event.type !== "reaction_added" || event.item?.type !== "message") return undefined;
  const emoji = withoutSkinTone(String(event.reaction ?? ""));
  const place = at(event.item.channel, event.item.ts);
  if (!place || (emoji !== owner.emoji && emoji !== owner.captureEmoji)) return undefined;
  return { ...place, mark: { team: paired.team, user: paired.user, marker: "reaction", emoji } };
}

export async function confirmedKind({ channel, ts, mark }: Marked, owner: Owner, paired: Paired, slack: SlackApi): Promise<Trigger["kind"] | undefined> {
  try {
    if (mark.marker === "mention") {
      const message = await messageAt(slack, channel, ts);
      return message?.user === paired.user && (message.text ?? "").includes(`<@${paired.botId}>`) ? "message" : undefined;
    }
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
  const page = await slack("conversations.replies", { channel, ts: first.thread_ts ?? first.ts, oldest: ts, latest: ts, inclusive: "true", limit: "1" });
  return (page.messages as Message[] | undefined)?.find((candidate) => candidate.ts === ts);
}
