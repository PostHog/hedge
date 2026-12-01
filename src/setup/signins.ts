import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "smol-toml";
import { environmentToken, tokenScopes } from "../adapters/identity/github.ts";
import type { ModelRow, SourceRef } from "../pack/types.ts";
import type { Machine } from "./commands.ts";
import { defaultSources, engineRepo } from "./defaults.ts";
import { FlagError } from "./flags.ts";
import { SignInKept, type SignIn } from "./human.ts";

export const githubScopes = ["repo", "read:org", "admin:public_key", "admin:ssh_signing_key", "workflow"];

/** A team pack source that setup offers to members of a GitHub org. */
export type TeamSource = { org: string; source: SourceRef };

const ownerName = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/;
const repoName = /^[A-Za-z0-9._][A-Za-z0-9._-]*$/;

/** The team source that `hedge setup --team <owner>/<repo>` names: the owner's org, under the owner's name, at main. */
export function teamFromFlag(value: string): TeamSource {
  const [owner = "", repo = "", ...rest] = value.split("/");
  const refuse = (why: string): never => {
    throw new FlagError(`--team ${value}: ${why}`);
  };
  if (rest.length || !ownerName.test(owner) || !repoName.test(repo) || /^\.+$/.test(repo)) refuse("name a GitHub repo as <owner>/<repo>");
  const name = owner.toLowerCase();
  const taken = [{ name: "engine", repo: engineRepo }, ...defaultSources].find((source) => source.repo.toLowerCase() === value.toLowerCase() || source.name === name);
  if (taken) refuse(`Hedge's own source ${taken.repo} takes that ${taken.repo.toLowerCase() === value.toLowerCase() ? "repo" : "name"}`);
  return { org: owner, source: { name, repo: value, ref: "main" } };
}

export async function githubScopesMissing(machine: Machine): Promise<string[] | undefined> {
  const status = await machine.exec(["gh", "auth", "status", "--active", "--hostname", "github.com"]);
  if (status.code !== 0) return undefined;
  const granted = tokenScopes(status.output) ?? [];
  const wanted = environmentToken(status.output) ? githubScopes.filter((scope) => scope !== "workflow") : githubScopes;
  return wanted.filter((scope) => !granted.includes(scope));
}

export function githubSignIn(machine: Machine, signedIn: () => Promise<void>): SignIn {
  let refresh = false;
  return {
    id: "github",
    title: "Sign in to GitHub",
    minutes: 1,
    why: "Once, with every permission Hedge needs: your profile repo, your org's packs, your keys, and pushes to large repos.",
    url: "https://github.com/login/device",
    get command() {
      const scopes = githubScopes.join(",");
      return refresh ? ["gh", "auth", "refresh", "--hostname", "github.com", "--scopes", scopes] : ["gh", "auth", "login", "--hostname", "github.com", "--git-protocol", "https", "--web", "--scopes", scopes];
    },
    async probe() {
      const missing = await githubScopesMissing(machine);
      refresh = missing !== undefined;
      return missing?.length === 0;
    },
    async after() {
      const git = await machine.exec(["gh", "auth", "setup-git"]);
      if (git.code !== 0) throw new Error(`gh auth setup-git failed: ${git.output.trim().split("\n").at(-1) ?? ""}`);
      await signedIn();
    },
  };
}

/** The team sources whose org this GitHub account belongs to. */
export async function memberSources(machine: Machine, teams: TeamSource[]): Promise<SourceRef[]> {
  const sources: SourceRef[] = [];
  for (const { org, source } of teams) {
    const membership = await machine.exec(["gh", "api", `user/memberships/orgs/${org}`, "--jq", ".state"]);
    if (membership.code === 0 && membership.output.trim() === "active") sources.push(source);
  }
  return sources;
}

export function claudeSignIn(machine: Machine, host?: string): SignIn {
  return {
    id: "claude",
    title: "Sign in to Claude",
    minutes: 1,
    why: "Each machine signs in to Claude itself. There is no shared proxy. Setup checks with a real request, because a stale sign-in still looks signed in.",
    command: ["claude", "auth", "login"],
    interactive: true,
    probe: () => claudeSignedIn(machine, host),
  };
}

export const claudeProbeTimeoutMs = 20_000;

async function claudeSignedIn(machine: Machine, host: string | undefined): Promise<boolean> {
  const status = await machine.exec(["claude", "auth", "status"]);
  let state: { loggedIn?: unknown; authMethod?: unknown; apiKeySource?: unknown } = {};
  try {
    state = JSON.parse(status.stdout);
  } catch {}
  if (status.code !== 0 || state.loggedIn !== true) return false;
  if (!(await claudeRequestRejected(machine))) return true;
  if (state.apiKeySource === "ANTHROPIC_API_KEY") throw new Error(environmentApiKeyDead(host));
  if (state.authMethod === "oauth_token") throw new Error(environmentTokenDead(host));
  return false;
}

const claudeAuthRejection = /\b401\b|Please run \/login|Invalid API key|OAuth token (?:has )?(?:been )?(?:revoked|expired)/i;

async function claudeRequestRejected(machine: Machine): Promise<boolean> {
  const reply = await machine.exec(["claude", "-p", "ok"], { timeoutMs: claudeProbeTimeoutMs });
  return reply.code !== 0 && claudeAuthRejection.test(reply.output);
}

function environmentTokenDead(host: string | undefined) {
  if (host) return `The CLAUDE_CODE_OAUTH_TOKEN that ${host} gets from its environment is no longer valid, and claude auth login cannot replace it. Make a new token with claude setup-token and give it to the box (on a PostHog devbox: hogli devbox:setup --configure-claude), then run hedge setup again.`;
  return "The CLAUDE_CODE_OAUTH_TOKEN in this machine's environment is no longer valid, and claude auth login cannot replace it. Make a new token with claude setup-token, put it where your environment sets CLAUDE_CODE_OAUTH_TOKEN, then run hedge setup again in a new shell.";
}

function environmentApiKeyDead(host: string | undefined) {
  if (host) return `The ANTHROPIC_API_KEY that ${host} gets from its environment is no longer valid, and claude auth login cannot replace it. Put a working key where the box's environment sets ANTHROPIC_API_KEY, or unset ANTHROPIC_API_KEY there to use a Claude sign-in, then run hedge setup again.`;
  return "The ANTHROPIC_API_KEY in this machine's environment is no longer valid, and claude auth login cannot replace it. Put a working key where your environment sets ANTHROPIC_API_KEY, or unset ANTHROPIC_API_KEY to use a Claude sign-in, then run hedge setup again in a new shell.";
}

export const codexProbeTimeoutMs = 20_000;

const fileStore = 'cli_auth_credentials_store="file"';
const codexConfig = ["sh", "-c", 'cat "${CODEX_HOME:-$HOME/.codex}/config.toml"'];

async function codexStore(machine: Machine) {
  const config = await machine.exec(codexConfig);
  if (config.code !== 0) return undefined;
  try {
    const store = parse(config.stdout).cli_auth_credentials_store;
    return typeof store === "string" ? store : undefined;
  } catch {
    return undefined;
  }
}

export function chatgptSignIn(machine: Machine, models: ModelRow[]): SignIn {
  const model = (models.find((row) => row.provider === "codex" && row.role === "lookup") ?? models.find((row) => row.provider === "codex"))?.model;
  let store: string | undefined;
  const storeOption = () => (store === undefined ? fileStore : `cli_auth_credentials_store="${store}"`);
  return {
    id: "chatgpt",
    title: "Sign in to ChatGPT",
    minutes: 1,
    why: "Codex on this machine signs in with your ChatGPT plan, and saves the sign-in in a file, unless its config names another store, so it lasts after the SSH session ends. This sign-in is only for Codex here. The gateway's ChatGPT sign-ins only let agents reach apps such as Slack, and the hub's proxy keeps its own subscriptions. Setup checks with a real request, because a stale sign-in still looks signed in.",
    get command() {
      return ["codex", "login", ...(store === undefined ? ["-c", fileStore] : []), "--device-auth"];
    },
    get whenItFails() {
      return `When it says that device code sign-in is off, turn on device code authorization for Codex in ChatGPT's settings under Security. In a ChatGPT workspace, a workspace admin turns it on. Or sign in in the browser of your own computer: run ssh -L 1455:localhost:1455 <this box> there, then codex login${store === undefined ? ` -c '${fileStore}'` : ""} in that SSH session, and open the link it prints.`;
    },
    async probe() {
      store = await codexStore(machine);
      const dir = mkdtempSync(join(tmpdir(), "hedge-codex-probe-"));
      try {
        const command = ["codex", "exec", "--ephemeral", "--sandbox", "read-only", "--ignore-user-config", "-c", storeOption(), "--skip-git-repo-check", ...(model ? ["--model", model] : []), "Reply with the word ok."];
        const reply = await machine.exec(command, { cwd: dir, timeoutMs: codexProbeTimeoutMs });
        if (reply.code === 0) return true;
        const status = await machine.exec(["codex", "login", "status"]);
        if (status.code !== 0 && status.output.split("\n").some((line) => line.trim() === "Not logged in")) return false;
        if (status.code === 0) throw new SignInKept(`Codex is signed in, but its test request failed: ${probeError(reply.output)}. Setup keeps that sign-in and starts no new one. To replace it, run codex logout first.`);
        throw new SignInKept(`Codex's test request failed: ${probeError(reply.output)}, and codex login status could not tell whether Codex is signed in: ${probeError(status.output)}. Setup keeps the sign-in it may have and starts no new one.`);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  };
}

function probeError(output: string) {
  const lines = output.split("\n").map((line) => line.trim().replace(/^ERROR:\s*/, "").replace(/\.$/, "")).filter(Boolean);
  return lines.at(-1) ?? "it printed nothing";
}
