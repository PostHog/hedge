import { join } from "node:path";
import { optionalStringSetting } from "../../base/lib/settings.ts";
import { fromBase64Url } from "../../../slack-router/wire.ts";
import type { Secrets } from "../../../src/sdk/index.ts";
import type { Launch, LaunchRequest } from "./launch.ts";
import { isCredentialFor, routerAddress } from "./router-client.ts";
import { followRouter, type RouterPairing } from "./router-source.ts";
import { shadowSource, sharedSource } from "./shared.ts";
import { slackApi, type Sleep } from "./slack.ts";
import { followMinutes, type TriggerDeps } from "./trigger.ts";

export const sharedSecret = "shared";
const renewalSecret = "shared.renewal";

type Pairing = RouterPairing & { user: string; userToken: string };
type Track = (work: Promise<void>, failed: (error: unknown) => void) => void;
export type SharedLinkDeps = {
  mode: "shadow" | "on";
  secrets: Secrets;
  env: Record<string, string | undefined>;
  stateDir: string;
  slackBase?: string;
  sleep?: Sleep;
  every: (work: () => void, ms: number) => () => void;
  trigger: TriggerDeps;
  track: Track;
  stop: AbortSignal;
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
  const off = (why: string) => (log(`slack.sharedSource is ${mode}, but ${why}, so the shared Slack app passes no marks to this hub`), { changed, minute: () => {}, done: Promise.resolve() });
  if (saved === undefined) return off("this hub is not paired with it: run hedge slack-trigger pair on this hub");
  const pairing = await usablePairing(saved);
  if (!pairing) return off("the saved pairing cannot be read: run hedge slack-trigger pair on this hub");
  if (pairing.user !== trigger.owner.slackUserId) return off(`the pairing is for ${pairing.user}, not slack.userId ${trigger.owner.slackUserId}: run hedge slack-trigger pair on this hub as yourself`);
  const botId = optionalStringSetting("slack.sharedBotId", deps.env);
  if (!botId) return off("slack.sharedBotId has no value: set it to the shared app's Slack member ID with hedge set slack.sharedBotId=<member ID>");
  const slack = slackApi(pairing.userToken, deps.slackBase, deps.sleep);
  const once = <T>(start: () => Promise<T>) => {
    let started: Promise<T> | undefined;
    return () => (started ??= start().catch((error) => ((started = undefined), Promise.reject(error))));
  };
  const lost = new AbortController();
  let routed = false;
  const launch: Launch = Object.assign((request: LaunchRequest) => (lost.signal.aborted ? Promise.resolve({ failed: "the shared Slack app no longer passes marks to this hub" }) : trigger.launch(request)), { release: trigger.launch.release });
  const shadow = once(() => shadowSource({ botId, owner: trigger.owner, slack, log, now: trigger.now, statePath: join(deps.stateDir, "slack-shadow.json"), captures: false }));
  const live = once(() => sharedSource({ ...trigger, slack, botId, launch }));
  const admit = async (event: Record<string, unknown>, signal: AbortSignal) => {
    if (mode === "shadow") return void (await (await shadow()).admit(event, signal));
    const admitted = await (await live()).admit(event, signal);
    if (admitted.outcome === "accepted") track(admitted.work, (error) => log(`shared Slack app: failed: ${error}`));
  };
  const renew = async (credential: string) => {
    if (!isCredentialFor(credential, pairing.team, pairing.user, pairing.signingKey)) return false;
    await deps.secrets.write(renewalSecret, `${JSON.stringify({ credential }, null, 2)}\n`);
    log("shared Slack app: saved the router's renewed credential");
    return true;
  };
  const credential = await renewedCredential(deps.secrets, pairing);
  const done = followRouter({ pairing: { ...pairing, credential }, admit, renew, lost: () => lost.abort(), routed: (up) => void (routed = up), log, now: trigger.now, every: deps.every, sleep: deps.sleep ?? Bun.sleep, stop: deps.stop })
    .then(() => {})
    .catch((error: Error) => log(`shared Slack app: stopped: ${error.message}`));
  return {
    changed,
    minute(count: number) {
      if (mode !== "on" || !routed) return;
      track(live().then((source) => source.retry()), (error) => log(`shared Slack app: retry failed: ${error}`));
      if (count % followMinutes === 0) track(live().then((source) => source.sync()), (error) => log(`shared Slack app: saved thread sync failed: ${error}`));
    },
    done,
  };
}
