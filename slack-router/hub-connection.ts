import { createPublicKey, randomBytes, randomUUID, verify, type KeyObject } from "node:crypto";
import type { ServerWebSocket } from "bun";
import { credentialClaims, fingerprintOf, isRenewalDue, issueCredential, readCredential, type CredentialClaims } from "./credential.ts";
import { shortcutEventPrefix } from "./events.ts";
import type { createPairing } from "./pairing.ts";
import { eventKey, type createRoutes, type Person } from "./routes.ts";
import { isAllowMark, storeDeadlineMs, type After, type Choice, type MarkPlace, type Store } from "./store.ts";
import { fromBase64Url, parseHubFrame, sendFrame, toBase64Url, type HubRegistration, type HubToRouter, type ThreadOption, type WriteFrame } from "./wire.ts";
import { isOwnRefusal, type createWrites } from "./writes.ts";

const proofDeadlineMs = 10_000;
export const pendingSocketLimit = 100;
const pendingSocketsPerSource = 5;
const refusedWritesPerMinute = 40;
const minuteMs = 60_000;
export const threadQueryMs = 2_200;
export const threadQueryAbandonMs = 30_000;
export const threadQueryLimits = { perSocket: 2, app: 20 };

type Purpose = { claims: CredentialClaims } | { registration: HubRegistration };

type Stage =
  | { name: "hello" }
  | { name: "challenged"; purpose: Purpose; signingKey: KeyObject; nonce: Uint8Array }
  | { name: "resuming" }
  | { name: "ready"; claims: CredentialClaims }
  | { name: "registered"; state: string };

export type HubSocketData = { stage: Stage; source: string; openedAt: number; closed: boolean; writes: boolean; shortcuts: boolean; forwardStarts: boolean; allowTargets: boolean; channelThreads: boolean; threadMute: boolean; replyEdit: boolean; broadcast: boolean; statusRetire: boolean; claiming: boolean; querying: boolean; refusedAt: number[]; told?: Choice };
export type ShortcutHub = { state: "offline" | "older" } | { state: "ready"; generation: number; forwardStarts?: boolean; channelThreads?: boolean };
export type BufferedHub = "offline" | "older" | "replaced" | "ready";
type HubSocket = ServerWebSocket<HubSocketData>;
type ThreadQuery = { socket: HubSocket; generation: number; resolve?: (options: ThreadOption[]) => void; stop: () => void };
type HubOptions = {
  credentialKey: string;
  team: string;
  now: () => number;
  monotonic: () => number;
  after: After;
  routes: ReturnType<typeof createRoutes>;
  pairing: ReturnType<typeof createPairing>;
  store: Store;
  placeDeliveredTo: (person: Person, id: string, generation?: number) => MarkPlace | undefined;
  writes: ReturnType<typeof createWrites>;
  allowVisibleReplies: boolean;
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

export function createHubConnections({ credentialKey, team: allowedTeam, now, monotonic, after, routes, pairing, store, placeDeliveredTo, writes, allowVisibleReplies }: HubOptions) {
  const open = new Set<HubSocket>();
  const latest = new Map<string, Choice>();
  const shortcutsAt = new Map<string, { generation: number; shortcuts: boolean; forwardStarts: boolean; allowTargets: boolean; channelThreads: boolean }>();
  const threadQueries = new Map<string, ThreadQuery>();
  const finishThreads = (requestId: string, options: ThreadOption[]) => {
    const query = threadQueries.get(requestId);
    if (!query) return;
    threadQueries.delete(requestId);
    query.stop();
    query.resolve?.(options);
  };
  const expireThreads = (requestId: string) => {
    const query = threadQueries.get(requestId);
    if (!query?.resolve) return;
    const { resolve } = query;
    query.resolve = undefined;
    query.stop = after(threadQueryAbandonMs, () => threadQueries.delete(requestId));
    resolve([]);
  };
  const queriesOf = (socket: HubSocket) => [...threadQueries].filter(([, query]) => query.socket === socket).map(([requestId]) => requestId);
  const waitingQueries = () => [...threadQueries.values()].filter((query) => query.resolve !== undefined).length;
  const activeHubOf = (person: Person) =>
    [...open].find((socket) => socket.data.stage.name === "ready" && socket.data.stage.claims.team === person.team && socket.data.stage.claims.user === person.user && routes.isActive(person, socket));
  const newest = (person: Person, stored: Choice) => {
    const clicked = latest.get(eventKey(person, ""));
    return clicked && clicked.actionTs > stored.actionTs ? clicked : stored;
  };
  const tell = (socket: HubSocket, choice: Choice) => {
    const { told } = socket.data;
    if (told && choice.actionTs <= told.actionTs) return;
    const visibleReplies = allowVisibleReplies && choice.visibleReplies;
    socket.data.told = { visibleReplies, actionTs: choice.actionTs };
    if (told?.visibleReplies !== visibleReplies) sendFrame(socket, { type: "permissions", permissions: { visibleReplies } });
  };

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

  const hello = (socket: HubSocket, { credential, signingKey: signingSpki, writes, shortcuts, forwardStarts, threadMute, replyEdit, broadcast, statusRetire, allowTargets, channelThreads }: Extract<HubToRouter, { credential: string }>) => {
    socket.data.writes = writes === true;
    socket.data.shortcuts = writes === true && shortcuts === true;
    socket.data.forwardStarts = socket.data.shortcuts && forwardStarts === true;
    socket.data.threadMute = writes === true && threadMute === true;
    socket.data.replyEdit = writes === true && replyEdit === true;
    socket.data.broadcast = writes === true && broadcast === true;
    socket.data.statusRetire = writes === true && statusRetire === true;
    socket.data.allowTargets = allowTargets === true && socket.data.writes && socket.data.replyEdit && socket.data.shortcuts;
    socket.data.channelThreads = channelThreads === true && socket.data.allowTargets;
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
    if (claims.expiresAt <= now() || claims.team !== allowedTeam) return end(socket, "re-pair");
    socket.data.stage = { name: "resuming" };
    const lift = routes.fence(claims, claims.generation);
    const doubt = () => {
      after(storeDeadlineMs, routes.doubt(claims, claims.generation));
      lift();
    };
    let settled = false;
    const stored = store.resume(claims, claims.generation);
    stored.then(
      (raised) => {
        settled = true;
        if (raised) routes.raise(claims, claims.generation);
        lift();
      },
      () => {
        settled = true;
        doubt();
      },
    );
    const resumed = await store.answered(stored).catch(() => "failed" as const);
    if (resumed === "failed" && !settled) doubt();
    if (socket.data.closed) return;
    if (isLate(socket)) return refuse(socket);
    if (resumed === "failed") return failedStore(socket);
    if (!resumed) return end(socket, "superseded");
    const greet = () => {
      socket.data.stage = { name: "ready", claims };
      sendFrame(socket, { type: "ready", claims: true, writes: true, ...(socket.data.writes ? { agentReactions: true, status: true } : {}), ...(socket.data.threadMute ? { threadMute: true } : {}), ...(socket.data.shortcuts ? { shortcuts: true } : {}), ...(socket.data.replyEdit ? { replyEdit: true } : {}), ...(socket.data.broadcast ? { broadcast: true } : {}), ...(socket.data.statusRetire ? { statusRetire: true } : {}), ...(socket.data.allowTargets ? { allowTargets: true as const } : {}), ...(socket.data.channelThreads ? { channelThreads: true as const } : {}) });
      shortcutsAt.set(eventKey(claims, ""), { generation: claims.generation, shortcuts: socket.data.shortcuts, forwardStarts: socket.data.forwardStarts, allowTargets: socket.data.allowTargets, channelThreads: socket.data.channelThreads });
      if (socket.data.writes) tell(socket, newest(claims, resumed));
      renewIfDue(socket);
    };
    const attached = routes.attach(claims, claims.generation, socket, greet, { shortcuts: socket.data.shortcuts, forwardStarts: socket.data.forwardStarts, allowTargets: socket.data.allowTargets, channelThreads: socket.data.channelThreads });
    if (attached === "superseded") end(socket, "superseded");
    if (attached === "doubted") failedStore(socket);
  };

  const claim = (socket: HubSocket, claims: CredentialClaims, id: string) => {
    const place = placeDeliveredTo(claims, id, claims.generation);
    if (socket.data.claiming || !routes.isActive(claims, socket) || (id.startsWith(shortcutEventPrefix) && !socket.data.shortcuts) || (isAllowMark(id) && (!socket.data.allowTargets || (place?.allow?.includeThreads === true && !socket.data.channelThreads)))) return sendFrame(socket, { type: "claimed", id, granted: false });
    const reply = (result: "granted" | "refused" | "failed") => {
      socket.data.claiming = false;
      if (socket.data.closed) return;
      if (result !== "failed") return sendFrame(socket, { type: "claimed", id, granted: result === "granted" });
      if (socket.data.writes) return sendFrame(socket, { type: "claimed", id, granted: false, retryable: true });
      failedStore(socket);
    };
    if (socket.data.querying || routes.isFenced(claims)) return reply("failed");
    socket.data.claiming = true;
    socket.data.querying = true;
    const outcome = store.claim(claims, claims.generation, id, place, socket.data.channelThreads).then((claimed) =>
      routes.isFenced(claims) ? ("failed" as const) : claimed !== "refused" && routes.isActive(claims, socket) ? ("granted" as const) : ("refused" as const),
    );
    void outcome.catch(() => undefined).finally(() => (socket.data.querying = false));
    store.answered(outcome).then(reply, () => reply("failed"));
  };

  const listed = (socket: HubSocket, claims: CredentialClaims, requestId: string, options: ThreadOption[]) => {
    const query = threadQueries.get(requestId);
    if (query?.socket !== socket) return;
    const current = routes.isActive(claims, socket) && !routes.isFenced(claims) && claims.generation === query.generation;
    finishThreads(requestId, current ? options : []);
  };

  const countRefusal = (socket: HubSocket) => {
    const at = monotonic();
    socket.data.refusedAt = [...socket.data.refusedAt.filter((earlier) => at - earlier < minuteMs), at];
    if (socket.data.refusedAt.length >= refusedWritesPerMinute) socket.close(1008, "too many refused writes");
  };

  const write = (socket: HubSocket, claims: CredentialClaims, frame: WriteFrame) => {
    if (frame.id.startsWith(shortcutEventPrefix) && !socket.data.shortcuts) return void sendFrame(socket, { type: "written", requestId: frame.requestId, ok: false, code: "denied" });
    writes.write(
      socket,
      claims,
      frame,
      (written) => {
        if (socket.data.closed) return;
        sendFrame(socket, { type: "written", requestId: frame.requestId, ...written });
        if (isOwnRefusal(written)) countRefusal(socket);
      },
      { threadMute: socket.data.threadMute, replyEdit: socket.data.replyEdit, broadcast: socket.data.broadcast, statusRetire: socket.data.statusRetire, allowTargets: socket.data.allowTargets, channelThreads: socket.data.channelThreads },
    );
  };

  const proof = (socket: HubSocket, stage: Extract<Stage, { name: "challenged" }>, signature: string) => {
    if (!signs(stage.signingKey, stage.nonce, signature)) return refuse(socket);
    if ("claims" in stage.purpose) return void resume(socket, stage.purpose.claims);
    const state = pairing.register(socket, stage.purpose.registration, socket.data.source);
    if (state) socket.data.stage = { name: "registered", state };
  };

  return {
    permit(person: Person, choice: Choice) {
      latest.set(eventKey(person, ""), newest(person, choice));
      for (const socket of open) {
        const { stage } = socket.data;
        if (stage.name === "ready" && socket.data.writes && stage.claims.team === person.team && stage.claims.user === person.user && routes.isActive(person, socket) && !routes.isFenced(person)) tell(socket, choice);
      }
    },
    shortcutHubOf(person: Person): ShortcutHub {
      const socket = activeHubOf(person);
      if (!socket || socket.data.stage.name !== "ready" || routes.isFenced(person)) return { state: "offline" };
      return socket.data.shortcuts ? { state: "ready", generation: socket.data.stage.claims.generation, forwardStarts: socket.data.forwardStarts } : { state: "older" };
    },
    bufferedHubOf(person: Person, generation: number, requireForwardStarts = false): BufferedHub {
      const current = routes.generationOf(person);
      if (current !== undefined && current !== generation) return "replaced";
      if (!routes.takesEventsFor(person)) return "offline";
      const last = shortcutsAt.get(eventKey(person, ""));
      return last?.generation === generation && last.shortcuts && (!requireForwardStarts || last.forwardStarts) ? "ready" : "older";
    },
    allowHubOf(person: Person): ShortcutHub {
      const socket = activeHubOf(person);
      if (!socket || socket.data.stage.name !== "ready" || routes.isFenced(person)) return { state: "offline" };
      return socket.data.allowTargets ? { state: "ready", generation: socket.data.stage.claims.generation, channelThreads: socket.data.channelThreads } : { state: "older" };
    },
    bufferedAllowHubOf(person: Person, generation: number, requireChannelThreads = false): BufferedHub {
      const current = routes.generationOf(person);
      if (current !== undefined && current !== generation) return "replaced";
      if (!routes.takesEventsFor(person)) return "offline";
      const last = shortcutsAt.get(eventKey(person, ""));
      return last?.generation === generation && last.allowTargets && (!requireChannelThreads || last.channelThreads) ? "ready" : "older";
    },
    listThreads(person: Person, query: string, generation: number, replyableOnly?: true): Promise<ThreadOption[]> {
      const socket = activeHubOf(person);
      if (!socket?.data.shortcuts || (replyableOnly && !socket.data.allowTargets) || socket.data.stage.name !== "ready" || socket.data.stage.claims.generation !== generation || routes.isFenced(person)) return Promise.resolve([]);
      if (queriesOf(socket).length >= threadQueryLimits.perSocket || waitingQueries() >= threadQueryLimits.app) return Promise.resolve([]);
      const requestId = randomUUID();
      return new Promise((resolve) => {
        threadQueries.set(requestId, { socket, generation, resolve, stop: after(threadQueryMs, () => expireThreads(requestId)) });
        sendFrame(socket, { type: "list-threads", requestId, query, ...(replyableOnly ? { replyableOnly: true as const } : {}) });
      });
    },
    socketData: (source: string): HubSocketData => ({ stage: { name: "hello" }, source, openedAt: now(), closed: false, writes: false, shortcuts: false, forwardStarts: false, allowTargets: false, channelThreads: false, threadMute: false, replyEdit: false, broadcast: false, statusRetire: false, claiming: false, querying: false, refusedAt: [] }),
    hasRoomForAnother(source: string) {
      refuseLateHandshakes();
      const proving = [...open].filter(isProving);
      return proving.length < pendingSocketLimit && proving.filter((socket) => socket.data.source === source).length < pendingSocketsPerSource;
    },
    handlers: {
      open(socket: HubSocket) {
        open.add(socket);
      },
      message(socket: HubSocket, message: string | Buffer) {
        if (isLate(socket)) return refuse(socket);
        const frame = parseHubFrame(String(message));
        const { stage } = socket.data;
        if (frame?.type === "hello" && stage.name === "hello") return "credential" in frame ? hello(socket, frame) : register(socket, frame.register);
        if (frame?.type === "proof" && stage.name === "challenged") return proof(socket, stage, frame.signature);
        if (frame?.type === "code" && stage.name === "registered") return void pairing.code(stage.state, frame.code);
        if (frame?.type === "ack" && stage.name === "ready") return void routes.ack(stage.claims, socket, frame.id);
        if (frame?.type === "claim" && stage.name === "ready") return claim(socket, stage.claims, frame.id);
        if (frame?.type === "write" && stage.name === "ready" && socket.data.writes) return write(socket, stage.claims, frame);
        if (frame?.type === "threads-list" && stage.name === "ready" && socket.data.shortcuts) return listed(socket, stage.claims, frame.requestId, frame.options);
        refuse(socket);
      },
      close(socket: HubSocket) {
        socket.data.closed = true;
        open.delete(socket);
        for (const requestId of queriesOf(socket)) finishThreads(requestId, []);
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
