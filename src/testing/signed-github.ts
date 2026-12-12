import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { identityAdapter } from "../adapters/identity/adapter.ts";
import { spawnRunner, type CommandRunner } from "../adapters/run.ts";
import type { Plan } from "../pack/types.ts";

export const ruleRefusal = join(import.meta.dir, "..", "setup", "fixtures", "gh013-required-signatures.txt");

export const signingHome = (home: string) => ({ HOME: home, GIT_CONFIG_GLOBAL: join(home, ".gitconfig") });

export async function inSigningHome<T>(home: string, work: () => Promise<T>) {
  const kept = { HOME: process.env.HOME, GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL };
  Object.assign(process.env, signingHome(home));
  try {
    return await work();
  } finally {
    for (const [key, value] of Object.entries(kept)) if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

export type SignedGitHub = { keysRefused?: boolean };

export function signedGitHub(home: string, options: SignedGitHub = {}) {
  const signingKeys = join(home, "github-remotes", "signing-keys");
  const lists = { "user/keys": join(home, "github-remotes", "authentication-keys"), "user/ssh_signing_keys": signingKeys };
  const run: CommandRunner = async (command) => {
    const [tool, verb] = command;
    const line = command.join(" ");
    if (line === "gh api user") return { code: 0, stdout: JSON.stringify({ login: "nora", id: 1, name: "Nora", email: null }) };
    if (line === "gh api user/emails") return { code: 1, stdout: "", stderr: "HTTP 404: Not Found" };
    const list = lists[command.at(-1) as keyof typeof lists];
    if (tool === "gh" && verb === "api" && list) return { code: 0, stdout: existsSync(list) ? readFileSync(list, "utf8").replaceAll("* ", "") : "" };
    if (tool === "gh" && verb === "ssh-key" && command[2] === "add") {
      if (options.keysRefused) return { code: 1, stdout: "", stderr: "HTTP 404: Not Found (https://api.github.com/user/ssh_signing_keys)" };
      const type = command[command.indexOf("--type") + 1] === "signing" ? "user/ssh_signing_keys" : "user/keys";
      appendFileSync(lists[type], `* ${readFileSync(command[3]!, "utf8").trim().split(" ").slice(0, 2).join(" ")}\n`);
      return { code: 0, stdout: "" };
    }
    if (tool === "ssh-keygen") return spawnRunner(command);
    return { code: 127, stdout: "", stderr: `${tool}: command not found` };
  };
  const identity = identityAdapter({ run, accountHome: async () => home, hostname: "box-1" });
  return {
    signs: (plan: Plan) => identity.apply(plan, { home, dryRun: false, adopt: [] }),
    requireSignatures(bare: string) {
      const verify = `git -c gpg.format=ssh -c gpg.ssh.allowedSignersFile='${signingKeys}' verify-commit "$commit" >/dev/null 2>&1`;
      const hook = ["#!/bin/sh", "while read old new ref; do", '  for commit in $(git rev-list "$new" --not --all); do', `    ${verify} || { cat '${ruleRefusal}' >&2; exit 1; }`, "  done", "done", ""].join("\n");
      writeFileSync(join(bare, "hooks", "pre-receive"), hook, { mode: 0o755 });
    },
    environment: signingHome(home),
  };
}
