import { fingerprintOf } from "../../../slack-router/credential.ts";
import { openToken } from "../../../slack-router/seal.ts";
import { fromBase64Url, toBase64Url, type HubToRouter, type RouterToHub, type SealedToken, type SignInFailure } from "../../../slack-router/wire.ts";
import { couldBeCode, typedCode } from "../../../slack-router/words.ts";
import { isSharedUserScopeSet } from "../../../slack-router/scopes.ts";

export type Pairing = { team: string; user: string; userToken: string; credential: string; signingKey: string; signingPrivateKey: string };
export type Refusal = { cause: string; next: string };
export type PairingEvent = { step: "sign-in"; signInUrl: string; expiresAt: string; hub: string } | { step: "retry"; reason: string; triesLeft?: number };
export type PairDeps = { router: URL; label: string; report: (event: PairingEvent) => void; readCode: () => Promise<string> };

export const pairAgain = "Run hedge slack-trigger pair again.";

export class PairingEnded extends Error {
  readonly next: string;
  constructor(cause: string, next = pairAgain) {
    super(cause);
    this.next = next;
  }
}

const signInEnded: Record<SignInFailure, Refusal> = {
  declined: { cause: "Slack did not sign you in: the sign-in was cancelled.", next: "Run hedge slack-trigger pair again, and choose Allow on Slack's page." },
  slackBusy: { cause: "Slack was too busy to finish the sign-in.", next: "Wait a minute, then run hedge slack-trigger pair again." },
  slackSlow: { cause: "Slack took too long to confirm the sign-in.", next: pairAgain },
  slackUnconfirmed: { cause: "Slack did not confirm the sign-in to the router.", next: "Run hedge slack-trigger pair again. When it fails again, ask the router's operator to check the router's Slack app." },
  notAllowed: { cause: "The Slack account you signed in with may not use the shared Hedge app.", next: "Ask the router's operator to add your Slack member ID, or sign in with an account that may use the app. Then run hedge slack-trigger pair again." },
  otherScopes: { cause: "Slack granted the shared Hedge app other permissions than reading your reactions alone, so the router refused the sign-in.", next: "Remove the app from your Slack apps, then run hedge slack-trigger pair again." },
  unsealable: { cause: "The router could not seal your Slack token to this hub's key.", next: pairAgain },
};

const isSignInFailure = (value: unknown): value is SignInFailure => typeof value === "string" && Object.hasOwn(signInEnded, value);

export function routerAddress(router: string): URL | undefined {
  const url = URL.parse(router);
  if (!url || url.username || url.password || url.search || url.hash) return undefined;
  if (url.protocol === "https:" || (url.protocol === "http:" && url.hostname === "127.0.0.1")) return new URL(url.origin);
  return undefined;
}

const unreadable = "The router sent a message Hedge cannot read.";
const base64Url = /^[A-Za-z0-9_-]+$/;
const slackTeam = (value: unknown) => typeof value === "string" && /^T[A-Z0-9]+$/.test(value);
const slackPerson = (value: unknown) => typeof value === "string" && /^[UW][A-Z0-9]+$/.test(value);
const isText = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isSealed = (value: unknown): value is SealedToken => isRecord(value) && [value.epk, value.iv, value.ciphertext].every((part) => isText(part) && base64Url.test(part));

const macBytes = 32;

export function isCredentialFor(credential: string, team: string, user: string, signingKey: string) {
  const [payload, signature, ...rest] = credential.split(".");
  if (!payload || !signature || rest.length > 0 || !base64Url.test(payload) || !base64Url.test(signature) || Buffer.from(signature, "base64url").length !== macBytes) return false;
  try {
    const claims: unknown = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    return isRecord(claims) && claims.team === team && claims.user === user && claims.fingerprint === fingerprintOf(signingKey) && typeof claims.expiresAt === "number" && claims.expiresAt > Date.now();
  } catch {
    return false;
  }
}

function readFrame(text: string): RouterToHub | PairingEnded {
  let frame: unknown;
  try {
    frame = JSON.parse(text);
  } catch {
    return new PairingEnded(unreadable);
  }
  if (!isRecord(frame) || !isText(frame.type)) return new PairingEnded(unreadable);
  if (frame.type === "challenge" && !(isText(frame.nonce) && base64Url.test(frame.nonce))) return new PairingEnded(unreadable);
  if (frame.type === "code-refused" && !Number.isInteger(frame.triesLeft)) return new PairingEnded(unreadable);
  if (frame.type === "registered" && !(isText(frame.signInUrl) && isText(frame.expiresAt))) return new PairingEnded(unreadable);
  if (frame.type === "paired" && !(isText(frame.team) && isText(frame.user) && isText(frame.credential) && isSealed(frame.token))) return new PairingEnded("The router sent an incomplete pairing.");
  if (frame.type === "paired" && !(slackTeam(frame.team) && slackPerson(frame.user))) return new PairingEnded("The router named a Slack team or person that is not a Slack ID.");
  return frame as RouterToHub;
}

const outOfOrder = "The router answered out of order.";
const endedWithoutCause = () => new PairingEnded("The router ended the pairing before the six words came back. The Slack sign-in page says why.");
const endedAfterWords = () => new PairingEnded("The router ended the pairing: five tries did not match the words on the page, or the sign-in's 10 minutes ran out.", "Run hedge slack-trigger pair again, and send the words from the newest sign-in page within 10 minutes.");
const timeRanOutError = () => new PairingEnded("The sign-in's 10 minutes ran out before the six words came back.", "Run hedge slack-trigger pair again, and sign in within 10 minutes.");
const routerEnded = (frame: RouterToHub | PairingEnded) => {
  if (frame instanceof PairingEnded || frame.type !== "code-refused") return new PairingEnded(outOfOrder);
  const ended = isSignInFailure(frame.ended) ? signInEnded[frame.ended] : undefined;
  return ended ? new PairingEnded(ended.cause, ended.next) : endedWithoutCause();
};
const answerMs = 30_000;
const signInMs = 10 * 60_000;
const longestSignInMs = 60 * 60_000;
const silence = () => new Promise<void>((resolve) => setTimeout(resolve, answerMs).unref());
const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));
const connectionClosed = "The connection to the router closed before the pairing finished.";
const endsThePairing = (frame: RouterToHub | PairingEnded) => !(frame instanceof PairingEnded) && frame.type === "code-refused" && frame.triesLeft <= 0;

function slackSignIn(link: string): URL | undefined {
  const url = URL.parse(link);
  return url?.origin === "https://slack.com" && url.pathname === "/oauth/v2/authorize" && !url.username && !url.password ? url : undefined;
}

async function openSocket(router: URL) {
  const socket = new WebSocket(new URL("/hub", router));
  const frames: Array<RouterToHub | PairingEnded> = [];
  let wake: (() => void) | undefined;
  let closed = false;
  let quiet = false;
  let failure: PairingEnded | undefined;
  let reject = (_: PairingEnded) => {};
  const ended = new Promise<never>((_, rejectEnded) => {
    reject = rejectEnded;
  });
  const endPairing = (error: PairingEnded) => {
    failure ??= error;
    reject(error);
  };
  ended.catch(() => {});
  socket.onmessage = (message) => {
    const frame = readFrame(String(message.data));
    if (frame instanceof PairingEnded) endPairing(frame);
    if (quiet) endPairing(endsThePairing(frame) ? routerEnded(frame) : new PairingEnded(outOfOrder));
    frames.push(frame);
    wake?.();
  };
  socket.onclose = () => {
    closed = true;
    endPairing(new PairingEnded(connectionClosed));
    wake?.();
  };
  await new Promise<void>((resolve, refuse) => {
    const unreachable = () => refuse(new PairingEnded(`Hedge could not connect to the router at ${router.origin}.`, "Check slack.router in hedge settings, or wait a few minutes if the router is busy. Then run hedge slack-trigger pair again."));
    const deadline = setTimeout(() => (unreachable(), socket.close()), answerMs);
    socket.onopen = () => (clearTimeout(deadline), resolve());
    socket.onerror = () => (clearTimeout(deadline), unreachable());
  });
  const queuedFrame = () => frames.length > 0 && endPairing(endsThePairing(frames[0]!) ? routerEnded(frames[0]!) : new PairingEnded(outOfOrder));
  return {
    quietly: async <T>(work: () => Promise<T>, deadline: number): Promise<T> => {
      const timeRanOut = () => {
        if (Date.now() >= deadline) throw timeRanOutError();
      };
      queuedFrame();
      if (failure) throw failure;
      quiet = true;
      let expiry: Timer | undefined;
      const expired = new Promise<never>((_, reject) => (expiry = setTimeout(() => reject(timeRanOutError()), Math.max(0, deadline - Date.now()))));
      try {
        const result = await Promise.race([work(), ended, expired]);
        await nextTurn();
        queuedFrame();
        if (failure) throw failure;
        timeRanOut();
        return result;
      } finally {
        clearTimeout(expiry);
        quiet = false;
      }
    },
    send: (frame: HubToRouter) => socket.send(JSON.stringify(frame)),
    next: async (): Promise<RouterToHub> => {
      const silent = silence().then(() => {
        throw new PairingEnded("The router stopped answering.", "Wait a few minutes, then run hedge slack-trigger pair again.");
      });
      silent.catch(() => {});
      while (!frames.length && !closed) await Promise.race([new Promise<void>((resolve) => (wake = resolve)), silent]);
      wake = undefined;
      const frame = frames.shift();
      if (!frame) throw new PairingEnded(connectionClosed);
      if (frame instanceof PairingEnded) throw frame;
      return frame;
    },
    close: () => socket.close(),
  };
}

export async function pairWithRouter({ router, label, report, readCode }: PairDeps): Promise<Pairing> {
  const signing = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const encryption = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
  const signingKey = toBase64Url(await crypto.subtle.exportKey("spki", signing.publicKey));
  const socket = await openSocket(router);
  try {
    socket.send({ type: "hello", register: { signingKey, encryptionKey: toBase64Url(await crypto.subtle.exportKey("spki", encryption.publicKey)), label } });
    const challenge = await socket.next();
    if (challenge.type !== "challenge" || !isText(challenge.nonce)) throw new PairingEnded(outOfOrder);
    socket.send({ type: "proof", signature: toBase64Url(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, signing.privateKey, fromBase64Url(challenge.nonce))) });
    const registered = await socket.next();
    if (endsThePairing(registered)) throw new PairingEnded("The router has too many pairings under way.", "Wait a few minutes, then run hedge slack-trigger pair again.");
    if (registered.type !== "registered") throw new PairingEnded(outOfOrder);
    const link = slackSignIn(registered.signInUrl);
    const expires = new Date(registered.expiresAt);
    if (!link || Number.isNaN(expires.getTime())) throw new PairingEnded("The router sent a sign-in link that is not Slack's.", "Check slack.router in hedge settings, then run hedge slack-trigger pair again.");
    const asked = link.searchParams.getAll("user_scope");
    if (link.searchParams.has("scope") || asked.length !== 1 || !isSharedUserScopeSet(asked[0]!.split(",").map((scope) => scope.trim()))) throw new PairingEnded("The router's sign-in link asks Slack for more than reading your reactions. Hedge pairs only with a shared app that just reads them.", "Ask the router's operator to update the router, then run hedge slack-trigger pair again.");
    const deadline = Date.now() + Math.min(longestSignInMs, Math.max(signInMs, expires.getTime() - Date.now()));
    report({ step: "sign-in", signInUrl: link.href, expiresAt: expires.toISOString(), hub: label });
    for (;;) {
      const code = typedCode(await socket.quietly(readCode, deadline));
      if (!couldBeCode(code)) {
        report({ step: "retry", reason: "That was not the six words from the page, with a space between each." });
        continue;
      }
      socket.send({ type: "code", code });
      const answer = await socket.next();
      if (answer.type === "paired") {
        if (!isCredentialFor(answer.credential, answer.team, answer.user, signingKey)) throw new PairingEnded("The router sent a credential that is not for this hub and the person it named.");
        const signingPrivateKey = toBase64Url(await crypto.subtle.exportKey("pkcs8", signing.privateKey));
        const userToken = await openToken(encryption.privateKey, answer.token).catch(() => {
          throw new PairingEnded("The router sent a token Hedge cannot open.");
        });
        return { team: answer.team, user: answer.user, userToken, credential: answer.credential, signingKey, signingPrivateKey };
      }
      if (answer.type !== "code-refused") throw new PairingEnded(outOfOrder);
      if (answer.triesLeft <= 0) throw isSignInFailure(answer.ended) ? routerEnded(answer) : endedAfterWords();
      const tries = `${answer.triesLeft} ${answer.triesLeft === 1 ? "try" : "tries"} left.`;
      report({ step: "retry", reason: answer.pending === true ? "The Slack sign-in has not finished. Finish it on Slack's page, then send the words from the page that follows." : `Those words do not match the page. ${tries}`, triesLeft: answer.triesLeft });
    }
  } finally {
    socket.close();
  }
}
