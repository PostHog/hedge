import { createHmac, timingSafeEqual } from "node:crypto";
import type { ThreadPlace } from "./store.ts";

export const muteAction = "hedge_mute_thread";
export const muteBlock = "hedge_status_actions";
export const muteValueLimit = 2_000;

const valuePattern = /^([A-Z0-9]{1,64}):([CDG][A-Z0-9]{1,30}):(\d{1,13}\.\d{6}):([A-Za-z0-9_-]{43})$/;

export const muteKeyOf = (credentialKey: string) => createHmac("sha256", credentialKey).update("hedge-mute-button").digest();

const macOf = (key: Buffer, { team, user, channel, rootTs }: ThreadPlace) => createHmac("sha256", key).update(`${team}:${user}:${channel}:${rootTs}`).digest();

export const signMute = (key: Buffer, place: ThreadPlace) => `${place.user}:${place.channel}:${place.rootTs}:${macOf(key, place).toString("base64url")}`;

export function readMute(key: Buffer, team: string, value: unknown): ThreadPlace | undefined {
  if (typeof value !== "string" || value.length > muteValueLimit) return undefined;
  const match = valuePattern.exec(value);
  if (!match?.[1] || !match[2] || !match[3] || !match[4]) return undefined;
  const place = { team, user: match[1], channel: match[2], rootTs: match[3] };
  const given = Buffer.from(match[4], "base64url");
  const expected = macOf(key, place);
  return given.length === expected.length && timingSafeEqual(given, expected) ? place : undefined;
}

export const muteActions = (key: Buffer, place: ThreadPlace) => ({ type: "actions", block_id: muteBlock, elements: [{ type: "button", action_id: muteAction, value: signMute(key, place), text: { type: "plain_text", text: "Mute" } }] });
