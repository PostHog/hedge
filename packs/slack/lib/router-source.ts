import { fromBase64Url, toBase64Url, type HubToRouter } from "../../../slack-router/wire.ts";

export type RouterPairing = { router: string; team: string; credential: string; signingKey: string; signingPrivateKey: string };
export type RouterFollow = {
  pairing: RouterPairing;
  admit: (event: Record<string, unknown>) => Promise<unknown>;
  renew: (credential: string) => Promise<void>;
  log: (line: string) => void;
  now: () => number;
  every: (work: () => void, ms: number) => () => void;
  sleep: (ms: number) => Promise<void>;
  stop: AbortSignal;
  random?: () => number;
};
export type RouterEnd = "stopped" | "re-pair" | "superseded";

export const quietLimitMs = 120_000;
const firstRetryMs = 1_000;
const lastRetryMs = 5 * 60_000;
const terminal = { "re-pair": "the router no longer accepts this hub's pairing", superseded: "another pairing of your Slack account took over" } as const;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === "string" && value.length > 0;

function hubUrl(router: string) {
  const url = new URL("/hub", router);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url;
}

function readFrame(text: string): Record<string, unknown> | undefined {
  try {
    const frame: unknown = JSON.parse(text);
    return isRecord(frame) && isText(frame.type) ? frame : undefined;
  } catch {
    return undefined;
  }
}

type Session = { ready: boolean; end?: keyof typeof terminal };

function connect(deps: RouterFollow, signing: CryptoKey, credential: () => string, renewed: (credential: string) => void): Promise<Session> {
  const { pairing, log, now } = deps;
  const session: Session = { ready: false };
  const socket = new WebSocket(hubUrl(pairing.router));
  let heard = now();
  let failed = false;
  let queue = Promise.resolve();
  const send = (frame: HubToRouter) => socket.readyState === WebSocket.OPEN && socket.send(JSON.stringify(frame));
  const drop = (why: string) => {
    if (!failed) log(`shared Slack app: ${why}; connecting again`);
    failed = true;
    socket.close();
  };
  const inOrder = (work: () => Promise<void>) => {
    queue = queue.then(() => (failed ? undefined : work())).catch((error) => drop(`${(error as Error).message}`));
  };
  const onEvent = async (frame: Record<string, unknown>) => {
    if (!isText(frame.id) || !isRecord(frame.event)) return drop("the router sent an event Hedge cannot read");
    if (frame.team === pairing.team) await deps.admit(frame.event);
    send({ type: "ack", id: frame.id });
  };
  const onRenewed = async (frame: Record<string, unknown>) => {
    if (!isText(frame.credential)) return drop("the router sent a credential Hedge cannot read");
    await deps.renew(frame.credential);
    renewed(frame.credential);
  };
  const stopWatching = deps.every(() => now() - heard >= quietLimitMs && drop("the router stopped answering"), 30_000);
  const stopped = () => {
    failed = true;
    void queue.then(() => socket.close());
  };
  deps.stop.addEventListener("abort", stopped);
  socket.addEventListener("ping" as keyof WebSocketEventMap, () => void (heard = now()));
  socket.onopen = () => send({ type: "hello", credential: credential(), signingKey: pairing.signingKey });
  socket.onmessage = (message) => {
    heard = now();
    const frame = readFrame(String(message.data));
    if (!frame) return drop("the router sent a message Hedge cannot read");
    if (frame.type === "re-pair" || frame.type === "superseded") return void ((session.end = frame.type), (failed = true), socket.close());
    if (frame.type === "challenge" && !session.ready && isText(frame.nonce)) {
      const nonce = frame.nonce;
      return inOrder(async () => void send({ type: "proof", signature: toBase64Url(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, signing, fromBase64Url(nonce))) }));
    }
    if (frame.type === "ready" && !session.ready) return void ((session.ready = true), log(`shared Slack app: connected to the shared Slack app at ${new URL(pairing.router).origin}`));
    if (frame.type === "event" && session.ready) return inOrder(() => onEvent(frame));
    if (frame.type === "renewed" && session.ready) return inOrder(() => onRenewed(frame));
    drop("the router answered out of order");
  };
  return new Promise((resolve) => {
    socket.onclose = () => {
      stopWatching();
      deps.stop.removeEventListener("abort", stopped);
      failed = true;
      void queue.then(() => resolve(session));
    };
  });
}

function pause(deps: RouterFollow, ms: number) {
  return new Promise<void>((resolve) => {
    const done = () => resolve();
    deps.stop.addEventListener("abort", done, { once: true });
    void deps.sleep(ms).then(() => {
      deps.stop.removeEventListener("abort", done);
      resolve();
    });
  });
}

export async function followRouter(deps: RouterFollow): Promise<RouterEnd> {
  const signing = await crypto.subtle.importKey("pkcs8", fromBase64Url(deps.pairing.signingPrivateKey), { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  let credential = deps.pairing.credential;
  let failures = 0;
  while (!deps.stop.aborted) {
    const session = await connect(deps, signing, () => credential, (renewed) => void (credential = renewed));
    if (session.end) {
      deps.log(`shared Slack app: ${terminal[session.end]}, so this hub stops taking its marks. Run hedge slack-trigger pair on this hub to pair it again.`);
      return session.end;
    }
    failures = session.ready ? 1 : failures + 1;
    if (deps.stop.aborted) break;
    const ceiling = Math.min(lastRetryMs, firstRetryMs * 2 ** (failures - 1));
    await pause(deps, Math.round(ceiling / 2 + (ceiling / 2) * (deps.random ?? Math.random)()));
  }
  return "stopped";
}
