import { createHmac, timingSafeEqual } from "node:crypto";
import { markLifetimeMs } from "./wire.ts";

export const allowRevokeAction = "hedge_revoke_allow";
export const allowRevokeLabel = "Revoke access";
export const allowRevokeValueLimit = 2_000;
export const allowRevokeLifetimeMs = markLifetimeMs + 300_000;

export type AllowRevokeButton = { team: string; user: string; channel: string; suffix: string; issuedAt: number };

const valuePattern = /^([A-Z0-9]{1,64}):([CG][A-Z0-9]{1,30}):([A-Za-z0-9_-]{1,64}):(0|[1-9]\d{0,14}):([A-Za-z0-9_-]{43})$/;

export const allowRevokeKeyOf = (muteKey: Buffer) => createHmac("sha256", muteKey).update("hedge-allow-revoke-button").digest();

const macOf = (key: Buffer, { team, user, channel, suffix, issuedAt }: AllowRevokeButton) => createHmac("sha256", key).update(`revoke-allow:${team}:${user}:${channel}:${suffix}:${issuedAt}`).digest();

export const signAllowRevoke = (key: Buffer, button: AllowRevokeButton) => `${button.user}:${button.channel}:${button.suffix}:${button.issuedAt}:${macOf(key, button).toString("base64url")}`;

export function readAllowRevoke(key: Buffer, team: string, value: unknown): AllowRevokeButton | undefined {
  if (typeof value !== "string" || value.length > allowRevokeValueLimit) return undefined;
  const match = valuePattern.exec(value);
  if (!match?.[1] || !match[2] || !match[3] || !match[4] || !match[5]) return undefined;
  const issuedAt = Number(match[4]);
  if (!Number.isSafeInteger(issuedAt) || issuedAt < 0) return undefined;
  const button: AllowRevokeButton = { team, user: match[1], channel: match[2], suffix: match[3], issuedAt };
  const given = Buffer.from(match[5], "base64url");
  const expected = macOf(key, button);
  return given.length === expected.length && timingSafeEqual(given, expected) ? button : undefined;
}

export const allowRevokeElement = (key: Buffer, button: AllowRevokeButton) => ({ type: "button", action_id: allowRevokeAction, style: "danger", value: signAllowRevoke(key, button), text: { type: "plain_text", text: allowRevokeLabel } });
