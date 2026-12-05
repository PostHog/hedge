import { createPublicKey, randomBytes, verify, type KeyObject } from "node:crypto";
import type { ServerWebSocket } from "bun";
import { credentialClaims, fingerprintOf, isRenewalDue, issueCredential, readCredential, type CredentialClaims } from "./credential.ts";
import type { createRoutes, HubLink } from "./routes.ts";
import { fromBase64Url, parseHubFrame, toBase64Url, type RouterToHub } from "./wire.ts";

const proofDeadlineMs = 60_000;

type Stage =
  | { name: "hello" }
  | { name: "challenged"; claims: CredentialClaims; signingKey: KeyObject; nonce: Uint8Array }
  | { name: "ready"; claims: CredentialClaims };

export type HubSocketData = { stage: Stage; openedAt: number; link?: HubLink };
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
  const unproven = new Set<HubSocket>();
  const proven = new Set<HubSocket>();

  const linkOf = (socket: HubSocket) => socket.data.link as HubLink;
  const end = (socket: HubSocket, frame: RouterToHub & { type: "re-pair" | "superseded" }) => {
    linkOf(socket).send(frame);
    socket.close(1000, frame.type);
  };
  const refuse = (socket: HubSocket) => socket.close(1008, "protocol");

  const renewIfDue = (socket: HubSocket) => {
    const { stage } = socket.data;
    if (stage.name !== "ready" || !isRenewalDue(stage.claims, now())) return;
    const { team, user, fingerprint, generation } = stage.claims;
    stage.claims = credentialClaims({ team, user, fingerprint, generation }, now());
    linkOf(socket).send({ type: "renewed", credential: issueCredential(credentialKey, stage.claims) });
  };

  const hello = (socket: HubSocket, credential: string, signingSpki: string) => {
    const claims = readCredential(credentialKey, credential, now());
    const signingKey = p256PublicKey(signingSpki);
    if (!claims || !signingKey || fingerprintOf(signingSpki) !== claims.fingerprint) return end(socket, { type: "re-pair" });
    const nonce = new Uint8Array(randomBytes(32));
    socket.data.stage = { name: "challenged", claims, signingKey, nonce };
    linkOf(socket).send({ type: "challenge", nonce: toBase64Url(nonce) });
  };

  const proof = (socket: HubSocket, stage: Extract<Stage, { name: "challenged" }>, signature: string) => {
    if (!signs(stage.signingKey, stage.nonce, signature)) return refuse(socket);
    unproven.delete(socket);
    const link = linkOf(socket);
    if (routes.activate(stage.claims, stage.claims.generation, link) === "superseded") return end(socket, { type: "superseded" });
    socket.data.stage = { name: "ready", claims: stage.claims };
    proven.add(socket);
    link.send({ type: "ready" });
    renewIfDue(socket);
    routes.replay(stage.claims, link);
  };

  return {
    socketData: (): HubSocketData => ({ stage: { name: "hello" }, openedAt: now() }),
    handlers: {
      open(socket: HubSocket) {
        socket.data.link = { send: (frame) => void socket.send(JSON.stringify(frame)), close: (code, reason) => socket.close(code, reason) };
        unproven.add(socket);
      },
      message(socket: HubSocket, message: string | Buffer) {
        const frame = parseHubFrame(String(message));
        const { stage } = socket.data;
        if (frame?.type === "hello" && "credential" in frame && stage.name === "hello") return hello(socket, frame.credential, frame.signingKey);
        if (frame?.type === "proof" && stage.name === "challenged") return proof(socket, stage, frame.signature);
        if (frame?.type === "ack" && stage.name === "ready") return routes.ack(stage.claims, linkOf(socket), frame.id);
        refuse(socket);
      },
      close(socket: HubSocket) {
        unproven.delete(socket);
        proven.delete(socket);
        const { stage } = socket.data;
        if (stage.name === "ready") routes.disconnect(stage.claims, linkOf(socket));
      },
    },
    sweep() {
      for (const socket of proven) renewIfDue(socket);
      for (const socket of unproven) if (now() - socket.data.openedAt >= proofDeadlineMs) refuse(socket);
    },
  };
}
