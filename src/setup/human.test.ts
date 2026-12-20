import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../cli.ts";
import { loadPacks } from "../pack/manifest.ts";
import type { FetchedSource, SourceRef } from "../pack/types.ts";
import { isolateGit, tempDirs } from "../testing/git.ts";
import { deadEnvironmentToken, engineRoot, fakeMachine, hedgeSetup, machineFile, savedAnswers, scripted } from "./testing.ts";
import type { Machine } from "./commands.ts";
import { humanStep, packSignIn } from "./human.ts";

isolateGit();
const temp = tempDirs();
afterEach(() => temp.cleanup());

const teamPack = {
  schema: 1,
  name: "posthog",
  summary: "Team repo prep and devboxes.",
  human: [{ id: "coder", say: "Sign in to Coder", command: "coder login", probe: ["coder", "whoami"] }],
  steps: [{ id: "devbox-start", run: ["hogli", "devbox:start"], check: ["hogli", "devbox:status"], after: "coder" }],
};

function teamSource(coder: { interactive?: true } = {}, manifest: typeof teamPack & { requires?: string[] } = teamPack): (ref: SourceRef) => Promise<FetchedSource> {
  const dir = temp.make("team-");
  mkdirSync(join(dir, "packs/posthog"), { recursive: true });
  writeFileSync(join(dir, "packs/posthog/pack.json"), JSON.stringify({ ...manifest, human: [{ ...teamPack.human[0], ...coder }] }));
  return async (ref) => (ref.repo === "PostHog/fleet-posthog" ? { ref, dir, packs: await loadPacks(dir) } : { ref, error: `fatal: repository 'https://github.com/${ref.repo}/' not found` });
}

const everyScopeHedgeNeeds = ["admin:public_key", "admin:ssh_signing_key", "read:org", "repo", "workflow"];

const scopesEverySignInGets = ["gist", "read:org", "repo"];

type GitHubToken = { scopes: string[]; from: "keyring" | "GH_TOKEN" };

const ghResult = (code: number, output: string) => ({ code, output, stdout: output });

const ghAuthFlags: Record<string, { switches: string[]; values: Record<string, string | undefined>; withoutTerminal?: string }> = {
  status: { switches: ["--active"], values: { "--hostname": "github.com" } },
  "setup-git": { switches: [], values: { "--hostname": "github.com" } },
  login: { switches: ["--web"], values: { "--hostname": "github.com", "--git-protocol": "https", "--scopes": undefined } },
  refresh: { switches: [], values: { "--hostname": "github.com", "--scopes": undefined }, withoutTerminal: "--hostname" },
};

function ghAuth(command: string[]) {
  const [, , action = "", ...rest] = command;
  const known = ghAuthFlags[action];
  if (!known) return { refused: `unknown command "${action}" for "gh auth"\n` };
  const flags: Record<string, string | true> = {};
  for (let at = 0; at < rest.length; at++) {
    const flag = rest[at]!;
    if (known.switches.includes(flag)) flags[flag] = true;
    else if (flag in known.values && rest[at + 1] !== undefined && (known.values[flag] ?? rest[at + 1]) === rest[at + 1]) flags[flag] = rest[++at]!;
    else return { refused: `unknown flag: ${flag}\n` };
  }
  if (known.withoutTerminal && !(known.withoutTerminal in flags)) return { refused: `${known.withoutTerminal} required when not running interactively\n` };
  return { action, flags, scopes: typeof flags["--scopes"] === "string" ? flags["--scopes"].split(",") : [] };
}

const tokenStatus = (token: GitHubToken, gitProtocol: string) => [`  ✓ Logged in to github.com account nora (${token.from})`, "  - Active account: true", `  - Git operations protocol: ${gitProtocol}`, `  - Token scopes: ${[...token.scopes].sort().map((scope) => `'${scope}'`).join(", ")}`];

const staleAccountStatus = ["", "  X Failed to log in to github.com account old-nora (keyring)", "  - Active account: false", "  - The token in keyring is invalid."];

const expiredOtherHostStatus = ["", "ghe.example.com", "  X Failed to log in to ghe.example.com account nora (keyring)", "  - Active account: true", "  - The token in keyring is invalid."];

function onGitHub(box: ReturnType<typeof fakeMachine>, account: { token?: GitHubToken; staleLogins?: true; gitProtocol?: "https" | "ssh"; defaultHost?: string; personDoneAfterMs?: number } = {}) {
  let token = account.token;
  let gitProtocol: string = account.gitProtocol ?? "https";
  let gitCredentials = false;
  let signingIn: { host: string; scopes: string[]; gitProtocol?: string; doneAt: number; finish: (code: number) => void } | undefined;
  let personDoneAt: number | undefined;
  let deviceCodes = 0;
  const printed: string[] = [];
  const signInIfDone = () => {
    if (!signingIn || box.clock.now() < signingIn.doneAt) return;
    if (signingIn.host === "github.com") token = { scopes: signingIn.scopes, from: "keyring" };
    if (signingIn.host === "github.com") gitProtocol = signingIn.gitProtocol ?? gitProtocol;
    personDoneAt = signingIn.doneAt;
    signingIn.finish(0);
    signingIn = undefined;
  };
  const status = (activeOnly: boolean, githubOnly: boolean) => {
    signInIfDone();
    if (!token) return ghResult(1, "You are not logged into any GitHub hosts. To log in, run: gh auth login\n");
    const failed = [...(account.staleLogins && !activeOnly ? staleAccountStatus : []), ...(account.staleLogins && !githubOnly ? expiredOtherHostStatus : [])];
    return ghResult(failed.length ? 1 : 0, ["github.com", ...tokenStatus(token, gitProtocol), ...failed, ""].join("\n"));
  };
  const machine: Machine = {
    ...box.machine,
    async exec(command, run) {
      if (command[0] !== "gh" || command[1] !== "auth") return box.machine.exec(command, run);
      const asked = ghAuth(command);
      if (asked.refused !== undefined) return ghResult(1, asked.refused);
      if (asked.action === "status") return status(asked.flags["--active"] === true, asked.flags["--hostname"] === "github.com");
      if (asked.action === "setup-git") return token ? ((gitCredentials = true), ghResult(0, "")) : status(true, true);
      return ghResult(1, `gh auth ${asked.action} needs a terminal\n`);
    },
    start(command) {
      if (command[0] !== "gh" || command[1] !== "auth") return box.machine.start(command);
      const refuse = (line: string) => (printed.push(line), { stop: () => {}, exited: Promise.resolve(1) });
      const asked = ghAuth(command);
      if (asked.refused !== undefined) return refuse(asked.refused);
      if (!["login", "refresh"].includes(asked.action)) return refuse(`gh auth ${asked.action} does not sign in\n`);
      if (token?.from === "GH_TOKEN") return refuse("The value of the GH_TOKEN environment variable is being used for authentication.\n");
      if (asked.action === "refresh" && !token) return refuse("not logged in to any hosts\n");
      const kept = asked.action === "refresh" ? token!.scopes : [];
      let finish = (_code: number) => {};
      const exited = new Promise<number>((resolve) => (finish = resolve));
      const protocol = asked.flags["--git-protocol"];
      const host = asked.flags["--hostname"] ?? account.defaultHost ?? "github.com";
      signingIn = { host: String(host), scopes: [...new Set([...scopesEverySignInGets, ...kept, ...asked.scopes])], ...(typeof protocol === "string" ? { gitProtocol: protocol } : {}), doneAt: box.clock.now() + (account.personDoneAfterMs ?? 0), finish };
      deviceCodes++;
      return { stop: () => ((signingIn = undefined), finish(143)), exited };
    },
  };
  return { ...box, machine, grantedScopes: () => (token ? [...token.scopes].sort() : []), gitProtocol: () => gitProtocol, deviceCodesIssued: () => deviceCodes, ghPrinted: () => printed, personDoneAt: () => personDoneAt, hasGitCredentials: () => gitCredentials };
}

async function setupPrintingAt(home: string, args: string[], replies: string[], box: ReturnType<typeof onGitHub>) {
  const io = scripted(replies);
  const printedAt = new Map<string, number>();
  const print = (line: string) => (printedAt.has(line) || printedAt.set(line, box.clock.now()), io.terminal.print(line));
  const code = await main(["setup", ...args], { home, engineRoot, platform: "linux", print, terminal: { ...io.terminal, print }, apply: async () => 0, setup: { machine: box.machine, clock: box.clock, doctor: async () => 0, env: { DO_NOT_TRACK: "1" }, timeZone: "UTC" } });
  return { code, prompts: io.prompts, output: io.output(), printedAt: (line: string) => printedAt.get(line) };
}

function behindGitCredentials(github: { hasGitCredentials(): boolean }, fetch: (ref: SourceRef) => Promise<FetchedSource>) {
  return async (ref: SourceRef): Promise<FetchedSource> => (github.hasGitCredentials() ? fetch(ref) : { ref, error: "fatal: could not read Username for 'https://github.com': terminal prompts disabled" });
}

describe("hedge setup sign-ins", () => {
  test("GitHub opens the device page, notices the sign-in within 2 s with no key press, and leaves an HTTPS token with all five scopes", async () => {
    for (const personDoneAfterMs of [1, 2100]) {
      const home = temp.make("home-");
      const github = onGitHub(fakeMachine(home), { gitProtocol: "ssh", defaultHost: "ghe.example.com", personDoneAfterMs });
      const result = await setupPrintingAt(home, ["--preset", "starter", "--plan", "claude"], ["", ""], github);
      expect(result.code).toBe(0);
      expect(github.grantedScopes()).toEqual([...everyScopeHedgeNeeds, "gist"].sort());
      expect(github.gitProtocol()).toBe("https");
      expect(github.opened).toEqual(["https://github.com/login/device"]);
      expect(result.printedAt("  ✓ Sign in to GitHub: done")! - github.personDoneAt()!).toBeLessThanOrEqual(2000);
      expect(result.prompts).toEqual(["Press ↵ to keep them, or e to change them: ", "  Go ahead? (Y/n, or type another name, or owner/name of a profile repo that exists) "]);
      expect(result.output).toContain("  Waiting for you. Nothing to press here: setup notices when you are done.");
      expect(result.output).toContain("  ✓ Sign in to GitHub: done");
      expect(machineFile(home).setup.done).toContain("github");
    }
  });

  const narrow: GitHubToken = { scopes: ["gist", "project", "read:org", "repo"], from: "keyring" };

  test("a run without a person only lists a GitHub sign-in that lacks scopes, and starts no sign-in", async () => {
    const home = temp.make("home-");
    const listed = onGitHub(fakeMachine(home), { token: narrow });
    const unattended = await hedgeSetup(home, ["--non-interactive"], [], listed);
    expect(unattended.code).toBe(2);
    expect(unattended.output).toContain("  Sign in to GitHub: do it once in a terminal, then run hedge setup again");
    expect(listed.grantedScopes()).toEqual(narrow.scopes);
    expect(listed.opened).toEqual([]);
    expect(listed.deviceCodesIssued()).toBe(0);
  });

  test("GitHub refreshes a sign-in that lacks scopes and keeps the scopes it had", async () => {
    const home = temp.make("home-");
    const github = onGitHub(fakeMachine(home), { token: narrow });
    expect((await hedgeSetup(home, ["--preset", "starter", "--plan", "claude"], ["", ""], github)).code).toBe(0);
    expect(github.grantedScopes()).toEqual([...everyScopeHedgeNeeds, "gist", "project"].sort());
  });

  test("GitHub refreshes a sign-in made before Hedge asked for the workflow scope, and keeps the scopes it had", async () => {
    const home = temp.make("home-");
    const beforeWorkflow = ["admin:public_key", "admin:ssh_signing_key", "project", "read:org", "repo"];
    const github = onGitHub(fakeMachine(home), { token: { scopes: beforeWorkflow, from: "keyring" } });
    expect((await hedgeSetup(home, ["--preset", "starter", "--plan", "claude"], ["", ""], github)).code).toBe(0);
    expect(github.grantedScopes()).toEqual([...beforeWorkflow, "gist", "workflow"].sort());
  });

  test("a GH_TOKEN that lacks only the workflow scope passes the GitHub step, since gh cannot refresh it", async () => {
    const home = temp.make("home-");
    const fromEnvironment = ["admin:public_key", "admin:ssh_signing_key", "read:org", "repo"];
    const github = onGitHub(fakeMachine(home), { token: { scopes: fromEnvironment, from: "GH_TOKEN" } });
    const result = await hedgeSetup(home, ["--preset", "starter", "--plan", "claude"], ["", ""], github);
    expect(result.code).toBe(0);
    expect(result.output).toContain("  ✓ Sign in to GitHub: already done");
    expect(github.ghPrinted()).toEqual([]);
    expect(machineFile(home).setup.done).toContain("github");
  });

  test("a member of the PostHog org gets its pack ticked, and the pack's sign-in runs its waiting steps", async () => {
    const home = temp.make("home-");
    const box = fakeMachine(home, { coder: 1 }, { org: true });
    const result = await hedgeSetup(home, ["--plan", "claude"], ["", "", ""], box, teamSource());
    expect(result.code).toBe(0);
    expect(result.output).toContain("  ✓ You are in the PostHog org, so the Posthog pack is ticked");
    expect(result.output).toContain("  1) Recommended  Quality gates, Orchestration, Communication, Memory, Guards, Posthog (default)");
    expect(savedAnswers(home).packs).toEqual(["pull-requests", "orchestration", "communication", "memory", "guards", "posthog"]);
    expect(savedAnswers(home).sources.map((source: SourceRef) => source.name)).toEqual(["agent-skills", "mattpocock-skills", "posthog"]);
    expect(box.starts).toContainEqual(["sh", "-c", "coder login"]);
    expect(box.runs).toEqual([]);
    expect(box.sleeps).toEqual([2000]);
    expect(box.calls.map((call) => call.command.join(" "))).toContain("hogli devbox:start");
    expect(machineFile(home).setup.done).toContain("human:posthog:coder");
  });

  test("a member of the PostHog org gets the packs its team pack requires ticked too, on a first run and on a run that picked packs before, but not Coder, which the team pack carries", async () => {
    const requiring = { ...teamPack, requires: ["coder", "guards"] };
    const home = temp.make("home-");
    const first = await hedgeSetup(home, ["--plan", "claude"], ["", "", ""], fakeMachine(home, { coder: 1 }, { org: true }), teamSource({}, requiring));
    expect(first.code).toBe(0);
    expect(first.output).toContain("  1) Recommended  Quality gates, Orchestration, Communication, Memory, Guards, Posthog (default)");
    expect(savedAnswers(home).packs).toEqual(["pull-requests", "orchestration", "communication", "memory", "guards", "posthog"]);

    const laterHome = temp.make("home-");
    const args = ["--non-interactive", "--preset", "starter", "--plan", "claude"];
    expect((await hedgeSetup(laterHome, args, [], fakeMachine(laterHome, { github: 1 }, { org: true }), teamSource({}, requiring))).code).toBe(2);
    await hedgeSetup(laterHome, args, [], fakeMachine(laterHome, { coder: 1 }, { org: true }), teamSource({}, requiring));
    expect(savedAnswers(laterHome).packs).toEqual(["pull-requests", "guards", "posthog"]);

    const optedOut = temp.make("home-");
    const without = [...args, "--remove", "posthog"];
    await hedgeSetup(optedOut, without, [], fakeMachine(optedOut, { github: 1 }, { org: true }), teamSource({}, requiring));
    await hedgeSetup(optedOut, without, [], fakeMachine(optedOut, { coder: 1 }, { org: true }), teamSource({}, requiring));
    expect(savedAnswers(optedOut).packs).toEqual(["pull-requests", "guards"]);
  });

  test("a team pack that requires itself stops setup with the cycle named", async () => {
    const home = temp.make("home-");
    const result = await hedgeSetup(home, ["--plan", "claude"], ["", "", ""], fakeMachine(home, { coder: 1 }, { org: true }), teamSource({}, { ...teamPack, requires: ["posthog"] }));
    expect(result.output).not.toContain("Maximum call stack");
    expect(result.output).toContain("cycle through posthog");
  });

  test("a run without a person that picked packs before the GitHub sign-in still ticks the team pack the sign-in finds", async () => {
    const home = temp.make("home-");
    const args = ["--non-interactive", "--preset", "starter", "--plan", "claude"];
    expect((await hedgeSetup(home, args, [], fakeMachine(home, { github: 1 }, { org: true }), teamSource())).code).toBe(2);
    expect(machineFile(home).setup.draft.packs).toEqual(["pull-requests", "guards"]);
    const box = fakeMachine(home, { coder: 1 }, { org: true });
    const result = await hedgeSetup(home, args, [], box, teamSource());
    expect(result.output).toContain("  ✓ You are in the PostHog org, so the Posthog pack is ticked");
    expect(savedAnswers(home).packs).toEqual(["pull-requests", "guards", "posthog"]);
    expect(result.output).toContain("  Needs you: Sign in to Coder");
  });

  test("an interactive pack sign-in runs in the foreground with the keyboard, then its probe decides, with no polling", async () => {
    const home = temp.make("home-");
    const box = fakeMachine(home, { coder: 50 }, { org: true });
    const result = await hedgeSetup(home, ["--plan", "claude"], ["", "", ""], box, teamSource({ interactive: true }));
    expect(result.code).toBe(0);
    expect(box.runs).toEqual([{ command: ["sh", "-c", "coder login"], input: true }]);
    expect(box.starts.some((command) => command.join(" ").includes("coder login"))).toBe(false);
    expect(box.sleeps).toEqual([]);
    expect(result.output).toContain("  It needs your keyboard. Setup goes on when it ends.");
    expect(box.calls.map((call) => call.command.join(" "))).toContain("hogli devbox:start");

    const failedHome = temp.make("home-");
    const failed = fakeMachine(failedHome, { coder: 50 }, { org: true, failRun: true });
    const stopped = await hedgeSetup(failedHome, ["--plan", "claude"], ["", "", ""], failed, teamSource({ interactive: true }));
    expect(stopped.code).toBe(1);
    expect(stopped.output).toContain("hedge: sh -c coder login ended with code 1, but Sign in to Coder still does not pass its check.");
    expect(failed.calls.map((call) => call.command.join(" "))).not.toContain("hogli devbox:start");
  });

  test("a sign-in command that fails, or is missing, stops setup with what to do instead of waiting", async () => {
    const starter = ["--preset", "starter", "--plan", "codex"];
    const failedHome = temp.make("home-");
    const failed = await hedgeSetup(failedHome, starter, ["", ""], fakeMachine(failedHome, { chatgpt: 50 }, { exits: { chatgpt: 1 } }));
    expect(failed.code).toBe(1);
    expect(failed.output).toContain(`hedge: codex login -c cli_auth_credentials_store="file" --device-auth ended with code 1, but Sign in to ChatGPT still does not pass its check. Fix what it says above, then run hedge setup again.`);

    const missingHome = temp.make("home-");
    const missing = await hedgeSetup(missingHome, starter, ["", ""], fakeMachine(missingHome, { chatgpt: 50 }, { exits: { chatgpt: 127 } }));
    expect(missing.output).toContain("hedge: codex is not installed here. Install it, then run hedge setup again.");

    const quietHome = temp.make("home-");
    const box = fakeMachine(quietHome, { chatgpt: 50 }, { exits: { chatgpt: 0 } });
    const quiet = await hedgeSetup(quietHome, starter, ["", ""], box);
    expect(quiet.output).toContain(`hedge: codex login -c cli_auth_credentials_store="file" --device-auth ended, but Sign in to ChatGPT still does not pass its check.`);
    expect(box.sleeps).toHaveLength(16);
  });

  test("Claude whose token from the environment is dead stops with how to refresh it, and never starts claude auth login", async () => {
    const home = temp.make("home-");
    const box = fakeMachine(home, {}, { claude: { claude: deadEnvironmentToken }, exits: { claude: 0 } });
    const result = await hedgeSetup(home, ["--preset", "starter", "--plan", "claude"], ["", ""], box);
    expect(result.code).toBe(1);
    expect(result.output).toContain("hedge: The CLAUDE_CODE_OAUTH_TOKEN in this machine's environment is no longer valid, and claude auth login cannot replace it.");
    expect(result.output).not.toContain("hogli devbox:setup");
    expect([...box.starts, ...box.runs.map((run) => run.command)]).not.toContainEqual(["claude", "auth", "login"]);
  });

  test("Claude whose token from the environment was revoked stops with how to refresh it, though the reply names no 401", async () => {
    const home = temp.make("home-");
    const revoked = { authMethod: "oauth_token", reply: { code: 1, output: "OAuth token revoked · Please run /login", stdout: "" } };
    const box = fakeMachine(home, {}, { claude: { claude: revoked }, exits: { claude: 0 } });
    const result = await hedgeSetup(home, ["--preset", "starter", "--plan", "claude"], ["", ""], box);
    expect(result.code).toBe(1);
    expect(result.output).toContain("hedge: The CLAUDE_CODE_OAUTH_TOKEN in this machine's environment is no longer valid");
    expect([...box.starts, ...box.runs.map((run) => run.command)]).not.toContainEqual(["claude", "auth", "login"]);
  });

  test("Claude whose ANTHROPIC_API_KEY from the environment is dead stops with how to replace or unset it, and never starts claude auth login", async () => {
    const home = temp.make("home-");
    const deadKey = { authMethod: "claude.ai", apiKeySource: "ANTHROPIC_API_KEY", reply: { code: 1, output: "Invalid API key · Please run /login", stdout: "" } };
    const box = fakeMachine(home, {}, { claude: { claude: deadKey }, exits: { claude: 0 } });
    const result = await hedgeSetup(home, ["--preset", "starter", "--plan", "claude"], ["", ""], box);
    expect(result.code).toBe(1);
    expect(result.output).toContain("hedge: The ANTHROPIC_API_KEY in this machine's environment is no longer valid, and claude auth login cannot replace it.");
    expect(result.output).toContain("unset ANTHROPIC_API_KEY");
    expect([...box.starts, ...box.runs.map((run) => run.command)]).not.toContainEqual(["claude", "auth", "login"]);
  });

  test("a Claude reply that only mentions 401 counts as signed in", async () => {
    const home = temp.make("home-");
    const reply = { code: 0, output: "HTTP 401 means unauthorized.", stdout: "HTTP 401 means unauthorized." };
    const result = await hedgeSetup(home, ["--preset", "starter", "--plan", "claude"], ["", ""], fakeMachine(home, {}, { claude: { claude: { authMethod: "oauth_token", reply } }, exits: { claude: 0 } }));
    expect(result.code).toBe(0);
    expect(result.output).toContain("  ✓ Sign in to Claude: already done");
  });

  test("a Claude probe that times out still counts as signed in, as claude auth status says, so a slow network starts no sign-in loop", async () => {
    const home = temp.make("home-");
    const timedOut = { code: 143, output: "", stdout: "" };
    const box = fakeMachine(home, {}, { claude: { claude: { authMethod: "oauth_token", reply: timedOut } }, exits: { claude: 0 } });
    const result = await hedgeSetup(home, ["--preset", "starter", "--plan", "claude"], ["", ""], box);
    expect(result.code).toBe(0);
    expect(result.output).toContain("  ✓ Sign in to Claude: already done");
  });

  test("GitHub sets up Git's credentials before a team pack is fetched", async () => {
    const home = temp.make("home-");
    const github = onGitHub(fakeMachine(home, {}, { org: true }), { token: { scopes: everyScopeHedgeNeeds, from: "keyring" } });
    const result = await hedgeSetup(home, ["--plan", "claude"], ["", "", ""], github, behindGitCredentials(github, teamSource()));
    expect(result.code).toBe(0);
    expect(result.output).toContain("  ✓ You are in the PostHog org, so the Posthog pack is ticked");
    expect(savedAnswers(home).packs).toContain("posthog");
  });

  test("GitHub checks only the active account on github.com, so a stale second account or an expired login on another host starts no sign-in", async () => {
    const home = temp.make("home-");
    const github = onGitHub(fakeMachine(home), { token: { scopes: everyScopeHedgeNeeds, from: "keyring" }, staleLogins: true });
    const result = await hedgeSetup(home, ["--preset", "starter", "--plan", "claude"], ["", ""], github);
    expect(result.code).toBe(0);
    expect(result.output).toContain("  ✓ Sign in to GitHub: already done");
    expect(result.output).not.toContain("▶ Sign in to GitHub");
  });

  test("a rerun fetches a team pack whose cache is gone, and --remove takes a team pack before it is found", async () => {
    const home = temp.make("home-");
    const fetch = teamSource();
    const stopped = await hedgeSetup(home, ["--plan", "claude"], [], fakeMachine(home, {}, { org: true }), fetch);
    expect(stopped.code).toBe(130);
    expect(machineFile(home).setup.done).toContain("github");
    const resumed = await hedgeSetup(home, ["--plan", "claude"], ["", "", ""], fakeMachine(home, { coder: 1 }, { org: true }), fetch);
    expect(resumed.code).toBe(0);
    expect(savedAnswers(home).packs).toContain("posthog");
    expect(machineFile(home).setup.done).toContain("human:posthog:coder");

    const removed = temp.make("home-");
    const result = await hedgeSetup(removed, ["--remove", "posthog", "--plan", "claude"], ["", "", ""], fakeMachine(removed, {}, { org: true }), teamSource());
    expect(result.code).toBe(0);
    expect(savedAnswers(removed).packs).not.toContain("posthog");
  });

  test("a first run takes --set and --workflows for a team pack that GitHub sign-in finds, and refuses them, saving nothing, when no team has them", async () => {
    const withChoices = {
      ...teamPack,
      workflows: [{ id: "team-reviews", name: "Reviews", sentence: "Pull requests get a team review.", default: true }],
      settings: [
        { key: "posthog.region", question: "Which region?", type: "choice", default: "us", ask: "setup", choices: [{ value: "us", label: "US" }, { value: "eu", label: "EU" }] },
        { key: "posthog.mirror", question: "Which mirror?", type: "string", default: "main", ask: "never" },
      ],
    };
    const args = ["--set", "posthog.region=eu", "--set", "posthog.mirror=edge", "--set", "pull-requests.reviewCeiling=5", "--workflows", "team-reviews=off", "--plan", "claude"];
    const home = temp.make("home-");
    const member = await hedgeSetup(home, args, ["", "", ""], fakeMachine(home, { coder: 1 }, { org: true }), teamSource({}, withChoices as typeof teamPack));
    expect([member.code, member.output.split("\n").filter((line) => line.startsWith("hedge setup:"))]).toEqual([0, []]);
    expect(savedAnswers(home)).toMatchObject({
      packs: expect.arrayContaining(["posthog"]),
      settings: { "posthog.region": "eu", "posthog.mirror": "edge", "pull-requests.reviewCeiling": 5 },
      workflows: { "team-reviews": false },
    });

    const outside = temp.make("home-");
    const refused = await hedgeSetup(outside, args, ["", "", ""], fakeMachine(outside, {}, { org: false }), teamSource({}, withChoices as typeof teamPack));
    expect(refused.code).toBe(2);
    expect(refused.output).toContain("hedge setup: --workflows: no workflow named team-reviews");
    expect(refused.prompts).toEqual([]);
    expect(machineFile(outside).setup.draft.settings).toBeUndefined();
  });

  test("a run without a person changes nothing for a sign-in while answers are missing", async () => {
    const home = temp.make("home-");
    mkdirSync(join(home, ".config/hedge"), { recursive: true });
    writeFileSync(join(home, ".config/hedge/machine.json"), JSON.stringify({ schema: 1, role: "devbox" }));
    const box = fakeMachine(home, {}, { org: true });
    const result = await hedgeSetup(home, ["--non-interactive", "--preset", "everything"], [], box, teamSource());
    expect(result.code).toBe(2);
    expect(result.output).toContain("  --set slack.userId=<value>");
    expect(box.calls.map((call) => call.command.join(" "))).not.toContain("hogli devbox:start");
  });

  test("Claude and ChatGPT advance on their probes, only for the chosen plans, and the ChatGPT probe is isolated", async () => {
    const home = temp.make("home-");
    const box = fakeMachine(home, { claude: 1, chatgpt: 2 });
    const result = await hedgeSetup(home, ["--preset", "starter"], ["", "", ""], box);
    expect(result.code).toBe(0);
    expect(box.runs).toEqual([{ command: ["claude", "auth", "login"], input: true }]);
    expect((await box.machine.exec(["codex", "exec", "ok"])).code).toBe(0);
    const probes = box.calls.filter((call) => call.command[0] === "codex" && call.command[1] === "exec" && call.command.length > 3);
    expect(probes.length).toBeGreaterThan(1);
    for (const probe of probes) {
      expect(probe.command.slice(0, 6)).toEqual(["codex", "exec", "--ephemeral", "--sandbox", "read-only", "--ignore-user-config"]);
      expect(probe.command).toContain("gpt-6.2-sol");
      expect(probe.timeoutMs).toBe(20000);
      expect(probe.cwd!.startsWith(home)).toBe(false);
      expect(existsSync(probe.cwd!)).toBe(false);
    }
    expect(existsSync(join(home, ".codex"))).toBe(false);

    const other = temp.make("home-");
    const claudeOnly = fakeMachine(other, { claude: 1, chatgpt: 1 });
    await hedgeSetup(other, ["--preset", "starter", "--plan", "claude"], ["", ""], claudeOnly);
    expect(claudeOnly.calls.some((call) => call.command[0] === "codex")).toBe(false);
  });

  test("on a cloud box with no browser, ChatGPT signs in with a device code, and Claude in a terminal, where the person pastes its code", async () => {
    const home = temp.make("home-");
    const box = fakeMachine(home, { claude: 1, chatgpt: 2 });
    const chat = await hedgeSetup(home, ["--chat", "--preset", "starter", "--plan", "both"], [], box);
    expect(chat.code).toBe(2);
    expect(chat.output).toContain("  Needs you: Sign in to Claude\n  In a terminal, run: claude auth login\n");
    expect(box.runs).toEqual([]);
    expect(await box.machine.run(["claude", "auth", "login"], { input: true })).toBe(0);
    const again = await hedgeSetup(home, ["--chat", "--preset", "starter", "--plan", "both"], [], box);
    expect(again.code).toBe(0);
    expect(again.output).toContain("▶ Sign in to ChatGPT");
    expect((await box.machine.exec(["codex", "exec", "ok"])).code).toBe(0);
  });
});

describe("ChatGPT's credentials store", () => {
  const signInCount = (box: ReturnType<typeof fakeMachine>) => box.starts.filter((command) => command.includes("--device-auth")).length;

  test("with no store in the Codex config, the sign-in goes to a file, so a later Codex session over SSH still has it", async () => {
    const home = temp.make("home-");
    const box = fakeMachine(home, { chatgpt: 2 }, { exits: { chatgpt: 0 } });
    const result = await hedgeSetup(home, ["--preset", "starter", "--plan", "codex"], ["", ""], box);
    expect(result.code).toBe(0);
    expect(signInCount(box)).toBe(1);
    expect((await box.machine.exec(["codex", "exec", "ok"])).code).toBe(0);
  });

  test("with a store in the Codex config, setup signs in to that store and checks it, so the person's own Codex sessions have the sign-in", async () => {
    const home = temp.make("home-");
    const box = fakeMachine(home, { chatgpt: 2 }, { exits: { chatgpt: 0 }, codexConfig: 'model = "gpt-6.2-sol"\ncli_auth_credentials_store = "keyring"\n\n[profiles.fast]\nmodel = "x"\n' });
    const result = await hedgeSetup(home, ["--preset", "starter", "--plan", "codex"], ["", ""], box);
    expect(result.code).toBe(0);
    expect(result.output).toContain("$ codex login --device-auth\n");
    expect((await box.machine.exec(["codex", "exec", "ok"])).code).toBe(0);
  });

  test("a store written as a TOML literal string counts too, so the person's own Codex sessions have the sign-in", async () => {
    const home = temp.make("home-");
    const box = fakeMachine(home, { chatgpt: 2 }, { exits: { chatgpt: 0 }, codexConfig: "cli_auth_credentials_store = 'keyring'\n" });
    const result = await hedgeSetup(home, ["--preset", "starter", "--plan", "codex"], ["", ""], box);
    expect(result.code).toBe(0);
    expect((await box.machine.exec(["codex", "exec", "ok"])).code).toBe(0);
  });

  test("a store named only inside a table of the Codex config does not count, so the sign-in still goes to a file", async () => {
    const home = temp.make("home-");
    const box = fakeMachine(home, { chatgpt: 2 }, { exits: { chatgpt: 0 }, codexConfig: '[profiles.other]\ncli_auth_credentials_store = "keyring"\n' });
    expect((await hedgeSetup(home, ["--preset", "starter", "--plan", "codex"], ["", ""], box)).code).toBe(0);
    expect((await box.machine.exec(["codex", "exec", "ok"])).code).toBe(0);
  });
});

describe("ChatGPT's device-code sign-in", () => {
  test("when the account or workspace turns device-code sign-in off, setup says how to turn it on, and how to sign in in a browser over an SSH port forward instead", async () => {
    const home = temp.make("home-");
    const box = fakeMachine(home, { chatgpt: 99 }, { exits: { chatgpt: 1 } });
    const result = await hedgeSetup(home, ["--chat", "--preset", "starter", "--plan", "codex"], [], box);
    expect(result.code).toBe(1);
    expect(result.output).toContain(`codex login -c cli_auth_credentials_store="file" --device-auth ended with code 1, but Sign in to ChatGPT still does not pass its check.`);
    expect(result.output).toContain("When it says that device code sign-in is off, turn on device code authorization for Codex in ChatGPT's settings under Security. In a ChatGPT workspace, a workspace admin turns it on.");
    expect(result.output).toContain(`Or sign in in the browser of your own computer: run ssh -L 1455:localhost:1455 <this box> there, then codex login -c 'cli_auth_credentials_store="file"' in that SSH session, and open the link it prints. Then run hedge setup again.`);
  });
});

describe("ChatGPT's check", () => {

  test("when Codex is signed in but its test request fails, setup reports why, keeps that sign-in, starts no new one, and ends without a crash", async () => {
    const home = temp.make("home-");
    const box = fakeMachine(home, { chatgpt: 99 }, { codexProbe: { output: "ERROR: You hit your spend cap set by the owner of your workspace.\n", loggedIn: true } });
    const result = await hedgeSetup(home, ["--preset", "starter", "--plan", "codex"], ["", ""], box);
    expect(result.code).toBe(2);
    expect(result.output).toContain("  Needs you: Sign in to ChatGPT\n  Codex is signed in, but its test request failed: You hit your spend cap set by the owner of your workspace. Setup keeps that sign-in and starts no new one. To replace it, run codex logout first. Fix that, then run hedge setup again.\n");
    expect(result.output).not.toContain("hedge: ");
    expect(result.output).not.toContain("▶ Sign in to ChatGPT");
    expect(box.codexCredential()).toBe("kept");
  });

  test("a token refresh that times out is not a lost sign-in: setup keeps it and reports the failure", async () => {
    const home = temp.make("home-");
    const box = fakeMachine(home, { chatgpt: 99 }, { codexProbe: { output: "ERROR: Failed to refresh token: error sending request for url (https://auth.openai.com/oauth/token): operation timed out\n", loggedIn: true } });
    const result = await hedgeSetup(home, ["--preset", "starter", "--plan", "codex"], ["", ""], box);
    expect(result.code).toBe(2);
    expect(result.output).toContain("Codex is signed in, but its test request failed: Failed to refresh token: error sending request for url (https://auth.openai.com/oauth/token): operation timed out. Setup keeps that sign-in");
    expect(result.output).not.toContain("▶ Sign in to ChatGPT");
    expect(box.codexCredential()).toBe("kept");
  });

  test("a token refresh that fails on an expired certificate keeps the sign-in codex login status reports, and starts no device sign-in", async () => {
    const home = temp.make("home-");
    const box = fakeMachine(home, { chatgpt: 99 }, { codexProbe: { output: "ERROR: Failed to refresh token: certificate expired\n", loggedIn: true } });
    const result = await hedgeSetup(home, ["--preset", "starter", "--plan", "codex"], ["", ""], box);
    expect(result.code).toBe(2);
    expect(result.output).toContain("Codex is signed in, but its test request failed: Failed to refresh token: certificate expired. Setup keeps that sign-in and starts no new one.");
    expect(box.codexCredential()).toBe("kept");
  });

  test("a test request that says the sign-in expired keeps the sign-in codex login status still reports, and says how to replace it", async () => {
    const home = temp.make("home-");
    const box = fakeMachine(home, { chatgpt: 99 }, { codexProbe: { output: "ERROR: unexpected status 401 Unauthorized: token expired\n", loggedIn: true } });
    const result = await hedgeSetup(home, ["--preset", "starter", "--plan", "codex"], ["", ""], box);
    expect(result.code).toBe(2);
    expect(result.output).toContain("Codex is signed in, but its test request failed: unexpected status 401 Unauthorized: token expired. Setup keeps that sign-in and starts no new one. To replace it, run codex logout first. Fix that, then run hedge setup again.");
    expect(box.codexCredential()).toBe("kept");
  });

  test("when Codex cannot read its credentials store, setup keeps the sign-in, starts no device sign-in, and says why", async () => {
    const home = temp.make("home-");
    const box = fakeMachine(home, { chatgpt: 99 }, { codexProbe: { output: "ERROR: You hit your spend cap.\n", loggedIn: true, statusError: "Error checking login status: failed to read auth from the keyring: Platform secure storage failure\n" } });
    const result = await hedgeSetup(home, ["--preset", "starter", "--plan", "codex"], ["", ""], box);
    expect(result.code).toBe(2);
    expect(result.output).toContain("  Needs you: Sign in to ChatGPT\n  Codex's test request failed: You hit your spend cap, and codex login status could not tell whether Codex is signed in: Error checking login status: failed to read auth from the keyring: Platform secure storage failure. Setup keeps the sign-in it may have and starts no new one. Fix that, then run hedge setup again.\n");
    expect(result.output).not.toContain("▶ Sign in to ChatGPT");
    expect(box.codexCredential()).toBe("kept");
  });

  test("starts a new sign-in when codex login status says Codex is not logged in, and a later Codex session can use the new one", async () => {
    const home = temp.make("home-");
    const box = fakeMachine(home, { chatgpt: 1 }, { exits: { chatgpt: 0 }, codexProbe: { output: "ERROR: unexpected status 401 Unauthorized\n", loggedIn: false } });
    const result = await hedgeSetup(home, ["--preset", "starter", "--plan", "codex"], ["", ""], box);
    expect(result.code).toBe(0);
    expect(box.codexCredential()).toBe("replaced");
    expect((await box.machine.exec(["codex", "exec", "ok"])).code).toBe(0);
  });

  const failsAfterSignIn = { exits: { chatgpt: 0 }, codexProbe: { output: "ERROR: unexpected status 401 Unauthorized\n", loggedIn: false, afterSignIn: "ERROR: You hit your spend cap.\n" } };
  const keptAfterSignIn = "  Codex is signed in, but its test request failed: You hit your spend cap. Setup keeps that sign-in and starts no new one. To replace it, run codex logout first. Fix that, then run";

  test("when the test request fails after a completed device sign-in, setup ends with code 2, keeps the new sign-in, and says to run it again", async () => {
    const home = temp.make("home-");
    const box = fakeMachine(home, { chatgpt: 1 }, failsAfterSignIn);
    const result = await hedgeSetup(home, ["--preset", "starter", "--plan", "codex"], ["", ""], box);
    expect(result.code).toBe(2);
    expect(result.output).toContain(`${keptAfterSignIn} hedge setup again.`);
    expect(box.codexCredential()).toBe("replaced");
  });

});

describe("ChatGPT with own-account balancing", () => {
  const balanced = ["--non-interactive", "--preset", "starter", "--plan", "both", "--add", "hub", "--workflows", "own-account-balancing=on,mcp-gateway=off", "--set", "hub.alias=coder.hedge-hub"];

  test("setup passes without this machine's ChatGPT sign-in, and leaves a To do line that says why", async () => {
    const home = temp.make("home-");
    const box = fakeMachine(home, { chatgpt: 99 });
    const result = await hedgeSetup(home, balanced, [], box);
    expect(result.code).toBe(0);
    expect(result.output).toContain(`  To do: Sign in to ChatGPT. With own-account balancing on, Codex goes through the proxy on the hub once it holds one of your ChatGPT subscriptions, so setup does not need this sign-in. Codex here needs it only until then. Run: codex login -c 'cli_auth_credentials_store="file"' --device-auth.`);
    expect(box.starts.filter((command) => command.includes("--device-auth"))).toEqual([]);
  });

  test("when the check fails on a kept sign-in, the To do line says why and never tells the person to sign in again", async () => {
    const home = temp.make("home-");
    const box = fakeMachine(home, { chatgpt: 99 }, { codexProbe: { output: "ERROR: You hit your spend cap.\n", loggedIn: true } });
    const result = await hedgeSetup(home, balanced, [], box);
    expect(result.code).toBe(0);
    expect(result.output).toContain("  To do: Sign in to ChatGPT. With own-account balancing on, Codex goes through the proxy on the hub once it holds one of your ChatGPT subscriptions, so setup does not need this sign-in. Codex here needs it only until then. Codex is signed in, but its test request failed: You hit your spend cap. Setup keeps that sign-in and starts no new one. To replace it, run codex logout first. Fix that, then run hedge setup again.\n");
    expect(result.output).not.toContain("Run: codex login");
  });

  test("still needs the sign-in when balancing is off", async () => {
    const home = temp.make("home-");
    const result = await hedgeSetup(home, ["--non-interactive", "--preset", "starter", "--plan", "both", "--add", "hub", "--workflows", "mcp-gateway=off", "--set", "hub.alias=coder.hedge-hub"], [], fakeMachine(home, { chatgpt: 99 }));
    expect(result.code).toBe(2);
    expect(result.output).toContain("  Needs you: Sign in to ChatGPT");
  });

  test("a rerun with balancing turned off needs the sign-in that the optional check left open", async () => {
    const home = temp.make("home-");
    const box = fakeMachine(home, { chatgpt: 99 });
    expect((await hedgeSetup(home, balanced, [], box)).code).toBe(0);
    const off = await hedgeSetup(home, ["--non-interactive", "--workflows", "own-account-balancing=off"], [], box);
    expect(off.code).toBe(2);
    expect(off.output).toContain("  Needs you: Sign in to ChatGPT");
  });
});

describe("a pack's sign-in", () => {
  const killed = 143;

  function backgroundCommand(applied: string) {
    let saved = false;
    let end = (_code: number) => {};
    const exited = new Promise<number>((resolve) => (end = resolve));
    let code: number | undefined;
    void exited.then((exit) => (code = exit));
    const lines: string[] = [];
    const machine = {
      exec: async (command: string[]) => ({ code: command.at(-1) === "whoami" && saved ? 0 : 1, output: "" }),
      start: () => ({ stop: () => end(killed), exited }),
      sleep: async () => void (saved = true),
      openUrl: async () => {},
    } as unknown as Machine;
    const context = { terminal: { print: (line: string) => void lines.push(line), ask: async () => "" }, machine, nonInteractive: false };
    const runToEnd = () => {
      if (code !== undefined) return;
      writeFileSync(applied, "applied");
      end(0);
    };
    return { context, runToEnd, exit: () => code, output: () => lines.join("\n") };
  }

  const settle = async () => {
    for (let tick = 0; tick < 50; tick++) await Promise.resolve();
  };

  test("lets its hedge repair command run to its end once the check passes, so the command's own apply completes", async () => {
    const applied = join(temp.make("repair-"), "applied");
    const command = backgroundCommand(applied);
    const human = { id: "login", pack: "team", say: "Sign in.", command: "hedge login", probe: ["hedge", "whoami"] };
    const running = humanStep(packSignIn(human, [], command.context, "/engine"), command.context).run();
    await settle();
    expect(command.output()).not.toContain("✓ Sign in.: done");
    command.runToEnd();
    await running;
    expect([existsSync(applied), command.exit()]).toEqual([true, 0]);
    expect(command.output()).toContain("✓ Sign in.: done");
  });

  test("stops a background command that is not a hedge command once the check passes, and finishes the step", async () => {
    const command = backgroundCommand(join(temp.make("tunnel-"), "applied"));
    const human = { id: "tunnel", pack: "team", say: "Open the tunnel.", command: "t3 connect --keep-running", probe: ["t3", "whoami"] };
    void humanStep(packSignIn(human, [], command.context, "/engine"), command.context).run();
    await settle();
    expect([command.output().includes("✓ Open the tunnel.: done"), command.exit()]).toEqual([true, killed]);
  });

  test("runs this engine's launcher for a leading hedge in its probe, command, and steps", async () => {
    const calls: string[] = [];
    let started = false;
    const machine = {
      async exec(command: string[]) {
        calls.push(command.join(" "));
        const status = command.at(-1) === "status";
        return { code: status && !started ? 1 : 0, output: "" };
      },
    } as unknown as Machine;
    const human = { id: "login", pack: "team", say: "Sign in.", command: "hedge login --web", probe: ["hedge", "whoami"] };
    const steps = [{ id: "start", pack: "team", run: ["hedge", "start"], check: ["hedge", "status"], after: "login" }];
    const signIn = packSignIn(human, steps, { terminal: { print() {}, ask: async () => "" }, machine, nonInteractive: false }, "/engine");
    expect(signIn.command).toEqual(["sh", "-c", "/bin/sh '/engine/hedge' login --web"]);
    await signIn.probe();
    const run = machine.exec.bind(machine);
    machine.exec = async (command: string[]) => (command.at(-1) === "start" && (started = true), run(command));
    await signIn.after!();
    expect(calls).toEqual(["/bin/sh /engine/hedge whoami", "/bin/sh /engine/hedge status", "/bin/sh /engine/hedge start", "/bin/sh /engine/hedge status"]);
  });

  test("in an agent's chat, one that starts no command and opens no page stops with what it needs, as nothing it waits for can happen while setup runs", async () => {
    const lines: string[] = [];
    let sleeps = 0;
    const machine = { exec: async () => ({ code: 1, output: "" }), sleep: async () => {
        if (++sleeps > 2) throw new Error("setup waited for a step that nothing can finish");
      } } as unknown as Machine;
    const context = { terminal: { print: (line: string) => void lines.push(line), ask: async () => "" }, machine, nonInteractive: true, chat: true };
    const human = { id: "source", pack: "team", say: "Save your alert source. Follow the setup note.", probe: ["hedge", "source-saved"] };
    expect(await humanStep(packSignIn(human, [], context, "/engine"), context).run()).toBe("unanswered");
    expect(lines).toEqual(["  Needs you: Save your alert source. Follow the setup note.", "  The team pack needs this."]);
  });

  test("an interactive one reads the keyboard through a pseudo-terminal while setup's own input is not the terminal", async () => {
    const dir = temp.make("tty-");
    const token = join(dir, "token");
    let screen = "";
    const harness = join(import.meta.dir, "fixtures/interactive-step.ts");
    const child = Bun.spawn(["sh", "-c", 'exec "$0" "$1" "$2" </dev/null', process.execPath, harness, token], { terminal: { cols: 100, rows: 30, data: (_, bytes) => void (screen += new TextDecoder().decode(bytes)) } });
    try {
      child.terminal!.write("s3cret\n");
      expect(await child.exited).toBe(0);
    } finally {
      child.kill();
      child.terminal!.close();
    }
    expect(readFileSync(token, "utf8")).toBe("s3cret");
    expect(screen).toContain("✓ Sign in to the team service: done");
    expect(screen).toContain("sleeps=0");
  });
});
