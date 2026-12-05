import { createDecipheriv, createPublicKey, diffieHellman, hkdfSync, KeyObject } from "node:crypto";
import { credentialClaims, fingerprintOf, issueCredential } from "./credential.ts";
import { fakeSlack, grantedScopes, startFakeSlackApi } from "./fake-slack.ts";
import { startRouter } from "./router.ts";
import type { LimitPerMinute } from "./source-limit.ts";
import { fromBase64Url, toBase64Url, type HubToRouter, type RouterToHub, type SealedToken } from "./wire.ts";

export type HubKeys = { signing: CryptoKeyPair; signingKey: string; encryption: CryptoKeyPair; encryptionKey: string };

export async function createHubKeys(): Promise<HubKeys> {
  const signing = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
  const encryption = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const spki = async (key: CryptoKey) => toBase64Url(await crypto.subtle.exportKey("spki", key));
  return { signing, signingKey: await spki(signing.publicKey), encryption, encryptionKey: await spki(encryption.publicKey) };
}

export function openSealedToken(keys: HubKeys, sealed: SealedToken) {
  const shared = diffieHellman({ privateKey: KeyObject.from(keys.encryption.privateKey), publicKey: createPublicKey({ key: Buffer.from(fromBase64Url(sealed.epk)), format: "der", type: "spki" }) });
  const key = Buffer.from(hkdfSync("sha256", shared, Buffer.alloc(0), Buffer.from("hedge-slack-token-v1"), 32));
  const sealedBytes = fromBase64Url(sealed.ciphertext);
  const decipher = createDecipheriv("aes-256-gcm", key, fromBase64Url(sealed.iv));
  decipher.setAuthTag(sealedBytes.subarray(sealedBytes.length - 16));
  return Buffer.concat([decipher.update(sealedBytes.subarray(0, sealedBytes.length - 16)), decipher.final()]).toString("utf8");
}

export async function signNonce(keys: HubKeys, nonce: string) {
  const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, keys.signing.privateKey, fromBase64Url(nonce));
  return toBase64Url(signature);
}

export type HubClose = { code: number; reason: string };

export class TestHub {
  private readonly frames: RouterToHub[] = [];
  private readonly waiting: ((frame: RouterToHub | undefined) => void)[] = [];
  private closeResult: HubClose | undefined;
  private pingWaiters: (() => void)[] = [];
  pings = 0;
  readonly closed: Promise<HubClose>;

  private constructor(private readonly socket: WebSocket, readonly keys: HubKeys) {
    socket.onmessage = (message) => this.receive(JSON.parse(String(message.data)) as RouterToHub);
    socket.addEventListener("ping" as keyof WebSocketEventMap, () => {
      this.pings += 1;
      for (const wake of this.pingWaiters.splice(0)) wake();
    });
    this.closed = new Promise((resolve) => {
      socket.onclose = (event) => {
        this.closeResult = { code: event.code, reason: event.reason };
        for (const wake of this.waiting.splice(0)) wake(undefined);
        resolve(this.closeResult);
      };
    });
  }

  static async connect(routerUrl: URL, keys?: HubKeys) {
    const url = new URL("/hub", routerUrl);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    const socket = new WebSocket(url);
    await new Promise<void>((resolve, reject) => {
      socket.onopen = () => resolve();
      socket.onerror = () => reject(new Error("the router refused the hub socket"));
    });
    return new TestHub(socket, keys ?? (await createHubKeys()));
  }

  nextPing() {
    return new Promise<void>((wake) => this.pingWaiters.push(wake));
  }

  send(frame: HubToRouter | Record<string, unknown>) {
    this.socket.send(JSON.stringify(frame));
  }

  async next(): Promise<RouterToHub> {
    const frame = this.frames.shift() ?? (this.closeResult ? undefined : await new Promise<RouterToHub | undefined>((wake) => this.waiting.push(wake)));
    if (!frame) throw new Error(`the router closed the hub socket (${this.closeResult?.code} ${this.closeResult?.reason})`);
    return frame;
  }

  async nextOf<T extends RouterToHub["type"]>(type: T): Promise<Extract<RouterToHub, { type: T }>> {
    const frame = await this.next();
    if (frame.type !== type) throw new Error(`expected ${type}, got ${JSON.stringify(frame)}`);
    return frame as Extract<RouterToHub, { type: T }>;
  }

  async prove() {
    const challenge = await this.nextOf("challenge");
    this.send({ type: "proof", signature: await signNonce(this.keys, challenge.nonce) });
  }

  async reconnect(credential: string) {
    this.send({ type: "hello", credential, signingKey: this.keys.signingKey });
    await this.prove();
    return this.next();
  }

  async register(label: string) {
    this.send({ type: "hello", register: { signingKey: this.keys.signingKey, encryptionKey: this.keys.encryptionKey, label } });
    await this.prove();
    return this.next();
  }

  typeCode(code: string) {
    this.send({ type: "code", code });
  }

  ack(id: string) {
    this.send({ type: "ack", id });
  }

  close() {
    this.socket.close();
    return this.closed;
  }

  private receive(frame: RouterToHub) {
    const wake = this.waiting.shift();
    if (wake) wake(frame);
    else this.frames.push(frame);
  }
}

export function testClock(start: number) {
  type Timer = { intervalMs: number; due: number; run: () => void };
  const timers: Timer[] = [];
  let elapsed = start;
  let wallOffset = 0;
  const clock = {
    get time() {
      return elapsed + wallOffset;
    },
    set time(value: number) {
      wallOffset = value - elapsed;
    },
    now: () => elapsed + wallOffset,
    monotonic: () => elapsed,
    every(intervalMs: number, run: () => void) {
      const timer = { intervalMs, due: elapsed + intervalMs, run };
      timers.push(timer);
      return () => void timers.splice(timers.indexOf(timer) >>> 0, 1);
    },
    advance(ms: number) {
      const target = elapsed + ms;
      for (;;) {
        const next = timers.filter((timer) => timer.due <= target).sort((a, b) => a.due - b.due)[0];
        if (!next) break;
        elapsed = next.due;
        next.due += next.intervalMs;
        next.run();
      }
      elapsed = target;
    },
  };
  return clock;
}

type TestRouterSettings = { start?: number; signingSecret?: string; log?: (line: string) => unknown; userScopes?: string[]; clientAddressHeader?: string; limitPerMinute?: LimitPerMinute };

export function startTestRouter({ start = Date.parse("2026-12-05T10:00:00Z"), signingSecret = ["test", "signing", "secret"].join("-"), log, userScopes = grantedScopes, clientAddressHeader, limitPerMinute = { hub: 10_000, callback: 10_000, sources: 10_000 } }: TestRouterSettings = {}) {
  const clock = testClock(start);
  const logs: string[] = [];
  const credentialKey = ["test", "credential", "key", "of", "enough", "length"].join("-");
  const app = { clientId: "1234.5678", clientSecret: ["test", "client", "secret"].join("-"), redirectUri: "https://router.example/slack/oauth/callback" };
  const slackApi = startFakeSlackApi(app);
  const allow = { team: "T0000000001", users: ["U0000000001", "U0000000002"] };
  const slackApp = { ...app, userScopes, apiBase: slackApi.apiBase.href };
  const router = startRouter({ signingSecret, credentialKey, slackApp, allow, now: clock.now, monotonic: clock.monotonic, every: clock.every, log: log ?? ((line) => void logs.push(line)), clientAddressHeader, limitPerMinute });
  const stop = () => {
    router.stop();
    slackApi.stop();
  };
  return { router, stop, clock, logs, credentialKey, slack: fakeSlack(router.url, signingSecret, clock), slackApi, allow };
}

export type TestRouter = ReturnType<typeof startTestRouter>;

export async function connectPairedHub(router: TestRouter, person: { team: string; user: string; generation?: number; keys?: HubKeys }) {
  const keys = person.keys ?? (await createHubKeys());
  const credential = issueCredential(router.credentialKey, credentialClaims({ team: person.team, user: person.user, fingerprint: fingerprintOf(keys.signingKey), generation: person.generation ?? 1 }, router.clock.now()));
  const hub = await TestHub.connect(router.router.url, keys);
  const first = await hub.reconnect(credential);
  return { hub, credential, first };
}
