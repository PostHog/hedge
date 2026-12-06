import { fromBase64Url, toBase64Url, type HubToRouter } from "../../../slack-router/wire.ts";

export type RouterPairing = { router: string; team: string; credential: string; signingKey: string; signingPrivateKey: string };
export type RouterFollow = {
  pairing: RouterPairing;
  admit: (event: Record<string, unknown>, ended: AbortSignal, claim: () => Promise<boolean>) => Promise<unknown>;
  claims: boolean;
  renew: (credential: string) => Promise<boolean>;
  log: (line: string) => void;
  now: () => number;
  every: (work: () => void, ms: number) => () => void;
  sleep: (ms: number) => Promise<void>;
  stop: AbortSignal;
};
export type RouterEnd = "stopped" | "re-pair" | "superseded" | "no-claims";

const quietLimitMs = 120_000;
const queueLimit = 1_000;
const queueBytesLimit = 16 * 1024 * 1024;
const healthyAfterMs = 30_000;
const firstRetryMs = 1_000;
const lastRetryMs = 5 * 60_000;
const terminal = {
  "re-pair": "the router no longer accepts this hub's pairing, so this hub stops taking its marks. Run hedge slack-trigger pair on this hub to pair it again.",
  superseded: "another pairing of your Slack account took over, so this hub stops taking its marks. Run hedge slack-trigger pair on this hub to pair it again.",
  "no-claims": "the router is too old to hand each mark to one hub, so this hub starts nothing from it. Set slack.sharedSource=shadow until the router is updated.",
} as const;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === "string" && value.length > 0;

function readFrame(text: string): Record<string, unknown> | undefined {
  try {
    const frame: unknown = JSON.parse(text);
    return isRecord(frame) && isText(frame.type) ? frame : undefined;
  } catch {
    return undefined;
  }
}

type Session = { ready: boolean; healthy: boolean; end?: keyof typeof terminal };

function connect(deps: RouterFollow, signing: CryptoKey, credential: () => string, renewed: (credential: string) => void): Promise<Session> {
  const { pairing, log, now } = deps;
  const session: Session = { ready: false, healthy: false };
  const socket = new WebSocket(new URL("/hub", pairing.router));
  const ended = new AbortController();
  let challenged = false;
  let proved = false;
  let heard = now();
  let readyAt: number | undefined;
  let busySince: number | undefined;
  let waiting = 0;
  let waitingBytes = 0;
  let queue = Promise.resolve();
  const claims = new Map<string, (granted: boolean) => void>();
  ended.signal.addEventListener("abort", () => {
    for (const answer of claims.values()) answer(false);
    claims.clear();
  });
  const claim = (id: string) => () =>
    new Promise<boolean>((resolve) => {
      if (ended.signal.aborted || claims.has(id)) return resolve(false);
      claims.set(id, resolve);
      send({ type: "claim", id });
    });
  const send = (frame: HubToRouter) => socket.readyState === WebSocket.OPEN && socket.send(JSON.stringify(frame));
  const end = () => {
    ended.abort();
    socket.close();
  };
  const drop = (why: string) => {
    if (!ended.signal.aborted) log(`shared Slack app: ${why}; connecting again`);
    end();
  };
  let settle = () => {};
  const inOrder = (work: () => Promise<void>, bytes: number) => {
    if (waiting >= queueLimit) return drop(`more than ${queueLimit} marks wait for their check`);
    if (waitingBytes + bytes > queueBytesLimit) return drop("the marks that wait for their check hold more than 16 MiB");
    waiting += 1;
    waitingBytes += bytes;
    queue = queue
      .then(async () => {
        if (ended.signal.aborted) return;
        busySince = now();
        await work();
      })
      .catch((error) => drop(`${(error as Error).message}`))
      .finally(() => {
        waiting -= 1;
        waitingBytes -= bytes;
        busySince = undefined;
        settle();
      });
  };
  const onEvent = async (frame: Record<string, unknown>) => {
    if (!isText(frame.id) || !isText(frame.team) || !isRecord(frame.event)) return drop("the router sent an event Hedge cannot read");
    if (frame.team === pairing.team) await deps.admit(frame.event, ended.signal, claim(frame.id));
    send({ type: "ack", id: frame.id });
  };
  const onRenewed = async (frame: Record<string, unknown>) => {
    if (isText(frame.credential) && (await deps.renew(frame.credential))) return renewed(frame.credential);
    log("shared Slack app: the router sent a renewed credential that is not for this hub, so the hub keeps the one it has");
  };
  const stalled = () => busySince !== undefined && now() - busySince >= quietLimitMs;
  const watch = () => {
    if (stalled()) drop("a mark's check took more than 2 minutes");
    else if (now() - heard >= quietLimitMs) drop("the router stopped answering");
    settle();
  };
  const stopWatching = deps.every(watch, 30_000);
  const stopped = () => {
    ended.abort();
    socket.close();
  };
  deps.stop.addEventListener("abort", stopped);
  socket.addEventListener("ping" as keyof WebSocketEventMap, () => void (heard = now()));
  socket.onopen = () => send({ type: "hello", credential: credential(), signingKey: pairing.signingKey });
  socket.onmessage = (message) => {
    heard = now();
    const text = String(message.data);
    const bytes = Buffer.byteLength(text);
    const frame = readFrame(text);
    if (!frame) return drop("the router sent a message Hedge cannot read");
    if (frame.type === "re-pair" || frame.type === "superseded") return void ((session.end = frame.type), end());
    if (frame.type === "challenge" && !challenged && isText(frame.nonce)) {
      const nonce = frame.nonce;
      challenged = true;
      return inOrder(async () => {
        send({ type: "proof", signature: toBase64Url(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, signing, fromBase64Url(nonce))) });
        proved = true;
      }, bytes);
    }
    if (frame.type === "ready" && proved && !session.ready && deps.claims && frame.claims !== true) return void ((session.end = "no-claims"), end());
    if (frame.type === "ready" && proved && !session.ready) return void ((session.ready = true), (readyAt = now()), log(`shared Slack app: connected to the shared Slack app at ${new URL(pairing.router).origin}`));
    if (frame.type === "claimed" && session.ready && isText(frame.id) && claims.has(frame.id) && typeof frame.granted === "boolean") {
      claims.get(frame.id)!(frame.granted);
      return void claims.delete(frame.id);
    }
    if (frame.type === "event" && session.ready) return inOrder(() => onEvent(frame), bytes);
    if (frame.type === "renewed" && session.ready) return inOrder(() => onRenewed(frame), bytes);
    drop("the router answered out of order");
  };
  return new Promise((resolve) => {
    let closed = false;
    settle = () => {
      if (!closed || (waiting > 0 && !stalled() && !deps.stop.aborted)) return;
      stopWatching();
      resolve(session);
    };
    socket.onclose = () => {
      session.healthy = readyAt !== undefined && now() - readyAt >= healthyAfterMs;
      deps.stop.removeEventListener("abort", stopped);
      if (!ended.signal.aborted && session.ready) log("shared Slack app: the router closed the connection; connecting again");
      ended.abort();
      closed = true;
      settle();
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
  let unreachable = false;
  while (!deps.stop.aborted) {
    const session = await connect(deps, signing, () => credential, (renewed) => void (credential = renewed));
    if (session.end) {
      deps.log(`shared Slack app: ${terminal[session.end]}`);
      return session.end;
    }
    if (deps.stop.aborted) break;
    failures = session.healthy ? 1 : failures + 1;
    if (!session.ready && !unreachable) deps.log(`shared Slack app: could not connect to the router at ${new URL(deps.pairing.router).origin}; trying again`);
    unreachable = !session.ready;
    const ceiling = Math.min(lastRetryMs, firstRetryMs * 2 ** (failures - 1));
    await pause(deps, Math.round(ceiling / 2 + (ceiling / 2) * Math.random()));
  }
  return "stopped";
}
