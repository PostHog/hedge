import type { EphemeralPart, PostLink } from "./slack-text.ts";

export const markLifetimeMs = 25 * 60 * 60_000;

export type SignInFailure = "declined" | "slackBusy" | "slackSlow" | "slackUnconfirmed" | "notAllowed" | "otherScopes" | "unsealable";

export const codeTries = 5;

export const signInFailures: Record<SignInFailure, { cause: string; remedy?: string }> = {
  declined: { cause: "Slack did not sign you in: the sign-in was cancelled.", remedy: "Choose Allow on Slack's page this time." },
  slackBusy: { cause: "Slack was too busy to finish the sign-in.", remedy: "Wait a minute." },
  slackSlow: { cause: "Slack took too long to confirm the sign-in." },
  slackUnconfirmed: { cause: "Slack did not confirm the sign-in to the router.", remedy: "When this happens twice, ask the router's operator to check the router's Slack app." },
  notAllowed: { cause: "The Slack account you signed in with may not use the shared Hedge app.", remedy: "Sign in with your account in the workspace that has the shared Hedge app, or ask the router's operator if the router restricts which accounts may use it." },
  otherScopes: { cause: "Slack granted the shared Hedge app other permissions than reading your reactions alone, so the router refused the sign-in.", remedy: "Remove the app from your Slack apps." },
  unsealable: { cause: "The router could not seal your Slack token to this hub's key." },
};

export const isSignInFailure = (value: unknown): value is SignInFailure => typeof value === "string" && Object.hasOwn(signInFailures, value);

export const failureRefusal = (failure: SignInFailure, pairAgain: string) => {
  const { cause, remedy } = signInFailures[failure];
  return { cause, next: remedy ? `${remedy} ${pairAgain}` : pairAgain };
};

export type SealedToken = { epk: string; iv: string; ciphertext: string };

export type HubRegistration = { signingKey: string; encryptionKey: string; label: string };

export const botReactions = ["eyes", "brain", "hourglass_flowing_sand", "white_check_mark"] as const;
export type BotReaction = (typeof botReactions)[number];
export const agentReactions = ["wave", "thinking_face", "mag", "wrench", "rocket", "tada", "sparkles", "bulb", "memo", "warning"] as const;
export type AgentReaction = (typeof agentReactions)[number];
export type WriteAction = { action: "react"; emoji: BotReaction } | { action: "unreact"; emoji: BotReaction } | { action: "ephemeral"; parts: EphemeralPart[]; muteButton?: true; broadcastButton?: true; revokeButton?: true } | { action: "post"; text: string; link?: PostLink; broadcast?: true; retireStatusKey?: string; threadTs?: string };
export type AgentWriteAction = { action: "agent-react"; emoji: AgentReaction } | { action: "status"; statusKey: string; text: string; link?: PostLink } | { action: "retire-status"; statusKey: string } | { action: "unmute"; unmuteKey: string } | { action: "edit"; ts: string; text: string; link?: PostLink };
export type RouterWriteAction = WriteAction | AgentWriteAction;
export type WriteErrorCode = "denied" | "not_in_channel" | "rate_limited" | "invalid" | "unavailable";
export type WriteFrame = { type: "write"; requestId: string; id: string; write?: RouterWriteAction };
export type UserPermissions = { visibleReplies: boolean };
export type ThreadOption = { value: string; label: string };
export const threadOptionLimits = { options: 100, value: 150, label: 75 };
export const hubFrameBytesLimit = 160 * 1024;
const writeTextLimit = 12_000;
export type Written = { ok: true; ts?: string } | { ok: false; code: WriteErrorCode; message?: string; unknown?: true };

export type HubToRouter =
  | { type: "hello"; credential: string; signingKey: string; writes?: true; shortcuts?: true; forwardStarts?: boolean; threadMute?: true; replyEdit?: true; broadcast?: true; statusRetire?: true; allowTargets?: true; channelThreads?: true }
  | { type: "hello"; register: HubRegistration }
  | { type: "proof"; signature: string }
  | { type: "code"; code: string }
  | { type: "ack"; id: string }
  | { type: "claim"; id: string }
  | { type: "threads-list"; requestId: string; options: ThreadOption[] }
  | WriteFrame;

export type RouterToHub =
  | { type: "challenge"; nonce: string }
  | { type: "registered"; signInUrl: string; expiresAt: string }
  | { type: "code-refused"; triesLeft: number; ended?: SignInFailure; pending?: true }
  | { type: "paired"; team: string; user: string; token: SealedToken; credential: string }
  | { type: "ready"; claims?: true; writes?: true; agentReactions?: true; status?: true; threadMute?: true; shortcuts?: true; replyEdit?: true; broadcast?: true; statusRetire?: true; allowTargets?: true; channelThreads?: true }
  | { type: "renewed"; credential: string }
  | { type: "event"; id: string; team: string; event: Record<string, unknown> }
  | { type: "claimed"; id: string; granted: boolean; retryable?: true }
  | { type: "permissions"; permissions: UserPermissions }
  | { type: "list-threads"; requestId: string; query: string; replyableOnly?: true }
  | ({ type: "written"; requestId: string } & Written)
  | { type: "re-pair" }
  | { type: "superseded" };

export type FrameSocket = { send(data: string): unknown; close(code?: number, reason?: string): void };

export const sendFrame = (socket: FrameSocket, frame: RouterToHub) => void socket.send(JSON.stringify(frame));

const base64Url = /^[A-Za-z0-9_-]*$/;

export const toBase64Url = (bytes: ArrayBuffer | Uint8Array) => Buffer.from(bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : bytes).toString("base64url");

export function fromBase64Url(text: string) {
  if (!base64Url.test(text)) throw new Error("not unpadded base64url");
  return new Uint8Array(Buffer.from(text, "base64url"));
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isText = (value: unknown, maxLength = 4096): value is string => typeof value === "string" && value.length > 0 && value.length <= maxLength;
const unsafeInLabel = /["\p{Cc}\p{Cf}\u2028\u2029]/u;
const isLabel = (value: unknown): value is string => isText(value, 100) && !unsafeInLabel.test(value);

export function parseHubFrame(text: string): HubToRouter | undefined {
  let frame: unknown;
  try {
    frame = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isRecord(frame)) return undefined;
  if (frame.type === "hello" && isText(frame.credential) && isText(frame.signingKey)) return { type: "hello", credential: frame.credential, signingKey: frame.signingKey, ...(frame.writes === true ? { writes: true } : {}), ...(frame.shortcuts === true ? { shortcuts: true } : {}), ...(typeof frame.forwardStarts === "boolean" ? { forwardStarts: frame.forwardStarts } : {}), ...(frame.threadMute === true ? { threadMute: true } : {}), ...(frame.replyEdit === true ? { replyEdit: true } : {}), ...(frame.broadcast === true ? { broadcast: true } : {}), ...(frame.statusRetire === true ? { statusRetire: true } : {}), ...(frame.allowTargets === true ? { allowTargets: true } : {}), ...(frame.channelThreads === true ? { channelThreads: true } : {}) };
  if (frame.type === "hello" && isRecord(frame.register)) {
    const { signingKey, encryptionKey, label } = frame.register;
    if (isText(signingKey) && isText(encryptionKey) && isLabel(label)) return { type: "hello", register: { signingKey, encryptionKey, label } };
  }
  if (frame.type === "proof" && isText(frame.signature)) return { type: "proof", signature: frame.signature };
  if (frame.type === "code" && typeof frame.code === "string" && frame.code.length <= 200) return { type: "code", code: frame.code };
  if (frame.type === "ack" && isText(frame.id, 200)) return { type: "ack", id: frame.id };
  if (frame.type === "claim" && isText(frame.id, 200)) return { type: "claim", id: frame.id };
  if (frame.type === "threads-list" && typeof frame.requestId === "string" && requestIdPattern.test(frame.requestId) && isThreadOptions(frame.options)) return { type: "threads-list", requestId: frame.requestId, options: frame.options.map(({ value, label }) => ({ value, label })) };
  if (frame.type === "write" && typeof frame.requestId === "string" && requestIdPattern.test(frame.requestId) && isText(frame.id, 200)) return { type: "write", requestId: frame.requestId, id: frame.id, write: writeActionOf(frame) };
  return undefined;
}

const requestIdPattern = /^[A-Za-z0-9_.:-]{1,64}$/;
const statusKeyPattern = /^[a-f0-9]{16,64}$/;
const isStatusKey = (value: unknown): value is string => typeof value === "string" && statusKeyPattern.test(value);
const isBotReaction = (value: unknown): value is BotReaction => botReactions.some((reaction) => reaction === value);
const isAgentReaction = (value: unknown): value is AgentReaction => agentReactions.some((reaction) => reaction === value);
const isPostLink = (link: unknown): link is PostLink => isRecord(link) && Object.keys(link).length === 2 && typeof link.url === "string" && typeof link.label === "string";
const controlCharacter = /[\u0000-\u001f\u007f-\u009f]/;
const isOptionText = (value: unknown, maxLength: number): value is string => isText(value, maxLength) && value.isWellFormed() && !controlCharacter.test(value);
const isThreadOption = (option: unknown): option is ThreadOption => isRecord(option) && Object.keys(option).length === 2 && isOptionText(option.value, threadOptionLimits.value) && isOptionText(option.label, threadOptionLimits.label);
const isThreadOptions = (options: unknown): options is ThreadOption[] => Array.isArray(options) && options.length <= threadOptionLimits.options && options.every(isThreadOption) && new Set(options.map(({ value }) => value)).size === options.length;
const isWriteText = (value: unknown): value is string => typeof value === "string" && value.length <= writeTextLimit;
const isFlag = (value: unknown): value is true | undefined => value === undefined || value === true;
const isOptionalLink = (link: unknown): link is PostLink | undefined => link === undefined || isPostLink(link);
const isSlackTimestamp = (value: unknown): value is string => typeof value === "string" && /^\d{1,13}\.\d{6}$/.test(value);
const isOptionalSlackTimestamp = (value: unknown): value is string | undefined => value === undefined || isSlackTimestamp(value);
const editKeys = new Set(["type", "requestId", "id", "action", "ts", "text", "link"]);
const isOptionalStatusKey = (value: unknown): value is string | undefined => value === undefined || isStatusKey(value);
const retireStatusKeys = new Set(["type", "requestId", "id", "action", "statusKey"]);
const postKeys = new Set(["type", "requestId", "id", "action", "text", "link", "broadcast", "retireStatusKey", "threadTs"]);
const ephemeralKeys = new Set(["type", "requestId", "id", "action", "parts", "muteButton", "broadcastButton", "revokeButton"]);
const hasOnly = (frame: Record<string, unknown>, keys: ReadonlySet<string>) => Object.keys(frame).every((key) => keys.has(key));
const isEphemeralPart = (part: unknown): part is EphemeralPart => isRecord(part) && (Object.keys(part).length === 1 ? typeof part.text === "string" : isPostLink(part));

function writeActionOf(frame: Record<string, unknown>): RouterWriteAction | undefined {
  if ((frame.action === "react" || frame.action === "unreact") && isBotReaction(frame.emoji)) return { action: frame.action, emoji: frame.emoji };
  if (frame.action === "agent-react" && isAgentReaction(frame.emoji)) return { action: "agent-react", emoji: frame.emoji };
  if (frame.action === "status" && isStatusKey(frame.statusKey) && isWriteText(frame.text) && frame.link === undefined) return { action: "status", statusKey: frame.statusKey, text: frame.text };
  if (frame.action === "status" && isStatusKey(frame.statusKey) && isWriteText(frame.text) && isPostLink(frame.link)) return { action: "status", statusKey: frame.statusKey, text: frame.text, link: frame.link };
  if (frame.action === "retire-status" && hasOnly(frame, retireStatusKeys) && isStatusKey(frame.statusKey)) return { action: "retire-status", statusKey: frame.statusKey };
  if (frame.action === "ephemeral" && hasOnly(frame, ephemeralKeys) && Array.isArray(frame.parts) && frame.parts.every(isEphemeralPart) && isFlag(frame.muteButton) && isFlag(frame.broadcastButton) && isFlag(frame.revokeButton)) return { action: "ephemeral", parts: frame.parts, ...(frame.muteButton ? { muteButton: true } : {}), ...(frame.broadcastButton ? { broadcastButton: true } : {}), ...(frame.revokeButton ? { revokeButton: true } : {}) };
  if (frame.action === "unmute" && isStatusKey(frame.unmuteKey)) return { action: "unmute", unmuteKey: frame.unmuteKey };
  if (frame.action === "post" && hasOnly(frame, postKeys) && isWriteText(frame.text) && isOptionalLink(frame.link) && isFlag(frame.broadcast) && isOptionalStatusKey(frame.retireStatusKey) && isOptionalSlackTimestamp(frame.threadTs) && !(frame.broadcast && frame.threadTs !== undefined)) return { action: "post", text: frame.text, ...(frame.link ? { link: frame.link } : {}), ...(frame.broadcast ? { broadcast: true } : {}), ...(frame.retireStatusKey ? { retireStatusKey: frame.retireStatusKey } : {}), ...(frame.threadTs !== undefined ? { threadTs: frame.threadTs } : {}) };
  if (frame.action === "edit" && hasOnly(frame, editKeys) && isSlackTimestamp(frame.ts) && isWriteText(frame.text) && isOptionalLink(frame.link)) return { action: "edit", ts: frame.ts, text: frame.text, ...(frame.link ? { link: frame.link } : {}) };
  return undefined;
}
