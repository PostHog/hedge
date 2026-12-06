import { basename, join } from "node:path";
import { fetchKeyCommand, keyHelper } from "../adapters/provider-config/proxy-route.ts";
import { noForwards, onHost } from "../hub/ssh.ts";
import { profileFile } from "../legacy.ts";
import type { AiPlan, KnownMachine, ProfileFile } from "../pack/types.ts";
import { isMacMember, loadProfile, ProfileMoved, pullProfile, saveAnswers } from "../profile/profile.ts";
import type { Machine } from "./commands.ts";
import { tellHub } from "./devbox.ts";
import { privateOrigin, pushAnswers, saveTarget } from "./profile.ts";
import type { Step } from "./runner.ts";
import type { Terminal } from "./terminal.ts";

export type Members = Pick<ProfileFile, "hub" | "devboxes" | "systems">;

export type Joiner = Pick<KnownMachine, "os" | "role" | "name">;

export type JoinContext = {
  terminal: Terminal;
  machine: Machine;
  bound: HubBinding;
  self(): Joiner;
  named(name: string): Promise<void>;
  profileDir(): string | undefined;
  servesModels(): boolean;
};

export const joinId = "join-hub";
export const keyId = "hub-proxy-key";
export const tookId = "hub-took";

/** The step id of joining this hub, so a profile that moves to another hub joins that one again. */
export const joinedId = (hub: string) => `${joinId}:${hub}`;

const hubAnswerLimitMs = 2 * 60_000;
const keyLimitMs = 2 * 60_000;
const movedFrom = (hub: string) => `your profile's hub changed from ${hub} while setup ran. Run hedge setup again to join the hub it names now.`;
const changedWhile = (hub: string) => `your profile changed while setup ran, so setup stopped here and sends nothing to your hub, ${hub}. Run hedge setup again.`;
const ownName = "Give this Mac its own name with hedge setup --name <name>, such as your-name-mac, then run it again.";

/** The hub this Mac joins: the profile's hub, unless this machine is not a Mac or is that hub, as hedge hub here saved. */
export function hubToJoin(members: Members | undefined, self: Joiner): string | undefined {
  const hub = members?.hub;
  if (!hub || self.os !== "darwin" || (self.role === "hub" && self.name === hub)) return undefined;
  return hub;
}

export function nameProblem(members: Members, name: string | undefined): string | undefined {
  if (!name) return `Hedge cannot tell this Mac's name from its host name. ${ownName}`;
  if (name === members.hub) return `${name} is the name of your hub, so this Mac cannot join under it. When this Mac is your hub, run hedge apply here, which saves its hub role, then run hedge setup again. Otherwise: ${ownName}`;
  const linux = members.systems?.[name] === "linux" || (Boolean(members.devboxes?.includes(name)) && members.systems?.[name] !== "darwin");
  if (linux) return `${name} is a Linux machine in your profile, and Hedge leaves it as it is. ${ownName}`;
  return undefined;
}

export type HubBinding = { hub: string; holds(): Promise<void> };

export function bindHub(machine: Machine, hub: string, self: () => Joiner, profileDir: () => string | undefined): HubBinding {
  let pinned: Revision | undefined;
  return {
    hub,
    async holds() {
      const dir = profileDir();
      if (!dir) throw new Error(movedFrom(hub));
      const seen = await revision(machine, dir);
      if (pinned) {
        if (seen?.head !== pinned.head || seen.text !== pinned.text) throw new Error(changedWhile(hub));
        return;
      }
      if (!seen || hubToJoin(JSON.parse(seen.text) as Members, self()) !== hub) throw new Error(movedFrom(hub));
      pinned = seen;
    },
  };
}

type Revision = { head: string; text: string };

async function revision(machine: Machine, dir: string): Promise<Revision | undefined> {
  const head = () => machine.exec(["git", "-C", dir, "rev-parse", "--verify", "-q", "HEAD"]).then((shown) => (shown.code === 0 ? shown.stdout.trim() : undefined));
  const before = await head();
  const file = Bun.file(profileFile(dir));
  const text = (await file.exists()) ? await file.text() : undefined;
  return before && text !== undefined && before === (await head()) ? { head: before, text } : undefined;
}

export function joinStep(context: JoinContext): Step {
  const { terminal, machine, bound } = context;
  const { hub } = bound;
  const moved = movedFrom(hub);
  const checked = async (dir: string) => {
    await pullProfile(dir);
    const profile = await loadProfile(dir);
    const self = context.self();
    if (hubToJoin(profile, self) !== hub) throw new Error(moved);
    const problem = nameProblem(profile, self.name);
    if (problem) throw new Error(problem);
    return { name: self.name! };
  };
  return {
    id: joinedId(hub),
    title: "Join your hub",
    minutes: 1,
    kind: "auto",
    async run() {
      const dir = context.profileDir();
      if (!dir) throw new Error("no profile to join the hub with yet");
      await checked(dir);
      await reachHub(machine, hub);
      await privateOrigin(machine, dir);
      const target = await saveTarget(machine, dir);
      const { name } = await checked(dir);
      if (!isMacMember((await published(machine, dir)) ?? {}, name)) {
        const committed = await saveAnswers(dir, (current) => {
          if (current.hub !== hub) throw new Error(moved);
          const problem = nameProblem(current, name);
          if (problem) throw new Error(problem);
          return { devboxes: [...(current.devboxes ?? []).filter((member) => member !== name), name], systems: { ...current.systems, [name]: "darwin" } };
        }).catch((error: unknown) => {
          throw error instanceof ProfileMoved ? new Error(changedWhile(hub)) : error;
        });
        await pushAnswers(machine, dir, target, committed);
      }
      await context.named(name);
      await bound.holds();
      terminal.print(`  ✓ This Mac, ${name}, is a member beside your hub, ${hub}, in your profile`);
      if (context.servesModels()) terminal.print("  ✓ Claude Code and Codex here use the hub's model proxy, so setup gets the hub's key for them after hedge apply, and asks for no Claude or ChatGPT sign-in on this Mac");
    },
  };
}

/** The profile on origin's branch, which every other machine reads; undefined before its first push. */
async function published(machine: Machine, dir: string): Promise<Members | undefined> {
  const shown = await machine.exec(["git", "-C", dir, "show", `@{upstream}:${basename(profileFile(dir))}`]);
  if (shown.code !== 0) return undefined;
  try {
    return JSON.parse(shown.stdout) as Members;
  } catch {
    return undefined;
  }
}

export function tookStep(context: Pick<JoinContext, "terminal" | "machine"> & { hub: string; name: string; later: boolean }): Step {
  const { terminal, machine, hub, name } = context;
  return {
    id: tookId,
    title: "Have the hub take this Mac",
    minutes: 2,
    kind: "auto",
    ...(context.later ? { later: true as const } : {}),
    async run() {
      if (await tellHub({ machine, terminal }, hub, name, "it lists this Mac beside it now")) return;
      throw new Error(`the hub, ${hub}, has not taken this Mac yet. Run hedge setup again to ask it once more.`);
    },
  };
}

async function reachHub(machine: Machine, hub: string) {
  const answer = await machine.exec(onHost(hub, ["hub", "status"], noForwards), { timeoutMs: hubAnswerLimitMs });
  if (answer.code === 255) throw new Error(`this Mac cannot reach your hub, ${hub}, over SSH, so setup does not list it in your profile yet. Make ssh ${hub} work here, such as with a Host ${hub} entry in ~/.ssh/config, then run hedge setup again.`);
  const lines = answer.output.split("\n").map((line) => line.trim());
  if (answer.code !== 0 || !lines.some((line) => /^This machine: .+, the hub\.$/.test(line)) || !lines.includes(`The hub: ${hub}.`)) throw new Error(`ssh ${hub} does not reach the hub of your profile: hedge hub status there does not say it is ${hub}, the hub. Point ssh ${hub} at your hub, then run hedge setup again.`);
}

const checksOf: Record<AiPlan, string[][]> = { claude: [[]], codex: [["codex"]], both: [[], ["codex"]] };

/** Takes the hub's proxy key over SSH once the tunnel to the hub is up, so the key goes only to the hub's proxy, then checks each agent of the plan reaches it. */
export function keyStep(context: Pick<JoinContext, "terminal" | "machine" | "bound"> & { engineRoot: string; plan: AiPlan; linked: boolean }): Step {
  const { terminal, machine, bound } = context;
  const { hub } = bound;
  const hedge = (args: string[], input?: string) => machine.exec([join(context.engineRoot, "hedge"), ...args], { timeoutMs: keyLimitMs, ...(input === undefined ? {} : { input }) });
  const lastLine = (output: string) => output.trim().split("\n").at(-1) || "it gave no reason";
  return {
    id: context.linked ? keyId : `${keyId}:unlinked`,
    title: "Get the hub's model proxy key",
    minutes: 1,
    kind: "auto",
    async run() {
      if (!context.linked) throw new Error("Hub links is off, so this Mac keeps no tunnel to the hub, and Claude Code and Codex here, which use only the hub's model proxy, stop. Turn Hub links on with hedge packs --workflows linked-hub=on, then run hedge setup again.");
      await bound.holds();
      const tunnel = await hedge(["hub-tunnel", "doctor"]);
      if (tunnel.code !== 0) throw new Error(`the tunnel to your hub, ${hub}, is not up, so this Mac does not send for the hub's model proxy key yet: ${lastLine(tunnel.output)}. Run hedge hub-tunnel doctor here to see why, then run hedge setup again.`);
      const fetched = await machine.exec(["ssh", ...noForwards, "-o", "BatchMode=yes", "-o", "ForwardAgent=no", hub, keyHelper], { timeoutMs: keyLimitMs });
      if (fetched.code !== 0) throw new Error(`this Mac could not read the model proxy key from your hub, ${hub}, over SSH. Run ${fetchKeyCommand(hub)} here, then run hedge setup again.`);
      await bound.holds();
      const connected = await hedge(["cli-proxy", "connect"], fetched.stdout);
      if (connected.code !== 0) throw new Error(`hedge cli-proxy connect did not take the hub's key: ${lastLine(connected.output)}. Run ${fetchKeyCommand(hub)} here, then run hedge setup again.`);
      for (const agent of checksOf[context.plan]) {
        const reached = await hedge(["cli-proxy", "check", ...agent]);
        if (reached.code !== 0) throw new Error(`${lastLine(reached.output)} Then run hedge setup again.`);
      }
      const agents = { claude: "Claude Code here reaches", codex: "Codex here reaches", both: "Claude Code and Codex here reach" }[context.plan];
      terminal.print(`  ✓ This Mac holds the model proxy key of your hub, ${hub}, and ${agents} the hub's model proxy`);
    },
  };
}
