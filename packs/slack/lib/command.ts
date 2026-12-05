import { hostname } from "node:os";
import { join } from "node:path";
import { freeBytes, startRoom } from "../../base/lib/disk.ts";
import { optionalStringSetting } from "../../base/lib/settings.ts";
import { isKeptForBoxes, isNodeName } from "../../../src/hub/names.ts";
import type { Secrets, Threads } from "../../../src/sdk/index.ts";
import { launchHere, launchOnBox, launchOnNodes, spawnRun, type Launch, type LaunchRequest, type Run } from "./launch.ts";
import { manifest, manifestLink, serve, slackApi, slackApiBase, slackApp, type Sleep } from "./slack.ts";
import { Interrupted, secretReader, type ReadSecret, type SecretReader } from "./secret.ts";
import { mentionPager, pagerSettingsProblem, type Page, type Pager, type PagerSettings } from "./pager.ts";
import { followMinutes, handleTrigger, retryPending, syncFollowed, takeTurn, triggerOf, unownedFollows, type Capture, type Owner, type Share, type Shared, type TriggerDeps } from "./trigger.ts";
import { sharedSourceMode, type SharedSourceMode } from "./source-mode.ts";
import { shadowSource, sharedSource } from "./shared.ts";
import { followRouter, type RouterPairing } from "./router-source.ts";
import { pairWithRouter, PairingEnded, routerAddress } from "./router-client.ts";
import { bunScript } from "../../../src/runner/bun.ts";

const notSaved = "Nothing was saved. Run hedge slack-trigger pair again.";

type Env = Record<string, string | undefined>;
export type Every = (work: () => void, ms: number) => () => void;

export type SlackCommandDeps = {
  env: Env;
  home: string;
  freeBytes?: (path: string) => number;
  slackUserId: () => string;
  slackEmoji: () => string;
  slackCaptureEmoji?: () => string;
  secrets: Secrets;
  stateDir: string;
  threads: Threads;
  print: (line: string) => void;
  readStdin: () => Promise<string>;
  every: Every;
  readSecret?: ReadSecret;
  terminal?: () => SecretReader;
  run?: Run;
  slackBase?: string;
  sleep?: Sleep;
  now?: () => number;
  stop?: AbortSignal;
  pager?: PagerSettings;
  onHub?: boolean;
};

export const usage = "Usage: hedge slack-trigger manifest | setup | pair | check | launch";

export const appSecret = "app";
export const sharedSecret = "shared";
const memberId = /^[UW][A-Z0-9]+$/;
const emojiNamePattern = /^[^\s:]+$/;

export function everyOn(sleep: Sleep): Every {
  return (work, ms) => {
    let on = true;
    void (async () => {
      while (on) {
        await sleep(ms);
        if (on) work();
      }
    })();
    return () => void (on = false);
  };
}

export async function ownerOf(deps: Pick<SlackCommandDeps, "slackUserId" | "slackEmoji">, run: Run): Promise<Owner> {
  const slackUserId = deps.slackUserId();
  if (!memberId.test(slackUserId)) throw new Error(`slack.userId is ${JSON.stringify(slackUserId)}, not a Slack member ID such as U012ABCDEF. Set it with hedge set slack.userId=<your member ID>.`);
  const name = (await run(["git", "config", "--get", "user.name"])).stdout.trim();
  if (!name) throw new Error("Git has no user.name, which names your Slack app. Run hedge apply after gh auth login, so Hedge sets your Git identity.");
  return { name, slackUserId, emoji: emojiName(deps.slackEmoji()) };
}

function emojiName(value: string, key = "slack.emoji"): string {
  const name = value.trim().replace(/^:(.*):$/, "$1");
  if (!emojiNamePattern.test(name)) throw new Error(`${key} is ${JSON.stringify(value)}, not a Slack emoji name such as eye or +1. Set it with hedge set ${key}=<name>.`);
  return name;
}

const roomHere = (deps: SlackCommandDeps) => startRoom(deps.home, deps.env, deps.freeBytes ?? freeBytes);

export function nodesOf(env: Env): string[] {
  const nodes = (optionalStringSetting("slack.nodes", env) ?? "").split(/[\s,]+/).filter(Boolean);
  const bad = nodes.filter((node) => !isNodeName(node) || isKeptForBoxes(node));
  if (bad.length) throw new Error(`slack.nodes names ${bad.map((node) => JSON.stringify(node)).join(", ")}, not the SSH name of a node such as devbox-1. Set it with hedge set slack.nodes="devbox-1 devbox-2".`);
  return [...new Set(nodes)];
}

const triggerState = (deps: SlackCommandDeps) => join(deps.stateDir, "slack-trigger.json");

export function launcher(deps: SlackCommandDeps, run: Run): Launch {
  const nodes = nodesOf(deps.env);
  if (nodes.length) return launchOnNodes(nodes, run, () => takeTurn(triggerState(deps)));
  if (optionalStringSetting("hub.boxTemplate", deps.env) !== undefined) return launchOnBox(join(deps.env.HEDGE_ENGINE_DIR ?? "", "hedge"), run);
  return launchHere(deps.threads, roomHere(deps));
}

export async function slackTrigger(args: string[], deps: SlackCommandDeps): Promise<number> {
  const [mode = "", ...rest] = args;
  if (rest.length || !["manifest", "setup", "pair", "check", "launch"].includes(mode)) return deps.print(usage), 2;
  const run = deps.run ?? spawnRun;
  if (mode === "launch") return launchFromStdin(deps);
  if (mode === "pair") return pairSharedApp(deps);
  const owner = await ownerOf(deps, run);
  if (mode === "manifest") {
    deps.print(`Create the app: ${manifestLink(owner.name)}\n\n${JSON.stringify(manifest(owner.name), null, 2)}`);
    return 0;
  }
  if (mode === "check") return checkApp(owner, deps);
  return setUpApp(owner, deps);
}

export function captureHandler(env: Env, run: Run): { capture: Capture; share: Share } | undefined {
  const handler = (JSON.parse(env.HEDGE_HANDLERS || "{}") as Record<string, string>)["slack-capture"];
  if (!handler) return undefined;
  const ask = async (request: unknown, answered: (parsed: Record<string, unknown>) => boolean, what: string) => {
    const answer = await run(bunScript(handler), JSON.stringify(request));
    const last = answer.stdout.trim().split("\n").at(-1) ?? "";
    let parsed: Record<string, unknown> = {};
    try { parsed = JSON.parse(last) as Record<string, unknown>; } catch {}
    if (!answered(parsed)) throw new Error(typeof parsed.failed === "string" ? parsed.failed : `the context library's ${what} ended with code ${answer.code}`);
    return parsed;
  };
  return {
    capture: async (input) => (await ask(input, (parsed) => typeof parsed.path === "string", "capture")) as Awaited<ReturnType<Capture>>,
    share: async (note, sentBefore) => (await ask({ note, sentBefore }, (parsed) => Array.isArray(parsed.sent) && Array.isArray(parsed.failed), "sending")) as Shared,
  };
}

function hedgePage(env: Env, run: Run): Page {
  return async (args) => {
    const sent = await run([join(env.HEDGE_ENGINE_DIR ?? "", "hedge"), "page", ...args], undefined, { timeoutMs: 120_000 });
    return { code: sent.code, output: `${sent.stdout}${sent.stderr}`.trim() };
  };
}

function pagerFor(deps: SlackCommandDeps, trigger: TriggerDeps, run: Run): Pager | undefined {
  if (!deps.pager) return undefined;
  const problem = pagerSettingsProblem(deps.pager);
  if (problem) return trigger.log(`mention pager off: ${problem}`), undefined;
  trigger.log("mention pager on");
  return mentionPager({ ownerId: trigger.owner.slackUserId, settings: deps.pager, stateDir: deps.stateDir, home: deps.home, slack: trigger.slack, now: trigger.now, log: trigger.log, page: hedgePage(deps.env, run) });
}

type SharedPairing = RouterPairing & { user: string; userToken: string };
type Track = (work: Promise<void>, failed: (error: unknown) => void) => void;

function sharedPairing(text: string): SharedPairing | undefined {
  try {
    const saved: unknown = JSON.parse(text);
    if (typeof saved !== "object" || saved === null) return undefined;
    const fields = ["router", "team", "user", "userToken", "credential", "signingKey", "signingPrivateKey"] as const;
    const record = saved as Record<string, unknown>;
    return fields.every((field) => typeof record[field] === "string" && record[field]) ? (saved as SharedPairing) : undefined;
  } catch {
    return undefined;
  }
}

async function routerIntake(deps: SlackCommandDeps, mode: Exclude<SharedSourceMode, "off">, saved: string | undefined, trigger: TriggerDeps, track: Track) {
  const { log } = trigger;
  const off = (why: string) => (log(`slack.sharedSource is ${mode}, but ${why}, so the shared Slack app passes no marks to this hub`), undefined);
  const pairing = saved && sharedPairing(saved);
  if (!pairing) return off(`this hub is not paired with it: run hedge slack-trigger pair on this hub`);
  const botId = optionalStringSetting("slack.sharedBotId", deps.env);
  if (!botId) return off("slack.sharedBotId has no value: set it to the shared app's Slack member ID with hedge set slack.sharedBotId=<member ID>");
  const slack = slackApi(pairing.userToken, deps.slackBase, deps.sleep);
  let live: Awaited<ReturnType<typeof sharedSource>> | undefined;
  let shadow: Awaited<ReturnType<typeof shadowSource>> | undefined;
  const admit = async (event: Record<string, unknown>) => {
    if (mode === "shadow") {
      shadow ??= await shadowSource({ botId, owner: trigger.owner, slack, log, now: trigger.now, statePath: join(deps.stateDir, "slack-shadow.json"), captures: false });
      return void (await shadow.admit(event));
    }
    live ??= await sharedSource({ ...trigger, slack, botId });
    const admitted = await live.admit(event);
    if (admitted.outcome === "accepted") track(admitted.work, (error) => log(`shared Slack app: failed: ${error}`));
  };
  return { pairing, admit, retry: async () => live?.retry(), sync: mode === "on" ? async () => live?.sync() : undefined };
}

export async function listen(deps: SlackCommandDeps & { sharedSource: unknown }): Promise<void> {
  const run = deps.run ?? spawnRun;
  const mode = sharedSourceMode(deps.sharedSource);
  const ownAppTriggers = mode !== "on";
  const handler = captureHandler(deps.env, run);
  const capture = handler?.capture;
  const owner = { ...(await ownerOf(deps, run)), ...(capture ? { captureEmoji: emojiName(deps.slackCaptureEmoji?.() ?? "brain", "slack.captureEmoji") } : {}) };
  const now = deps.now ?? Date.now;
  const log = (line: string) => deps.print(`${new Date(now()).toISOString()} ${line}`);
  const saved = await deps.secrets.read(appSecret);
  const { appToken, userToken } = slackApp(saved);
  const replaced = new AbortController();
  const stop = deps.stop ? AbortSignal.any([deps.stop, replaced.signal]) : replaced.signal;
  const trigger: TriggerDeps = { owner, now, log, slack: slackApi(userToken, deps.slackBase, deps.sleep), launch: launcher(deps, run), capture, share: handler?.share, statePath: triggerState(deps) };
  if (!ownAppTriggers) log("slack.sharedSource is on: the shared Slack app starts your threads, and this app only feeds the mention pager");
  const frozen = !ownAppTriggers && owner.captureEmoji ? unownedFollows(trigger.statePath) : [];
  if (frozen.length) log(`${frozen.length === 1 ? "1 saved thread was" : `${frozen.length} saved threads were`} saved before saved threads named their owner, so ${frozen.length === 1 ? "it stops" : "they stop"} updating: react with :${owner.captureEmoji}: on ${frozen.length === 1 ? "it" : "each"} again to resume ${frozen.length === 1 ? "it" : "them"}: ${frozen.join(", ")}`);
  const pager = pagerFor(deps, trigger, run);
  const active = new Set<Promise<void>>();
  const track = (work: Promise<void>, failed: (error: unknown) => void) => {
    const tracked = work.catch(failed).finally(() => active.delete(tracked));
    active.add(tracked);
  };
  let sharedSaved = mode === "off" ? undefined : await deps.secrets.read(sharedSecret);
  const shared = mode === "off" ? undefined : await routerIntake(deps, mode, sharedSaved, trigger, track);
  const pairingChanged = async () => {
    if (mode === "off" || (await deps.secrets.read(sharedSecret)) === sharedSaved) return false;
    if (!replaced.signal.aborted) log("the pairing with the shared Slack app changed: stopping, so the service starts again with it");
    replaced.abort();
    return true;
  };
  let minutes = 0;
  const minute = async () => {
    if (stop.aborted) return;
    if ((await deps.secrets.read(appSecret)) !== saved) {
      log("the Slack app changed: stopping, so the service starts again with it");
      return replaced.abort();
    }
    if (await pairingChanged()) return;
    if (pager) track(pager.check(), (error) => log(`mention pager: check failed: ${error}`));
    const sync = ownAppTriggers ? () => syncFollowed(trigger) : shared?.sync;
    if (sync && ++minutes % followMinutes === 0) track(sync(), (error) => log(`saved thread sync failed: ${error}`));
    await retryPending(trigger);
    await shared?.retry();
  };
  const renew = async (credential: string) => {
    if (await pairingChanged()) return;
    const next = `${JSON.stringify({ ...shared!.pairing, credential }, null, 2)}\n`;
    await deps.secrets.write(sharedSecret, next);
    sharedSaved = next;
    log("shared Slack app: saved the router's renewed credential");
  };
  const following = shared && followRouter({ pairing: shared.pairing, admit: shared.admit, renew, log, now, every: deps.every, sleep: deps.sleep ?? Bun.sleep, stop });
  const stopMinutes = deps.every(() => track(minute(), (error) => log(`retry failed: ${error}`)), 60_000);
  try {
    await serve({
      appToken, log, base: deps.slackBase, sleep: deps.sleep, stop,
      onEvent: (event) => {
        const found = ownAppTriggers ? triggerOf(event, owner) : undefined;
        if (found) track(handleTrigger(found, trigger), (error) => log(`${found.channel}:${found.ts}: failed: ${error}`));
        if (pager) track(pager.onEvent(event), (error) => log(`mention pager: ${error}`));
      },
    });
  } finally {
    replaced.abort();
    stopMinutes();
    await following;
    while (active.size) await Promise.all(active);
  }
}

const setRouter = "   hedge set slack.router=https://router.example.com";

async function pairSharedApp(deps: SlackCommandDeps): Promise<number> {
  const say = deps.print;
  if (deps.onHub === false) return say("hedge slack-trigger pair pairs your hub, where the Slack trigger runs, and this machine is not your hub. Run it on your hub. Nothing was saved."), 1;
  const setting = optionalStringSetting("slack.router", deps.env);
  if (!setting) return say("slack.router has no value. Set it to your router's address with the command below, then run hedge slack-trigger pair."), say(setRouter), 1;
  const router = routerAddress(setting);
  if (!router) return say(`slack.router must be an https:// address with no user name, password, query or fragment. Set it to your router's address with the command below. ${notSaved}`), say(setRouter), 1;
  const reader = deps.readSecret ? { read: deps.readSecret, close: () => {} } : (deps.terminal ?? secretReader)();
  say(`Hedge pairs this hub with the shared Slack app at ${router.origin}, so the app passes your Slack marks to it.`);
  try {
    const paired = await pairWithRouter({ router, label: hostname(), say, readCode: reader.read });
    const shown = await slackApi(paired.userToken, deps.slackBase ?? slackApiBase, deps.sleep)("auth.test", {}).catch((error: Error) => error);
    if (shown instanceof Error || shown.ok !== true) return say(`Slack did not confirm the token from the sign-in. ${notSaved}`), 1;
    if (shown.team_id !== paired.team || shown.user_id !== paired.user) return say(`Slack did not confirm that the token belongs to ${paired.user} in ${paired.team}. ${notSaved}`), 1;
    await deps.secrets.write(sharedSecret, `${JSON.stringify({ router: router.origin, ...paired }, null, 2)}\n`);
    say(`Paired with ${paired.user} in ${paired.team}. Saved the shared app's token where only you can read it.`);
    return 0;
  } catch (error) {
    if (error instanceof Interrupted) return say(`Stopped. ${notSaved}`), 130;
    if (error instanceof PairingEnded) return say(`${error.message} ${notSaved}`), 1;
    throw error;
  } finally {
    reader.close();
  }
}

async function setUpApp(owner: Owner, deps: SlackCommandDeps): Promise<number> {
  const reader = deps.readSecret ? { read: deps.readSecret, close: () => {}, keyboard: true } : secretReader();
  try {
    return await walkThrough(owner, deps, reader.read, reader.keyboard);
  } finally {
    reader.close();
  }
}

async function walkThrough(owner: Owner, deps: SlackCommandDeps, read: ReadSecret, keyboard: boolean): Promise<number> {
  const base = deps.slackBase ?? slackApiBase;
  const say = deps.print;
  const entered: string[] = [];
  say(`Hedge starts a T3 thread when you, ${owner.slackUserId}, write to your own Slack app. Make that app in four steps.`);
  say("");
  say(`1. Open this link, pick your workspace, and create the app: ${manifestLink(owner.name)}`);
  say("2. Under Basic Information, App-Level Tokens, generate a token with the connections:write scope.");
  try {
    const appToken = await ask(read, "   Paste the app-level token (xapp-…, hidden): ", "xapp-", async (token) => void (await slackApi(token, base, deps.sleep)("apps.connections.open", {})), say, entered, keyboard);
    say("3. Under Install App, install the app to your workspace.");
    say("4. Copy the User OAuth Token from the same page.");
    const userToken = await ask(read, "   Paste the user token (xoxp-…, hidden): ", "xoxp-", async (token) => {
      const { user_id } = await slackApi(token, base, deps.sleep)("auth.test", {});
      if (user_id !== owner.slackUserId) throw new Error(`it belongs to ${user_id}, not to slack.userId ${owner.slackUserId}`);
    }, say, entered, keyboard);
    await deps.secrets.write(appSecret, `${JSON.stringify({ appToken, userToken }, null, 2)}\n`);
  } catch (error) {
    if (error instanceof Interrupted) return say(`Stopped. Nothing was saved. Run hedge slack-trigger setup again.`), 130;
    throw error;
  }
  say("Saved both tokens where only you can read them. A running Slack trigger starts again with them within a minute.");
  return 0;
}

async function ask(read: ReadSecret, prompt: string, prefix: string, verify: (token: string) => Promise<void>, say: (line: string) => void, entered: string[], keyboard: boolean): Promise<string> {
  const redact = (text: string) => {
    const secrets = [...entered].sort((a, b) => b.length - a.length).map((secret) => secret.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    return secrets.length ? text.replace(new RegExp(secrets.join("|"), "g"), "…") : text;
  };
  const refused = (reason: string) => {
    if (!keyboard) throw say(`   ${reason}.`), new Interrupted();
    say(`   ${reason}. Try again.`);
  };
  for (;;) {
    const token = await read(prompt);
    if (token) entered.push(token);
    if (!token.startsWith(prefix)) {
      refused(`That does not start with ${prefix}`);
      continue;
    }
    try {
      await verify(token);
      return token;
    } catch (error) {
      refused(`Slack did not accept it: ${redact((error as Error).message)}`);
    }
  }
}

async function checkApp(owner: Owner, deps: SlackCommandDeps): Promise<number> {
  try {
    const { userToken } = slackApp(await deps.secrets.read(appSecret));
    const answer = await slackApi(userToken, deps.slackBase ?? slackApiBase, deps.sleep)("auth.test", {});
    if (answer.user_id !== owner.slackUserId) return deps.print(`The saved user token belongs to ${answer.user_id}, not to slack.userId ${owner.slackUserId}.`), 1;
    deps.print(`The Slack app answers for ${owner.slackUserId}.`);
    return 0;
  } catch (error) {
    deps.print(`The Slack app is not set up: ${(error as Error).message}`);
    return 1;
  }
}

async function launchFromStdin(deps: SlackCommandDeps): Promise<number> {
  const request = JSON.parse(await deps.readStdin()) as Partial<LaunchRequest>;
  if (typeof request.title !== "string" || typeof request.prompt !== "string" || typeof request.commandId !== "string") throw new Error("hedge slack-trigger launch reads {\"title\", \"prompt\", \"commandId\"} as JSON on standard input");
  const launched = await launchHere(deps.threads, roomHere(deps))({ title: request.title, prompt: request.prompt, commandId: request.commandId, replay: request.replay === true, ...(typeof request.modelRole === "string" ? { modelRole: request.modelRole } : {}) });
  if ("failed" in launched) return deps.print(JSON.stringify({ failed: launched.failed, ...(launched.reachedT3 ? { reachedT3: true } : {}), ...(launched.noRoom ? { noRoom: true } : {}) })), 1;
  deps.print(JSON.stringify({ threadId: launched.threadId, ...(launched.url ? { url: launched.url } : {}) }));
  return 0;
}
