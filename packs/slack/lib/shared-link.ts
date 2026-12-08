import { optionalStringSetting, resolvedSettings } from "../../base/lib/settings.ts";
import { fromBase64Url } from "../../../slack-router/wire.ts";
import type { Secrets } from "../../../src/sdk/index.ts";
import { isReadOnlyUserGrant } from "../../../slack-router/scopes.ts";
import { isCredentialFor, routerAddress } from "./router-client.ts";
import { serveReplies } from "./reply-socket.ts";
import { effectiveVerbosity, isVerbosity, type Verbosity } from "./reply.ts";
import { followRouter, routerLink, type RouterPairing } from "./router-source.ts";
import { markSource } from "./shared.ts";
import { shortcutAdmission, type ShortcutDeps } from "./shortcut.ts";
import { shortcutCallback } from "../../../slack-router/shortcuts.ts";
import { authTest, slackApi, slackApiBase, wait, type Sleep } from "./slack.ts";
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
  shortcuts?: ShortcutDeps;
  repaired?: () => void;
  slackDeadline?: Deadline;
  halt?: AbortSignal;
};

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const fields = ["router", "team", "user", "userToken", "credential", "signingKey", "signingPrivateKey"] as const;

export const shownUser = (id: unknown) => (typeof id === "string" && /^[UW][A-Z0-9]{8,15}$/.test(id) ? id : undefined);
export const shownTeam = (id: unknown) => (typeof id === "string" && /^[TE][A-Z0-9]{8,15}$/.test(id) ? id : undefined);

async function keysMatch(pairing: Pairing): Promise<boolean> {
  const curve = { name: "ECDSA", namedCurve: "P-256" };
  const signing = await crypto.subtle.importKey("pkcs8", fromBase64Url(pairing.signingPrivateKey), curve, false, ["sign"]);
  const checking = await crypto.subtle.importKey("spki", fromBase64Url(pairing.signingKey), curve, false, ["verify"]);
  const probe = crypto.getRandomValues(new Uint8Array(32));
  const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, signing, probe);
  return crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, checking, signature, probe);
}

export async function usablePairing(text: string): Promise<Pairing | undefined> {
  try {
    const saved: unknown = JSON.parse(text);
    if (!isRecord(saved) || !fields.every((field) => typeof saved[field] === "string" && saved[field])) return undefined;
    const pairing = saved as Pairing;
    if (!routerAddress(pairing.router)) return undefined;
    return (await keysMatch(pairing)) ? pairing : undefined;
  } catch {
    return undefined;
  }
}

function effectiveCredential(pairing: Pairing, renewal: string | undefined): string | undefined {
  const isFor = (credential: string) => isCredentialFor(credential, pairing.team, pairing.user, pairing.signingKey);
  try {
    const renewed: unknown = JSON.parse(renewal ?? "null");
    if (isRecord(renewed) && typeof renewed.credential === "string" && isFor(renewed.credential)) return renewed.credential;
  } catch {}
  return isFor(pairing.credential) ? pairing.credential : undefined;
}

const readSaved = (secrets: Secrets) => secrets.read(sharedSecret).catch(() => "unreadable");
export const unreadableRenewal = "unreadable";
const readRenewal = (secrets: Secrets) => secrets.read(renewalSecret).catch(() => unreadableRenewal);

export function renewalWatch(read: () => Promise<string | undefined>, initial: string | undefined) {
  let saved = initial;
  let renewing: string | undefined;
  let writes = 0;
  const moved = (now: string | undefined) => now !== saved && (renewing === undefined || now !== renewing);
  return {
    async changed() {
      const before = writes;
      if (!moved(await read())) return false;
      return before === writes || moved(await read());
    },
    async write(text: string, save: () => Promise<void>) {
      renewing = text;
      writes += 1;
      try {
        await save();
        saved = text;
      } finally {
        renewing = undefined;
        writes += 1;
      }
    },
  };
}

const pairHere = "run hedge slack-trigger pair on this hub";

export async function pairingOwner(read: () => Promise<string | undefined>, saved: string | undefined, pairing: Pairing): Promise<{ team: string; user: string } | "missing" | "unreadable"> {
  let now: string | undefined;
  try {
    now = await read();
  } catch {
    return "unreadable";
  }
  if (now === undefined) return "missing";
  const active = now === saved ? pairing : await usablePairing(now);
  return active ? { team: active.team, user: active.user } : "unreadable";
}

export async function checkedPairing(saved: string | undefined, settings: PairingSettings, renewal?: string): Promise<CheckedPairing> {
  if (saved === undefined) return { problem: `this hub is not paired with it: ${pairHere}` };
  const pairing = await usablePairing(saved);
  if (!pairing) return { problem: `the saved pairing cannot be read, or its keys do not match: ${pairHere}` };
  const router = routerAddress(settings.router ?? "")?.origin;
  const pairedRouter = routerAddress(pairing.router)?.origin;
  if (pairedRouter !== router) return { problem: `the pairing is for the router at ${pairedRouter}, not slack.router ${router ?? "(no value)"}: ${pairHere}` };
  if (pairing.user !== settings.userId) return { problem: `the pairing is for ${shownUser(pairing.user) ?? "another Slack account"}, not slack.userId ${shownUser(settings.userId) ?? "(not a Slack member ID)"}: ${pairHere} as yourself` };
  if (!settings.botId) return { problem: "slack.sharedBotId has no value: set it to the shared app's Slack member ID with hedge set slack.sharedBotId=<member ID>" };
  if (!isReadOnlyUserGrant(pairing.scopes)) return { problem: `Hedge did not check that the saved pairing's Slack token only reads: remove the shared app from your Slack apps, then ${pairHere}` };
  const credential = effectiveCredential(pairing, renewal);
  if (!credential) return { problem: `the saved router credential is not for this hub and your Slack account, or it expired: ${pairHere}` };
  return { pairing: { ...pairing, credential }, botId: settings.botId };
}

const refusingErrors = new Set(["invalid_auth", "not_authed", "token_revoked", "token_expired", "account_inactive", "no_permission", "missing_scope", "team_access_not_granted", "user_not_found"]);

export type Grant = { ok: true } | { refused: string } | { unreachable: true };

export const slackCheckMs = 15_000;
export type Deadline = () => AbortSignal;
const slackCheckDeadline: Deadline = () => AbortSignal.timeout(slackCheckMs);

export async function liveGrant(pairing: Pairing, slackBase: string | undefined, sleep: Sleep | undefined, signal?: AbortSignal, deadline: Deadline = slackCheckDeadline): Promise<Grant> {
  const within = signal ? AbortSignal.any([signal, deadline()]) : deadline();
  const shown = await authTest(pairing.userToken, slackBase ?? slackApiBase, sleep, within).catch(() => undefined);
  if (!shown || shown.status < 200 || shown.status >= 300 || !shown.parsed) return { unreachable: true };
  if (shown.answer.ok !== true) return shown.status === 200 && refusingErrors.has(shown.answer.error) ? { refused: "Slack did not accept the pairing's token" } : { unreachable: true };
  if (shown.answer.team_id !== pairing.team || shown.answer.user_id !== pairing.user) return { refused: "Slack says the pairing's token belongs to another Slack account" };
  if (!isReadOnlyUserGrant(shown.scopes)) return { refused: "Slack does not show that the pairing's token only reads" };
  return { ok: true };
}

class StalePairing extends Error {
  constructor() {
    super("this hub was paired again");
  }
}

export function verbosityOf(env: Record<string, string | undefined>, log: (line: string) => void): Verbosity {
  const value = resolvedSettings(env)["slack.verbosity"];
  if (value === undefined) return "quiet";
  if (isVerbosity(value)) return value;
  log("shared Slack app: slack.verbosity is not quiet, updates or live, so T3 threads stay quiet in Slack: set it with hedge set slack.verbosity=quiet");
  return "quiet";
}

export type Link = { changed: () => Promise<boolean>; retry: boolean; minute: (count: number) => void; done: Promise<void> };

export async function sharedLink(deps: SharedLinkDeps, retrying = false): Promise<Link> {
  const { trigger, track } = deps;
  const { log } = trigger;
  const saved = await readSaved(deps.secrets);
  const renewal = await readRenewal(deps.secrets);
  const renewals = renewalWatch(() => readRenewal(deps.secrets), renewal);
  const changed = async () => (await readSaved(deps.secrets)) !== saved || (await renewals.changed());
  const dormant = (retry = false): Link => ({ changed, retry, minute: () => {}, done: Promise.resolve() });
  const checked = await checkedPairing(saved, { router: optionalStringSetting("slack.router", deps.env), userId: trigger.owner.slackUserId, botId: optionalStringSetting("slack.sharedBotId", deps.env) }, renewal);
  if ("problem" in checked) return log(`the shared Slack app passes no marks to this hub, because ${checked.problem}`), dormant();
  const { pairing, botId } = checked;
  const grant = await liveGrant(pairing, deps.slackBase, deps.sleep, deps.stop, deps.slackDeadline);
  if (deps.stop.aborted) return dormant();
  if ("unreachable" in grant) return retrying || log(unreachableSlack), dormant(true);
  if ("refused" in grant) return log(`the shared Slack app passes no marks to this hub, because ${grant.refused}: ${pairHere}`), dormant();
  const stale = new AbortController();
  const stop = AbortSignal.any([deps.stop, stale.signal]);
  const link = routerLink();
  const verbosity = verbosityOf(deps.env, log);
  const slack = slackApi(pairing.userToken, deps.slackBase, deps.sleep);
  let serving = false;
  const activePairing = () => pairingOwner(() => deps.secrets.read(sharedSecret), saved, pairing);
  const readThread = mcpThreads(deps.slackMcp, pairing.user);
  const live = markSource({ ...trigger, slack, router: { write: link.write, readThread, visibleReplies: () => serving && link.visibleReplies(), verbosity: () => effectiveVerbosity(verbosity, link.abilities()) }, paired: { team: pairing.team, user: pairing.user, botId }, activePairing });
  const shortcut = deps.shortcuts && shortcutAdmission(deps.shortcuts, { paired: { team: pairing.team, user: pairing.user, botId }, write: link.write, readThread, activePairing });
  const leaveStale = () => {
    if (!stale.signal.aborted) {
      log("shared Slack app: this hub was paired again, so the old connection takes no more marks and leaves them to the new pairing");
      stale.abort();
      deps.repaired?.();
    }
    return new StalePairing();
  };
  const admit = async (event: Record<string, unknown>, _signal: AbortSignal, claim: () => Promise<boolean>, eventId: string) => {
    let granted = false;
    const claimWhilePaired = async () => {
      if (await changed()) throw leaveStale();
      granted = await claim();
      return granted;
    };
    const admitted = shortcut && event.type === shortcutCallback ? await shortcut(event, claimWhilePaired, eventId) : await live.admit(event, claimWhilePaired, eventId);
    if (admitted.outcome === "accepted") track(admitted.work, (error) => log(`shared Slack app: failed: ${error}`));
    if (granted) return () => void changed().then((moved) => moved && leaveStale(), () => {});
    if (await changed()) throw leaveStale();
  };
  const renew = async (credential: string) => {
    if (!isCredentialFor(credential, pairing.team, pairing.user, pairing.signingKey)) return false;
    const text = `${JSON.stringify({ credential }, null, 2)}\n`;
    await renewals.write(text, () => deps.secrets.write(renewalSecret, text));
    log("shared Slack app: saved the router's renewed credential");
    return true;
  };
  let toldUnreachable = false;
  const regrant = async () => {
    const again = await liveGrant(pairing, deps.slackBase, deps.sleep, stop, deps.slackDeadline);
    if ("ok" in again) return (toldUnreachable = false), "ok" as const;
    if ("refused" in again) return log(`shared Slack app: the shared Slack app passes no marks to this hub, because ${again.refused}: ${pairHere}`), "refused" as const;
    if (!toldUnreachable && !stop.aborted) log(`shared Slack app: ${unreachableSlack}`);
    toldUnreachable = true;
    return "retry" as const;
  };
  const replies = stop.aborted
    ? undefined
    : await serveReplies({ home: deps.home, stateDir: deps.stateDir, statePath: trigger.statePath, paired: { team: pairing.team, user: pairing.user }, stillPaired: async () => !(await changed()), link, now: trigger.now, log, verbosity }).catch((error: Error) => void log(`shared Slack app: T3 threads cannot reply in Slack: ${error.message}`));
  serving = replies !== undefined;
  const done = followRouter({ pairing, admit, link, ...(deps.shortcuts ? { listThreads: deps.shortcuts.catalog.search } : {}), renew, grant: regrant, log, now: trigger.now, every: deps.every, sleep: deps.sleep ?? wait, stop, halt: deps.halt })
    .then(() => {})
    .catch(() => log("shared Slack app: the connection to the router stopped on an unexpected error"))
    .finally(() => replies?.stop());
  return {
    changed,
    retry: false,
    minute(count: number) {
      track(live.retry(), (error) => log(`shared Slack app: retry failed: ${error}`));
      if (count % followMinutes === 0) track(live.sync(), (error) => log(`shared Slack app: saved thread sync failed: ${error}`));
    },
    done,
  };
}

const unreachableSlack = "the shared Slack app passes no marks to this hub yet, because Hedge could not reach Slack to check the pairing's token: it tries again every minute";
