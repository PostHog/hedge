import type { SlackApi } from "./slack.ts";
import type { Owner, Trigger } from "./trigger.ts";

export const ackEmoji = "eyes";
export type Paired = { team: string; user: string; botId: string };
export type Mark = { team: string; user: string; marker: "reaction"; emoji: string } | { team: string; user: string; marker: "mention"; botId: string };
export type Marked = { channel: string; ts: string; mark: Mark };
type Reaction = { name?: string; users?: string[] };
type Found = { user?: string; text?: string; reactions?: Reaction[] };

export const withoutSkinTone = (reaction: string) => reaction.split("::")[0];
export const mentions = (text: string | undefined, botId: string) => (text ?? "").includes(`<@${botId}>`);

const slackId = /^[A-Z0-9]+$/;
const slackTs = /^\d+\.\d+$/;
const goneFromSlack = /message_not_found|thread_not_found|channel_not_found|not_in_channel|is_archived/;
const text = (value: unknown) => (typeof value === "string" ? value : undefined);
const fields = (value: unknown): Record<string, unknown> => (typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {});
const isOwnersEmoji = (emoji: string, owner: Owner) => emoji !== ackEmoji && (emoji === owner.emoji || emoji === owner.captureEmoji);
const isPaired = (mark: Mark, paired: Paired) => mark.team === paired.team && mark.user === paired.user && (mark.marker === "reaction" || mark.botId === paired.botId);

export function markOf(event: Record<string, unknown>, owner: Owner, paired: Paired): Marked | undefined {
  if (event.user !== paired.user) return undefined;
  const { team, user, botId } = paired;
  const item = event.type === "app_mention" ? event : fields(event.item);
  const [channel, ts] = [text(item.channel), text(item.ts)];
  if (!channel || !ts || !slackId.test(channel) || !slackTs.test(ts)) return undefined;
  if (event.type === "app_mention") return { channel, ts, mark: { team, user, marker: "mention", botId } };
  const reaction = text(event.reaction);
  if (event.type !== "reaction_added" || item.type !== "message" || !reaction) return undefined;
  const emoji = withoutSkinTone(reaction);
  return isOwnersEmoji(emoji, owner) ? { channel, ts, mark: { team, user, marker: "reaction", emoji } } : undefined;
}

export async function confirmedKind({ channel, ts, mark }: Marked, owner: Owner, paired: Paired, slack: SlackApi): Promise<Trigger["kind"] | undefined> {
  if (!isPaired(mark, paired) || (mark.marker === "reaction" && !isOwnersEmoji(mark.emoji, owner))) return undefined;
  try {
    const found = await slack("reactions.get", { channel, timestamp: ts, full: "true" });
    const message = found.message as Found | undefined;
    if (found.type !== "message" || !message) return undefined;
    if (mark.marker === "mention") return message.user === paired.user && mentions(message.text, mark.botId) ? "message" : undefined;
    const marked = (message.reactions ?? []).some((reaction) => withoutSkinTone(String(reaction.name ?? "")) === mark.emoji && (reaction.users ?? []).includes(paired.user));
    if (!marked) return undefined;
    if (mark.emoji === owner.captureEmoji) return "capture";
    return message.user === paired.user ? "message" : "reaction";
  } catch (error) {
    if (goneFromSlack.test((error as Error).message)) return undefined;
    throw error;
  }
}
