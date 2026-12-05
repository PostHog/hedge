import { credentialClaims, fingerprintOf, issueCredential } from "./credential.ts";
import { fakeSlack } from "./fake-slack.ts";
import { startRouter } from "./router.ts";
import { fromBase64Url, toBase64Url, type HubToRouter, type RouterToHub } from "./wire.ts";

export type HubKeys = { signing: CryptoKeyPair; signingKey: string; encryption: CryptoKeyPair; encryptionKey: string };

export async function createHubKeys(): Promise<HubKeys> {
  const signing = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
  const encryption = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
  const spki = async (key: CryptoKey) => toBase64Url(await crypto.subtle.exportKey("spki", key));
  return { signing, signingKey: await spki(signing.publicKey), encryption, encryptionKey: await spki(encryption.publicKey) };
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
  readonly closed: Promise<HubClose>;

  private constructor(private readonly socket: WebSocket, readonly keys: HubKeys) {
    socket.onmessage = (message) => this.receive(JSON.parse(String(message.data)) as RouterToHub);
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

export function startTestRouter(start = Date.parse("2026-12-05T10:00:00Z")) {
  const clock = { time: start, now: () => clock.time, advance: (ms: number) => void (clock.time += ms) };
  const logs: string[] = [];
  const signingSecret = ["test", "signing", "secret"].join("-");
  const credentialKey = ["test", "credential", "key", "of", "enough", "length"].join("-");
  const router = startRouter({ signingSecret, credentialKey, now: clock.now, log: (line) => logs.push(line) });
  return { router, clock, logs, credentialKey, slack: fakeSlack(router.url, signingSecret, clock) };
}

export type TestRouter = ReturnType<typeof startTestRouter>;

export async function connectPairedHub(router: TestRouter, person: { team: string; user: string; generation?: number; keys?: HubKeys }) {
  const keys = person.keys ?? (await createHubKeys());
  const credential = issueCredential(router.credentialKey, credentialClaims({ team: person.team, user: person.user, fingerprint: fingerprintOf(keys.signingKey), generation: person.generation ?? 1 }, router.clock.now()));
  const hub = await TestHub.connect(router.router.url, keys);
  const first = await hub.reconnect(credential);
  return { hub, credential, first };
}
