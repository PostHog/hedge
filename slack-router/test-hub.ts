import { Window } from "happy-dom";
import { credentialClaims, fingerprintOf, issueCredential } from "./credential.ts";
import { fakeSlack, startFakeSlackApi } from "./fake-slack.ts";
import { startRouter } from "./router.ts";
import { openToken } from "./seal.ts";
import type { Analytics } from "./hour-report.ts";
import type { IntroLimit } from "./intro-limit.ts";
import type { LimitPerMinute } from "./source-limit.ts";
import { writeBudgetMs, type StatusLimits } from "./writes.ts";
import { fromBase64Url, toBase64Url, type HubToRouter, type RouterToHub, type SealedToken } from "./wire.ts";

const BunWebSocket = WebSocket as unknown as new (url: URL, options: Bun.WebSocketOptions) => WebSocket;

export type HubKeys = { signing: CryptoKeyPair; signingKey: string; encryption: CryptoKeyPair; encryptionKey: string };

export async function createHubKeys(): Promise<HubKeys> {
  const signing = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
  const encryption = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const spki = async (key: CryptoKey) => toBase64Url(await crypto.subtle.exportKey("spki", key));
  return { signing, signingKey: await spki(signing.publicKey), encryption, encryptionKey: await spki(encryption.publicKey) };
}

export const openSealedToken = (keys: HubKeys, sealed: SealedToken) => openToken(keys.encryption.privateKey, sealed);

export async function signNonce(keys: HubKeys, nonce: string) {
  const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, keys.signing.privateKey, fromBase64Url(nonce));
  return toBase64Url(signature);
}

export type HubClose = { code: number; reason: string };

export class TestHub {
  private readonly frames: RouterToHub[] = [];
  private readonly waiting: ((received: { frame: RouterToHub } | undefined) => void)[] = [];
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

  static async connect(routerUrl: URL, keys?: HubKeys, source?: string | Record<string, string>) {
    const url = new URL("/hub", routerUrl);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    const socket = new BunWebSocket(url, { headers: typeof source === "string" ? { [testSourceHeader]: source } : source });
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
    const received = this.frames.length > 0 ? { frame: this.frames.shift() as RouterToHub } : this.closeResult ? undefined : await new Promise<{ frame: RouterToHub } | undefined>((wake) => this.waiting.push(wake));
    if (!received) throw new Error(`the router closed the hub socket (${this.closeResult?.code} ${this.closeResult?.reason})`);
    return received.frame;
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

  async reconnect(credential: string, { writes = false, shortcuts = false, threadMute = false, replyEdit = false, broadcast = false, statusRetire = false, allowTargets = false, channelThreads = false } = {}) {
    this.send({ type: "hello", credential, signingKey: this.keys.signingKey, ...(writes ? { writes: true } : {}), ...(shortcuts ? { shortcuts: true } : {}), ...(threadMute ? { threadMute: true } : {}), ...(replyEdit ? { replyEdit: true } : {}), ...(broadcast ? { broadcast: true } : {}), ...(statusRetire ? { statusRetire: true } : {}), ...(allowTargets ? { allowTargets: true } : {}), ...(channelThreads ? { channelThreads: true } : {}) });
    await this.prove();
    return this.next();
  }

  async register(label: string) {
    this.send({ type: "hello", register: { signingKey: this.keys.signingKey, encryptionKey: this.keys.encryptionKey, label } });
    await this.prove();
    return this.next();
  }

  pasteCode(code: string) {
    this.send({ type: "code", code });
  }

  ack(id: string) {
    this.send({ type: "ack", id });
  }

  claim(id: string) {
    this.send({ type: "claim", id });
  }

  close() {
    this.socket.close();
    return this.closed;
  }

  private receive(frame: RouterToHub) {
    const wake = this.waiting.shift();
    if (wake) wake({ frame });
    else this.frames.push(frame);
  }
}

export function testClock(start: number) {
  type Timer = { intervalMs: number; due: number; run: () => void };
  const timers: Timer[] = [];
  type Change = "scheduled" | "cleared";
  const watchers: { change: Change; intervalMs: number; wake: () => void }[] = [];
  const notify = (change: Change, intervalMs: number) => {
    for (const watcher of watchers.filter((one) => one.change === change && one.intervalMs === intervalMs)) {
      watchers.splice(watchers.indexOf(watcher), 1);
      watcher.wake();
    }
  };
  const watch = (change: Change) => (intervalMs: number) => new Promise<void>((wake) => watchers.push({ change, intervalMs, wake }));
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
      notify("scheduled", intervalMs);
      return () => {
        if (!timers.includes(timer)) return;
        timers.splice(timers.indexOf(timer), 1);
        notify("cleared", intervalMs);
      };
    },
    scheduled: watch("scheduled"),
    cleared: watch("cleared"),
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

type TestRouterSettings = { start?: number; signingSecret?: string; log?: (line: string) => unknown; clientAddressHeader?: string; limitPerMinute?: LimitPerMinute; databaseUrl?: string; team?: string; botTeam?: string; allowVisibleReplies?: boolean; linkHosts?: string[]; introLimit?: IntroLimit; statusLimits?: Partial<StatusLimits>; analytics?: Analytics };

export const testSourceHeader = "x-forwarded-for";

export const testBotToken = ["xoxb", "0000000000", "test", "bot"].join("-");

export async function startTestRouter({ start = Date.parse("2026-12-05T10:00:00Z"), signingSecret = ["test", "signing", "secret"].join("-"), log, clientAddressHeader, limitPerMinute = { hub: 10_000, callback: 10_000, sources: 10_000 }, databaseUrl = ":memory:", team = "T0000000001", botTeam, allowVisibleReplies, linkHosts, introLimit, statusLimits, analytics }: TestRouterSettings = {}) {
  const clock = testClock(start);
  const logs: string[] = [];
  const credentialKey = ["test", "credential", "key", "of", "enough", "length"].join("-");
  const app = { clientId: "1234.5678", clientSecret: ["test", "client", "secret"].join("-"), redirectUri: "https://router.example/slack/oauth/callback" };
  const slackApi = startFakeSlackApi(app, { token: testBotToken, team: botTeam ?? team }, clock.monotonic);
  const slackApp = { ...app, apiBase: slackApi.apiBase.href };
  const router = await startRouter({ signingSecret, credentialKey, slackApp, botToken: testBotToken, slackBotApi: slackApi.apiBase.href, allowVisibleReplies, linkHosts, team, databaseUrl, now: clock.now, monotonic: clock.monotonic, every: clock.every, log: log ?? ((line) => void logs.push(line)), clientAddressHeader, limitPerMinute, introLimit, statusLimits, analytics }).catch((error: unknown) => {
    slackApi.stop();
    throw error;
  });
  const stop = () => {
    router.stop();
    slackApi.stop();
  };
  return { router, stop, clock, logs, credentialKey, slack: fakeSlack(router.url, signingSecret, clock), slackApi, team };
}

export type TestRouter = Awaited<ReturnType<typeof startTestRouter>>;

export const credentialFor = (router: TestRouter, person: { team: string; user: string; generation?: number }, keys: { signingKey: string }) =>
  issueCredential(router.credentialKey, credentialClaims({ team: person.team, user: person.user, fingerprint: fingerprintOf(keys.signingKey), generation: person.generation ?? 1 }, router.clock.now()));

export async function connectPairedHub(router: TestRouter, person: { team: string; user: string; generation?: number; keys?: HubKeys; writes?: boolean; shortcuts?: boolean; threadMute?: boolean; replyEdit?: boolean; broadcast?: boolean; statusRetire?: boolean; allowTargets?: boolean; channelThreads?: boolean }) {
  const keys = person.keys ?? (await createHubKeys());
  const credential = credentialFor(router, person, keys);
  const hub = await TestHub.connect(router.router.url, keys);
  const first = await hub.reconnect(credential, { writes: person.writes, shortcuts: person.shortcuts, threadMute: person.threadMute, replyEdit: person.replyEdit, broadcast: person.broadcast, statusRetire: person.statusRetire, allowTargets: person.allowTargets, channelThreads: person.channelThreads });
  const permissions = person.writes && first.type === "ready" ? (await hub.nextOf("permissions")).permissions : undefined;
  return { hub, credential, first, permissions };
}

export async function arrivedAfter<T>(router: TestRouter, act: () => Promise<T>, method = "chat.postMessage") {
  const held = router.slackApi.holdBot(method);
  const acted = await act();
  await held.callArrived;
  const answered = router.clock.cleared(writeBudgetMs);
  held.release();
  await answered;
  await new Promise((settled) => setImmediate(settled));
  return acted;
}

export async function pairThroughSlack(router: TestRouter, person: { team: string; user: string }, label = "laptop") {
  const hub = await TestHub.connect(router.router.url);
  const registered = await hub.register(label);
  if (registered.type !== "registered") throw new Error(`expected registered, got ${JSON.stringify(registered)}`);
  const state = new URL(registered.signInUrl).searchParams.get("state") ?? "";
  const approval = router.slackApi.approve(person.team, person.user);
  const page = await (await fetch(new URL(`/slack/oauth/callback?${new URLSearchParams({ code: approval.code, state })}`, router.router.url))).text();
  const window = new Window();
  window.document.write(page);
  const code = window.document.getElementById("code")?.textContent ?? "";
  await window.happyDOM.close();
  hub.pasteCode(code);
  const paired = await hub.nextOf("paired");
  return { keys: hub.keys, credential: paired.credential };
}

export function startCaptureServer() {
  const requests: { path: string; headers: Record<string, string>; body: unknown }[] = [];
  let status = 200;
  let answer: Record<string, string> = { result: "ok" };
  let arrived: () => void = () => undefined;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const body = (await request.json()) as { batch: { uuid: string }[] };
      requests.push({ path: new URL(request.url).pathname, headers: Object.fromEntries(request.headers), body });
      arrived();
      return Response.json({ results: Object.fromEntries(body.batch.map(({ uuid }) => [uuid, answer])) }, { status });
    },
  });
  return {
    url: new URL("/i/v1/analytics/events", server.url).href,
    requests,
    answerWith: (next: number) => void (status = next),
    resultWith: (next: Record<string, string>) => void (answer = next),
    nextRequest: () => new Promise<void>((resolve) => (arrived = resolve)),
    stop: () => server.stop(true),
  };
}
