import { join } from "node:path";
import { optionalStringSetting } from "../../base/lib/settings.ts";
import { fromBase64Url } from "../../../slack-router/wire.ts";
import type { Secrets } from "../../../src/sdk/index.ts";
import { isReadOnlyUserGrant } from "../../../slack-router/scopes.ts";
import { isCredentialFor, routerAddress } from "./router-client.ts";
import { serveReplies } from "./reply-socket.ts";
import { followRouter, routerLink, type RouterPairing } from "./router-source.ts";
import { shadowSource, sharedSource } from "./shared.ts";
import { slackApi, type Sleep } from "./slack.ts";
import { mcpThreads, type OpenSlack } from "./thread-read.ts";
import { followMinutes, type TriggerDeps } from "./trigger.ts";

export const sharedSecret = "shared";
const renewalSecret = "shared.renewal";

type Pairing = RouterPairing & { user: string; userToken: string; scopes?: unknown };
export type SharedLinkDeps = {
  mode: "shadow" | "on";
  home: string;
  secrets: Secrets;
  env: Record<string, string | undefined>;
  stateDir: string;
  slackBase?: string;
  sleep?: Sleep;
  every: (work: () => void, ms: number) => () => void;
  trigger: TriggerDeps;
  track: (work: Promise<void>, failed: (error: unknown) => void) => void;
  stop: AbortSignal;
  slackMcp: OpenSlack;
};

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const fields = ["router", "team", "user", "userToken", "credential", "signingKey", "signingPrivateKey"] as const;

async function usablePairing(text: string): Promise<Pairing | undefined> {
  try {
    const saved: unknown = JSON.parse(text);
    if (!isRecord(saved) || !fields.every((field) => typeof saved[field] === "string" && saved[field])) return undefined;
    const pairing = saved as Pairing;
    if (!routerAddress(pairing.router)) return undefined;
    await crypto.subtle.importKey("pkcs8", fromBase64Url(pairing.signingPrivateKey), { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
    return pairing;
  } catch {
    return undefined;
  }
}

async function renewedCredential(secrets: Secrets, pairing: Pairing) {
  try {
    const renewal: unknown = JSON.parse((await secrets.read(renewalSecret)) ?? "null");
    if (!isRecord(renewal) || typeof renewal.credential !== "string") return pairing.credential;
    return isCredentialFor(renewal.credential, pairing.team, pairing.user, pairing.signingKey) ? renewal.credential : pairing.credential;
  } catch {
    return pairing.credential;
  }
}

const readSaved = (secrets: Secrets) => secrets.read(sharedSecret).catch((error: Error) => `unreadable: ${error.message}`);

export async function sharedLink(deps: SharedLinkDeps) {
  const { mode, trigger, track } = deps;
  const { log } = trigger;
  const saved = await readSaved(deps.secrets);
  const changed = async () => (await readSaved(deps.secrets)) !== saved;
  const link = routerLink();
  const off = (why: string) => (log(`slack.sharedSource is ${mode}, but ${why}, so the shared Slack app passes no marks to this hub`), { changed, minute: () => {}, done: Promise.resolve() });
  if (saved === undefined) return off("this hub is not paired with it: run hedge slack-trigger pair on this hub");
  const pairing = await usablePairing(saved);
  if (!pairing) return off("the saved pairing cannot be read: run hedge slack-trigger pair on this hub");
  const router = routerAddress(optionalStringSetting("slack.router", deps.env) ?? "")?.origin;
  if (routerAddress(pairing.router)?.origin !== router) return off(`the pairing is for the router at ${routerAddress(pairing.router)?.origin}, not slack.router ${router ?? "(no value)"}: run hedge slack-trigger pair on this hub`);
  if (pairing.user !== trigger.owner.slackUserId) return off(`the pairing is for ${pairing.user}, not slack.userId ${trigger.owner.slackUserId}: run hedge slack-trigger pair on this hub as yourself`);
  const botId = optionalStringSetting("slack.sharedBotId", deps.env);
  if (!botId) return off("slack.sharedBotId has no value: set it to the shared app's Slack member ID with hedge set slack.sharedBotId=<member ID>");
  const readsOnly = isReadOnlyUserGrant(pairing.scopes);
  if (mode === "on" && !readsOnly) return off("Hedge did not check that the saved pairing's Slack token only reads: remove the shared app from your Slack apps, then run hedge slack-trigger pair on this hub");
  const slack = slackApi(pairing.userToken, deps.slackBase, deps.sleep);
  const once = <T>(start: () => Promise<T>) => {
    let started: Promise<T> | undefined;
    return () => (started ??= start().catch((error) => ((started = undefined), Promise.reject(error))));
  };
  const shadow = once(() => shadowSource({ botId, owner: trigger.owner, slack, log, now: trigger.now, statePath: join(deps.stateDir, "slack-shadow.json"), captures: false }));
  let serving = false;
  const live = sharedSource({ ...trigger, slack, router: { write: link.write, readThread: mcpThreads(deps.slackMcp, pairing.user), visibleReplies: () => serving && link.visibleReplies() }, paired: { team: pairing.team, user: pairing.user, botId } });
  const admit = async (event: Record<string, unknown>, signal: AbortSignal, claim: () => Promise<boolean>, eventId: string) => {
    if (mode === "shadow") return void (await (await shadow()).admit(event, signal));
    const admitted = await live.admit(event, claim, eventId);
    if (admitted.outcome === "accepted") track(admitted.work, (error) => log(`shared Slack app: failed: ${error}`));
  };
  const renew = async (credential: string) => {
    if (!isCredentialFor(credential, pairing.team, pairing.user, pairing.signingKey)) return false;
    await deps.secrets.write(renewalSecret, `${JSON.stringify({ credential }, null, 2)}\n`);
    log("shared Slack app: saved the router's renewed credential");
    return true;
  };
  if (!readsOnly) log("slack.sharedSource is shadow, but Hedge did not check that the saved pairing's Slack token only reads, so this hub retries no work the shared Slack app handed it: remove the shared app from your Slack apps, then run hedge slack-trigger pair on this hub");
  const credential = await renewedCredential(deps.secrets, pairing);
  const replies = mode === "on" && !deps.stop.aborted
    ? await serveReplies({ home: deps.home, stateDir: deps.stateDir, statePath: trigger.statePath, paired: { team: pairing.team, user: pairing.user }, stillPaired: async () => !(await changed()), link, now: trigger.now, log }).catch((error: Error) => void log(`shared Slack app: T3 threads cannot reply in Slack: ${error.message}`))
    : undefined;
  serving = replies !== undefined;
  const done = followRouter({ pairing: { ...pairing, credential }, admit, claims: mode === "on", ...(mode === "on" ? { link } : {}), renew, log, now: trigger.now, every: deps.every, sleep: deps.sleep ?? Bun.sleep, stop: deps.stop })
    .then(() => {})
    .catch((error: Error) => log(`shared Slack app: stopped: ${error.message}`))
    .finally(() => ((serving = false), replies?.stop()));
  return {
    changed,
    minute(count: number) {
      if (readsOnly) track(live.retry(), (error) => log(`shared Slack app: retry failed: ${error}`));
      if (mode === "on" && count % followMinutes === 0) track(live.sync(), (error) => log(`shared Slack app: saved thread sync failed: ${error}`));
    },
    done,
  };
}
