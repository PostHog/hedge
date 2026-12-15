export const messageMenuAction = "hedge_message_menu";
export type MessageMenuVerb = "mute" | "broadcast" | "remove";

export type MessageMenuClick = {
  verb: MessageMenuVerb;
  channel: string;
  ts: string;
  threadTs?: string;
  once: string;
  blocks: unknown;
};

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const channelPattern = /^[CDG][A-Z0-9]{1,30}$/;
const slackTsPattern = /^\d{1,13}\.\d{6}$/;
const actionTsPattern = /^\d{1,13}(?:\.\d{1,9})?$/;
const statusBlockPattern = /^hedge_status_(0|[1-9]\d{0,14})$/;
const option = (text: string, value: MessageMenuVerb) => ({ text: { type: "plain_text", text }, value });

export const statusBlockId = (revision: number) => `hedge_status_${revision}`;

export function statusRevisionOf(blocks: unknown): number | undefined {
  if (!Array.isArray(blocks)) return undefined;
  const section = blocks.find((block) => isRecord(block) && block.type === "section");
  const match = isRecord(section) && typeof section.block_id === "string" ? statusBlockPattern.exec(section.block_id) : null;
  return match?.[1] ? Number(match[1]) : undefined;
}

export function messageMenuAccessory({ broadcast, mute }: { broadcast: boolean; mute: boolean }) {
  const options = [...(broadcast ? [option("Send reply to channel", "broadcast")] : []), ...(mute ? [option("Mute in this thread", "mute")] : []), option("Remove message", "remove")];
  return { type: "overflow", action_id: messageMenuAction, options };
}

export const removeOnlyMenu = () => messageMenuAccessory({ broadcast: false, mute: false });

export const isMessageMenuPayload = (payload: Record<string, unknown>) =>
  payload.type === "block_actions" && Array.isArray(payload.actions) && payload.actions.some((action) => isRecord(action) && action.action_id === messageMenuAction);

export function messageMenuClickOf(payload: Record<string, unknown>): MessageMenuClick | undefined {
  const { actions, channel, message, container, trigger_id: triggerId } = payload;
  const action: unknown = Array.isArray(actions) && actions.length === 1 ? actions[0] : undefined;
  if (!isRecord(action) || action.type !== "overflow" || action.action_id !== messageMenuAction) return undefined;
  if (typeof action.action_ts !== "string" || !actionTsPattern.test(action.action_ts)) return undefined;
  const verb = isRecord(action.selected_option) ? action.selected_option.value : undefined;
  if (verb !== "mute" && verb !== "broadcast" && verb !== "remove") return undefined;
  if (isRecord(container) && container.is_ephemeral === true) return undefined;
  if (!isRecord(channel) || typeof channel.id !== "string" || !channelPattern.test(channel.id)) return undefined;
  if (!isRecord(message) || typeof message.ts !== "string" || !slackTsPattern.test(message.ts)) return undefined;
  if (message.thread_ts !== undefined && (typeof message.thread_ts !== "string" || !slackTsPattern.test(message.thread_ts))) return undefined;
  const once = typeof triggerId === "string" && triggerId !== "" ? triggerId : action.action_ts;
  if (once.length > 200) return undefined;
  return { verb, channel: channel.id, ts: message.ts, ...(typeof message.thread_ts === "string" ? { threadTs: message.thread_ts } : {}), once, blocks: message.blocks };
}
