import { createPublicKey, randomBytes, verify, type KeyObject } from "node:crypto";
import type { ServerWebSocket } from "bun";
import { credentialClaims, fingerprintOf, isRenewalDue, issueCredential, readCredential, type CredentialClaims } from "./credential.ts";
import type { createRoutes } from "./routes.ts";
import { fromBase64Url, parseHubFrame, sendFrame, toBase64Url } from "./wire.ts";

const proofDeadlineMs = 60_000;
export const pendingSocketLimit = 100;

type Stage =
  | { name: "hello" }
  | { name: "challenged"; claims: CredentialClaims; signingKey: KeyObject; nonce: Uint8Array }
  | { name: "ready"; claims: CredentialClaims };

export type HubSocketData = { stage: Stage; openedAt: number };
type HubSocket = ServerWebSocket<HubSocketData>;
type HubOptions = { credentialKey: string; now: () => number; routes: ReturnType<typeof createRoutes> };

function p256PublicKey(spki: string) {
  try {
    const key = createPublicKey({ key: Buffer.from(fromBase64Url(spki)), format: "der", type: "spki" });
    return key.asymmetricKeyType === "ec" && key.asymmetricKeyDetails?.namedCurve === "prime256v1" ? key : undefined;
  } catch {
    return undefined;
  }
}

function signs(key: KeyObject, nonce: Uint8Array, signature: string) {
  try {
    return verify("sha256", nonce, { key, dsaEncoding: "ieee-p1363" }, fromBase64Url(signature));
  } catch {
    return false;
  }
}

export function createHubConnections({ credentialKey, now, routes }: HubOptions) {
  const open = new Set<HubSocket>();

  const end = (socket: HubSocket, type: "re-pair" | "superseded") => {
    sendFrame(socket, { type });
    socket.close(1000, type);
  };
  const refuse = (socket: HubSocket) => {
    open.delete(socket);
    socket.close(1008, "protocol");
  };
  const isLate = (socket: HubSocket) => socket.data.stage.name !== "ready" && now() - socket.data.openedAt >= proofDeadlineMs;
  const refuseLateHandshakes = () => {
    for (const socket of open) if (isLate(socket)) refuse(socket);
  };

  const renewIfDue = (socket: HubSocket) => {
    const { stage } = socket.data;
    if (stage.name !== "ready" || !isRenewalDue(stage.claims, now())) return;
    const { team, user, fingerprint, generation } = stage.claims;
    stage.claims = credentialClaims({ team, user, fingerprint, generation }, now());
    sendFrame(socket, { type: "renewed", credential: issueCredential(credentialKey, stage.claims) });
  };

  const hello = (socket: HubSocket, credential: string, signingSpki: string) => {
    const claims = readCredential(credentialKey, credential, now());
    const signingKey = p256PublicKey(signingSpki);
    if (!claims || !signingKey || fingerprintOf(signingSpki) !== claims.fingerprint) return end(socket, "re-pair");
    const nonce = new Uint8Array(randomBytes(32));
    socket.data.stage = { name: "challenged", claims, signingKey, nonce };
    sendFrame(socket, { type: "challenge", nonce: toBase64Url(nonce) });
  };

  const proof = (socket: HubSocket, stage: Extract<Stage, { name: "challenged" }>, signature: string) => {
    if (!signs(stage.signingKey, stage.nonce, signature)) return refuse(socket);
    if (stage.claims.expiresAt <= now()) return end(socket, "re-pair");
    const greet = () => {
      socket.data.stage = { name: "ready", claims: stage.claims };
      sendFrame(socket, { type: "ready" });
      renewIfDue(socket);
    };
    if (routes.attach(stage.claims, stage.claims.generation, socket, greet) === "superseded") end(socket, "superseded");
  };

  return {
    socketData: (): HubSocketData => ({ stage: { name: "hello" }, openedAt: now() }),
    hasRoomForAnother() {
      refuseLateHandshakes();
      return [...open].filter((socket) => socket.data.stage.name !== "ready").length < pendingSocketLimit;
    },
    handlers: {
      open(socket: HubSocket) {
        open.add(socket);
      },
      message(socket: HubSocket, message: string | Buffer) {
        if (isLate(socket)) return refuse(socket);
        const frame = parseHubFrame(String(message));
        const { stage } = socket.data;
        if (frame?.type === "hello" && "credential" in frame && stage.name === "hello") return hello(socket, frame.credential, frame.signingKey);
        if (frame?.type === "proof" && stage.name === "challenged") return proof(socket, stage, frame.signature);
        if (frame?.type === "ack" && stage.name === "ready") return routes.ack(stage.claims, socket, frame.id);
        refuse(socket);
      },
      drain(socket: HubSocket) {
        const { stage } = socket.data;
        if (stage.name === "ready") routes.drained(stage.claims, socket);
      },
      close(socket: HubSocket) {
        open.delete(socket);
        const { stage } = socket.data;
        if (stage.name === "ready") routes.disconnect(stage.claims, socket);
      },
    },
    sweep() {
      refuseLateHandshakes();
      for (const socket of open) renewIfDue(socket);
    },
  };
}
