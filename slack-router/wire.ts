export type SignInFailure = "declined" | "slackBusy" | "slackSlow" | "slackUnconfirmed" | "notAllowed" | "otherScopes" | "unsealable";

export const codeTries = 5;

export const signInFailures: Record<SignInFailure, { cause: string; remedy?: string }> = {
  declined: { cause: "Slack did not sign you in: the sign-in was cancelled.", remedy: "Choose Allow on Slack's page this time." },
  slackBusy: { cause: "Slack was too busy to finish the sign-in.", remedy: "Wait a minute." },
  slackSlow: { cause: "Slack took too long to confirm the sign-in." },
  slackUnconfirmed: { cause: "Slack did not confirm the sign-in to the router.", remedy: "When this happens twice, ask the router's operator to check the router's Slack app." },
  notAllowed: { cause: "The Slack account you signed in with may not use the shared Hedge app.", remedy: "Ask the router's operator to add your Slack member ID, or sign in with an account that may use the app." },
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

export type HubToRouter =
  | { type: "hello"; credential: string; signingKey: string; writes?: true }
  | { type: "hello"; register: HubRegistration }
  | { type: "proof"; signature: string }
  | { type: "code"; code: string }
  | { type: "ack"; id: string }
  | { type: "claim"; id: string };

export type RouterToHub =
  | { type: "challenge"; nonce: string }
  | { type: "registered"; signInUrl: string; expiresAt: string }
  | { type: "code-refused"; triesLeft: number; ended?: SignInFailure; pending?: true }
  | { type: "paired"; team: string; user: string; token: SealedToken; credential: string }
  | { type: "ready"; claims?: true }
  | { type: "renewed"; credential: string }
  | { type: "event"; id: string; team: string; event: Record<string, unknown> }
  | { type: "claimed"; id: string; granted: boolean; retryable?: true }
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

export function parseHubFrame(text: string): HubToRouter | undefined {
  let frame: unknown;
  try {
    frame = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isRecord(frame)) return undefined;
  if (frame.type === "hello" && isText(frame.credential) && isText(frame.signingKey)) return { type: "hello", credential: frame.credential, signingKey: frame.signingKey, ...(frame.writes === true ? { writes: true } : {}) };
  if (frame.type === "hello" && isRecord(frame.register)) {
    const { signingKey, encryptionKey, label } = frame.register;
    if (isText(signingKey) && isText(encryptionKey) && isText(label, 100)) return { type: "hello", register: { signingKey, encryptionKey, label } };
  }
  if (frame.type === "proof" && isText(frame.signature)) return { type: "proof", signature: frame.signature };
  if (frame.type === "code" && typeof frame.code === "string" && frame.code.length <= 200) return { type: "code", code: frame.code };
  if (frame.type === "ack" && isText(frame.id, 200)) return { type: "ack", id: frame.id };
  if (frame.type === "claim" && isText(frame.id, 200)) return { type: "claim", id: frame.id };
  return undefined;
}
