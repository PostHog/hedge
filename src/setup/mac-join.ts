import { lstat } from "node:fs/promises";
import { onHub } from "../hub/ssh.ts";
import { profileFile } from "../legacy.ts";
import type { KnownMachine, ProfileFile } from "../pack/types.ts";
import { isMacMember, loadProfile, pullProfile, saveAnswers } from "../profile/profile.ts";
import type { Machine } from "./commands.ts";
import type { Step } from "./runner.ts";
import type { Terminal } from "./terminal.ts";

export type Members = Pick<ProfileFile, "hub" | "devboxes" | "systems">;

export type JoinContext = {
  terminal: Terminal;
  machine: Machine;
  self: KnownMachine;
  profileDir(): string | undefined;
  servesModels(): boolean;
};

export const joinId = "join-hub";

const hubUpdateLimitMs = 15 * 60_000;

const ownName = "Give this Mac its own name with hedge setup --name <name>, such as your-name-mac, then run it again.";

export function hubToJoin(members: Members | undefined, self: Pick<KnownMachine, "os" | "role" | "name">): string | undefined {
  const hub = members?.hub;
  if (!hub || self.os !== "darwin" || self.role === "hub") return undefined;
  return hub === self.name && members.systems?.[hub] === "darwin" ? undefined : hub;
}

export function nameProblem(members: Members, name: string | undefined): string | undefined {
  if (!name) return `Hedge cannot tell this Mac's name from its host name. ${ownName}`;
  if (name === members.hub) return `${name} is the name of your hub, so this Mac cannot join under it. ${ownName}`;
  const linux = members.systems?.[name] === "linux" || (Boolean(members.devboxes?.includes(name)) && members.systems?.[name] !== "darwin");
  if (linux) return `${name} is a Linux machine in your profile, and Hedge leaves it as it is. ${ownName}`;
  return undefined;
}

export function joinStep(context: JoinContext): Step {
  return {
    id: joinId,
    title: "Join your hub",
    minutes: 1,
    kind: "auto",
    async run() {
      const { terminal, self } = context;
      const dir = context.profileDir();
      if (!dir) throw new Error("no profile to join the hub with yet");
      await pullProfile(dir);
      const profile = await loadProfile(dir);
      const hub = hubToJoin(profile, self);
      if (!hub) return;
      const problem = nameProblem(profile, self.name);
      if (problem) throw new Error(problem);
      const name = self.name!;
      if (!isMacMember(profile, name)) {
        if ((await lstat(profileFile(dir))).isSymbolicLink()) throw new Error(`${profileFile(dir)} is a symbolic link, so Hedge does not write this Mac into it. Make it a file of its own, then run hedge setup again.`);
        await saveAnswers(dir, { devboxes: [...(profile.devboxes ?? []), name], systems: { ...profile.systems, [name]: "darwin" } }, { push: true, decidedOn: { profile, keys: ["hub"] } });
      }
      terminal.print(`  ✓ This Mac, ${name}, is a member beside your hub, ${hub}, in your profile`);
      if (context.servesModels()) terminal.print("  ✓ Claude Code and Codex here use the hub's model proxy, so setup asks for no Claude or ChatGPT sign-in on this Mac");
      await tellHub(context, hub, name);
    },
  };
}

async function tellHub({ machine, terminal }: JoinContext, hub: string, name: string) {
  terminal.print(`▶ The hub, ${hub}, takes ${name} with hedge update there. This can take some minutes.`);
  const updated = await machine.exec(onHub(hub, ["update"]), { timeoutMs: hubUpdateLimitMs });
  if (updated.code === 0) return terminal.print(`  ✓ The hub, ${hub}, took this Mac, and serves its credentials now.`);
  terminal.print(`  · The hub, ${hub}, did not take this Mac yet. It does at its next hedge update, or run hedge update there now.`);
}
