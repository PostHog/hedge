import { createPublicKey, randomBytes, verify, type KeyObject } from "node:crypto";
import type { ServerWebSocket } from "bun";
import { credentialClaims, fingerprintOf, isRenewalDue, issueCredential, readCredential, type CredentialClaims } from "./credential.ts";
import { isAllowed, type Allowlist, type createPairing } from "./pairing.ts";
import { eventKey, type createRoutes, type Person } from "./routes.ts";
import type { MarkPlace, Store } from "./store.ts";
import { fromBase64Url, parseHubFrame, sendFrame, toBase64Url, type HubRegistration } from "./wire.ts";

const proofDeadlineMs = 60_000;
export const pendingSocketLimit = 100;

type Purpose = { claims: CredentialClaims } | { registration: HubRegistration };

type Stage =
  | { name: "hello" }
  | { name: "challenged"; purpose: Purpose; signingKey: KeyObject; nonce: Uint8Array }
  | { name: "resuming" }
  | { name: "ready"; claims: CredentialClaims }
  | { name: "registered"; state: string };

export type HubSocketData = { stage: Stage; openedAt: number; closed: boolean; writes: boolean; claiming: boolean };
type HubSocket = ServerWebSocket<HubSocketData>;
type HubOptions = {
  credentialKey: string;
  allow: Allowlist;
  now: () => number;
  routes: ReturnType<typeof createRoutes>;
  pairing: ReturnType<typeof createPairing>;
  store: Store;
  placeDeliveredTo: (person: Person, id: string) => MarkPlace | undefined;
};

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

export function createHubConnections({ credentialKey, allow, now, routes, pairing, store, placeDeliveredTo }: HubOptions) {
  const open = new Set<HubSocket>();
  const claimsInFlight = new Map<string, Promise<unknown>>();
  const unreleased = new Map<string, number>();

  const end = (socket: HubSocket, type: "re-pair" | "superseded") => {
    sendFrame(socket, { type });
    socket.close(1000, type);
  };
  const refuse = (socket: HubSocket) => {
    open.delete(socket);
    socket.close(1008, "protocol");
  };
  const failedStore = (socket: HubSocket) => socket.close(1011, "store");
  const isProving = (socket: HubSocket) => ["hello", "challenged", "resuming"].includes(socket.data.stage.name);
  const isLate = (socket: HubSocket) => isProving(socket) && now() - socket.data.openedAt >= proofDeadlineMs;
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

  const challenge = (socket: HubSocket, signingKey: KeyObject, purpose: Purpose) => {
    const nonce = new Uint8Array(randomBytes(32));
    socket.data.stage = { name: "challenged", purpose, signingKey, nonce };
    sendFrame(socket, { type: "challenge", nonce: toBase64Url(nonce) });
  };

  const hello = (socket: HubSocket, credential: string, signingSpki: string, writes: boolean) => {
    socket.data.writes = writes;
    const claims = readCredential(credentialKey, credential, now());
    const signingKey = p256PublicKey(signingSpki);
    if (!claims || !signingKey || fingerprintOf(signingSpki) !== claims.fingerprint) return end(socket, "re-pair");
    challenge(socket, signingKey, { claims });
  };

  const register = (socket: HubSocket, registration: HubRegistration) => {
    const signingKey = p256PublicKey(registration.signingKey);
    if (!signingKey || !p256PublicKey(registration.encryptionKey)) return refuse(socket);
    challenge(socket, signingKey, { registration });
  };

  const resume = async (socket: HubSocket, claims: CredentialClaims) => {
    if (claims.expiresAt <= now() || !isAllowed(allow, claims)) return end(socket, "re-pair");
    socket.data.stage = { name: "resuming" };
    const stored = store.resume(claims, claims.generation);
    stored.then(
      (raised) => raised && routes.raise(claims, claims.generation),
      () => undefined,
    );
    const resumed = await store.answered(stored).catch(() => "failed" as const);
    if (socket.data.closed) return;
    if (isLate(socket)) return refuse(socket);
    if (resumed === "failed") return failedStore(socket);
    if (!resumed) return end(socket, "superseded");
    const greet = () => {
      socket.data.stage = { name: "ready", claims };
      sendFrame(socket, { type: "ready", claims: true });
      renewIfDue(socket);
    };
    if (routes.attach(claims, claims.generation, socket, greet) === "superseded") end(socket, "superseded");
  };

  const release = (person: Person, generation: number, id: string) => {
    const key = eventKey(person, id);
    return store.release(person, generation, id).then(
      () => (unreleased.delete(key), true),
      () => (unreleased.set(key, generation), false),
    );
  };

  const claim = (socket: HubSocket, claims: CredentialClaims, id: string) => {
    if (socket.data.claiming || !routes.isActive(claims, socket)) return sendFrame(socket, { type: "claimed", id, granted: false });
    socket.data.claiming = true;
    const key = eventKey(claims, id);
    let replied = false;
    const reply = (result: "granted" | "refused" | "failed") => {
      replied = true;
      socket.data.claiming = false;
      if (socket.data.closed) return;
      if (result !== "failed") return sendFrame(socket, { type: "claimed", id, granted: result === "granted" });
      if (socket.data.writes) return sendFrame(socket, { type: "claimed", id, granted: false, retryable: true });
      failedStore(socket);
    };
    const outcome = (claimsInFlight.get(key) ?? Promise.resolve()).then(async () => {
      if (replied) return false;
      const earlier = unreleased.get(key);
      if (earlier !== undefined && !(await release(claims, earlier, id))) throw new Error("an earlier mark of this event is still stored");
      const claimed = await store.claim(claims, claims.generation, id, placeDeliveredTo(claims, id));
      const granted = claimed !== "refused" && !replied && !socket.data.closed && routes.isActive(claims, socket);
      if (claimed === "inserted" && !granted) await release(claims, claims.generation, id);
      return granted;
    });
    const settled = outcome.catch(() => undefined);
    claimsInFlight.set(key, settled);
    void settled.then(() => claimsInFlight.get(key) === settled && claimsInFlight.delete(key));
    store.answered(outcome).then(
      (granted) => reply(granted ? "granted" : "refused"),
      () => reply("failed"),
    );
  };

  const proof = (socket: HubSocket, stage: Extract<Stage, { name: "challenged" }>, signature: string) => {
    if (!signs(stage.signingKey, stage.nonce, signature)) return refuse(socket);
    if ("claims" in stage.purpose) return void resume(socket, stage.purpose.claims);
    const state = pairing.register(socket, stage.purpose.registration);
    if (state) socket.data.stage = { name: "registered", state };
  };

  return {
    socketData: (): HubSocketData => ({ stage: { name: "hello" }, openedAt: now(), closed: false, writes: false, claiming: false }),
    hasRoomForAnother() {
      refuseLateHandshakes();
      return [...open].filter(isProving).length < pendingSocketLimit;
    },
    handlers: {
      open(socket: HubSocket) {
        open.add(socket);
      },
      message(socket: HubSocket, message: string | Buffer) {
        if (isLate(socket)) return refuse(socket);
        const frame = parseHubFrame(String(message));
        const { stage } = socket.data;
        if (frame?.type === "hello" && stage.name === "hello") return "credential" in frame ? hello(socket, frame.credential, frame.signingKey, frame.writes === true) : register(socket, frame.register);
        if (frame?.type === "proof" && stage.name === "challenged") return proof(socket, stage, frame.signature);
        if (frame?.type === "code" && stage.name === "registered") return pairing.code(stage.state, frame.code);
        if (frame?.type === "ack" && stage.name === "ready") return void routes.ack(stage.claims, socket, frame.id);
        if (frame?.type === "claim" && stage.name === "ready") return claim(socket, stage.claims, frame.id);
        refuse(socket);
      },
      close(socket: HubSocket) {
        socket.data.closed = true;
        open.delete(socket);
        const { stage } = socket.data;
        if (stage.name === "ready") routes.disconnect(stage.claims, socket);
        if (stage.name === "registered") pairing.forget(stage.state);
      },
    },
    sweep() {
      refuseLateHandshakes();
      for (const socket of open) renewIfDue(socket);
    },
    ping() {
      for (const socket of open) socket.ping();
    },
  };
}
