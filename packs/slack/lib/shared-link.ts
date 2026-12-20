import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { optionalStringSetting, resolvedSettings } from "../../base/lib/settings.ts";
import { profileFile } from "../../../src/legacy.ts";
import { fromBase64Url } from "../../../slack-router/wire.ts";
import { fingerprintOf } from "../../../slack-router/credential.ts";
import type { Secrets } from "../../../src/sdk/index.ts";
import { isReadOnlyUserGrant } from "../../../slack-router/scopes.ts";
import { isCredentialFor, routerAddress } from "./router-client.ts";
import { serveReplies } from "./reply-socket.ts";
import { effectiveVerbosity, isVerbosity, type Verbosity } from "./reply.ts";
import { followRouter, routerLink, type RouterPairing } from "./router-source.ts";
import { markSource } from "./shared.ts";
import { dropPendingShortcuts, shortcutAdmission, type ShortcutDeps } from "./shortcut.ts";
import { allowCallback, shortcutCallback } from "../../../slack-router/shortcuts.ts";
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

export type ShortcutConsent = { on: true } | { off: string | undefined };

const originControl = /[\u0000-\u001f\u007f-\u009f]/;
const exactOrigin = /^https:\/\/[^/\s@?#\\]+\/?$/;
const loopbackOrigin = /^http:\/\/127\.0\.0\.1(?::\d{1,5})?\/?$/;

export function shortcutConsent(value: string | undefined, pairedRouter: string): ShortcutConsent {
  const raw = value?.replace(/^ +| +$/g, "") ?? "";
  if (raw === "" || raw === "off") return { off: undefined };
  const parsed = !originControl.test(raw) && (exactOrigin.test(raw) || loopbackOrigin.test(raw)) ? URL.parse(raw) : undefined;
  const origin = routerAddress(raw)?.origin;
  if (!parsed || !origin || parsed.pathname !== "/") return { off: "slack.shortcuts is not off or the exact https:// address of your router, such as https://router.example.com" };
  if (origin !== routerAddress(pairedRouter)?.origin) return { off: `slack.shortcuts names ${origin}, not the router this hub is paired with, so it does not trust this router yet` };
  return { on: true };
}

function readProfileSettings(dir: string): Record<string, unknown> | undefined {
  let fd: number;
  try {
    fd = openSync(profileFile(dir), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return undefined;
  }
  try {
    if (!fstatSync(fd).isFile()) return undefined;
    const parsed: unknown = JSON.parse(readFileSync(fd, "utf8"));
    return isRecord(parsed) && isRecord(parsed.settings) ? parsed.settings : isRecord(parsed) && parsed.settings === undefined ? {} : undefined;
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
}

const explicitRouter = new WeakMap<object, boolean>();

function hasExplicitRouter(env: Record<string, string | undefined>, dir: string): boolean {
  const known = explicitRouter.get(env);
  if (known !== undefined) return known;
  const initial = readProfileSettings(dir);
  const explicit = initial === undefined || Object.hasOwn(initial, "slack.router");
  explicitRouter.set(env, explicit);
  return explicit;
}

type ShortcutSettings = { router?: string; shortcuts?: string; forwardStarts?: string };

function shortcutSettingsReader(env: Record<string, string | undefined>): () => ShortcutSettings | undefined {
  const dir = env.HEDGE_PROFILE_DIR;
  if (!dir) return () => ({ router: optionalStringSetting("slack.router", env), shortcuts: optionalStringSetting("slack.shortcuts", env), forwardStarts: optionalStringSetting("slack.forwardStarts", env) });
  const routerInProfile = hasExplicitRouter(env, dir);
  return () => {
    const settings = readProfileSettings(dir);
    if (!settings) return undefined;
    const router = Object.hasOwn(settings, "slack.router")
      ? (typeof settings["slack.router"] === "string" ? settings["slack.router"] : undefined)
      : routerInProfile ? undefined : optionalStringSetting("slack.router", env);
    const shortcuts = typeof settings["slack.shortcuts"] === "string" ? settings["slack.shortcuts"] : undefined;
    const forwardStarts = typeof settings["slack.forwardStarts"] === "string" ? settings["slack.forwardStarts"] : undefined;
    return { router, shortcuts, forwardStarts };
  };
}

function consentFrom(live: ShortcutSettings | undefined, pairedRouter: string): ShortcutConsent {
  if (!live) return { off: "the profile settings file could not be read" };
  if (routerAddress(live.router ?? "")?.origin !== pairedRouter) return { off: "slack.router no longer names the router this hub is paired with" };
  return shortcutConsent(live.shortcuts, pairedRouter);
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
  const readShortcutSettings = shortcutSettingsReader(deps.env);
  if (deps.shortcuts && !(await shortcutsTrusted(readShortcutSettings, saved))) dropPendingShortcuts(trigger.statePath, trigger.now, log, "Send to Hedge thread is off on this hub");
  const checked = await checkedPairing(saved, { router: optionalStringSetting("slack.router", deps.env), userId: trigger.owner.slackUserId, botId: optionalStringSetting("slack.sharedBotId", deps.env) }, renewal);
  if ("problem" in checked) return log(`the shared Slack app passes no marks to this hub, because ${checked.problem}`), dormant();
  const { pairing, botId } = checked;
  const grant = await liveGrant(pairing, deps.slackBase, deps.sleep, deps.stop, deps.slackDeadline);
  if (deps.stop.aborted) return dormant();
  if ("unreachable" in grant) return retrying || log(unreachableSlack), dormant(true);
  if ("refused" in grant) return log(`the shared Slack app passes no marks to this hub, because ${grant.refused}: ${pairHere}`), dormant();
  const stale = new AbortController();
  const revoked = new AbortController();
  const stop = AbortSignal.any([deps.stop, stale.signal]);
  const link = routerLink();
  const verbosity = verbosityOf(deps.env, log);
  const slack = slackApi(pairing.userToken, deps.slackBase, deps.sleep);
  let serving = false;
  const activePairing = () => pairingOwner(() => deps.secrets.read(sharedSecret), saved, pairing);
  const readThread = mcpThreads(deps.slackMcp, pairing.user);
  const live = markSource({ ...trigger, slack, router: { write: link.write, readThread, visibleReplies: () => serving && link.visibleReplies(), verbosity: () => effectiveVerbosity(verbosity, link.abilities()), threadMute: () => link.threadMute(), broadcast: () => link.broadcast(), statusRetire: () => link.statusRetire() }, paired: { team: pairing.team, user: pairing.user, botId, fingerprint: fingerprintOf(pairing.signingKey) }, activePairing });
  const pairedRouter = routerAddress(pairing.router)!.origin;
  const consentNow = () => consentFrom(readShortcutSettings(), pairedRouter);
  const consent: ShortcutConsent = deps.shortcuts ? consentNow() : { off: undefined };
  if ("off" in consent && consent.off) log(`shared Slack app: Send to Hedge thread stays off, because ${consent.off}`);
  const consented = async () => !revoked.signal.aborted && !(await changed()) && "on" in consentNow();
  const forwardLaunch = () => "on" in shortcutConsent(readShortcutSettings()?.forwardStarts, pairedRouter) ? trigger.launch : undefined;
  const shortcut = deps.shortcuts && "on" in consent
    ? shortcutAdmission(deps.shortcuts, {
        paired: { team: pairing.team, user: pairing.user, botId, fingerprint: fingerprintOf(pairing.signingKey) }, router: pairedRouter, signingKey: pairing.signingKey, write: link.write, readThread, slack, signal: stop, revoked: revoked.signal, consented, forwardLaunch, deadline: deps.slackDeadline ?? slackCheckDeadline,
        visibleReplies: () => serving && link.visibleReplies(), allowTargets: () => link.allowTargets(), channelThreads: () => link.channelThreads(), permissionsKnown: () => link.permissionsKnown(),
      })
    : undefined;
  const leaveStale = () => {
    if (!stale.signal.aborted) {
      log("shared Slack app: this hub was paired again, so the old connection takes no more marks and leaves them to the new pairing");
      revoked.abort();
      stale.abort();
      deps.repaired?.();
    }
    return new StalePairing();
  };
  const onTerminalEnd = () => revoked.abort();
  const admit = async (event: Record<string, unknown>, _signal: AbortSignal, claim: () => Promise<boolean>, eventId: string) => {
    let granted = false;
    const claimWhilePaired = async () => {
      if (await changed()) throw leaveStale();
      granted = await claim();
      return granted;
    };
    if (event.type === shortcutCallback && !shortcut) return log(`${/^shortcut:[A-Za-z0-9_-]{1,64}$/.test(eventId) ? eventId : "(invalid shortcut id)"}: sends nothing: Send to Hedge thread is off on this hub`);
    if (event.type === allowCallback && !shortcut) return log(`${/^allow:[A-Za-z0-9_-]{1,64}$/.test(eventId) ? eventId : "(invalid allow id)"}: sends nothing: Send to Hedge thread is off on this hub`);
    const admitted = shortcut && (event.type === shortcutCallback || event.type === allowCallback) ? await shortcut(event, claimWhilePaired, eventId) : await live.admit(event, claimWhilePaired, eventId);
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
    if ("refused" in again) return revoked.abort(), log(`shared Slack app: the shared Slack app passes no marks to this hub, because ${again.refused}: ${pairHere}`), "refused" as const;
    if (!toldUnreachable && !stop.aborted) log(`shared Slack app: ${unreachableSlack}`);
    toldUnreachable = true;
    return "retry" as const;
  };
  const allowed = async () => {
    if (stop.aborted) return false;
    if (await changed()) return leaveStale(), false;
    return "on" in consentNow();
  };
  const replies = stop.aborted
    ? undefined
    : await serveReplies({ home: deps.home, stateDir: deps.stateDir, statePath: trigger.statePath, paired: { team: pairing.team, user: pairing.user, fingerprint: fingerprintOf(pairing.signingKey) }, stillPaired: async () => !(await changed()), link, now: trigger.now, log, verbosity, ...(shortcut ? { allowConsented: allowed } : {}) }).catch((error: Error) => void log(`shared Slack app: T3 threads cannot reply in Slack: ${error.message}`));
  serving = replies !== undefined;
  const catalog = deps.shortcuts?.catalog;
  const listThreads = async (query: string, replyableOnly?: boolean) => {
    if (!catalog || !(await allowed())) return undefined;
    const options = await catalog.search(query, replyableOnly ? { replyableOnly: true } : undefined);
    return (await allowed()) ? options : undefined;
  };
  const resume = () => shortcut && track(shortcut.resume(), (error) => log(`shared Slack app: Send to Hedge thread could not resume its requests: ${error}`));
  const done = followRouter({ pairing, admit, link, ...(shortcut ? { listThreads, listAllowed: allowed, forwardStarts: !!forwardLaunch(), allowTargets: serving, ready: resume, onPermissions: resume } : {}), renew, grant: regrant, log, now: trigger.now, every: deps.every, sleep: deps.sleep ?? wait, stop, halt: deps.halt, onTerminalEnd })
    .then(() => {})
    .catch(() => log("shared Slack app: the connection to the router stopped on an unexpected error"))
    .finally(() => replies?.stop());
  return {
    changed,
    retry: false,
    minute(count: number) {
      track(live.retry(), (error) => log(`shared Slack app: retry failed: ${error}`));
      if (link.takesWrites()) resume();
      if (count % followMinutes === 0) track(live.sync(), (error) => log(`shared Slack app: saved thread sync failed: ${error}`));
    },
    done,
  };
}

async function shortcutsTrusted(readSettings: () => ShortcutSettings | undefined, saved: string | undefined): Promise<boolean> {
  const live = readSettings();
  const paired = saved === undefined ? undefined : await usablePairing(saved);
  const pairedRouter = paired ? routerAddress(paired.router)?.origin : undefined;
  return pairedRouter !== undefined && "on" in consentFrom(live, pairedRouter);
}

const unreachableSlack = "the shared Slack app passes no marks to this hub yet, because Hedge could not reach Slack to check the pairing's token: it tries again every minute";
