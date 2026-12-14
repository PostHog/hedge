import { existsSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { recordSlackFollowUp } from "../../base/lib/slack-started.ts";
import { freeBytes, startRoom } from "../../base/lib/disk.ts";
import { optionalStringSetting } from "../../base/lib/settings.ts";
import { readLinkedThread, runT3CliAsync, sendLinkedMessage, steerScopes, steerThread, T3ToolError, withT3Session, type T3HttpClient } from "../../../src/integrations/t3/index.ts";
import { readLinkedOpenWork, readOpenWork, type OpenWork } from "../../orchestration/lib/activity.ts";
import { readEachMachine, readMachines, type Machine } from "../../orchestration/lib/machines.ts";
import { peerEnvironmentOf } from "../../hub/lib/peers.ts";
import { catalogLimits, catalogOf, routeKeyOf, routeOf, threadCatalog, titleCheck, type CatalogReader, type Delivery, type ShortcutDeps } from "./shortcut.ts";
import { isKeptForBoxes, isNodeName } from "../../../src/hub/names.ts";
import type { Secrets, Threads } from "../../../src/sdk/index.ts";
import { launchHere, launchOnBox, launchOnNodes, realTimer, spawnRun, titleWaitMs, openOnlyFlag, usagePrefix, type Launch, type LaunchRequest, type Run, type Send, type SendRequest, type Timer } from "./launch.ts";
import { isReadOnlyUserGrant, scopesBeyondReading } from "../../../slack-router/scopes.ts";
import { ackEmoji, clockSkewMs } from "./marker.ts";
import { authTest, slackApiBase, type Sleep } from "./slack.ts";
import { Interrupted, secretReader, type ReadSecret, type SecretReader } from "./secret.ts";
import { mentionPager, pagerSettingsProblem, type Page, type Pager, type PagerSettings } from "./pager.ts";
import { restoreSlackStarts, upgradeOwnAppState, takeTurn, trustStoredTokens, UnsafeTriggerState, type Capture, type Owner, type Share, type Shared, type Upgrade } from "./trigger.ts";
import { checkedPairing, liveGrant, sharedLink, sharedSecret, shownTeam, shownUser, type Deadline, type Link, type PairingSettings, type SharedLinkDeps } from "./shared-link.ts";
import { pairAgain, pairWithRouter, PairingEnded, routerAddress, type Pairing as RouterGrant, type PairingEvent, type Refusal } from "./router-client.ts";
import { codeFiles, type CodeFiles } from "./code-file.ts";
import { tryLock } from "../../../src/lock.ts";
import { bunScript } from "../../../src/runner/bun.ts";
import { grantHint, readGatewayClient, type Fetch } from "../../mcp-gateway/lib/client.ts";
import { openRoute } from "../../mcp-gateway/lib/route.ts";
import { NoGatewayKey, type SlackMcp } from "./pager-search.ts";
import type { OpenSlack } from "./thread-read.ts";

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
  slackDeadline?: Deadline;
  now?: () => number;
  stop?: AbortSignal;
  pager?: PagerSettings;
  fetch?: Fetch;
  onHub: boolean;
  exit?: (code: number) => void;
};

export const usage = `${usagePrefix} pair [--agent] | check | launch | title | send [${openOnlyFlag}]`;

const oldAppSecret = ".config/hedge/secrets/slack/app";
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

function memberIdOf(deps: Pick<SlackCommandDeps, "slackUserId">): string {
  const slackUserId = deps.slackUserId();
  if (!memberId.test(slackUserId)) throw new Error(`slack.userId is not a Slack member ID such as U012ABCDEF. Set it with hedge set slack.userId=<your member ID>.`);
  return slackUserId;
}

export async function ownerOf(deps: Pick<SlackCommandDeps, "slackUserId" | "slackEmoji">, run: Run): Promise<Owner> {
  const slackUserId = memberIdOf(deps);
  const emoji = emojiName(deps.slackEmoji(), "slack.emoji");
  const name = (await run(["git", "config", "--get", "user.name"])).stdout.trim();
  if (!name) throw new Error("Git has no user.name, which names you in the threads Slack starts. Run hedge apply after gh auth login, so Hedge sets your Git identity.");
  return { name, slackUserId, emoji };
}

const reservedEmoji = new Map([[ackEmoji, "puts on a message when it starts a thread there"]]);

function notReserved(value: string, key: string): string {
  const name = value.trim().replace(/^:(.*):$/, "$1");
  const reserved = reservedEmoji.get(name);
  if (reserved) throw new Error(`${key} is ${name}, which Hedge ${reserved}, so it can't be a mark. Pick another emoji with hedge set ${key}=<name>.`);
  return name;
}

function emojiName(value: string, key: string): string {
  const name = notReserved(value, key);
  if (!emojiNamePattern.test(name)) throw new Error(`${key} is ${JSON.stringify(value)}, not a Slack emoji name such as eye or +1. Set it with hedge set ${key}=<name>.`);
  return name;
}

const captureEmojiOf = (deps: SlackCommandDeps, capturing: boolean) => (capturing ? emojiName : notReserved)(deps.slackCaptureEmoji?.() ?? "brain", "slack.captureEmoji");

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
  return launchHere(deps.threads, roomHere(deps), deps.home, sendHere(deps));
}

export const revokeDiagnostic = (exits: string[]) => `T3 auth session revoke failed: ${exits.join(", ")}`;

export const sendHere = (deps: Pick<SlackCommandDeps, "home" | "print">): Send => async (request) => {
  let dispatching = false;
  const watched = (client: T3HttpClient) => ({
    call: <T>(tag: string, payload: unknown, timeoutMs?: number) => {
      if (tag === "orchestration.dispatchCommand") dispatching = true;
      return client.call<T>(tag, payload, timeoutMs);
    },
  });
  return withT3Session((client) => steerThread(watched(client), request), { home: deps.home, scopes: steerScopes, runCli: runT3CliAsync, revokeFailed: (_failure, exits) => deps.print(revokeDiagnostic(exits)) })
    .catch((error: Error) => ({ failed: error.message, ...(dispatching ? { unknown: true as const } : { notSent: true as const }) }));
};

export async function slackTrigger(args: string[], deps: SlackCommandDeps): Promise<number> {
  const [mode = "", ...rest] = args;
  const flagged = rest.length === 1 && ((mode === "pair" && rest[0] === "--agent") || (mode === "send" && rest[0] === openOnlyFlag));
  const agent = flagged && mode === "pair";
  if ((rest.length && !flagged) || !["pair", "check", "launch", "title", "send"].includes(mode)) return deps.print(usage), 2;
  if ((mode === "launch" || mode === "send") && deps.env?.T3CODE_THREAD_ID !== undefined) return deps.print("Only the Slack listener can launch or resume a Slack thread."), 1;
  if (mode === "launch") return launchFromStdin(deps);
  if (mode === "title") return titleFromStdin(deps);
  if (mode === "send") return sendFromStdin(deps, flagged);
  if (mode === "pair") return pairSharedApp(deps, agent);
  captureEmojiOf(deps, !!captureHandler(deps.env, deps.run ?? spawnRun));
  emojiName(deps.slackEmoji(), "slack.emoji");
  return checkPairing(deps);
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

function slackMcpFor(deps: SlackCommandDeps, stop: AbortSignal): SlackMcp {
  return async () => {
    const reach = await readGatewayClient(deps.home, {}).catch(() => undefined);
    if (!reach) throw new NoGatewayKey(`This machine has no MCP gateway key. ${grantHint}`);
    return openRoute({ gateway: { url: reach.baseUrl.replace(/\/mcphub$/, ""), credential: reach.token }, fetch: deps.fetch ?? fetch, signal: stop }, "slack", "hedge-mention-pager");
  };
}

function gatewaySlack(deps: SlackCommandDeps, stop: AbortSignal, client: string): OpenSlack {
  return async () => {
    const reach = await readGatewayClient(deps.home, {}).catch(() => undefined);
    if (!reach) throw new Error(`this machine has no MCP gateway key. ${grantHint}`);
    return openRoute({ gateway: { url: reach.baseUrl.replace(/\/mcphub$/, ""), credential: reach.token }, fetch: deps.fetch ?? fetch, signal: stop }, "slack", client);
  };
}

type Logged = { owner: Owner; now: () => number; log: (line: string) => void };

async function localEnvironment(client: T3HttpClient): Promise<string | undefined> {
  const answer = await client.get<{ environmentId?: unknown }>("/.well-known/t3/environment").catch(() => undefined);
  return typeof answer?.environmentId === "string" ? answer.environmentId : undefined;
}

const approvalCodes = new Set(["approval_required", "runtime_mode_escalation_denied"]);
const rejectedCodes = new Set(["invalid_params", "invalid_arguments", "invalid_request", "capability_denied", "not_found", "thread_not_found", "validation_error"]);
export const linkedFailure = (error: unknown): Delivery => {
  if (!(error instanceof T3ToolError)) return { failed: "linked send failed", unknown: true };
  if (approvalCodes.has(error.code)) return { failed: "linked send refused", notSent: true, approval: true };
  return rejectedCodes.has(error.code) ? { failed: "linked send refused", notSent: true } : { failed: "linked send failed", unknown: true };
};

const withdrawn: Delivery = { revoked: "the sender withdrew the message before it was sent" };

async function sendLinked(client: T3HttpClient, environmentId: string, threadId: string, text: string, commandId: string, dispatching: () => void, beforeDispatch?: () => Promise<boolean>): Promise<Delivery> {
  const detail = await readLinkedThread(client, environmentId, { threadId, limit: 1, maxCharsPerItem: 1 }).then(
    (read) => read,
    (error: unknown) => (error instanceof T3ToolError && error.code === "thread_not_found" ? ("gone" as const) : ("unread" as const)),
  );
  if (detail === "gone") return { gone: "not found" };
  if (detail === "unread") return { failed: "linked read failed", notSent: true };
  if (detail.thread.settled || detail.thread.archived) return { gone: "settled" };
  if (beforeDispatch && !(await beforeDispatch())) return withdrawn;
  dispatching();
  return sendLinkedMessage(client, environmentId, threadId, text, "queue", `hedge-shortcut:${commandId}`).then((sent): Delivery => ({ sent: sent.delivery }), linkedFailure);
}

export function nodeOfEnvironment(home: string, nodes: string[], links: Machine["environment"][]): (environmentId: string) => string | undefined {
  const linked = links.flatMap((link) => (link ? [link] : []));
  const recorded = nodes.map((node) => [node, peerEnvironmentOf(home, node, linked)] as const);
  return (environmentId) => {
    const matches = recorded.filter(([, recordedId]) => recordedId === environmentId);
    return matches.length === 1 ? matches[0]![0] : undefined;
  };
}

function withinMs<T>(work: Promise<T>, ms: number, timer: Timer): Promise<T | undefined> {
  return new Promise((resolve) => {
    const limit = timer(() => resolve(undefined), ms);
    work.then((value) => (limit.cancel(), resolve(value)), () => (limit.cancel(), resolve(undefined)));
  });
}

export function catalogReader(deps: Pick<SlackCommandDeps, "home" | "print">, nodes: string[], revokeFailed: (failure: string, exits: string[]) => void, timer: Timer = realTimer): CatalogReader {
  return (answered, only) =>
    withT3Session(async (client) => {
      const machines = await readMachines(client, hostname());
      const nodeOf = nodeOfEnvironment(deps.home, nodes, machines.map((machine) => machine.environment));
      const keyed = machines.map((machine) => ({ machine, key: routeKeyOf(routeOf(machine.environment?.environmentId, nodeOf)) }));
      const chosen = only === undefined ? keyed : keyed.filter(({ key }) => key === only);
      if (only !== undefined && chosen.length === 0) answered({ key: only });
      await Promise.all(chosen.map(async ({ machine, key }) => {
        const reading = readEachMachine<{ work: OpenWork[]; localEnvironmentId?: string }>([machine], async () => ({ work: await readOpenWork(client), localEnvironmentId: await localEnvironment(client) }), async (environmentId) => ({ work: await readLinkedOpenWork(client, environmentId) }));
        const report = (await withinMs(reading, catalogLimits.machineMs, timer))?.[0];
        const read = catalogOf([report ? { ...report, environmentId: machine.environment?.environmentId } : { host: machine.host, environmentId: machine.environment?.environmentId, error: "did not answer in time" }], nodeOf);
        answered(read.unreachable.length ? { key } : { key, threads: read.threads });
      }));
    }, { home: deps.home, runCli: runT3CliAsync, revokeFailed });
}

export function shortcutsFor(deps: SlackCommandDeps, run: Run, { owner, now, log }: Logged): ShortcutDeps {
  const nodes = nodesOf(deps.env);
  const onNodes = launchOnNodes(nodes, run, () => 0);
  const statePath = triggerState(deps);
  const revokeFailed = (_failure: string, exits: string[]) => log(`Send to Hedge thread: ${revokeDiagnostic(exits)}`);
  return {
    owner, statePath, now, log,
    catalog: threadCatalog({ read: catalogReader(deps, nodes, revokeFailed), now, log, clean: titleCheck(statePath) }),
    send: async ({ route, threadId }, { commandId, text, beforeDispatch }) => {
      if (route.kind === "local") return sendHere({ home: deps.home, print: log })({ threadId, commandId, text, openOnly: true, beforeDispatch });
      if (route.kind === "node") return onNodes.send!({ where: route.node, threadId, commandId, text, openOnly: true, beforeDispatch });
      let dispatching = false;
      return withT3Session((client) => sendLinked(client, route.environmentId, threadId, text, commandId, () => void (dispatching = true), beforeDispatch), { home: deps.home, scopes: steerScopes, runCli: runT3CliAsync, revokeFailed })
        .catch((): Delivery => (dispatching ? { failed: "linked send failed", unknown: true } : { failed: "linked session failed", notSent: true }));
    },
  };
}

function pagerFor(deps: SlackCommandDeps, { owner, now, log }: Logged, run: Run, stop: AbortSignal): Pager | undefined {
  if (!deps.pager) return undefined;
  const problem = pagerSettingsProblem(deps.pager);
  if (problem) return log(`mention pager off: ${problem}`), undefined;
  log("mention pager on");
  return mentionPager({ ownerId: owner.slackUserId, settings: deps.pager, stateDir: deps.stateDir, home: deps.home, slackMcp: slackMcpFor(deps, stop), now, log, page: hedgePage(deps.env, run) });
}

const appName = (name: string) => `T3Code - ${name}`.slice(0, 35);
const messageKey = /^[A-Z0-9]{1,24}:\d{1,12}\.\d{1,9}(:(?:message|reaction|capture))?$/;
const shownKey = (key: string) => (messageKey.test(key) ? key : "(invalid message key)");
const shownKeys = (keys: string[]) => keys.map(shownKey).join(", ");
const cooldown = `wait ${clockSkewMs / 60_000} minutes after this upgrade, or up to ${(2 * clockSkewMs) / 60_000} when this hub's clock runs ahead of Slack's`;
const followsDropped = (keys: string[]) => `stopped following ${keys.length === 1 ? "1 saved thread" : `${keys.length} saved threads`} that your old Slack app saved, since only the shared Slack app updates saved threads now: ${cooldown}, then react with your capture emoji on ${keys.length === 1 ? "it" : "each"} again to follow ${keys.length === 1 ? "it" : "them"}: ${shownKeys(keys)}`;
const startsDropped = (keys: string[]) => `dropped ${keys.length === 1 ? "1 start" : `${keys.length} starts`} that your old Slack app queued, since only the shared Slack app starts threads now: mark ${keys.length === 1 ? "it" : "each"} again to start ${keys.length === 1 ? "it" : "them"}: ${shownKeys(keys)}`;

const mayRun = ({ key, box }: { key: string; box?: string }) => `${shownKey(key)}: your old Slack app may have started a T3 thread for this mark${box ? ` on ${box}` : ""}, but it lost T3's answer. Check T3 for that thread before you mark the message again. Before you do, ${cooldown}`;

async function tellOwnAppLeftovers(deps: SlackCommandDeps, { owner, now, log }: Logged, statePath: string) {
  if (existsSync(join(deps.home, oldAppSecret))) log(`Your old per-user Slack app secret is no longer used. Uninstall your ${appName(owner.name)} app in Slack to revoke its token, then delete ~/${oldAppSecret}.`);
  let upgrade: Upgrade;
  try {
    trustStoredTokens(statePath);
    upgrade = upgradeOwnAppState(statePath, now());
    await restoreSlackStarts(statePath, deps.home);
  } catch (error) {
    if (error instanceof UnsafeTriggerState) return log(error.message);
    throw error;
  }
  if (upgrade.unreadable) log(`the Slack trigger's saved state could not be read, so Hedge kept a copy at ${upgrade.unreadable} and starts with an empty state`);
  if (upgrade.follows.length) log(followsDropped(upgrade.follows));
  if (upgrade.starts.length) log(startsDropped(upgrade.starts));
  for (const uncertain of upgrade.uncertain) log(mayRun(uncertain));
}

const untilAborted = (signal: AbortSignal) => new Promise<void>((resolve) => (signal.aborted ? resolve() : signal.addEventListener("abort", () => resolve(), { once: true })));

type Signals = { on(signal: "SIGTERM" | "SIGINT", listener: () => void): unknown; off(signal: "SIGTERM" | "SIGINT", listener: () => void): unknown };

export async function listenUntilSignalled(deps: SlackCommandDeps, signals: Signals = process): Promise<void> {
  const signalled = new AbortController();
  const stop = () => signalled.abort();
  signals.on("SIGTERM", stop);
  signals.on("SIGINT", stop);
  try {
    await listen({ ...deps, stop: deps.stop ? AbortSignal.any([deps.stop, signalled.signal]) : signalled.signal });
  } finally {
    signals.off("SIGTERM", stop);
    signals.off("SIGINT", stop);
  }
}

export async function listen(deps: SlackCommandDeps): Promise<void> {
  const run = deps.run ?? spawnRun;
  const handler = captureHandler(deps.env, run);
  const capture = handler?.capture;
  const captureEmoji = captureEmojiOf(deps, !!capture);
  const owner = { ...(await ownerOf(deps, run)), ...(capture ? { captureEmoji } : {}) };
  const now = deps.now ?? Date.now;
  const log = (line: string) => deps.print(`${new Date(now()).toISOString()} ${line}`);
  const statePath = triggerState(deps);
  await tellOwnAppLeftovers(deps, { owner, now, log }, statePath);
  const stop = deps.stop ?? new AbortController().signal;
  const pager = pagerFor(deps, { owner, now, log }, run, stop);
  const active = new Set<Promise<void>>();
  const track = (work: Promise<void>, failed: (error: unknown) => void) => {
    const tracked = work.catch(failed).finally(() => active.delete(tracked));
    active.add(tracked);
  };
  const trigger = { owner, now, log, launch: launcher(deps, run), capture, share: handler?.share, statePath, stop };
  const shortcuts = shortcutsFor(deps, run, { owner, now, log });
  const slackMcp = gatewaySlack(deps, stop, "hedge-slack-trigger");
  let linkStop = new AbortController();
  let shared: Link | undefined;
  let reloading: Promise<void> | undefined;
  let attempt: { own: AbortController; seen: string } | undefined;
  const pairingNow = async () => JSON.stringify([await deps.secrets.read(sharedSecret).catch(() => "unreadable"), await deps.secrets.read("shared.renewal").catch(() => "unreadable")]);
  const linkDeps = (): SharedLinkDeps => {
    const own = linkStop;
    return { home: deps.home, secrets: deps.secrets, env: deps.env, stateDir: deps.stateDir, slackBase: deps.slackBase, sleep: deps.sleep, slackDeadline: deps.slackDeadline, every: deps.every, trigger, track, stop: AbortSignal.any([stop, own.signal]), halt: stop, slackMcp, shortcuts, repaired: () => void (own === linkStop && startReload(false)) };
  };
  const reload = async (retrying: boolean) => {
    linkStop.abort();
    await shared?.done;
    shared = undefined;
    if (stop.aborted) return;
    linkStop = new AbortController();
    const held = { own: linkStop, seen: await pairingNow() };
    attempt = held;
    try {
      shared = await sharedLink(linkDeps(), retrying);
    } finally {
      if (attempt === held) attempt = undefined;
    }
  };
  const startReload = (retrying: boolean) =>
    (reloading ??= reload(retrying)
      .catch(() => log("the shared Slack app passes no marks to this hub yet, because Hedge stopped on an unexpected error: it tries again every minute"))
      .finally(() => (reloading = undefined)));
  const interruptChanged = async () => {
    const held = attempt;
    if (!held || held.own.signal.aborted || (await pairingNow()) === held.seen || stop.aborted) return;
    log("the pairing with the shared Slack app changed: connecting with the new pairing");
    held.own.abort();
    await reloading;
    await startReload(false);
  };
  let minutes = 0;
  const minute = async () => {
    if (stop.aborted) return;
    if (pager) track(pager.check(), (error) => log(`mention pager: check failed: ${error}`));
    minutes += 1;
    if (reloading) return interruptChanged();
    const current = shared;
    if (!current) return void (await startReload(false));
    if (!current.retry && !(await current.changed())) return current.minute(minutes);
    if (reloading || stop.aborted) return;
    if (!current.retry) log("the pairing with the shared Slack app changed: connecting with the new pairing");
    await startReload(current.retry);
  };
  const stopMinutes = deps.every(() => track(minute(), (error) => log(`minute failed: ${error}`)), 60_000);
  try {
    await startReload(false);
    await untilAborted(stop);
  } finally {
    stopMinutes();
    linkStop.abort();
    await reloading;
    await shared?.done;
    while (active.size) await Promise.all(active);
  }
}

const setRouter = "Set it to your router's address with hedge set slack.router=https://router.example.com, then run hedge slack-trigger pair again.";

type PairingOutput = { report(event: PairingEvent & { codeFile?: string }): void; intro(line: string): void; paired(team: string, user: string): void; failed(refusal: Refusal): void };

const terminalOutput = (say: (line: string) => void): PairingOutput => ({
  intro: say,
  report(event) {
    if (event.step === "retry") return say(`   ${event.reason}${event.signInUrl ? ` ${event.signInUrl}` : ""}`);
    say(`1. Open this link and sign in to Slack as yourself before ${event.expiresAt}: ${event.signInUrl}`);
    say(`2. The page shows ${event.hub} and a pairing code. Copy the code and paste it here.`);
  },
  paired: (team, user) => say(`Paired with ${shownUser(user) ?? "your Slack account"} in ${shownTeam(team) ?? "your Slack workspace"}. Saved the shared app's token where only you can read it.`),
  failed: ({ cause, next }) => (say(`Pairing failed: ${cause}`), say(`Next: ${next}`)),
});

const agentOutput = (say: (line: string) => void, files?: CodeFiles): PairingOutput => ({
  intro: () => {},
  report: (event) => say(JSON.stringify({ ...event, ...(files ? { codeFile: files.next() } : {}) })),
  paired: (team, user) => say(JSON.stringify({ step: "paired", team: shownTeam(team) ?? null, user: shownUser(user) ?? null })),
  failed: ({ cause, next }) => say(JSON.stringify({ step: "failed", reason: cause, next })),
});

const unprepared = (error: NodeJS.ErrnoException): Refusal => ({ cause: `Hedge could not prepare the pairing's folder${error.code ? ` (${error.code})` : ""}.`, next: "Check that you can write to ~/.local/state/hedge/slack, then run hedge slack-trigger pair again." });
const unreadHandOver = "Hedge could not read the code that was handed over. Paste it again.";
const handOverRule = "Hedge reads only a regular file of your own user that you may read, with one link and at most 4 KiB, moved into place with one rename.";
const stopped: Refusal = { cause: "Stopped before the pairing finished.", next: pairAgain };

async function pairSharedApp(deps: SlackCommandDeps, agent: boolean): Promise<number> {
  const outputWith = (files?: CodeFiles) => (agent ? agentOutput(deps.print, files) : terminalOutput(deps.print));
  const refuse = (refusal: Refusal) => (outputWith().failed(refusal), 1);
  if (!deps.onHub) return refuse({ cause: "This machine is not your hub. Pairing runs on the hub, where the Slack trigger runs.", next: "Run hedge slack-trigger pair on your hub." });
  const setting = optionalStringSetting("slack.router", deps.env);
  if (!setting) return refuse({ cause: "slack.router has no value.", next: setRouter });
  const router = routerAddress(setting);
  if (!router) return refuse({ cause: "slack.router is not an https:// address without a user name, password, query or fragment.", next: setRouter });
  let lock: ReturnType<typeof tryLock>;
  try {
    lock = tryLock(join(deps.stateDir, "pair.lock"));
  } catch (error) {
    return refuse(unprepared(error as NodeJS.ErrnoException));
  }
  if (!lock) return refuse({ cause: "Another hedge slack-trigger pair runs on this hub.", next: "Let it finish, or stop it, then run hedge slack-trigger pair again." });
  let files: CodeFiles | undefined;
  try {
    files = agent ? codeFiles(deps.stateDir, deps.sleep ?? Bun.sleep, (codeFile) => deps.print(JSON.stringify({ step: "retry", reason: unreadHandOver, handOver: handOverRule, codeFile }))) : undefined;
  } catch (error) {
    lock.release();
    return refuse(unprepared(error as NodeJS.ErrnoException));
  }
  const output = outputWith(files);
  const reader = files ? { read: files.read, close: files.close } : deps.readSecret ? { read: deps.readSecret, close: () => {} } : (deps.terminal ?? secretReader)();
  let saving = false;
  let signalled = false;
  const stop = () => {
    if (saving || signalled) return;
    signalled = true;
    closeQuietly(reader);
    output.failed(stopped);
    (deps.exit ?? process.exit)(130);
  };
  if (files) process.on("SIGTERM", stop).on("SIGINT", stop);
  output.intro(`Hedge pairs this hub with the shared Slack app at ${router.origin}, so the app passes your Slack marks to it.`);
  try {
    const paired = await pairWithRouter({ router, label: hostname(), report: output.report, readCode: () => reader.read("   Pairing code: ") });
    const checked = await checkedWithSlack(paired, deps);
    if ("cause" in checked) return output.failed(checked), 1;
    saving = true;
    const saved = await deps.secrets.write(sharedSecret, `${JSON.stringify({ router: router.origin, ...paired, scopes: checked.scopes }, null, 2)}\n`).then(() => true as const, (error: NodeJS.ErrnoException) => error);
    if (saved !== true) return output.failed({ cause: `Hedge could not save the pairing${saved.code ? ` (${saved.code})` : ""}.`, next: "Check that you can write to ~/.config/hedge/secrets/slack, then run hedge slack-trigger pair again." }), 1;
    output.paired(paired.team, paired.user);
    return 0;
  } catch (error) {
    if (error instanceof Interrupted) return signalled || output.failed(stopped), 130;
    if (error instanceof PairingEnded) return output.failed({ cause: error.message, next: error.next }), 1;
    return output.failed({ cause: `Hedge stopped on an unexpected error${errorCode(error)}.`, next: pairAgain }), 1;
  } finally {
    if (files) process.off("SIGTERM", stop).off("SIGINT", stop);
    closeQuietly(reader);
    lock.release();
  }
}

const errorCode = (error: unknown) => {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === "string" && /^E[A-Z]{2,15}$/.test(code) ? ` (${code})` : "";
};

function closeQuietly(reader: { close(): void }) {
  try {
    reader.close();
  } catch {}
}

const shownScopes = (scopes: string[]) => {
  const named = scopes.filter((scope) => /^[a-z_]{1,30}:[a-z_.]{1,30}$/.test(scope));
  return named.length === scopes.length ? named.join(", ") : [...named, "other scopes"].join(", ");
};

async function checkedWithSlack(paired: RouterGrant, deps: SlackCommandDeps): Promise<Refusal | { scopes: string[] }> {
  const shown = await authTest(paired.userToken, deps.slackBase ?? slackApiBase, deps.sleep).catch((error: Error) => error);
  if (shown instanceof Error || shown.answer.ok !== true) return { cause: "Slack did not confirm the token from the sign-in.", next: pairAgain };
  if (shown.answer.team_id !== paired.team || shown.answer.user_id !== paired.user) return { cause: `Slack did not confirm that the token belongs to ${shownUser(paired.user) ?? "the Slack account that signed in"}${shownTeam(paired.team) ? ` in ${shownTeam(paired.team)}` : ""}.`, next: pairAgain };
  const writes = isReadOnlyUserGrant(shown.scopes) ? undefined : scopesBeyondReading(shown.scopes ?? []);
  if (writes) return { cause: `${writes.length ? `Slack lets the shared app also use ${shownScopes(writes)} as you` : "Slack did not say that the shared app may read your reactions and nothing more"}. Hedge pairs only with a shared app that just reads, because one that can post or react as you could fake your marks.`, next: "Remove the app from your Slack apps, and ask the router's operator to update the router. Then run hedge slack-trigger pair again." };
  return { scopes: shown.scopes ?? [] };
}

const pairingSettings = (deps: SlackCommandDeps): PairingSettings => ({ router: optionalStringSetting("slack.router", deps.env), userId: memberIdOf(deps), botId: optionalStringSetting("slack.sharedBotId", deps.env) });

const readRenewal = (deps: SlackCommandDeps) => deps.secrets.read("shared.renewal").catch(() => undefined);

async function checkPairing(deps: SlackCommandDeps): Promise<number> {
  const saved = await deps.secrets.read(sharedSecret).catch(() => "unreadable");
  const checked = await checkedPairing(saved, pairingSettings(deps), await readRenewal(deps));
  if ("problem" in checked) return deps.print(`The shared Slack app passes no marks to this hub, because ${checked.problem}.`), 1;
  const grant = await liveGrant(checked.pairing, deps.slackBase, deps.sleep);
  if ("unreachable" in grant) return deps.print("Hedge could not verify the pairing's token with Slack. Run hedge slack-trigger check again later."), 1;
  if ("refused" in grant) return deps.print(`${grant.refused}. Run hedge slack-trigger pair on this hub.`), 1;
  const user = shownUser(checked.pairing.user);
  const team = shownTeam(checked.pairing.team);
  deps.print(`The shared Slack app answers for ${user ?? "you"}${team ? ` in ${team}` : ""}, and its token only reads.`);
  return 0;
}

async function launchFromStdin(deps: SlackCommandDeps): Promise<number> {
  const request = JSON.parse(await deps.readStdin()) as Partial<LaunchRequest>;
  if (typeof request.title !== "string" || typeof request.prompt !== "string" || typeof request.commandId !== "string") throw new Error("hedge slack-trigger launch reads {\"title\", \"prompt\", \"commandId\"} as JSON on standard input");
  const launched = await launchHere(deps.threads, roomHere(deps), deps.home)({ title: request.title, prompt: request.prompt, commandId: request.commandId, replay: request.replay === true, ...(typeof request.modelRole === "string" ? { modelRole: request.modelRole } : {}) });
  if ("failed" in launched) return deps.print(JSON.stringify({ failed: launched.failed, ...(launched.reachedT3 ? { reachedT3: true } : {}), ...(launched.noRoom ? { noRoom: true } : {}) })), 1;
  deps.print(JSON.stringify({ threadId: launched.threadId, ...(launched.url ? { url: launched.url } : {}) }));
  return 0;
}

async function sendFromStdin(deps: SlackCommandDeps, openOnlyFlagged: boolean): Promise<number> {
  const { threadId, commandId, text, openOnly } = JSON.parse(await deps.readStdin()) as Partial<SendRequest>;
  if (typeof threadId !== "string" || !threadId || typeof commandId !== "string" || !commandId || typeof text !== "string") throw new Error("hedge slack-trigger send reads {\"threadId\", \"commandId\", \"text\"} as JSON on standard input");
  if (!openOnlyFlagged && openOnly !== true) await recordSlackFollowUp(deps.home, threadId);
  const answer = await sendHere(deps)({ threadId, commandId, text, ...(openOnlyFlagged || openOnly === true ? { openOnly: true as const } : {}) });
  deps.print(JSON.stringify(answer));
  return "failed" in answer ? 1 : 0;
}

async function titleFromStdin(deps: SlackCommandDeps): Promise<number> {
  const { threadId } = JSON.parse(await deps.readStdin()) as { threadId?: unknown };
  if (typeof threadId !== "string" || !threadId) throw new Error("hedge slack-trigger title reads {\"threadId\"} as JSON on standard input");
  deps.print(JSON.stringify({ title: await deps.threads.title({ id: threadId, waitMs: titleWaitMs }) }));
  return 0;
}
