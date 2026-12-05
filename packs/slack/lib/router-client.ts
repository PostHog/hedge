import { createDecipheriv, createPublicKey, diffieHellman, hkdfSync, KeyObject } from "node:crypto";
import type { HubToRouter, RouterToHub, SealedToken } from "../../../slack-router/wire.ts";

export type Pairing = { team: string; user: string; userToken: string; credential: string; signingKey: string; signingPrivateKey: string };
export type PairDeps = { router: string; label: string; say: (line: string) => void; readCode: (prompt: string) => Promise<string> };

export class PairingEnded extends Error {}

const base64url = (bytes: ArrayBuffer | Uint8Array) => Buffer.from(bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : bytes).toString("base64url");
const bytesOf = (text: string) => Buffer.from(text, "base64url");

function openSealed(privateKey: CryptoKey, sealed: SealedToken): string {
  const shared = diffieHellman({ privateKey: KeyObject.from(privateKey), publicKey: createPublicKey({ key: bytesOf(sealed.epk), format: "der", type: "spki" }) });
  const key = Buffer.from(hkdfSync("sha256", shared, Buffer.alloc(0), Buffer.from("hedge-slack-token-v1"), 32));
  const sealedBytes = bytesOf(sealed.ciphertext);
  const decipher = createDecipheriv("aes-256-gcm", key, bytesOf(sealed.iv));
  decipher.setAuthTag(sealedBytes.subarray(sealedBytes.length - 16));
  return Buffer.concat([decipher.update(sealedBytes.subarray(0, sealedBytes.length - 16)), decipher.final()]).toString("utf8");
}

const thisMachine = new Set(["127.0.0.1", "localhost", "[::1]"]);

export function hubSocketUrl(router: string): URL {
  const url = URL.canParse(router) ? new URL("/hub", router) : undefined;
  if (!url || !(url.protocol === "https:" || (url.protocol === "http:" && thisMachine.has(url.hostname)))) throw new PairingEnded(`slack.router is ${JSON.stringify(router)}, not an https:// address. Set it with hedge set slack.router=https://<router>.`);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url;
}

async function openSocket(url: URL) {
  const socket = new WebSocket(url);
  const frames: RouterToHub[] = [];
  const waiting: Array<(frame: RouterToHub | undefined) => void> = [];
  let closed = false;
  socket.onmessage = (message) => {
    const frame = JSON.parse(String(message.data)) as RouterToHub;
    const wake = waiting.shift();
    wake ? wake(frame) : frames.push(frame);
  };
  socket.onclose = () => {
    closed = true;
    for (const wake of waiting.splice(0)) wake(undefined);
  };
  await new Promise<void>((resolve, reject) => {
    socket.onopen = () => resolve();
    socket.onerror = () => reject(new PairingEnded(`The router at ${url.origin} refused the hub's connection.`));
  });
  return {
    send: (frame: HubToRouter) => socket.send(JSON.stringify(frame)),
    next: async (): Promise<RouterToHub> => {
      const frame = frames.shift() ?? (closed ? undefined : await new Promise<RouterToHub | undefined>((wake) => waiting.push(wake)));
      if (!frame) throw new PairingEnded("The router closed the connection before the pairing finished.");
      return frame;
    },
    close: () => socket.close(),
  };
}

export async function pairWithRouter({ router, label, say, readCode }: PairDeps): Promise<Pairing> {
  const signing = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const encryption = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
  const signingKey = base64url(await crypto.subtle.exportKey("spki", signing.publicKey));
  const socket = await openSocket(hubSocketUrl(router));
  try {
    socket.send({ type: "hello", register: { signingKey, encryptionKey: base64url(await crypto.subtle.exportKey("spki", encryption.publicKey)), label } });
    const challenge = await socket.next();
    if (challenge.type !== "challenge") throw new PairingEnded(`The router answered ${challenge.type}, not a challenge.`);
    socket.send({ type: "proof", signature: base64url(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, signing.privateKey, bytesOf(challenge.nonce))) });
    const registered = await socket.next();
    if (registered.type !== "registered") throw new PairingEnded(`The router answered ${registered.type}, not a sign-in link.`);
    say(`1. Open this link and sign in to Slack as yourself before ${registered.expiresAt}: ${registered.signInUrl}`);
    say(`2. The page shows ${label} and six words. Type the words here.`);
    for (;;) {
      socket.send({ type: "code", code: await readCode("   The six words: ") });
      const answer = await socket.next();
      if (answer.type === "paired") {
        const signingPrivateKey = base64url(await crypto.subtle.exportKey("pkcs8", signing.privateKey));
        return { team: answer.team, user: answer.user, userToken: openSealed(encryption.privateKey, answer.token), credential: answer.credential, signingKey, signingPrivateKey };
      }
      if (answer.type !== "code-refused") throw new PairingEnded(`The router answered ${answer.type}, not the pairing.`);
      if (answer.triesLeft <= 0) throw new PairingEnded("The router ended the pairing.");
      say(`   Those words do not match, or the sign-in has not finished. ${answer.triesLeft} ${answer.triesLeft === 1 ? "try" : "tries"} left.`);
    }
  } finally {
    socket.close();
  }
}
