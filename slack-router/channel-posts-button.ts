import { createHmac, timingSafeEqual } from "node:crypto";
import type { ThreadPlace } from "./store.ts";

export const channelPostsAction = "hedge_channel_posts";
export const channelPostsValueLimit = 2_000;
export const channelPostsLabels = { allow: "Allow channel posts", stop: "Stop channel posts" };

export type ChannelPostsButton = { place: ThreadPlace; epoch: number; allow: boolean; issuedAt: number };

const valuePattern = /^([A-Z0-9]{1,64}):([CDG][A-Z0-9]{1,30}):(\d{1,13}\.\d{6}):(0|[1-9]\d{0,14}):([01]):(0|[1-9]\d{0,11}):([A-Za-z0-9_-]{43})$/;

export const channelPostsKeyOf = (muteKey: Buffer) => createHmac("sha256", muteKey).update("hedge-channel-posts-button").digest();

const macOf = (key: Buffer, { place: { team, user, channel, rootTs }, epoch, allow, issuedAt }: ChannelPostsButton) => createHmac("sha256", key).update(`channel-posts:${team}:${user}:${channel}:${rootTs}:${epoch}:${allow ? 1 : 0}:${issuedAt}`).digest();

export const signChannelPosts = (key: Buffer, button: ChannelPostsButton) => {
  const { user, channel, rootTs } = button.place;
  return `${user}:${channel}:${rootTs}:${button.epoch}:${button.allow ? 1 : 0}:${button.issuedAt}:${macOf(key, button).toString("base64url")}`;
};

export function readChannelPosts(key: Buffer, team: string, value: unknown): ChannelPostsButton | undefined {
  if (typeof value !== "string" || value.length > channelPostsValueLimit) return undefined;
  const match = valuePattern.exec(value);
  if (!match?.[1] || !match[2] || !match[3] || !match[4] || !match[5] || !match[6] || !match[7]) return undefined;
  const epoch = Number(match[4]);
  const issuedAt = Number(match[6]);
  if (!Number.isSafeInteger(epoch) || !Number.isSafeInteger(issuedAt)) return undefined;
  const button: ChannelPostsButton = { place: { team, user: match[1], channel: match[2], rootTs: match[3] }, epoch, allow: match[5] === "1", issuedAt };
  const given = Buffer.from(match[7], "base64url");
  const expected = macOf(key, button);
  return given.length === expected.length && timingSafeEqual(given, expected) ? button : undefined;
}

export const channelPostsElement = (key: Buffer, button: ChannelPostsButton) => ({ type: "button", action_id: channelPostsAction, value: signChannelPosts(key, button), text: { type: "plain_text", text: button.allow ? channelPostsLabels.allow : channelPostsLabels.stop } });
