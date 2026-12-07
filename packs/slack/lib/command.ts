import { hostname } from "node:os";
import { join } from "node:path";
import { freeBytes, startRoom } from "../../base/lib/disk.ts";
import { optionalStringSetting } from "../../base/lib/settings.ts";
import { isKeptForBoxes, isNodeName } from "../../../src/hub/names.ts";
import type { Secrets, Threads } from "../../../src/sdk/index.ts";
import { launchHere, launchOnBox, launchOnNodes, spawnRun, titleWaitMs, type Launch, type LaunchRequest, type Run } from "./launch.ts";
import { isReadOnlyUserGrant, scopesBeyondReading } from "../../../slack-router/scopes.ts";
import { ackEmoji, capturedEmoji, capturingEmoji } from "./marker.ts";
import { authTest, manifest, manifestLink, serve, slackApi, slackApiBase, slackApp, type Sleep } from "./slack.ts";
import { Interrupted, secretReader, type ReadSecret, type SecretReader } from "./secret.ts";
import { mentionPager, pagerSettingsProblem, type Page, type Pager, type PagerSettings } from "./pager.ts";
import { followMinutes, handleTrigger, retryPending, syncFollowed, takeTurn, triggerOf, ownAppFollows, unownedFollows, type Capture, type Owner, type Share, type Shared, type TriggerDeps } from "./trigger.ts";
import { sharedSourceMode } from "./source-mode.ts";
import { sharedLink, sharedSecret } from "./shared-link.ts";
import { pairAgain, pairWithRouter, PairingEnded, routerAddress, type Pairing, type PairingEvent, type Refusal } from "./router-client.ts";
import { codeFiles, type CodeFiles } from "./code-file.ts";
import { tryLock } from "../../../src/lock.ts";
import { bunScript } from "../../../src/runner/bun.ts";
import { grantHint, readGatewayClient, type Fetch } from "../../mcp-gateway/lib/client.ts";
import { openRoute } from "../../mcp-gateway/lib/route.ts";
import { SearchFailure, type SlackMcp } from "./pager-search.ts";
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
  now?: () => number;
  stop?: AbortSignal;
  pager?: PagerSettings;
  fetch?: Fetch;
  onHub: boolean;
  exit?: (code: number) => void;
};

export const usage = "Usage: hedge slack-trigger manifest | setup | pair [--agent] | check | launch | title";

export const appSecret = "app";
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

export async function ownerOf(deps: Pick<SlackCommandDeps, "slackUserId" | "slackEmoji">, run: Run, sharedOn = false): Promise<Owner> {
  const slackUserId = deps.slackUserId();
  if (!memberId.test(slackUserId)) throw new Error(`slack.userId is ${JSON.stringify(slackUserId)}, not a Slack member ID such as U012ABCDEF. Set it with hedge set slack.userId=<your member ID>.`);
  const emoji = emojiName(deps.slackEmoji(), "slack.emoji", sharedOn);
  const name = (await run(["git", "config", "--get", "user.name"])).stdout.trim();
  if (!name) throw new Error("Git has no user.name, which names your Slack app. Run hedge apply after gh auth login, so Hedge sets your Git identity.");
  return { name, slackUserId, emoji };
}

const reservedEmoji = new Map([
  [capturingEmoji, "shows on a message while it saves a capture"],
  [ackEmoji, "puts on a message when it starts a thread there"],
]);
const reservedWhileShared = new Map([[capturedEmoji, "puts on a message when it saved a capture with slack.sharedSource on"]]);

function notReserved(value: string, key: string, sharedOn = false): string {
  const name = value.trim().replace(/^:(.*):$/, "$1");
  const reserved = reservedEmoji.get(name) ?? (sharedOn ? reservedWhileShared.get(name) : undefined);
  if (reserved) throw new Error(`${key} is ${name}, which Hedge ${reserved}, so it can't be a mark. Pick another emoji with hedge set ${key}=<name>.`);
  return name;
}

function emojiName(value: string, key: string, sharedOn = false): string {
  const name = notReserved(value, key, sharedOn);
  if (!emojiNamePattern.test(name)) throw new Error(`${key} is ${JSON.stringify(value)}, not a Slack emoji name such as eye or +1. Set it with hedge set ${key}=<name>.`);
  return name;
}

const captureEmojiOf = (deps: SlackCommandDeps, capturing: boolean, sharedOn = false) => (capturing ? emojiName : notReserved)(deps.slackCaptureEmoji?.() ?? "brain", "slack.captureEmoji", sharedOn);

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

export async function slackTrigger(args: string[], deps: SlackCommandDeps & { sharedSource?: unknown }): Promise<number> {
  const [mode = "", ...rest] = args;
  const agent = mode === "pair" && rest.length === 1 && rest[0] === "--agent";
  if ((rest.length && !agent) || !["manifest", "setup", "pair", "check", "launch", "title"].includes(mode)) return deps.print(usage), 2;
  const run = deps.run ?? spawnRun;
  if (mode === "launch") return launchFromStdin(deps);
  if (mode === "title") return titleFromStdin(deps);
  if (mode === "pair") return pairSharedApp(deps, agent);
  const sharedOn = deps.sharedSource === "on";
  if (mode === "check") captureEmojiOf(deps, !!captureHandler(deps.env, run), sharedOn);
  const owner = await ownerOf(deps, run, sharedOn);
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

async function slackMcpFor(deps: SlackCommandDeps, log: (line: string) => void, stop: AbortSignal): Promise<SlackMcp | undefined> {
  const noKey = `this machine has no MCP gateway key. ${grantHint}`;
  const client = () => readGatewayClient(deps.home, {}).catch(() => undefined);
  if (!(await client())) return log(`mention pager: the mention search beside Socket Mode is off: ${noKey}`), undefined;
  return async () => {
    const reach = await client();
    if (!reach) throw new SearchFailure(`The mention search cannot run: ${noKey}`);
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

async function pagerFor(deps: SlackCommandDeps, trigger: TriggerDeps, run: Run, stop: AbortSignal): Promise<Pager | undefined> {
  if (!deps.pager) return undefined;
  const problem = pagerSettingsProblem(deps.pager);
  if (problem) return trigger.log(`mention pager off: ${problem}`), undefined;
  trigger.log("mention pager on");
  const slackMcp = await slackMcpFor(deps, trigger.log, stop);
  return mentionPager({ ownerId: trigger.owner.slackUserId, settings: deps.pager, stateDir: deps.stateDir, home: deps.home, slack: trigger.slack, now: trigger.now, log: trigger.log, page: hedgePage(deps.env, run), ...(slackMcp ? { slackMcp } : {}) });
}

export async function listen(deps: SlackCommandDeps & { sharedSource: unknown }): Promise<void> {
  const run = deps.run ?? spawnRun;
  const mode = sharedSourceMode(deps.sharedSource);
  const ownAppTriggers = mode !== "on";
  const handler = captureHandler(deps.env, run);
  const capture = handler?.capture;
  const captureEmoji = captureEmojiOf(deps, !!capture, mode === "on");
  const owner = { ...(await ownerOf(deps, run, mode === "on")), ...(capture ? { captureEmoji } : {}) };
  const now = deps.now ?? Date.now;
  const log = (line: string) => deps.print(`${new Date(now()).toISOString()} ${line}`);
  const saved = await deps.secrets.read(appSecret);
  const { appToken, userToken } = slackApp(saved);
  const replaced = new AbortController();
  const stop = deps.stop ? AbortSignal.any([deps.stop, replaced.signal]) : replaced.signal;
  const trigger: TriggerDeps = { owner, now, log, slack: slackApi(userToken, deps.slackBase, deps.sleep), launch: launcher(deps, run), capture, share: handler?.share, statePath: triggerState(deps), stop };
  if (!ownAppTriggers) log("slack.sharedSource is on: the shared Slack app starts your threads, and this app only feeds the mention pager");
  const frozen = !ownAppTriggers && owner.captureEmoji ? unownedFollows(trigger.statePath) : [];
  const ownApps = !ownAppTriggers && owner.captureEmoji ? ownAppFollows(trigger.statePath) : [];
  if (ownApps.length) log(`${ownApps.length === 1 ? "1 saved thread was" : `${ownApps.length} saved threads were`} saved last by your own Slack app, so ${ownApps.length === 1 ? "it stops" : "they stop"} updating while slack.sharedSource is on, and ${ownApps.length === 1 ? "updates" : "update"} again with slack.sharedSource off: ${ownApps.join(", ")}`);
  if (frozen.length) log(`${frozen.length === 1 ? "1 saved thread was" : `${frozen.length} saved threads were`} saved before saved threads named their owner, so ${frozen.length === 1 ? "it stops" : "they stop"} updating: react with :${owner.captureEmoji}: on ${frozen.length === 1 ? "it" : "each"} again to resume ${frozen.length === 1 ? "it" : "them"}: ${frozen.join(", ")}`);
  const pager = await pagerFor(deps, trigger, run, stop);
  const active = new Set<Promise<void>>();
  const track = (work: Promise<void>, failed: (error: unknown) => void) => {
    const tracked = work.catch(failed).finally(() => active.delete(tracked));
    active.add(tracked);
  };
  const shared = mode === "off" ? undefined : await sharedLink({ mode, home: deps.home, secrets: deps.secrets, env: deps.env, stateDir: deps.stateDir, slackBase: deps.slackBase, sleep: deps.sleep, every: deps.every, trigger, track, stop, slackMcp: gatewaySlack(deps, stop, "hedge-slack-trigger") });
  let minutes = 0;
  const minute = async () => {
    if (stop.aborted) return;
    if ((await deps.secrets.read(appSecret)) !== saved) {
      log("the Slack app changed: stopping, so the service starts again with it");
      return replaced.abort();
    }
    if (await shared?.changed()) {
      log("the pairing with the shared Slack app changed: stopping, so the service starts again with it");
      return replaced.abort();
    }
    if (pager) track(pager.check(), (error) => log(`mention pager: check failed: ${error}`));
    minutes += 1;
    if (ownAppTriggers && minutes % followMinutes === 0) track(syncFollowed(trigger), (error) => log(`saved thread sync failed: ${error}`));
    shared?.minute(minutes);
    await retryPending(trigger);
  };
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
    say(`2. The page shows ${event.hub} and six words. Paste the words here.`);
  },
  paired: (team, user) => say(`Paired with ${user} in ${team}. Saved the shared app's token where only you can read it.`),
  failed: ({ cause, next }) => (say(`Pairing failed: ${cause}`), say(`Next: ${next}`)),
});

const agentOutput = (say: (line: string) => void, files?: CodeFiles): PairingOutput => ({
  intro: () => {},
  report: (event) => say(JSON.stringify({ ...event, ...(files ? { codeFile: files.next() } : {}) })),
  paired: (team, user) => say(JSON.stringify({ step: "paired", team, user })),
  failed: ({ cause, next }) => say(JSON.stringify({ step: "failed", reason: cause, next })),
});

const unprepared = (error: NodeJS.ErrnoException): Refusal => ({ cause: `Hedge could not prepare the pairing's folder${error.code ? ` (${error.code})` : ""}.`, next: "Check that you can write to ~/.local/state/hedge/slack, then run hedge slack-trigger pair again." });
const unreadHandOver = "Hedge could not read the words that were handed over. Paste them again.";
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
    const paired = await pairWithRouter({ router, label: hostname(), report: output.report, readCode: () => reader.read("   The six words: ") });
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
    return output.failed({ cause: `Hedge stopped on an unexpected error: ${(error as Error).message}`, next: pairAgain }), 1;
  } finally {
    if (files) process.off("SIGTERM", stop).off("SIGINT", stop);
    closeQuietly(reader);
    lock.release();
  }
}

function closeQuietly(reader: { close(): void }) {
  try {
    reader.close();
  } catch {}
}

async function checkedWithSlack(paired: Pairing, deps: SlackCommandDeps): Promise<Refusal | { scopes: string[] }> {
  const shown = await authTest(paired.userToken, deps.slackBase ?? slackApiBase, deps.sleep).catch((error: Error) => error);
  if (shown instanceof Error || shown.answer.ok !== true) return { cause: "Slack did not confirm the token from the sign-in.", next: pairAgain };
  if (shown.answer.team_id !== paired.team || shown.answer.user_id !== paired.user) return { cause: `Slack did not confirm that the token belongs to ${paired.user} in ${paired.team}.`, next: pairAgain };
  const writes = isReadOnlyUserGrant(shown.scopes) ? undefined : scopesBeyondReading(shown.scopes ?? []);
  if (writes) return { cause: `${writes.length ? `Slack lets the shared app also use ${writes.join(", ")} as you` : "Slack did not say that the shared app may read your reactions and nothing more"}. Hedge pairs only with a shared app that just reads, because one that can post or react as you could fake your marks.`, next: "Remove the app from your Slack apps, and ask the router's operator to update the router. Then run hedge slack-trigger pair again." };
  return { scopes: shown.scopes ?? [] };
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

async function titleFromStdin(deps: SlackCommandDeps): Promise<number> {
  const { threadId } = JSON.parse(await deps.readStdin()) as { threadId?: unknown };
  if (typeof threadId !== "string" || !threadId) throw new Error("hedge slack-trigger title reads {\"threadId\"} as JSON on standard input");
  deps.print(JSON.stringify({ title: await deps.threads.title({ id: threadId, waitMs: titleWaitMs }) }));
  return 0;
}
