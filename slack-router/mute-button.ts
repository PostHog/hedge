import { createHmac, timingSafeEqual } from "node:crypto";
import type { ThreadPlace } from "./store.ts";

export const muteAction = "hedge_mute_thread";
export const unmuteAction = "hedge_unmute_thread";
export const muteValueLimit = 2_000;

export type MuteButton = { place: ThreadPlace; epoch: number; revision?: number; issuedAt: number };

const valuePattern = /^([A-Z0-9]{1,64}):([CDG][A-Z0-9]{1,30}):(\d{1,13}\.\d{6}):(0|[1-9]\d{0,14}):(0|[1-9]\d{0,14}|-):(0|[1-9]\d{0,11}):([A-Za-z0-9_-]{43})$/;

export const muteKeyOf = (credentialKey: string) => createHmac("sha256", credentialKey).update("hedge-mute-button").digest();

export const unmuteKeyOf = (muteKey: Buffer) => createHmac("sha256", muteKey).update("hedge-unmute-button").digest();

export const issuedAtOf = (now: number) => Math.floor(now / 1000);

const revisionText = (revision: number | undefined) => (revision === undefined ? "-" : String(revision));

const macOf = (key: Buffer, { place: { team, user, channel, rootTs }, epoch, revision, issuedAt }: MuteButton) => createHmac("sha256", key).update(`${team}:${user}:${channel}:${rootTs}:${epoch}:${revisionText(revision)}:${issuedAt}`).digest();

export const signMute = (key: Buffer, button: MuteButton) => {
  const { user, channel, rootTs } = button.place;
  return `${user}:${channel}:${rootTs}:${button.epoch}:${revisionText(button.revision)}:${button.issuedAt}:${macOf(key, button).toString("base64url")}`;
};

export function readMute(key: Buffer, team: string, value: unknown): MuteButton | undefined {
  if (typeof value !== "string" || value.length > muteValueLimit) return undefined;
  const match = valuePattern.exec(value);
  if (!match?.[1] || !match[2] || !match[3] || !match[4] || !match[5] || !match[6] || !match[7]) return undefined;
  const epoch = Number(match[4]);
  const revision = match[5] === "-" ? undefined : Number(match[5]);
  const issuedAt = Number(match[6]);
  if (!Number.isSafeInteger(epoch) || !Number.isSafeInteger(issuedAt) || (revision !== undefined && !Number.isSafeInteger(revision))) return undefined;
  const button: MuteButton = { place: { team, user: match[1], channel: match[2], rootTs: match[3] }, epoch, ...(revision === undefined ? {} : { revision }), issuedAt };
  const given = Buffer.from(match[7], "base64url");
  const expected = macOf(key, button);
  return given.length === expected.length && timingSafeEqual(given, expected) ? button : undefined;
}

export const muteElement = (key: Buffer, button: MuteButton) => ({ type: "button", action_id: muteAction, value: signMute(key, button), text: { type: "plain_text", text: "Mute" } });

export const muteActions = (key: Buffer, button: MuteButton) => ({ type: "actions", elements: [muteElement(key, button)] });

export const unmuteElement = (muteKey: Buffer, button: MuteButton) => ({ type: "button", action_id: unmuteAction, value: signMute(unmuteKeyOf(muteKey), button), text: { type: "plain_text", text: "Unmute" } });
