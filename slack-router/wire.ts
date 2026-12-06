export type SignInFailure = "declined" | "slackBusy" | "slackSlow" | "slackUnconfirmed" | "notAllowed" | "otherScopes" | "unsealable";

export type SealedToken = { epk: string; iv: string; ciphertext: string };

export type HubRegistration = { signingKey: string; encryptionKey: string; label: string };

export type HubToRouter =
  | { type: "hello"; credential: string; signingKey: string }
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
  | { type: "claimed"; id: string; granted: boolean }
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
  if (frame.type === "hello" && isText(frame.credential) && isText(frame.signingKey)) return { type: "hello", credential: frame.credential, signingKey: frame.signingKey };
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
