import { join } from "node:path";
import { onHub, quote } from "../hub/ssh.ts";
import type { KnownMachine, ProfileFile } from "../pack/types.ts";
import { isMacMember, loadProfile, pullProfile, saveAnswers } from "../profile/profile.ts";
import type { Machine } from "./commands.ts";
import { tellHub } from "./devbox.ts";
import { githubOrigin, requirePrivate, saveTarget } from "./profile.ts";
import type { Step } from "./runner.ts";
import type { Terminal } from "./terminal.ts";

export type Members = Pick<ProfileFile, "hub" | "devboxes" | "systems">;

export type Joiner = Pick<KnownMachine, "os" | "role" | "name"> & { established: boolean };

export type JoinContext = {
  terminal: Terminal;
  machine: Machine;
  self(): Joiner;
  named(name: string): Promise<void>;
  profileDir(): string | undefined;
  servesModels(): boolean;
};

export const joinId = "join-hub";
export const keyId = "hub-proxy-key";
export const tookId = "hub-took";

const hubAnswerLimitMs = 2 * 60_000;
const keyLimitMs = 2 * 60_000;
const keyPath = '"$HOME/.config/hedge/cli-proxy.key"';
const ownName = "Give this Mac its own name with hedge setup --name <name>, such as your-name-mac, then run it again.";

export function hubToJoin(members: Members | undefined, self: Joiner): string | undefined {
  const hub = members?.hub;
  if (!hub || self.os !== "darwin" || self.role === "hub") return undefined;
  return self.established && hub === self.name && members.systems?.[hub] === "darwin" ? undefined : hub;
}

export function nameProblem(members: Members, name: string | undefined): string | undefined {
  if (!name) return `Hedge cannot tell this Mac's name from its host name. ${ownName}`;
  if (name === members.hub) return `${name} is the name of your hub, so this Mac cannot join under it. ${ownName}`;
  const linux = members.systems?.[name] === "linux" || (Boolean(members.devboxes?.includes(name)) && members.systems?.[name] !== "darwin");
  if (linux) return `${name} is a Linux machine in your profile, and Hedge leaves it as it is. ${ownName}`;
  return undefined;
}

export const fetchKeyCommand = (hub: string) => `ssh -x -o ForwardAgent=no -o ClearAllForwardings=yes ${hub} ${quote(`cat ${keyPath}`)} | hedge cli-proxy connect`;

export function joinStep(context: JoinContext): Step {
  return {
    id: joinId,
    title: "Join your hub",
    minutes: 1,
    kind: "auto",
    async run() {
      const { terminal } = context;
      const dir = context.profileDir();
      if (!dir) throw new Error("no profile to join the hub with yet");
      await pullProfile(dir);
      const profile = await loadProfile(dir);
      const self = context.self();
      const hub = hubToJoin(profile, self);
      if (!hub) throw new Error("your profile changed while setup ran, so this Mac has no hub to join now. Run hedge setup again.");
      const problem = nameProblem(profile, self.name);
      if (problem) throw new Error(problem);
      const name = self.name!;
      await reachHub(context.machine, hub);
      if (!isMacMember(profile, name)) {
        const repo = await githubOrigin(context.machine, dir);
        if (repo) await requirePrivate(context.machine, repo);
        const target = await saveTarget(context.machine, dir);
        await saveAnswers(dir, { devboxes: [...(profile.devboxes ?? []), name], systems: { ...profile.systems, [name]: "darwin" } }, { push: true, pushTo: target.args, decidedOn: { profile, keys: ["hub"] } });
      }
      await context.named(name);
      terminal.print(`  ✓ This Mac, ${name}, is a member beside your hub, ${hub}, in your profile`);
      if (context.servesModels()) terminal.print("  ✓ Claude Code and Codex here use the hub's model proxy, so setup gets the hub's key for them after hedge apply, and asks for no Claude or ChatGPT sign-in on this Mac");
    },
  };
}

export function tookStep(context: Pick<JoinContext, "terminal" | "machine"> & { hub: string; name: string }): Step {
  const { terminal, machine, hub, name } = context;
  return {
    id: tookId,
    title: "Have the hub take this Mac",
    minutes: 2,
    kind: "auto",
    later: true,
    async run() {
      if (await tellHub({ machine, terminal }, hub, name, "it lists this Mac beside it now")) return;
      throw new Error(`the hub, ${hub}, has not taken this Mac yet. Run hedge setup again to ask it once more.`);
    },
  };
}

async function reachHub(machine: Machine, hub: string) {
  const answer = await machine.exec(onHub(hub, ["hub", "status"]), { timeoutMs: hubAnswerLimitMs });
  if (answer.code === 255) throw new Error(`this Mac cannot reach your hub, ${hub}, over SSH, so setup does not list it in your profile yet. Make ssh ${hub} work here, such as with a Host ${hub} entry in ~/.ssh/config, then run hedge setup again.`);
  const lines = answer.output.split("\n").map((line) => line.trim());
  if (answer.code !== 0 || !lines.some((line) => /^This machine: .+, the hub\.$/.test(line)) || !lines.includes(`The hub: ${hub}.`)) throw new Error(`ssh ${hub} does not reach the hub of your profile: hedge hub status there does not say it is ${hub}, the hub. Point ssh ${hub} at your hub, then run hedge setup again.`);
}

export function keyStep(context: Pick<JoinContext, "terminal" | "machine"> & { hub: string; engineRoot: string }): Step {
  const { terminal, machine, hub } = context;
  const instead = `Run ${fetchKeyCommand(hub)} here, then run hedge setup again.`;
  return {
    id: keyId,
    title: "Get the hub's model proxy key",
    minutes: 1,
    kind: "auto",
    async run() {
      const fetched = await machine.exec(["ssh", "-x", "-o", "BatchMode=yes", "-o", "ForwardAgent=no", "-o", "ClearAllForwardings=yes", hub, `cat ${keyPath}`], { timeoutMs: keyLimitMs });
      if (fetched.code !== 0) throw new Error(`this Mac could not read the model proxy key from your hub, ${hub}, over SSH. ${instead}`);
      const connected = await machine.exec([join(context.engineRoot, "hedge"), "cli-proxy", "connect"], { input: fetched.stdout, timeoutMs: keyLimitMs });
      if (connected.code !== 0) throw new Error(`hedge cli-proxy connect did not take the hub's key: ${connected.output.trim().split("\n").at(-1) ?? "it gave no reason"}. ${instead}`);
      terminal.print(`  ✓ This Mac holds the model proxy key of your hub, ${hub}, so Claude Code and Codex here reach the hub's model proxy`);
    },
  };
}
