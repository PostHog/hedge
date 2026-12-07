import { optionalStringSetting } from "../../base/lib/settings.ts";
import { fromBase64Url } from "../../../slack-router/wire.ts";
import type { Secrets } from "../../../src/sdk/index.ts";
import { isReadOnlyUserGrant } from "../../../slack-router/scopes.ts";
import { isCredentialFor, routerAddress } from "./router-client.ts";
import { serveReplies } from "./reply-socket.ts";
import { followRouter, routerLink, type RouterPairing } from "./router-source.ts";
import { markSource } from "./shared.ts";
import { slackApi, type Sleep } from "./slack.ts";
import { mcpThreads, type OpenSlack } from "./thread-read.ts";
import { followMinutes, type TriggerDeps } from "./trigger.ts";

export const sharedSecret = "shared";
const renewalSecret = "shared.renewal";

export type Pairing = RouterPairing & { user: string; userToken: string; scopes?: unknown };
export type PairingSettings = { router: string | undefined; userId: string; botId: string | undefined };
export type CheckedPairing = { pairing: Pairing; botId: string } | { problem: string };
export type LocalTrigger = Omit<TriggerDeps, "paired" | "router" | "slack">;
export type SharedLinkDeps = {
  home: string;
  secrets: Secrets;
  env: Record<string, string | undefined>;
  stateDir: string;
  slackBase?: string;
  sleep?: Sleep;
  every: (work: () => void, ms: number) => () => void;
  trigger: LocalTrigger;
  track: (work: Promise<void>, failed: (error: unknown) => void) => void;
  stop: AbortSignal;
  slackMcp: OpenSlack;
};

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const fields = ["router", "team", "user", "userToken", "credential", "signingKey", "signingPrivateKey"] as const;

export async function usablePairing(text: string): Promise<Pairing | undefined> {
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

const pairHere = "run hedge slack-trigger pair on this hub";

export async function checkedPairing(saved: string | undefined, settings: PairingSettings): Promise<CheckedPairing> {
  if (saved === undefined) return { problem: `this hub is not paired with it: ${pairHere}` };
  const pairing = await usablePairing(saved);
  if (!pairing) return { problem: `the saved pairing cannot be read: ${pairHere}` };
  const router = routerAddress(settings.router ?? "")?.origin;
  const pairedRouter = routerAddress(pairing.router)?.origin;
  if (pairedRouter !== router) return { problem: `the pairing is for the router at ${pairedRouter}, not slack.router ${router ?? "(no value)"}: ${pairHere}` };
  if (pairing.user !== settings.userId) return { problem: `the pairing is for ${pairing.user}, not slack.userId ${settings.userId}: ${pairHere} as yourself` };
  if (!settings.botId) return { problem: "slack.sharedBotId has no value: set it to the shared app's Slack member ID with hedge set slack.sharedBotId=<member ID>" };
  if (!isReadOnlyUserGrant(pairing.scopes)) return { problem: `Hedge did not check that the saved pairing's Slack token only reads: remove the shared app from your Slack apps, then ${pairHere}` };
  return { pairing, botId: settings.botId };
}

export async function sharedLink(deps: SharedLinkDeps) {
  const { trigger, track } = deps;
  const { log } = trigger;
  const saved = await readSaved(deps.secrets);
  const changed = async () => (await readSaved(deps.secrets)) !== saved;
  const checked = await checkedPairing(saved, { router: optionalStringSetting("slack.router", deps.env), userId: trigger.owner.slackUserId, botId: optionalStringSetting("slack.sharedBotId", deps.env) });
  if ("problem" in checked) return log(`the shared Slack app passes no marks to this hub, because ${checked.problem}`), { changed, minute: () => {}, done: Promise.resolve() };
  const { pairing, botId } = checked;
  const link = routerLink();
  const slack = slackApi(pairing.userToken, deps.slackBase, deps.sleep);
  let serving = false;
  const live = markSource({ ...trigger, slack, router: { write: link.write, readThread: mcpThreads(deps.slackMcp, pairing.user), visibleReplies: () => serving && link.visibleReplies() }, paired: { team: pairing.team, user: pairing.user, botId } });
  const admit = async (event: Record<string, unknown>, _signal: AbortSignal, claim: () => Promise<boolean>, eventId: string) => {
    const admitted = await live.admit(event, claim, eventId);
    if (admitted.outcome === "accepted") track(admitted.work, (error) => log(`shared Slack app: failed: ${error}`));
  };
  const renew = async (credential: string) => {
    if (!isCredentialFor(credential, pairing.team, pairing.user, pairing.signingKey)) return false;
    await deps.secrets.write(renewalSecret, `${JSON.stringify({ credential }, null, 2)}\n`);
    log("shared Slack app: saved the router's renewed credential");
    return true;
  };
  const credential = await renewedCredential(deps.secrets, pairing);
  const replies = deps.stop.aborted
    ? undefined
    : await serveReplies({ home: deps.home, stateDir: deps.stateDir, statePath: trigger.statePath, paired: { team: pairing.team, user: pairing.user }, stillPaired: async () => !(await changed()), link, now: trigger.now, log }).catch((error: Error) => void log(`shared Slack app: T3 threads cannot reply in Slack: ${error.message}`));
  serving = replies !== undefined;
  const done = followRouter({ pairing: { ...pairing, credential }, admit, link, renew, log, now: trigger.now, every: deps.every, sleep: deps.sleep ?? Bun.sleep, stop: deps.stop })
    .then(() => {})
    .catch((error: Error) => log(`shared Slack app: stopped: ${error.message}`))
    .finally(() => replies?.stop());
  return {
    changed,
    minute(count: number) {
      track(live.retry(), (error) => log(`shared Slack app: retry failed: ${error}`));
      if (count % followMinutes === 0) track(live.sync(), (error) => log(`shared Slack app: saved thread sync failed: ${error}`));
    },
    done,
  };
}
