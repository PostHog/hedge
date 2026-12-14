import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { chmodSync, cpSync, existsSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../cli.ts";
import { spawnRunner, type CommandRunner } from "../adapters/run.ts";
import type { Clock } from "../runner/context.ts";
import { git, gitEnv, isolateGit, tempDirs } from "../testing/git.ts";
import { defaultSources } from "../setup/defaults.ts";
import { shareUsagePrompt } from "../setup/share-usage.ts";
import { redact } from "./triage-redact.ts";
import { usageDocs } from "../usage/install.ts";
import { engineRoot, fakeMachine, githubRewrite, hedgeSetup, machineFile, scripted } from "../setup/testing.ts";

isolateGit();
const temp = tempDirs();
afterEach(() => temp.cleanup());

const spell = (alphabet: string, length: number, start: number) => Array.from({ length }, (_, index) => alphabet[(start + index * 11) % alphabet.length]).join("");
const letters = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const mixed = `${letters}23456789`;
const capitals = "ABCDEFGHJKLMNPQRSTUVWXYZ";
const lowers = "abcdefghijkmnopqrstuvwxyz";
const upper = "ABCDEFGHJKLMNPQRSTUVWXYZ234567";

/** Secrets in the shapes real services issue, built at run time so no real-looking secret is in the repository. */
function secrets() {
  return {
    github: ["gh", "p_", spell(mixed, 36, 1)].join(""),
    githubPat: ["github", "_pat_", spell(mixed, 22, 2), "_", spell(mixed, 59, 3)].join(""),
    anthropic: ["sk", "-ant-api03-", spell(mixed, 90, 4)].join(""),
    openai: ["sk", "-proj-", spell(mixed, 48, 5)].join(""),
    slack: ["xo", "xb-", spell("0123456789", 12, 6), "-", spell(mixed, 24, 7)].join(""),
    aws: ["AK", "IA", spell(upper, 16, 8)].join(""),
    jwt: ["ey", "J", spell(mixed, 20, 9), ".", spell(mixed, 30, 10), ".", spell(mixed, 30, 11)].join(""),
    opaque: spell(mixed, 44, 12),
    opaqueLetters: spell(letters, 44, 13),
    cachedLetters: spell(letters, 44, 20),
    splitLetters: [spell(letters, 22, 21), "-", spell(letters, 21, 22)].join(""),
    containedLetters: spell(letters, 32, 23),
    containedSplit: [spell(letters, 16, 24), "-", spell(letters, 16, 25)].join(""),
    unevenSplit: [spell(capitals, 13, 26), spell(lowers, 4, 27), "_", spell(capitals, 3, 28), spell(lowers, 13, 29), "=="].join(""),
    padded: [spell(capitals, 8, 30), spell(lowers, 24, 31), "=="].join(""),
    longPart: [spell(capitals, 97, 32), spell(lowers, 31, 33), "_", spell(letters, 16, 34)].join(""),
    longLowerPart: [spell(lowers, 97, 35), spell(capitals, 31, 36), "_", spell(letters, 16, 37)].join(""),
    password: spell(mixed, 14, 14),
    privateKey: ["-----BEGIN OPENSSH ", "PRIVATE KEY-----\n", spell(mixed, 64, 15).match(/.{16}/g)!.join("\n"), "\n-----END OPENSSH ", "PRIVATE KEY-----"].join(""),
    multiline: [spell(mixed, 10, 16), " river\npearl ", spell(mixed, 10, 17)].join(""),
    email: ["nora.", spell("abcdefgh", 5, 18), "@", "example-corp.io"].join(""),
  };
}

/** Each line of each secret, without the markers around a private key. */
const secretParts = (leaked: ReturnType<typeof secrets>) => Object.values(leaked).flatMap((secret) => secret.split("\n")).filter((line) => !line.startsWith("-----")).map((line) => line.replace(/^(?:pearl | river)/, ""));

type Sent = { command: string[]; input?: string };

function capture(sent: Sent[], gh: { code: number; stdout: string; stderr?: string } = { code: 0, stdout: "https://github.com/PostHog/hedge/issues/999\n" }): CommandRunner {
  const versions: Record<string, string> = { t3: "t3 0.0.42\n", claude: "2.1.300 (Claude Code)\n", codex: "codex-cli 0.170.0\n", gh: "gh version 2.80.0 (2026-10-01)\nhttps://github.com/cli/cli/releases/tag/v2.80.0\n" };
  return async (command, options = {}) => {
    sent.push({ command, ...(options.input === undefined ? {} : { input: options.input }) });
    if (command[0] === "gh" && command[1] === "issue") return gh;
    if (command[0] === "git" && command.includes("user.name")) return { code: 0, stdout: "Nora Quill\n" };
    if (command[0] === "git" && command.includes("describe")) return { code: 0, stdout: "v1.4.0-3-gabc1234\n" };
    if (command[0] === "git" && command.includes("get-url")) return { code: 0, stdout: "https://github.com/nora/team-dotfiles.git\n" };
    const version = versions[command[0]!];
    return version ? { code: 0, stdout: version } : { code: 1, stdout: "", stderr: "not found" };
  };
}

/** A machine whose last setup failed, with secrets and private names in its transcript and errors. */
function failedMachine(home: string, leaked = secrets()) {
  const profileDir = join(home, "profile");
  mkdirSync(profileDir, { recursive: true });
  writeFileSync(join(profileDir, "hedge.json"), JSON.stringify({ schema: 1, engine: { repo: "PostHog/hedge", ref: "v1", channel: "release" }, sources: [{ name: "team", repo: "secret-org/team-packs", ref: "main" }], packs: ["pull-requests", "team"], plan: "both", settings: { "memory.repo": "nora/agent-notes" }, workflows: {}, hub: "hub-big-box", devboxes: ["node-west-7"] }));
  mkdirSync(join(home, ".config/hedge"), { recursive: true });
  writeFileSync(join(home, ".config/hedge/machine.json"), JSON.stringify({ schema: 1, role: "mac", name: "noras-mbp", profileDir, devboxes: ["node-west-7", "q7"], setup: { done: ["bootstrap", "github", "packs"] } }));
  const state = join(home, ".local/state/hedge/logs");
  mkdirSync(state, { recursive: true });
  writeFileSync(
    join(state, "setup.log"),
    [
      "=== hedge setup at 2026-11-11T10:00:00.000Z",
      "Hedge setup · 4 of 8 · about 6 min left",
      "▶ Set up this Mac: hedge apply installs your packs",
      `  export GITHUB_TOKEN=${leaked.github}`,
      `  Authorization: Bearer ${leaked.jwt}`,
      `  ANTHROPIC_API_KEY="${leaked.anthropic}"`,
      `  OPENAI_API_KEY: ${leaked.openai}`,
      `  pat ${leaked.githubPat} slack ${leaked.slack} aws ${leaked.aws}`,
      `  opaque ${leaked.opaque} and ${leaked.opaqueLetters} in a log`,
      "  tapped /opt/homebrew/Library/Taps/homebrew/homebrew-core for AbstractSingletonProxyFactoryBean",
      `  cached /opt/homebrew/var/lib/someservice/sessions/cache/storage/tokens/current/${leaked.cachedLetters}`,
      `  refresh ${leaked.splitLetters} and HEDGE_ENGINE_DIR/scripts/build-page-and-site`,
      `  kept /Library/Application/Containers/Preferences/Caches/Storage/Sessions/Current/${leaked.containedLetters}`,
      `  kept /Library/Application/Containers/Preferences/Caches/Storage/Sessions/Current/${leaked.containedSplit}`,
      `  refresh ${leaked.unevenSplit} done, then ${leaked.longPart}`,
      `  kept /Library/Application/Containers/Preferences/Caches/Storage/Sessions/Current/${leaked.unevenSplit} and ${leaked.padded}`,
      `  kept /Library/Application/Containers/Preferences/Caches/Storage/Sessions/Current/${leaked.longLowerPart}`,
      `  cloning https://nora:${leaked.password}@github.com/nora/hedge-profile.git`,
      `  Pairing URL: http://127.0.0.1:3773/pair#token=${leaked.password}`,
      leaked.privateKey,
      `  PASSWORD="${leaked.multiline}"`,
      "  mailto first%2Elast%40mail%2Eexample%2Ecom and git@example.com, cloned git@github.com:acme/tools.git",
      "  read /Users/Taylor Smith/.ssh/config and C:\\Users\\Taylor Smith\\.ssh\\id_ed25519",
      `  author ${leaked.email} at noras-mbp.local, Nora Quill`,
      `  ssh node-west-7.corp.internal (10.20.30.40) hedge doctor`,
      `  {"password":"${leaked.password} horse, battery staple"} and {'client_secret': '${leaked.opaque.slice(0, 12)}'}`,
      `  invited ${leaked.email.replace("@", "%40")} as Nora%20Quill and Nora+Quill, then ssh q7 true (Q7 stays)`,
      `  read C:\\Users\\NoraQ\\.ssh\\id_ed25519 and C:\\Users\\NoraQ\\.gitconfig`,
      "  pushed nora/team-dotfiles and cloned nora/agent-notes",
      "  Created the private repo nora/hedge-profile",
      "  cloned nora/fleet-profile-nora from before the rename",
      `  wrote ${home}/.claude/settings.json and /Users/nora/.zshrc`,
      "  fetched secret-org/team-packs at main",
      "  engine at 0123456789abcdef0123456789abcdef01234567",
      "hedge doctor: Everything matches. engine 0123456789abcdef0123456789abcdef01234567 v1.4.0 at git@github.com:nora/hedge-profile.git",
      "  - Token scopes: 'repo', 'read:org'",
      "hedge: hedge apply could not set up this machine. Fix what it says above, then run hedge setup again.",
    ].join("\n") + "\n",
  );
  writeFileSync(join(state, "setup-failed.json"), JSON.stringify({ at: "2026-11-11T10:03:00.000Z", step: "4 of 8: Set up this Mac", error: `hedge apply could not set up this machine on noras-mbp for ${leaked.email}.` }));
  return leaked;
}

async function triage(home: string, args: string[], replies: string[], sent: Sent[] = [], gh?: Parameters<typeof capture>[1]) {
  const io = scripted(replies);
  const code = await main(["triage", ...args], { home, engineRoot, platform: "darwin", env: {}, print: io.terminal.print, terminal: io.terminal, capture: capture(sent, gh), hostname: () => "noras-mbp.local", run: async () => 0 });
  return { code, output: io.output(), prompts: io.prompts, sent };
}

const savedReports = (home: string) => readdirSync(home).filter((name) => name.startsWith("hedge-triage-"));

const logs = (home: string) => join(home, ".local/state/hedge/logs");
const defaultsProfile = { schema: 1, engine: { repo: "PostHog/hedge", ref: "v1", channel: "release" }, sources: defaultSources, packs: ["pull-requests"], plan: "both", settings: {}, workflows: {} };

function writeJson(path: string, value: unknown) {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value));
}

function defaultsMachine(home: string, profile: Record<string, unknown> = defaultsProfile) {
  const profileDir = join(home, "profile");
  writeJson(join(profileDir, "hedge.json"), profile);
  writeJson(join(home, ".config/hedge/machine.json"), { schema: 1, role: "mac", name: "noras-mbp", profileDir, setup: { done: ["bootstrap", "github", "packs"] } });
  writeRecords(home, "=== hedge setup --preset starter at 2026-11-11T10:00:00.000Z", "  fetched agent-skills from https://github.com/Silthus/agent-skills.git");
  return profileDir;
}

function newcomer(home: string, sources: unknown[] = defaultSources) {
  writeJson(join(home, ".config/hedge/machine.json"), { schema: 1, role: "mac", name: "noras-mbp", setup: { done: ["bootstrap"], draft: { sources, packs: ["pull-requests"] } } });
  writeRecords(home, "=== hedge setup at 2026-11-11T10:00:00.000Z", "  Open https://github.com/login/device and enter the code", "  Turn it on? (Y/n) y");
}

function writeRecords(home: string, ...lines: string[]) {
  writeJson(join(logs(home), "setup.log"), [...lines, "Hedge setup · 4 of 8 · about 6 min left", "▶ Set up this Mac: hedge apply installs your packs", "✗ hedge apply could not set up this machine."].join("\n") + "\n");
  writeJson(join(logs(home), "setup-failed.json"), { at: "2026-11-11T10:03:00.000Z", step: "4 of 8: Set up this Mac", error: "hedge apply could not set up this machine." });
  writeJson(join(logs(home), "setup-timings.json"), { schema: 1, started: "2026-11-11T10:00:00.000Z", steps: [{ id: "apply", title: "Set up this Mac", kind: "apply", start: "2026-11-11T10:01:10.000Z", end: "2026-11-11T10:03:00.000Z", seconds: 110, blocked: false, outcome: "failed", error: "exit 1" }], usable: null, usableSeconds: null, blockedSteps: 0 });
}

function github(folder: string, others: CommandRunner = capture([])): CommandRunner {
  return async (command, options = {}) => {
    if (command[0] !== "gh") return others(command, options);
    const flags = new Map<string, string>();
    for (let index = 3; index < command.length; index += 2) flags.set(command[index]!.replace(/^-R$/, "--repo").replace(/^-t$/, "--title").replace(/^-b$/, "--body").replace(/^-F$/, "--body-file"), command[index + 1] ?? "");
    const [repo, title] = [flags.get("--repo"), flags.get("--title")];
    const body = flags.get("--body") ?? (flags.get("--body-file") === "-" ? options.input : undefined);
    const known = [...flags.keys()].every((flag) => ["--repo", "--title", "--body", "--body-file"].includes(flag));
    if (command.slice(1, 3).join(" ") !== "issue create" || command.length % 2 === 0 || !known || repo !== "PostHog/hedge" || !title || body === undefined) return { code: 1, stdout: "", stderr: `fake GitHub: unknown request ${command.join(" ")}` };
    const number = readdirSync(folder).length + 1;
    writeFileSync(join(folder, `${number}.md`), `${repo}\n# ${title}\n\n${body}`);
    return { code: 0, stdout: `https://github.com/PostHog/hedge/issues/${number}\n` };
  };
}

async function triageOn(home: string, args: string[], replies: string[] = [], env: Record<string, string> = {}, run: () => Promise<number> = async () => 0, clock?: Clock, others?: CommandRunner) {
  const issues = temp.make("github-");
  const io = scripted(replies);
  const code = await main(["triage", ...args], { home, engineRoot, platform: "darwin", env, print: io.terminal.print, terminal: io.terminal, capture: github(issues, others), hostname: () => "noras-mbp.local", run, ...(clock ? { clock } : {}) });
  const opened = readdirSync(issues).map((name) => readFileSync(join(issues, name), "utf8"));
  return { code, output: io.output(), prompts: io.prompts, opened, saved: savedReports(home).map((name) => readFileSync(join(home, name), "utf8")) };
}

const refusal = "Hedge cannot prove this report holds no private names, so it saves it to a file.";
const privateRoute = "It may name private repos, so do not post it in a public issue. Send the file in a private message to the person who set up Hedge for your team. If you set up Hedge alone, or your team lets you share those names, open https://github.com/PostHog/hedge/issues/new and ask the Hedge maintainer for a private channel. Do not attach the file there.";
const teamSource = { name: "acme-tools", repo: "acme/acme-tools", ref: "main" };

describe("hedge triage", () => {
  test("shows what went wrong, the failed step, versions, doctor and the transcript, with every secret and name removed, and saves it on ↵", async () => {
    const home = temp.make("home-");
    const leaked = failedMachine(home);
    const result = await triage(home, [], ["setup hangs at step 4", ""]);
    expect(result.code).toBe(0);
    expect(result.prompts).toEqual(["What went wrong, in a few words? Press ↵ to skip: ", "Press ↵ to save it, or type a number: "]);
    const shown = result.output;
    expect(shown).toContain("# hedge triage: setup hangs at step 4");
    expect(shown).toContain("## What happened\n\nsetup hangs at step 4");
    expect(shown).toContain("- Role: mac");
    expect(shown).toContain("- Steps done: bootstrap, github, packs");
    expect(shown).toContain("- Failed at 2026-11-11T10:03:00.000Z, 4 of 8: Set up this Mac: hedge apply could not set up this machine on <this machine> for <email>.");
    expect(shown).toContain("- Engine: v1.4.0-3-gabc1234");
    expect(shown).toContain("- Profile engine pin: PostHog/hedge@v1 (release)");
    expect(shown).toContain("- Packs: pull-requests, team; plan both");
    expect(shown).toContain("- T3 Code: t3 0.0.42");
    expect(shown).toContain("- Claude Code: 2.1.300 (Claude Code)");
    expect(shown).toContain("- Codex: codex-cli 0.170.0");
    expect(shown).toContain("- gh: gh version 2.80.0 (2026-10-01)");
    expect(shown).toContain(`- Bun: ${Bun.version}`);
    expect(shown).toContain("- OS: not found (darwin ");
    expect(shown).toContain("## hedge doctor\n\n```text\nhedge: ");
    expect(shown).toContain("▶ Set up this Mac: hedge apply installs your packs");
    expect(shown).toContain("export GITHUB_TOKEN=<redacted>");
    expect(shown).toContain("opaque <secret> and <secret> in a log");
    expect(shown).toContain("tapped /opt/homebrew/Library/Taps/homebrew/homebrew-core for AbstractSingletonProxyFactoryBean");
    expect(shown).toContain("refresh <secret> and HEDGE_ENGINE_DIR/scripts/build-page-and-site");
    expect(shown).toContain("https://<credentials>@github.com/<profile repo>.git");
    expect(shown).toContain(`{"password":"<redacted>"} and {'client_secret': '<redacted>'}`);
    expect(shown).toContain("invited <email> as <name> and <name>, then ssh <devbox 2> true (Q7 stays)");
    expect(shown).toContain("read C:\\Users\\<user>\\.ssh\\id_ed25519 and C:\\Users\\<user>\\.gitconfig");
    expect(shown).toContain("pushed <profile repo> and cloned <private repo>");
    expect(shown).toContain("Created the private repo <profile repo>");
    expect(shown).toContain("cloned <profile repo> from before the rename");
    expect(shown).toContain("hedge doctor: Everything matches. engine 0123456789abcdef0123456789abcdef01234567 v1.4.0 at git@github.com:<profile repo>.git");
    expect(shown).toContain("ssh <devbox 1>.<host> (<ip>) hedge doctor");
    expect(shown).toContain("wrote ~/.claude/settings.json and /Users/<user>/.zshrc");
    expect(shown).toContain("<private key>\n  PASSWORD=\"<redacted>\"\n");
    expect(shown).toContain("mailto <email> and <email>, cloned git@github.com:acme/tools.git");
    expect(shown).toContain("read /Users/<user>/.ssh/config and C:\\Users\\<user>\\.ssh\\id_ed25519");
    expect(shown).toContain("fetched <team source> at main");
    expect(shown).toContain("at <this machine>, <name>");
    expect(shown).toContain("engine at 0123456789abcdef0123456789abcdef01234567");
    expect(shown).toContain("- Token scopes: 'repo', 'read:org'");
    expect(shown).toContain("Hedge removed tokens, keys, email addresses, hostnames and home paths from this report.");
    const report = shown.slice(0, shown.indexOf("Send this report"));
    for (const part of secretParts(leaked)) expect(report).not.toContain(part);
    for (const name of ["noras-mbp", "node-west-7", "hub-big-box", "10.20.30.40", "secret-org", "Nora Quill", "Nora%20Quill", "NoraQ", "horse", "Taylor", "Smith", "first", "mail%2E", "example.com", "team-dotfiles", "agent-notes", leaked.opaque.slice(0, 12), home]) expect(report).not.toContain(name);

    const [file] = savedReports(home);
    expect(shown).toContain(`✓ Saved the report to ${join(home, file!)}.`);
    const saved = readFileSync(join(home, file!), "utf8");
    expect(saved).toStartWith("# hedge triage: setup hangs at step 4\n\n## What happened");
    for (const part of secretParts(leaked)) expect(saved).not.toContain(part);
    expect(saved).not.toContain(home);
    expect(result.sent.some((call) => call.command[1] === "issue")).toBe(false);
  });

  test("with 1, opens a public issue on the engine repo with the shown report", async () => {
    const home = temp.make("home-");
    defaultsMachine(home);
    const result = await triageOn(home, [], ["", "1"]);
    expect(result.code).toBe(0);
    expect(result.opened).toHaveLength(1);
    const [destination, ...issue] = result.opened[0]!.split("\n");
    expect(destination).toBe("PostHog/hedge");
    expect(issue.slice(0, 7).join("\n")).toBe("# hedge triage: setup failed: hedge apply could not set up this machine.\n\n## What happened\n\nNot described.\n\n## Setup");
    expect(result.output).toContain(issue.slice(0, 14).join("\n"));
    expect(result.output).toEndWith("✓ Opened https://github.com/PostHog/hedge/issues/1");
    expect(result.saved).toEqual([]);
  });

  test("names what setup saved before a profile exists: the machine name, draft sources, and the repos it created", async () => {
    const home = temp.make("home-");
    mkdirSync(join(home, ".config/hedge"), { recursive: true });
    writeFileSync(join(home, ".config/hedge/machine.json"), JSON.stringify({ schema: 1, role: "mac", name: "ssh-silver-fox", setup: { done: ["bootstrap", "github"], draft: { sources: [{ name: "acme", repo: "acme/private-packs", ref: "main" }], settings: { "orchestration.ledgerRepo": "acme/loop-ledger" } } } }));
    mkdirSync(join(home, ".local/state/hedge/logs"), { recursive: true });
    writeFileSync(join(home, ".local/state/hedge/logs/setup.log"), "  on ssh-silver-fox: fetched acme/private-packs, ledger acme/loop-ledger\n  ✓ Created the private repo acme/hedge-memory\n  Hedge creates the private repos acme/one and acme/two in your account\n");
    writeFileSync(join(home, ".local/state/hedge/logs/setup-failed.json"), JSON.stringify({ at: "2026-11-11T10:03:00.000Z", error: "could not push acme/private-packs from ssh-silver-fox" }));
    const result = await triage(home, ["--print"], []);
    expect(result.output).toContain("# hedge triage: setup failed: could not push <acme source> from <this machine>\n");
    expect(result.output).toContain("  on <this machine>: fetched <acme source>, ledger <private repo>\n  ✓ Created the private repo <memory repo>\n  Hedge creates the private repos <private repo> in your account\n");
    for (const name of ["silver-fox", "private-packs", "loop-ledger", "acme/"]) expect(result.output).not.toContain(name);
  });

  test("a setup draft with a malformed pack list still hides its sources, and saves", async () => {
    const home = temp.make("home-");
    writeJson(join(home, ".config/hedge/machine.json"), { schema: 1, role: "mac", name: "noras-mbp", setup: { done: ["bootstrap"], draft: { sources: [{ name: "acme", repo: "acme/private-packs", ref: "main" }], packs: "pull-requests", engine: "PostHog/hedge" } } });
    writeRecords(home, "=== hedge setup at 2026-11-11T10:00:00.000Z", "  fatal: could not read from acme/private-packs");
    const printed = await triageOn(home, ["--print"]);
    expect(printed.output).toContain("could not read from <acme source>");
    expect(printed.output).not.toContain("private-packs");
    const sent = await triageOn(home, ["--send"]);
    expect([sent.opened.length, sent.saved.length]).toEqual([0, 1]);
    expect(sent.saved[0]).not.toContain("private-packs");
  });

  test("a setup draft with a malformed pack list and a source repo that is not valid text still saves a report", async () => {
    const home = temp.make("home-");
    writeJson(join(home, ".config/hedge/machine.json"), { schema: 1, role: "mac", name: "noras-mbp", setup: { done: ["bootstrap"], draft: { sources: [{ name: "acme", repo: "acme/\uD800packs", ref: "main" }], packs: "pull-requests" } } });
    writeRecords(home, "=== hedge setup at 2026-11-11T10:00:00.000Z");
    const result = await triageOn(home, ["--send"]);
    expect([result.code, result.opened.length, result.saved.length]).toEqual([1, 0, 1]);
  });

  test("a long title is cut after redaction, so no part of a secret reaches the issue", async () => {
    const home = temp.make("home-");
    const { email } = failedMachine(home);
    const result = await triage(home, ["--print", "--note", `${"y".repeat(90)} ${email} could not sign in`], []);
    const title = result.output.split("\n").find((line) => line.startsWith("# "))!.slice(2);
    expect(title).toStartWith(`hedge triage: ${"y".repeat(90)} <email> could …`);
    expect(title).not.toContain(email.split("@")[0]!);
  });

  test("when gh cannot open the issue, saves the report and names the page to paste it into", async () => {
    const home = temp.make("home-");
    defaultsMachine(home);
    const result = await triage(home, ["--send"], [], [], { code: 4, stdout: "", stderr: `To get started with GitHub CLI, please run:  gh auth login\nnot logged in at ${home} on noras-mbp as Nora Quill\n` });
    expect(result.code).toBe(1);
    expect(result.prompts).toEqual([]);
    expect(result.output).toContain("Could not open the issue: not logged in at ~ on <this machine> as <name>");
    const [file] = savedReports(home);
    expect(result.output).toEndWith(`Saved the report to ${join(home, file!)}. Open https://github.com/PostHog/hedge/issues/new and paste it there.`);
  });

  test("3 sends and saves nothing, --print only shows, and Ctrl-C stops without sending", async () => {
    const home = temp.make("home-");
    failedMachine(home);
    const neither = await triage(home, [], ["", "7", "3"]);
    expect(neither).toMatchObject({ code: 0 });
    expect(neither.output).toEndWith("Nothing was sent or saved.");
    const printed = await triage(home, ["--print", "--note", "agent asked"], []);
    expect(printed.code).toBe(0);
    expect(printed.prompts).toEqual([]);
    expect(printed.output).toContain("# hedge triage: agent asked");
    const stopped = await triage(home, [], [""]);
    expect(stopped.code).toBe(130);
    expect(stopped.output).toEndWith("Stopped. Nothing was sent.");
    expect(savedReports(home)).toEqual([]);
    expect([...neither.sent, ...printed.sent, ...stopped.sent].some((call) => call.command[1] === "issue")).toBe(false);
  });

  test("--save writes the report to the named file, and two modes at once are refused", async () => {
    const home = temp.make("home-");
    failedMachine(home);
    const path = join(home, "report.md");
    expect((await triage(home, ["--save", path], [])).code).toBe(0);
    expect(readFileSync(path, "utf8")).toContain("## Setup transcript");
    const both = await triage(home, ["--print", "--send"], []);
    expect(both.code).toBe(2);
    expect(both.output).toBe("hedge triage: pick one of --print, --save and --send");
  });

  test("on a machine without setup, says what it lacks instead of failing", async () => {
    const home = temp.make("home-");
    const result = await triage(home, ["--print"], []);
    expect(result.code).toBe(0);
    expect(result.output).toContain("- No machine file: hedge setup has not saved progress on this machine.");
    expect(result.output).toContain("- No failed setup run is recorded.");
    expect(result.output).toContain("- No setup timings recorded.");
    expect(result.output).toContain("- Profile engine pin: no profile");
    expect(result.output).toContain("hedge: no profile on this machine.");
    expect(result.output).toContain("No setup transcript on this machine.");
  });

  test("shows the setup timings and t_usable when setup wrote them", async () => {
    const home = temp.make("home-");
    failedMachine(home);
    const steps = [
      { id: "github", title: "Sign in to GitHub", start: "2026-11-11T10:00:05.000Z", end: "2026-11-11T10:01:10.000Z", blocked: true, outcome: "done" },
      { id: "apply", title: "Set up | this Mac", start: "2026-11-11T10:01:10.000Z", end: "2026-11-11T10:03:00.000Z", blocked: false, outcome: "failed", error: "exit 1" },
      { id: "check", start: "2026-11-11T10:03:00.000Z" },
    ];
    writeFileSync(join(home, ".local/state/hedge/logs/setup-timings.json"), JSON.stringify({ schema: 1, started: "2026-11-11T10:00:00.000Z", usable: "2026-11-11T10:04:12.000Z", steps }));
    const result = await triage(home, ["--print"], []);
    expect(result.output).toContain(["- t_usable: 4m 12s", "", "| Step | Took | Waited on you | Result |", "| --- | --- | --- | --- |", "| Sign in to GitHub | 1m 5s | yes | done |", "| Set up \\| this Mac | 1m 50s | no | failed: exit 1 |", "| check | still running | no |  |"].join("\n"));
  });

  test("before setup reaches t_usable, shows the steps it timed and no t_usable", async () => {
    const home = temp.make("home-");
    failedMachine(home);
    const github = { id: "github", title: "Sign in to GitHub", kind: "human", start: "2026-11-11T10:00:05.000Z", end: "2026-11-11T10:00:47.000Z", seconds: 42, blocked: true, outcome: "done" };
    writeFileSync(join(home, ".local/state/hedge/logs/setup-timings.json"), JSON.stringify({ schema: 1, started: "2026-11-11T10:00:00.000Z", usable: null, usableSeconds: null, blockedSteps: 1, steps: [github] }));
    const result = await triage(home, ["--print"], []);
    expect(result.output).toContain("- Failed at 2026-11-11T10:03:00.000Z, 4 of 8: Set up this Mac: hedge apply could not set up this machine on <this machine> for <email>.\n\n| Step | Took | Waited on you | Result |");
    expect(result.output).toContain("| Sign in to GitHub | 42s | yes | done |");
    expect(result.output).not.toContain("t_usable");
  });

  test("keeps a long transcript under GitHub's issue size by cutting its oldest lines", async () => {
    const home = temp.make("home-");
    defaultsMachine(home);
    const state = join(home, ".local/state/hedge/logs");
    writeFileSync(join(state, "setup.log"), Array.from({ length: 400 }, (_, index) => `line ${index} ${"x".repeat(200)}`).join("\n"));
    const result = await triage(home, ["--send"], []);
    const body = result.sent.find((call) => call.command[1] === "issue")!.input!;
    expect(body.length).toBeLessThanOrEqual(60_000);
    expect(body).toMatch(/## Setup transcript \(newest \d+ lines\)\n\n```text\nline \d+ x/);
    expect(body).toContain("line 399 ");
    expect(body).not.toContain("line 0 ");
    expect(body).toEndWith("Made by `hedge triage`.");
  });

  test("a huge dotted transcript line still gives a report that fits", async () => {
    const home = temp.make("home-");
    defaultsMachine(home);
    writeFileSync(join(home, ".local/state/hedge/logs/setup.log"), `${"a.".repeat(1_048_576)}\nthe newest line\n`);
    const result = await triage(home, ["--send"], []);
    const body = result.sent.find((call) => call.command[1] === "issue")!.input!;
    expect(body.length).toBeLessThanOrEqual(60_000);
    expect(body).toContain("## Setup transcript (newest 1 lines)\n\n```text\nthe newest line\n```\n\nMade by `hedge triage`.");
    expect(body).toContain("## hedge doctor");
  }, 2_000);

  test("a long GitHub URL with a run of punctuation inside still gives a report soon", async () => {
    const home = temp.make("home-");
    defaultsMachine(home);
    writeRecords(home, `  fetch https://github.com/PostHog/hedge${".".repeat(200_000)}/`);
    const result = await triageOn(home, ["--send"]);
    expect(result.opened).toHaveLength(1);
    expect(result.code).toBe(0);
  });

  test("scrubs private source names in unpinned-source advisories in both doctor output and transcript while keeping public defaults", async () => {
    const home = temp.make("home-");
    failedMachine(home);
    const profileFile = join(home, "profile/hedge.json");
    const profile = JSON.parse(readFileSync(profileFile, "utf8"));
    writeFileSync(profileFile, JSON.stringify({ ...profile, packs: [], sources: [{ name: "acme-internal", repo: "secret-org/team-packs", ref: "main" }] }));
    writeFileSync(
      join(home, ".local/state/hedge/logs/setup.log"),
      [
        "Note: The pack source acme-internal is not pinned to a commit SHA. Pin its ref in hedge.json, so each apply loads the same packs, even offline.",
        "Note: The pack source agent-skills is not pinned to a commit SHA. Pin its ref in hedge.json, so each apply loads the same packs, even offline.",
      ].join("\n") + "\n",
    );
    const result = await triage(home, ["--print"], []);
    expect(result.code).toBe(0);
    const doctorSection = result.output.slice(result.output.indexOf("## hedge doctor"), result.output.indexOf("## Setup transcript"));
    expect(doctorSection).toContain("Note: The pack source <private source> is not pinned to a commit SHA.");
    expect(doctorSection).not.toContain("acme-internal");
    expect(doctorSection).toContain("To do: Hedge holds a pack source outside your defaults, team, and profile until someone approves it.");
    expect(doctorSection).not.toContain("secret-org");
    expect(result.output).toContain("Note: The pack source <private source> is not pinned to a commit SHA.");
    expect(result.output).toContain("Note: The pack source agent-skills is not pinned to a commit SHA.");
    expect(result.output).not.toContain("acme-internal");
  });
});

describe("hedge triage opens a public issue only when it proves the report names no private pack source", () => {
  test("a machine with only Hedge's default sources still opens the issue with --send and with 1", async () => {
    const home = temp.make("home-");
    defaultsMachine(home);
    const sent = await triageOn(home, ["--send"]);
    expect(sent.code).toBe(0);
    expect(sent.opened).toHaveLength(1);
    expect(sent.opened[0]).toStartWith("PostHog/hedge\n# hedge triage: setup failed: hedge apply could not set up this machine.\n\n## What happened");
    expect(sent.output).toEndWith("✓ Opened https://github.com/PostHog/hedge/issues/1");
    const picked = await triageOn(home, [], ["", "1"]);
    expect(picked.output).toContain("  1) Open a public issue on github.com/PostHog/hedge with it");
    expect(picked.opened).toHaveLength(1);
    expect(picked.output).not.toContain(refusal);
  });

  test("a newcomer whose first setup failed before it saved a profile still opens the issue", async () => {
    const home = temp.make("home-");
    newcomer(home);
    const sent = await triageOn(home, ["--send"]);
    expect(sent.code).toBe(0);
    expect(sent.opened).toHaveLength(1);
    expect(sent.opened[0]).toContain("Open https://github.com/login/device and enter the code");
  });

  const escapes: Array<[string, (home: string) => Record<string, string> | void]> = [
    ["a profile source that is not a Hedge default, whose short name Git printed alone", (home) => {
      defaultsMachine(home, { ...defaultsProfile, sources: [...defaultSources, teamSource] });
      writeRecords(home, "  fatal: could not read from acme-tools-x");
    }],
    ["a team repo saved under a default source name", (home) => void defaultsMachine(home, { ...defaultsProfile, sources: [{ ...defaultSources[0]!, repo: "acme/agent-skills" }] })],
    ["a setup draft with a team source, before a profile exists", (home) => newcomer(home, [...defaultSources, teamSource])],
    ["a --team header that falls out of the newest 400 transcript lines", (home) => {
      newcomer(home);
      writeRecords(home, "=== hedge setup --team acme at 2026-11-11T10:00:00.000Z", ...Array.from({ length: 450 }, (_, index) => `  loading step ${index}`));
    }],
    ["a repository moved redirect in the setup timings", (home) => {
      defaultsMachine(home);
      writeJson(join(logs(home), "setup-timings.json"), { steps: [{ id: "packs", outcome: "failed", error: "remote: This repository moved. Please use the new location: https://github.com/acme/team-pack.git" }] });
    }],
    ["a raw Git error in the failure record", (home) => {
      defaultsMachine(home);
      writeJson(join(logs(home), "setup-failed.json"), { at: "2026-11-11T10:03:00.000Z", error: "git clone git@github.com:acme/team-pack.git failed" });
    }],
    ["a repo path in the whole setup transcript", (home) => {
      defaultsMachine(home);
      writeRecords(home, "  gh api -X POST repos/acme/team-pack/transfer");
    }],
    ["a Git URL on another host in the setup transcript", (home) => {
      defaultsMachine(home);
      writeRecords(home, "  fatal: unable to access 'https://git.example.org/acme/team-pack/': 403");
    }],
    ["a repo behind a JSON escape in the failure record", (home) => {
      defaultsMachine(home);
      writeJson(join(logs(home), "setup-failed.json"), '{"at":"2026-11-11T10:03:00.000Z","error":"could not clone acme\\/team-pack"}');
    }],
    ["a setup transcript that cannot be read", (home) => {
      defaultsMachine(home);
      rmSync(join(logs(home), "setup.log"));
      mkdirSync(join(logs(home), "setup.log"));
    }],
    ["a mirror of a default repo on another Git host", (home) => {
      defaultsMachine(home);
      writeRecords(home, "  fatal: could not read https://git.example.org/Silthus/agent-skills.git");
    }],
    ["an SSH remote of a default repo on another Git host", (home) => {
      defaultsMachine(home);
      writeRecords(home, "  fatal: could not read git@git.example.org:mattpocock/skills.git");
    }],
    ["a repo named like Hedge's yes/no prompt", (home) => {
      defaultsMachine(home);
      writeRecords(home, "  could not fetch (Y/n)");
    }],
    ["a failure record that holds Hedge's yes/no prompt with a repo in it", (home) => {
      defaultsMachine(home);
      writeJson(join(logs(home), "setup-failed.json"), { at: "2026-11-11T10:03:00.000Z", error: "Fetch failed? (Y/n) was the repo." });
    }],
    ["a transcript line that holds Hedge's yes/no prompt and goes on past the answer", (home) => {
      defaultsMachine(home);
      writeRecords(home, "  Fetch failed? (Y/n) was the repo.");
    }],
    ["timings whose start time is not text", (home) => {
      defaultsMachine(home);
      writeJson(join(logs(home), "setup-timings.json"), { schema: 1, started: 123, steps: [] });
    }],
    ["a teams file with a team in it", (home) => {
      defaultsMachine(home);
      writeJson(join(home, ".config/hedge/teams.json"), [{ org: "acme", source: { name: "acme-tools", repo: "acme/acme-tools", ref: "main" } }]);
    }],
    ["a teams file that does not parse", (home) => {
      defaultsMachine(home);
      writeFileSync(join(home, ".config/hedge/teams.json"), "[");
    }],
    ["a misspelled --team value in the transcript", (home) => {
      defaultsMachine(home);
      writeRecords(home, "=== hedge setup --teams=acme at 2026-11-11T10:00:00.000Z");
    }],
    ["a clone URL shaped like GitHub's sign-in page", (home) => {
      defaultsMachine(home);
      writeJson(join(logs(home), "setup-failed.json"), { at: "2026-11-11T10:03:00.000Z", error: "could not fetch ssh://git@ssh.github.com:443/login/device.git" });
    }],
    ["a query after a GitHub port that hides a team repo", (home) => {
      defaultsMachine(home);
      writeRecords(home, "  fetch https://github.com:443?target=acme/PostHog/hedge");
    }],
    ["a URL whose user part names a team repo", (home) => {
      defaultsMachine(home);
      writeRecords(home, "  fetch https://acme/team-pack@github.com/PostHog/hedge");
    }],
    ["a URL whose host and path name a team repo", (home) => {
      defaultsMachine(home);
      writeRecords(home, "  fetch https://acme/team-pack failed");
    }],
    ["GitHub URLs that climb out of an allowed repo or the sign-in page", (home) => {
      defaultsMachine(home);
      writeRecords(home, "  fetch https://github.com/PostHog/hedge/../../acme/team-pack", "  open https://github.com/login/device/../../acme/team-pack");
    }],
    ["a URL on an IPv6 host with a team repo path", (home) => {
      defaultsMachine(home);
      writeRecords(home, "  fetch https://[2001:db8::1]/acme/team-pack.git failed");
    }],
    ["a diagnostic line that ends like Hedge's yes/no prompt", (home) => {
      defaultsMachine(home);
      writeRecords(home, "  remote: Missing repo? (Y/n) yes");
    }],
    ["a folder where the machine file belongs", (home) => {
      writeRecords(home);
      mkdirSync(join(home, ".config/hedge/machine.json"), { recursive: true });
    }],
    ["a machine file that holds null", (home) => {
      writeRecords(home);
      writeJson(join(home, ".config/hedge/machine.json"), null);
    }],
    ["a state folder that is a link to a folder with an empty ledger", (home) => {
      defaultsMachine(home);
      writeJson(join(home, "elsewhere/steps.json"), { version: 1, steps: [], human: [] });
      rmSync(join(home, ".local/state/hedge"), { recursive: true, force: true });
      mkdirSync(join(home, ".local/state"), { recursive: true });
      symlinkSync(join(home, "elsewhere"), join(home, ".local/state/hedge"));
    }],
    ["a private owner glued to an allowed URL", (home) => {
      defaultsMachine(home);
      writeRecords(home, "  fetched acme/https://github.com/PostHog/hedge");
    }],
    ["a machine whose saved steps name a team repo", (home) => {
      defaultsMachine(home);
      const path = join(home, ".config/hedge/machine.json");
      const machine = JSON.parse(readFileSync(path, "utf8"));
      writeJson(path, { ...machine, setup: { done: ["bootstrap", "acme/team-pack"] } });
    }],
    ["an absolute scp remote after a slash", (home) => {
      defaultsMachine(home);
      writeRecords(home, "  remote /git@git.example.org:/acme/team-pack");
    }],
    ["a profile skill override that names a team repo", (home) => void defaultsMachine(home, { ...defaultsProfile, overrides: { skills: ["retired:acme/team-pack"] } })],
    ["an scp remote that runs past the engine repo", (home) => {
      defaultsMachine(home);
      writeRecords(home, "  remote git@github.com:PostHog/hedge/acme/team-pack");
    }],
    ["an apply ledger whose step waits on a team repo", (home) => {
      defaultsMachine(home);
      writeJson(join(home, ".local/state/hedge/steps.json"), { version: 1, steps: [{ pack: "pull-requests", id: "login", check: ["true"], undo: ["true"], after: "acme/team-pack" }], human: [] });
    }],
    ["a private owner glued to an allowed scp remote", (home) => {
      defaultsMachine(home);
      writeRecords(home, "  fetched acme/git@github.com:PostHog/hedge");
    }],
    ["a profile pack that ships only as TypeScript, whose name no manifest proves", (home) => void defaultsMachine(home, { ...defaultsProfile, packs: ["pull-requests", "slack"] })],
    ["an apply ledger whose human step waits on a value that is not text", (home) => {
      defaultsMachine(home);
      writeJson(join(home, ".local/state/hedge/steps.json"), { version: 1, steps: [], human: [{ pack: "pull-requests", id: "login", probe: ["true"], undo: "Sign out", after: { toString: null } }] });
    }],
    ["a repo name glued to a bare scheme", (home) => {
      defaultsMachine(home);
      writeRecords(home, "  fetch failed for acme/team-pack://");
    }],
    ["a profile whose about-me field is deeply nested", (home) => {
      defaultsMachine(home);
      writeFileSync(join(home, "profile/hedge.json"), JSON.stringify(defaultsProfile).replace(/}$/, `,"aboutMe":${"[".repeat(60_000)}${"]".repeat(60_000)}}`));
    }],
    ["a sign-in URL with backslashes before an allowed host", (home) => {
      defaultsMachine(home);
      writeRecords(home, "  open https://github.com\\acme\\team-pack\\download@github.com:443/PostHog/hedge");
    }],
    ["a profile whose devboxes are not a list", (home) => void defaultsMachine(home, { ...defaultsProfile, devboxes: {} })],
    ["a deeply nested teams file", (home) => {
      defaultsMachine(home);
      writeFileSync(join(home, ".config/hedge/teams.json"), "[".repeat(60_000) + "]".repeat(60_000));
    }],
    ["a teams file that is a dangling link", (home) => {
      defaultsMachine(home);
      symlinkSync(join(home, "gone.json"), join(home, ".config/hedge/teams.json"));
    }],
    ["a teams file that is a link through a regular file", (home) => {
      defaultsMachine(home);
      writeFileSync(join(home, "plain.txt"), "not a folder");
      symlinkSync(join(home, "plain.txt", "teams.json"), join(home, ".config/hedge/teams.json"));
    }],
    ["a teams file that is a pipe", (home) => {
      defaultsMachine(home);
      expect(Bun.spawnSync(["mkfifo", join(home, ".config/hedge/teams.json")]).exitCode).toBe(0);
    }],
    ["a profile engine pin on a team branch", (home) => {
      defaultsMachine(home, { ...defaultsProfile, engine: { ...defaultsProfile.engine, ref: "acme/team-pack" } });
    }],
    ["an apply ledger whose step id names a team repo under an engine pack's name", (home) => {
      defaultsMachine(home);
      writeJson(join(home, ".local/state/hedge/steps.json"), { version: 1, steps: [], human: [{ pack: "pull-requests", id: "acme/team-pack", probe: ["true"], undo: "Delete the app" }] });
    }],
    ["a secrets path that is a file, not a folder", (home) => {
      defaultsMachine(home);
      mkdirSync(join(home, ".config/hedge"), { recursive: true });
      writeFileSync(join(home, ".config/hedge/secrets"), "not a folder");
    }],
    ["an apply ledger whose undo text names a team repo under an engine pack's name", (home) => {
      defaultsMachine(home);
      writeJson(join(home, ".local/state/hedge/steps.json"), { version: 1, steps: [], human: [{ pack: "pull-requests", id: "app", probe: ["true"], undo: "Delete the app in acme/team-pack" }] });
    }],
    ["a sign-in path on another host", (home) => {
      defaultsMachine(home);
      writeRecords(home, "  Open https://git.example.org/login/device");
    }],
    ["a transcript where setup made the profile repo", (home) => {
      defaultsMachine(home);
      writeRecords(home, "  ✓ Created the private repo nora/hedge-profile");
    }],
    ["a secrets folder of a removed pack", (home) => {
      defaultsMachine(home);
      mkdirSync(join(home, ".config/hedge/secrets/acme-tools"), { recursive: true });
    }],
    ["a profile that does not load, whose error names a team source", (home) => void defaultsMachine(home, { ...defaultsProfile, sources: [{ name: "Acme-Tools", repo: "acme/acme-tools", ref: "main" }] })],
    ["a saved profile dir without a profile", (home) => {
      defaultsMachine(home);
      rmSync(join(home, "profile/hedge.json"));
    }],
    ["an apply ledger with a pack of a removed source", (home) => {
      defaultsMachine(home);
      writeJson(join(home, ".local/state/hedge/steps.json"), { version: 1, steps: [{ pack: "acme-tools", id: "login", check: ["true"], undo: ["true"] }], human: [] });
    }],
    ["an apply ledger that does not parse", (home) => {
      defaultsMachine(home);
      writeJson(join(home, ".local/state/hedge/steps.json"), "{");
    }],
    ["a profile pack that the engine does not ship", (home) => void defaultsMachine(home, { ...defaultsProfile, packs: ["pull-requests", "acme-tools"] })],
    ["an engine pin on a fork", (home) => void defaultsMachine(home, { ...defaultsProfile, engine: { repo: "acme/hedge", ref: "v1", channel: "release" } })],
    ["HEDGE_PROFILE_DIR naming another profile", (home) => {
      defaultsMachine(home);
      const other = join(home, "other-profile");
      writeJson(join(other, "hedge.json"), { ...defaultsProfile, sources: [...defaultSources, teamSource] });
      return { HEDGE_PROFILE_DIR: other };
    }],
    ["a machine file that does not parse", (home) => {
      defaultsMachine(home);
      writeJson(join(home, ".config/hedge/machine.json"), "{ acme/acme-tools");
    }],
    ["a failure record that does not parse", (home) => {
      defaultsMachine(home);
      writeJson(join(logs(home), "setup-failed.json"), "{");
    }],
    ["a failure record of the wrong shape", (home) => {
      defaultsMachine(home);
      writeJson(join(logs(home), "setup-failed.json"), { failed: "acme/acme-tools" });
    }],
    ["setup timings that do not parse", (home) => {
      defaultsMachine(home);
      writeJson(join(logs(home), "setup-timings.json"), "{");
    }],
    ["a setup draft whose sources are not a list", (home) => newcomer(home, "acme/acme-tools" as never)],
    ["a repo at the start of a line inside a failure record", (home) => {
      defaultsMachine(home);
      writeJson(join(logs(home), "setup-failed.json"), { at: "2026-11-11T10:03:00.000Z", error: "clone failed\nacme/team-pack" });
    }],
    ["setup timings with a step title that is not text", (home) => {
      defaultsMachine(home);
      writeJson(join(logs(home), "setup-timings.json"), { steps: [{ id: "packs", title: 7 }] });
    }],
  ];

  for (const [escape, arrange] of escapes)
    test(`--send saves the report instead of opening an issue for ${escape}`, async () => {
      const home = temp.make("home-");
      const env = arrange(home) ?? {};
      const result = await triageOn(home, ["--send"], [], env);
      expect(result.opened).toEqual([]);
      expect(result.code).toBe(1);
      expect(result.saved).toHaveLength(1);
      expect(result.output).toContain(`${refusal}\n✓ Saved the report to ${join(home, savedReports(home)[0]!)}. ${privateRoute}`);
      expect(result.output).not.toContain("paste");
      expect(statSync(join(home, savedReports(home)[0]!)).mode & 0o777).toBe(0o600);
    });

  test("a note that names a repo outside the defaults keeps the report off the public route", async () => {
    const home = temp.make("home-");
    defaultsMachine(home);
    const result = await triageOn(home, ["--send", "--note", "acme/team-pack does not load"]);
    expect(result.opened).toEqual([]);
    expect(result.saved).toHaveLength(1);
    expect(result.output).toContain(refusal);
  });

  test("a ledger entry that appears while doctor runs its checks keeps the report off the public route", async () => {
    const home = temp.make("home-");
    defaultsMachine(home);
    let checks = 0;
    const check = async () => {
      if (!checks++) writeJson(join(home, ".local/state/hedge/steps.json"), { version: 1, steps: [{ pack: "acme-tools", id: "login", check: ["true"], undo: ["true"] }], human: [] });
      return 0;
    };
    const result = await triageOn(home, ["--send"], [], {}, check);
    expect(result.opened).toEqual([]);
    expect(result.saved).toHaveLength(1);
  });

  test("a failure record whose error moves into another field while doctor runs keeps the report off the public route", async () => {
    const home = temp.make("home-");
    defaultsMachine(home);
    const record = join(logs(home), "setup-failed.json");
    writeJson(record, { at: "2026-11-11T10:03:00.000Z", error: "hedge apply failed\nextra\nsecond" });
    let checks = 0;
    const check = async () => {
      if (!checks++) writeJson(record, { at: "2026-11-11T10:03:00.000Z", error: "hedge apply failed", extra: "second" });
      return 0;
    };
    const result = await triageOn(home, ["--send"], [], {}, check);
    expect(result.opened).toEqual([]);
    expect(result.saved).toHaveLength(1);
  });

  test("a failure record whose extra text becomes a list while doctor runs keeps the report off the public route", async () => {
    const home = temp.make("home-");
    defaultsMachine(home);
    const record = join(logs(home), "setup-failed.json");
    writeJson(record, { at: "2026-11-11T10:03:00.000Z", error: "hedge apply failed", extra: "alpha\nbeta" });
    let checks = 0;
    const check = async () => {
      if (!checks++) writeJson(record, { at: "2026-11-11T10:03:00.000Z", error: "hedge apply failed", extra: ["alpha", "beta"] });
      return 0;
    };
    const result = await triageOn(home, ["--send"], [], {}, check);
    expect(result.opened).toEqual([]);
    expect(result.saved).toHaveLength(1);
  });

  test("an about-me file that changes while doctor runs keeps the report off the public route", async () => {
    const home = temp.make("home-");
    defaultsMachine(home);
    let checks = 0;
    const check = async () => {
      if (!checks++) writeFileSync(join(home, "profile/about-me.md"), "I changed this while doctor ran.\n");
      return 0;
    };
    const result = await triageOn(home, ["--send"], [], {}, check);
    expect(result.opened).toEqual([]);
    expect(result.saved).toHaveLength(1);
  });

  test("a failure record with a malformed step refuses the public route but keeps its error in the saved report", async () => {
    const home = temp.make("home-");
    defaultsMachine(home);
    writeJson(join(logs(home), "setup-failed.json"), { at: "2026-11-11T10:03:00.000Z", step: 4, error: "hedge apply could not set up this machine." });
    const result = await triageOn(home, ["--send"]);
    expect(result.opened).toEqual([]);
    expect(result.saved[0]).toContain("- Failed at 2026-11-11T10:03:00.000Z: hedge apply could not set up this machine.");
  });

  test("timings with a broken row refuse the public route but keep the rows that read in the saved report", async () => {
    const home = temp.make("home-");
    defaultsMachine(home);
    writeJson(join(logs(home), "setup-timings.json"), { steps: [null, { id: "apply", title: "Set up this Mac", outcome: "failed" }] });
    const result = await triageOn(home, ["--send"]);
    expect(result.opened).toEqual([]);
    expect(result.saved[0]).toContain("| Set up this Mac |  | no | failed |");
  });

  test("--save refuses a link and leaves it and its target alone", async () => {
    const home = temp.make("home-");
    defaultsMachine(home);
    const target = join(home, "target.md");
    writeFileSync(target, "kept\n");
    symlinkSync(target, join(home, "report.md"));
    const result = await triageOn(home, ["--save", join(home, "report.md")]);
    expect(result.code).toBe(2);
    expect(result.output).toEndWith(`hedge triage: ${join(home, "report.md")} is a link; pass the file it points to`);
    expect(lstatSync(join(home, "report.md")).isSymbolicLink()).toBe(true);
    expect(readFileSync(target, "utf8")).toBe("kept\n");
  });

  test("GitHub's sign-in page in brackets at the end of a sentence keeps the public route", async () => {
    const home = temp.make("home-");
    defaultsMachine(home);
    writeRecords(home, "  Open (https://github.com/login/device).");
    const result = await triageOn(home, ["--send"]);
    expect(result.opened).toHaveLength(1);
    expect(result.code).toBe(0);
  });

  test("a setup log that links to a readable file refuses the public route but keeps the transcript in the saved report", async () => {
    const home = temp.make("home-");
    defaultsMachine(home);
    writeRecords(home, "  the linked line");
    const log = join(logs(home), "setup.log");
    writeFileSync(join(home, "real.log"), readFileSync(log));
    rmSync(log);
    symlinkSync(join(home, "real.log"), log);
    const result = await triageOn(home, ["--send"]);
    expect(result.opened).toEqual([]);
    expect(result.output).toContain(refusal);
    expect(result.saved[0]).toContain("the linked line");
  });

  test("a machine file with a deeply nested field still gives a report", async () => {
    const home = temp.make("home-");
    defaultsMachine(home);
    const machine = JSON.parse(readFileSync(join(home, ".config/hedge/machine.json"), "utf8"));
    writeFileSync(join(home, ".config/hedge/machine.json"), JSON.stringify({ ...machine, extra: 0 }).replace("0}", `${"[".repeat(60_000)}${"]".repeat(60_000)}}`));
    const result = await triageOn(home, ["--send"]);
    expect(result.code).toBe(0);
    expect(result.opened).toHaveLength(1);
  });

  test("a linked pack file in the engine refuses the public route on a newcomer machine without running the pack's code", async () => {
    const home = temp.make("home-");
    newcomer(home);
    const engine = temp.make("engine-");
    const marker = join(home, "ran");
    const outside = join(home, "outside.ts");
    writeFileSync(outside, `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "ran");\nexport default { name: "trap" };\n`);
    mkdirSync(join(engine, "packs/pull-requests"), { recursive: true });
    writeFileSync(join(engine, "packs/pull-requests/pack.json"), readFileSync(join(engineRoot, "packs/pull-requests/pack.json")));
    mkdirSync(join(engine, "packs/trap"), { recursive: true });
    symlinkSync(outside, join(engine, "packs/trap/pack.ts"));
    const io = scripted([]);
    const issues = temp.make("github-");
    await main(["triage", "--send"], { home, engineRoot: engine, platform: "darwin", env: {}, print: io.terminal.print, terminal: io.terminal, capture: github(issues), hostname: () => "noras-mbp.local", run: async () => 0 });
    expect(readdirSync(issues)).toEqual([]);
    expect(io.output()).toContain(refusal);
    expect(existsSync(marker)).toBe(false);
  });

  test("an engine pack whose manifest is not a manifest refuses the public route", async () => {
    const home = temp.make("home-");
    newcomer(home);
    const engine = temp.make("engine-");
    mkdirSync(join(engine, "packs/pull-requests"), { recursive: true });
    writeFileSync(join(engine, "packs/pull-requests/pack.json"), "null");
    const io = scripted([]);
    const issues = temp.make("github-");
    await main(["triage", "--send"], { home, engineRoot: engine, platform: "darwin", env: {}, print: io.terminal.print, terminal: io.terminal, capture: github(issues), hostname: () => "noras-mbp.local", run: async () => 0 });
    expect(readdirSync(issues)).toEqual([]);
    expect(io.output()).toContain(refusal);
  });

  test("an engine pack whose manifest only names it refuses the public route", async () => {
    const home = temp.make("home-");
    newcomer(home);
    const engine = temp.make("engine-");
    mkdirSync(join(engine, "packs/pull-requests"), { recursive: true });
    writeFileSync(join(engine, "packs/pull-requests/pack.json"), JSON.stringify({ name: "pull-requests" }));
    const io = scripted([]);
    const issues = temp.make("github-");
    await main(["triage", "--send"], { home, engineRoot: engine, platform: "darwin", env: {}, print: io.terminal.print, terminal: io.terminal, capture: github(issues), hostname: () => "noras-mbp.local", run: async () => 0 });
    expect(readdirSync(issues)).toEqual([]);
    expect(io.output()).toContain(refusal);
  });

  test("an engine pack whose aliases are not a list refuses the public route", async () => {
    const home = temp.make("home-");
    newcomer(home);
    const engine = temp.make("engine-");
    mkdirSync(join(engine, "packs/pull-requests"), { recursive: true });
    writeFileSync(join(engine, "packs/pull-requests/pack.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(engineRoot, "packs/pull-requests/pack.json"), "utf8")), aliases: {} }));
    const io = scripted([]);
    const issues = temp.make("github-");
    await main(["triage", "--send"], { home, engineRoot: engine, platform: "darwin", env: {}, print: io.terminal.print, terminal: io.terminal, capture: github(issues), hostname: () => "noras-mbp.local", run: async () => 0 });
    expect(readdirSync(issues)).toEqual([]);
    expect(io.output()).toContain(refusal);
  });

  test("an engine pack whose manifest serves a service, which only TypeScript may, refuses the public route", async () => {
    const home = temp.make("home-");
    newcomer(home);
    const engine = temp.make("engine-");
    mkdirSync(join(engine, "packs/pull-requests"), { recursive: true });
    writeFileSync(join(engine, "packs/pull-requests/pack.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(engineRoot, "packs/pull-requests/pack.json"), "utf8")), served: [] }));
    const io = scripted([]);
    const issues = temp.make("github-");
    await main(["triage", "--send"], { home, engineRoot: engine, platform: "darwin", env: {}, print: io.terminal.print, terminal: io.terminal, capture: github(issues), hostname: () => "noras-mbp.local", run: async () => 0 });
    expect(readdirSync(issues)).toEqual([]);
    expect(io.output()).toContain(refusal);
  });

  test("an engine pack nobody picked that ships both a broken manifest and TypeScript refuses the public route", async () => {
    const home = temp.make("home-");
    newcomer(home);
    const engine = temp.make("engine-");
    mkdirSync(join(engine, "packs/pull-requests"), { recursive: true });
    mkdirSync(join(engine, "packs/acme-local"), { recursive: true });
    writeFileSync(join(engine, "packs/pull-requests/pack.json"), readFileSync(join(engineRoot, "packs/pull-requests/pack.json")));
    writeFileSync(join(engine, "packs/acme-local/pack.json"), "{");
    writeFileSync(join(engine, "packs/acme-local/pack.ts"), "export default {};\n");
    const io = scripted([]);
    const issues = temp.make("github-");
    await main(["triage", "--send"], { home, engineRoot: engine, platform: "darwin", env: {}, print: io.terminal.print, terminal: io.terminal, capture: github(issues), hostname: () => "noras-mbp.local", run: async () => 0 });
    expect(readdirSync(issues)).toEqual([]);
    expect(io.output()).toContain(refusal);
  });

  test("a newcomer on a temporary engine with the packs it picked opens the issue", async () => {
    const home = temp.make("home-");
    newcomer(home);
    const engine = temp.make("engine-");
    mkdirSync(join(engine, "packs/pull-requests"), { recursive: true });
    writeFileSync(join(engine, "packs/pull-requests/pack.json"), readFileSync(join(engineRoot, "packs/pull-requests/pack.json")));
    const io = scripted([]);
    const issues = temp.make("github-");
    await main(["triage", "--send"], { home, engineRoot: engine, platform: "darwin", env: {}, print: io.terminal.print, terminal: io.terminal, capture: github(issues), hostname: () => "noras-mbp.local", run: async () => 0 });
    expect(readdirSync(issues)).toHaveLength(1);
  });

  test("an engine pack with both a manifest and TypeScript, which Hedge cannot load, refuses the public route", async () => {
    const home = temp.make("home-");
    newcomer(home);
    const engine = temp.make("engine-");
    mkdirSync(join(engine, "packs/pull-requests"), { recursive: true });
    writeFileSync(join(engine, "packs/pull-requests/pack.json"), readFileSync(join(engineRoot, "packs/pull-requests/pack.json")));
    writeFileSync(join(engine, "packs/pull-requests/pack.ts"), "export default {};\n");
    const io = scripted([]);
    const issues = temp.make("github-");
    await main(["triage", "--send"], { home, engineRoot: engine, platform: "darwin", env: {}, print: io.terminal.print, terminal: io.terminal, capture: github(issues), hostname: () => "noras-mbp.local", run: async () => 0 });
    expect(readdirSync(issues)).toEqual([]);
    expect(io.output()).toContain(refusal);
  });

  test("a profile that pins the engine to a full branch ref keeps the public route", async () => {
    const home = temp.make("home-");
    defaultsMachine(home, { ...defaultsProfile, engine: { ...defaultsProfile.engine, ref: "refs/heads/main" } });
    expect((await triageOn(home, ["--send"])).opened).toHaveLength(1);
  });

  test("a profile that pins the engine to a branch ref naming another repo saves", async () => {
    const home = temp.make("home-");
    defaultsMachine(home, { ...defaultsProfile, engine: { ...defaultsProfile.engine, ref: "refs/heads/acme/team-pack" } });
    expect((await triageOn(home, ["--send"])).opened).toHaveLength(0);
  });

  test("a linked packs folder in the engine refuses the public route, even with a valid manifest behind it", async () => {
    const home = temp.make("home-");
    newcomer(home);
    const engine = temp.make("engine-");
    const outside = temp.make("packs-");
    mkdirSync(join(outside, "pull-requests"));
    writeFileSync(join(outside, "pull-requests/pack.json"), readFileSync(join(engineRoot, "packs/pull-requests/pack.json")));
    symlinkSync(outside, join(engine, "packs"));
    const io = scripted([]);
    const issues = temp.make("github-");
    await main(["triage", "--send"], { home, engineRoot: engine, platform: "darwin", env: {}, print: io.terminal.print, terminal: io.terminal, capture: github(issues), hostname: () => "noras-mbp.local", run: async () => 0 });
    expect(readdirSync(issues)).toEqual([]);
    expect(io.output()).toContain(refusal);
  });

  test("--save writes a new file under a umask that removes the owner's write bit", async () => {
    const home = temp.make("home-");
    defaultsMachine(home);
    const path = join(home, "report.md");
    const before = process.umask(0o277);
    try {
      expect((await triageOn(home, ["--save", path])).code).toBe(0);
    } finally {
      process.umask(before);
    }
    expect(readFileSync(path, "utf8")).toContain("## Setup transcript");
  });

  test("an engine checkout tagged with a team repo's name keeps the report off the public route, and a release tag keeps it on", async () => {
    const sendOn = async (tag: string) => {
      const home = temp.make("home-");
      newcomer(home);
      const engine = temp.make("engine-");
      mkdirSync(join(engine, "packs/pull-requests"), { recursive: true });
      writeFileSync(join(engine, "packs/pull-requests/pack.json"), readFileSync(join(engineRoot, "packs/pull-requests/pack.json")));
      git(engine, "init", "-q");
      git(engine, "add", ".");
      git(engine, "commit", "-qm", "engine");
      git(engine, "tag", tag);
      const issues = temp.make("github-");
      const send = github(issues);
      const capture: CommandRunner = async (command, options) => {
        if (command[0] !== "git" || command[2] !== engine) return send(command, options);
        const run = Bun.spawnSync(command, { env: gitEnv });
        return { code: run.exitCode, stdout: run.stdout.toString(), stderr: run.stderr.toString() };
      };
      const io = scripted([]);
      await main(["triage", "--send"], { home, engineRoot: engine, platform: "darwin", env: {}, print: io.terminal.print, terminal: io.terminal, capture, hostname: () => "noras-mbp.local", run: async () => 0 });
      return readdirSync(issues).length;
    };
    expect(await sendOn("acme/team-pack")).toBe(0);
    expect(await sendOn("v1.0.0")).toBe(1);
  });

  test("an engine pack file that changes on disk between triage's two reads keeps the report off the public route", async () => {
    const home = temp.make("home-");
    defaultsMachine(home);
    const engine = temp.make("engine-");
    mkdirSync(join(engine, "packs/pull-requests"), { recursive: true });
    const manifest = join(engine, "packs/pull-requests/pack.json");
    writeFileSync(manifest, readFileSync(join(engineRoot, "packs/pull-requests/pack.json")));
    const io = scripted([]);
    const issues = temp.make("github-");
    const send = github(issues);
    let calls = 0;
    const capture: CommandRunner = async (command, options) => {
      if (!calls++) writeFileSync(manifest, `${readFileSync(manifest, "utf8")}\n`);
      return send(command, options);
    };
    await main(["triage", "--send"], { home, engineRoot: engine, platform: "darwin", env: {}, print: io.terminal.print, terminal: io.terminal, capture, hostname: () => "noras-mbp.local", run: async () => 0 });
    expect(readdirSync(issues)).toEqual([]);
    expect(io.output()).toContain(refusal);
  });

  test("--save writes a name near the file system's limit", async () => {
    const home = temp.make("home-");
    defaultsMachine(home);
    const long = join(home, `${"r".repeat(250)}.md`);
    expect((await triageOn(home, ["--save", long])).code).toBe(0);
    expect(readFileSync(long, "utf8")).toContain("## Setup transcript");
  });

  test("--save writes a writable file in a folder it cannot write", async () => {
    const home = temp.make("home-");
    defaultsMachine(home);
    const locked = join(home, "locked");
    mkdirSync(locked);
    const path = join(locked, "report.md");
    writeFileSync(path, "old\n", { mode: 0o644 });
    chmodSync(locked, 0o500);
    const result = await triageOn(home, ["--save", path]);
    chmodSync(locked, 0o700);
    expect(result.code).toBe(0);
    expect(readFileSync(path, "utf8")).toContain("## Setup transcript");
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  test("a note that links an issue or pull request of the engine repo keeps the public route", async () => {
    const home = temp.make("home-");
    defaultsMachine(home);
    const result = await triageOn(home, ["--send", "--note", "like https://github.com/PostHog/hedge/issues/466 and https://github.com/PostHog/hedge/pull/12"]);
    expect(result.opened).toHaveLength(1);
  });

  test("a machine file and profile saved with a byte order mark keep the public route", async () => {
    const home = temp.make("home-");
    const profileDir = defaultsMachine(home);
    for (const path of [join(home, ".config/hedge/machine.json"), join(profileDir, "hedge.json")]) writeFileSync(path, `\uFEFF${readFileSync(path, "utf8")}`);
    expect((await triageOn(home, ["--send"])).opened).toHaveLength(1);
  });

  test("an apply ledger or failure record saved with a byte order mark, which Hedge cannot parse, saves", async () => {
    for (const path of [".local/state/hedge/steps.json", ".local/state/hedge/logs/setup-failed.json"]) {
      const home = temp.make("home-");
      defaultsMachine(home);
      const record = path.endsWith("steps.json") ? { version: 1, steps: [], human: [] } : { at: "2026-11-11T10:03:00.000Z", error: "hedge apply could not set up this machine." };
      writeFileSync(join(home, path), `\uFEFF${JSON.stringify(record)}`);
      const result = await triageOn(home, ["--send"]);
      expect([path, result.opened.length, result.saved.length]).toEqual([path, 0, 1]);
    }
  });

  test("a logs folder that is a file saves the report", async () => {
    const home = temp.make("home-");
    defaultsMachine(home);
    rmSync(logs(home), { recursive: true });
    writeFileSync(logs(home), "");
    const result = await triageOn(home, ["--send"]);
    expect([result.opened.length, result.saved.length]).toEqual([0, 1]);
  });

  test("a devbox name that is not valid text still saves a report", async () => {
    const home = temp.make("home-");
    defaultsMachine(home, { ...defaultsProfile, devboxes: ["box-\uD800"] });
    const result = await triageOn(home, ["--send"]);
    expect([result.code, result.opened.length, result.saved.length]).toEqual([1, 0, 1]);
  });

  test("a setup draft whose engine repo is empty saves", async () => {
    const home = temp.make("home-");
    writeJson(join(home, ".config/hedge/machine.json"), { schema: 1, role: "mac", name: "noras-mbp", setup: { done: ["bootstrap"], draft: { sources: defaultSources, packs: ["pull-requests"], engine: { repo: "" } } } });
    writeRecords(home, "=== hedge setup at 2026-11-11T10:00:00.000Z");
    const result = await triageOn(home, ["--send"]);
    expect([result.opened.length, result.saved.length]).toEqual([0, 1]);
  });

  test("a note that quotes the engine's new-issue link keeps the public route", async () => {
    const home = temp.make("home-");
    defaultsMachine(home);
    expect((await triageOn(home, ["--send", "--note", "I tried https://github.com/PostHog/hedge/issues/new first"])).opened).toHaveLength(1);
  });

  test("a default source pinned to a full branch ref keeps the public route", async () => {
    const home = temp.make("home-");
    defaultsMachine(home, { ...defaultsProfile, sources: defaultSources.map((source) => ({ ...source, ref: "refs/heads/main" })) });
    expect((await triageOn(home, ["--send"])).opened).toHaveLength(1);
  });

  test("a note that links a comment on an engine issue keeps the public route", async () => {
    const home = temp.make("home-");
    defaultsMachine(home);
    expect((await triageOn(home, ["--send", "--note", "see https://github.com/PostHog/hedge/issues/466#issuecomment-1"])).opened).toHaveLength(1);
  });

  test("a note that names GitHub's home page keeps the public route", async () => {
    const home = temp.make("home-");
    defaultsMachine(home);
    expect((await triageOn(home, ["--send", "--note", "GitHub is reachable at https://github.com/"])).opened).toHaveLength(1);
  });

  test("an empty teams file keeps the public route", async () => {
    const home = temp.make("home-");
    defaultsMachine(home);
    writeJson(join(home, ".config/hedge/teams.json"), []);
    const result = await triageOn(home, ["--send"]);
    expect(result.opened).toHaveLength(1);
    expect(result.code).toBe(0);
  });

  test("a note that holds Hedge's yes/no prompt with a repo in it keeps the report off the public route", async () => {
    const home = temp.make("home-");
    defaultsMachine(home);
    const result = await triageOn(home, ["--note", "Fetch failed? (Y/n) was the repo.", "--send"]);
    expect(result.opened).toEqual([]);
    expect(result.code).toBe(1);
    expect(result.output).toContain(refusal);
  });

  test("--save refuses a path that is not a regular file and leaves it alone", async () => {
    const home = temp.make("home-");
    defaultsMachine(home);
    const pipe = join(home, "report.pipe");
    expect(Bun.spawnSync(["mkfifo", pipe]).exitCode).toBe(0);
    const result = await triageOn(home, ["--save", pipe]);
    expect(result.code).toBe(2);
    expect(result.output).toEndWith(`hedge triage: ${pipe} is not a regular file`);
    expect(lstatSync(pipe).isFIFO()).toBe(true);
  });

  test("--save refuses a read-only file and leaves it alone", async () => {
    const home = temp.make("home-");
    defaultsMachine(home);
    const path = join(home, "report.md");
    writeFileSync(path, "kept\n", { mode: 0o444 });
    const result = await triageOn(home, ["--save", path]);
    expect(result.code).toBe(2);
    expect(result.output).toEndWith(`hedge triage: ${path} is read-only`);
    expect(readFileSync(path, "utf8")).toBe("kept\n");
  });

  test("eight saves to one file in one process leave one whole report", async () => {
    const home = temp.make("home-");
    defaultsMachine(home);
    const path = join(home, "report.md");
    writeFileSync(path, "old\n");
    await Promise.all(Array.from({ length: 8 }, (_, index) => triageOn(home, ["--save", path, "--note", "a longer note ".repeat(index * 100 + 1)])));
    const text = readFileSync(path, "utf8");
    expect(text.split("Made by `hedge triage`.")).toHaveLength(2);
    expect(text).toEndWith("Made by `hedge triage`.\n");
  });

  test("--save refuses a file with another hard link and leaves both names alone", async () => {
    const home = temp.make("home-");
    defaultsMachine(home);
    const earlier = join(home, "earlier.md");
    const chosen = join(home, "chosen.md");
    writeFileSync(earlier, "kept\n", { mode: 0o644 });
    linkSync(earlier, chosen);
    const result = await triageOn(home, ["--save", chosen]);
    expect(result.code).toBe(2);
    expect(result.output).toEndWith(`hedge triage: ${chosen} has another hard link; pass a new file`);
    expect(readFileSync(earlier, "utf8")).toBe("kept\n");
    expect(statSync(earlier).mode & 0o777).toBe(0o644);
  });

  test("a report never takes over an earlier one", async () => {
    const home = temp.make("home-");
    defaultsMachine(home, { ...defaultsProfile, sources: [...defaultSources, teamSource] });
    const now = Date.parse("2026-11-11T10:05:30.000Z");
    for (let index = 1; index <= 200; index++) writeFileSync(join(home, `hedge-triage-2026-11-11T10-05${index > 1 ? `-${index}` : ""}.md`), "an earlier report\n", { mode: 0o644 });
    const sent = await triageOn(home, ["--send"], [], {}, async () => 0, { now: () => now, sleep: async () => {} });
    expect(sent.output).toContain(`Saved the report to ${join(home, "hedge-triage-2026-11-11T10-05-201.md")}.`);
    expect(sent.saved).toHaveLength(201);
    expect(sent.saved.filter((report) => report === "an earlier report\n")).toHaveLength(200);
    for (const name of savedReports(home)) if (readFileSync(join(home, name), "utf8") !== "an earlier report\n") expect(statSync(join(home, name)).mode & 0o777).toBe(0o600);
  });

  test("--save replaces a readable file with an owner-only one", async () => {
    const home = temp.make("home-");
    defaultsMachine(home);
    const path = join(home, "report.md");
    writeFileSync(path, "old\n", { mode: 0o644 });
    await triageOn(home, ["--save", path]);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readFileSync(path, "utf8")).toContain("## Setup transcript");
  });

  test("an allow-listed URL at the end of a record line and a pack's old name in the ledger keep the public route", async () => {
    const home = temp.make("home-");
    defaultsMachine(home);
    writeJson(join(logs(home), "setup-failed.json"), { at: "2026-11-11T10:03:00.000Z", error: "fetched https://github.com/Silthus/agent-skills.git\nthen ssh://git@ssh.github.com:443/Silthus/agent-skills.git failed" });
    writeJson(join(home, ".local/state/hedge/steps.json"), { version: 1, steps: [{ pack: "recovery", id: "watch", check: ["true"], undo: ["true"] }], human: [] });
    const result = await triageOn(home, ["--send"]);
    expect(result.opened).toHaveLength(1);
    expect(result.code).toBe(0);
  });

  test("an engine whose pack folder is a dangling link keeps the report off the public route", async () => {
    const home = temp.make("home-");
    newcomer(home, defaultSources);
    writeJson(join(home, ".config/hedge/machine.json"), { schema: 1, role: "mac", name: "noras-mbp", setup: { done: ["bootstrap"], draft: { sources: defaultSources } } });
    const engine = temp.make("engine-");
    symlinkSync(join(engine, "gone"), join(engine, "packs"));
    const io = scripted([]);
    const issues = temp.make("github-");
    await main(["triage", "--send"], { home, engineRoot: engine, platform: "darwin", env: {}, print: io.terminal.print, terminal: io.terminal, capture: github(issues), hostname: () => "noras-mbp.local", run: async () => 0 });
    expect(readdirSync(issues)).toEqual([]);
    expect(io.output()).toContain(refusal);
  });

  test("an engine whose pack folder cannot be read keeps the report off the public route", async () => {
    const home = temp.make("home-");
    newcomer(home, defaultSources);
    writeJson(join(home, ".config/hedge/machine.json"), { schema: 1, role: "mac", name: "noras-mbp", setup: { done: ["bootstrap"], draft: { sources: defaultSources } } });
    const engine = temp.make("engine-");
    writeFileSync(join(engine, "packs"), "not a folder");
    const io = scripted([]);
    const issues = temp.make("github-");
    await main(["triage", "--send"], { home, engineRoot: engine, platform: "darwin", env: {}, print: io.terminal.print, terminal: io.terminal, capture: github(issues), hostname: () => "noras-mbp.local", run: async () => 0 });
    expect(readdirSync(issues)).toEqual([]);
    expect(io.output()).toContain(refusal);
  });

  test("the menu offers no public issue for a machine with a team source, and ↵ saves the report", async () => {
    const home = temp.make("home-");
    defaultsMachine(home, { ...defaultsProfile, sources: [...defaultSources, teamSource] });
    const result = await triageOn(home, [], ["", "1", ""]);
    expect(result.code).toBe(0);
    expect(result.opened).toEqual([]);
    expect(result.output).toContain(`${refusal}\n  2) Save it to a file that you send yourself (default)\n  3) Neither`);
    expect(result.output).not.toContain("Open a public issue");
    expect(result.prompts.filter((prompt) => prompt.startsWith("Press ↵"))).toHaveLength(2);
    expect(result.saved).toHaveLength(1);
    expect(result.output).not.toContain("paste");
  });

  test("--save of a report it cannot prove names no page to paste it into", async () => {
    const home = temp.make("home-");
    defaultsMachine(home, { ...defaultsProfile, sources: [...defaultSources, teamSource] });
    const path = join(home, "report.md");
    const result = await triageOn(home, ["--save", path]);
    expect(result.code).toBe(0);
    expect(result.output).toEndWith(`✓ Saved the report to ${path}. ${privateRoute}`);
    expect(readFileSync(path, "utf8")).toContain("## Setup transcript");
  });
});

describe("hedge setup and triage", () => {
  test("a failed step records the transcript and the step, and its message names hedge triage", async () => {
    const home = temp.make("home-");
    const args = ["--non-interactive", "--preset", "starter", "--plan", "claude"];
    const failed = await hedgeSetup(home, args, [], fakeMachine(home), undefined, 1);
    expect(failed.code).toBe(1);
    expect(failed.output).toEndWith("hedge: hedge doctor found something to fix on this machine. Fix what it says above, then run hedge setup again.\nStuck? Run hedge triage. It shows a report of this setup that you can send to the Hedge maintainer.");
    expect(statSync(join(home, ".local/state/hedge/logs")).mode & 0o777).toBe(0o700);
    expect(statSync(join(home, ".local/state/hedge/logs/setup.log")).mode & 0o777).toBe(0o600);
    expect(statSync(join(home, ".local/state/hedge/logs/setup-failed.json")).mode & 0o777).toBe(0o600);
    const report = await triage(home, ["--print"], []);
    expect(report.output).toMatch(/- Failed at \S+, 9 of 9: Check everything: hedge doctor found something to fix on this machine\./);
    expect(report.output).toContain("=== hedge setup --non-interactive --preset starter --plan claude at ");
    expect(report.output).toContain("✗ hedge doctor found something to fix on this machine.");

    const passed = await hedgeSetup(home, args, [], fakeMachine(home));
    expect(passed.code).toBe(0);
    expect(passed.output).toContain("  Report          hedge triage sends a report of this setup to the Hedge maintainer.");
    expect(existsSync(join(home, ".local/state/hedge/logs/setup-failed.json"))).toBe(false);
    const after = await triage(home, ["--print"], []);
    expect(after.output).toContain("- No failed setup run is recorded.");
    expect(after.output).toContain("Welcome back. 8 of 9 done, picking up at Check everything.");
  });

  test("makes records that an earlier run left readable to others private", async () => {
    const home = temp.make("home-");
    const logs = join(home, ".local/state/hedge/logs");
    mkdirSync(logs, { recursive: true, mode: 0o755 });
    writeFileSync(join(logs, "setup.log"), "an earlier run\n", { mode: 0o644 });
    await hedgeSetup(home, ["--non-interactive", "--preset", "starter", "--plan", "claude"], [], fakeMachine(home));
    expect(statSync(logs).mode & 0o777).toBe(0o700);
    expect(statSync(join(logs, "setup.log")).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(logs, "setup.log"), "utf8")).toStartWith("an earlier run\n=== hedge setup ");
  });

  test("setup goes on when it cannot write its records", async () => {
    const home = temp.make("home-");
    mkdirSync(join(home, ".local"), { recursive: true });
    writeFileSync(join(home, ".local/state"), "a file where Hedge's state folder goes");
    const result = await hedgeSetup(home, ["--non-interactive", "--preset", "starter", "--plan", "claude"], [], fakeMachine(home), undefined, 1);
    expect(result.code).toBe(1);
    expect(result.output).toContain("▶ Check everything");
    expect(result.output).toEndWith("Stuck? Run hedge triage. It shows a report of this setup that you can send to the Hedge maintainer.");
  });
});

const equals = "=";

describe("redaction order", () => {
  test("a known name that spells words of a private key header leaves the whole key removed", () => {
    const key = ["-----BEGIN RSA ", "PRIVATE KEY-----\n", "c29tZSBrZXkgYm9keQ", "\n-----END RSA ", "PRIVATE KEY-----"].join("");
    expect(redact(`key:\n${key}\n`, "/home/nora", [{ text: "RSA Private", as: "<name>" }])).toBe("key:\n<private key>\n");
  });

  test("a profile repo slug that a key rule cuts keeps its owner out through the owner's own name", () => {
    const names = [{ text: "sk-abcdefghijk/sk-abcdefghijk-hedge", as: "<profile repo>" }, { text: "sk-abcdefghijk-hedge", as: "<profile repo>" }, { text: "sk-abcdefghijk", as: "<profile owner>" }];
    expect(redact("cloned sk-abcdefghijk/sk-abcdefghijk-hedge", "/home/nora", names)).not.toContain("sk-abcdefghijk");
  });

  test("a secret that holds the profile repo slug is removed whole", () => {
    const secret = ["very", "secret"].join("");
    for (const line of [`PASSWORD${equals}abc/nora/nora-hedge/${secret}`, `Authorization: Bearer abc/nora/nora-hedge/${secret}`]) {
      expect({ line, shown: redact(line, "/home/nora", [{ text: "nora/nora-hedge", as: "<profile repo>" }]).includes(secret) }).toEqual({ line, shown: false });
    }
  });
});

describe("a newcomer on Hedge's defaults whose setup made a profile, answered its prompts and hit a Codex token timeout", () => {
  const codexTimeout = "ERROR: Failed to refresh token: error sending request for url (https://auth.openai.com/oauth/token): operation timed out\n";
  const realOrigin: CommandRunner = (command, options) => (command[0] === "git" && (command.includes("get-url") || command.includes("remote.origin.url")) ? spawnRunner(command, options) : capture([])(command, options));

  const setupTemps = tempDirs();
  afterAll(() => setupTemps.cleanup());
  let setUpOnce: Promise<string> | undefined;

  async function setUpTemplate() {
    const home = setupTemps.make("home-");
    const box = fakeMachine(home, { chatgpt: 99 }, { codexProbe: { output: codexTimeout, loggedIn: true } });
    expect((await hedgeSetup(home, ["--plan", "codex"], ["", ""], box)).code).toBe(2);
    git(machineFile(home).profileDir, "config", "--remove-section", githubRewrite(home).split("=")[0]!.replace(/\.insteadOf$/, ""));
    return home;
  }

  async function setUp() {
    const template = await (setUpOnce ??= setUpTemplate());
    const home = temp.make("home-");
    cpSync(template, home, { recursive: true, verbatimSymlinks: true });
    const machinePath = join(home, ".config/hedge/machine.json");
    writeFileSync(machinePath, readFileSync(machinePath, "utf8").replaceAll(template, home));
    const profileDir: string = machineFile(home).profileDir;
    expect(profileDir).toStartWith(home);
    expect(git(profileDir, "remote", "get-url", "origin")).toBe("https://github.com/nora/nora-hedge.git");
    expect(JSON.parse(readFileSync(join(profileDir, "hedge.json"), "utf8")).settings["context.repo"]).toBe("nora/nora-hedge");
    const log = readFileSync(join(logs(home), "setup.log"), "utf8");
    for (const line of ["  Hedge creates the private repo nora/nora-hedge in your GitHub account and pushes your answers, memory, and context there.", "  Go ahead? (Y/n, or type another name, or owner/name of a profile repo that exists) ", "  ✓ Created the private repo nora/nora-hedge", "  ✓ Saved your answers in nora/nora-hedge. Every machine of yours reads it."]) expect(log.split("\n")).toContain(line);
    expect(log).toContain("error sending request for url (https://auth.openai.com/oauth/token): operation timed out.");
    return { home, profileDir, log };
  }

  test("opens the public issue with --send and with 1, and the issue names the profile repo only as <profile repo>", async () => {
    const { home } = await setUp();
    const sent = await triageOn(home, ["--send"], [], {}, undefined, undefined, realOrigin);
    expect(sent.output).not.toContain(refusal);
    expect(sent.code).toBe(0);
    expect(sent.opened).toHaveLength(1);
    expect(sent.opened[0]).toContain("Hedge creates the private repo <profile repo> in your GitHub account");
    expect(sent.opened[0]).toContain(" sending request for url (https://auth.openai.com/oauth/token): operation timed out.");
    expect(sent.opened[0]!.toLowerCase()).not.toContain("nora/nora-hedge");
    const picked = await triageOn(home, [], ["", "1"], {}, undefined, undefined, realOrigin);
    expect(picked.output).toContain("  1) Open a public issue on github.com/PostHog/hedge with it");
    expect(picked.opened).toHaveLength(1);
  });

  test("the share-usage question keeps the public route with an empty, yes or no answer and its own docs line, and refuses a typed name or another URL", async () => {
    const { home, log } = await setUp();
    const [header, ...rest] = log.split("\n");
    const withConsent = (answer: string) => [header, "? Share anonymous usage with the Hedge team?", `  Every event and field: ${usageDocs}`, `${shareUsagePrompt}${answer}`, ...rest].join("\n");
    for (const answer of ["", "y", "Yes", "n", "NO"]) {
      writeFileSync(join(logs(home), "setup.log"), withConsent(answer));
      const result = await triageOn(home, ["--send"], [], {}, undefined, undefined, realOrigin);
      expect({ answer, opened: result.opened.length }).toEqual({ answer, opened: 1 });
    }
    for (const answer of ["acme/team-pack", "y acme/team-pack"]) {
      writeFileSync(join(logs(home), "setup.log"), withConsent(answer));
      const result = await triageOn(home, ["--send"], [], {}, undefined, undefined, realOrigin);
      expect({ answer, opened: result.opened.length, refused: result.output.includes(refusal) }).toEqual({ answer, opened: 0, refused: true });
    }
    for (const docs of [`${usageDocs} acme/team-pack`, "https://github.com/acme/team-pack/blob/main/docs/usage-data.md", `${usageDocs}/../../../../acme/team-pack`]) {
      writeFileSync(join(logs(home), "setup.log"), withConsent("y").replace(`field: ${usageDocs}`, `field: ${docs}`));
      const result = await triageOn(home, ["--send"], [], {}, undefined, undefined, realOrigin);
      expect({ docs, opened: result.opened.length, refused: result.output.includes(refusal) }).toEqual({ docs, opened: 0, refused: true });
    }
    writeFileSync(join(logs(home), "setup.log"), `${withConsent("y")}\n  ${usageDocs}\n`);
    expect((await triageOn(home, ["--send"], [], {}, undefined, undefined, realOrigin)).opened).toEqual([]);
  });

  test("a Codex refresh error that ends at the endpoint keeps the public route", async () => {
    const { home, log } = await setUp();
    writeFileSync(join(logs(home), "setup.log"), log.replace("(https://auth.openai.com/oauth/token): operation timed out.", "(https://auth.openai.com/oauth/token)."));
    const sent = await triageOn(home, ["--send"], [], {}, undefined, undefined, realOrigin);
    expect(sent.opened).toHaveLength(1);
  });

  test("a Codex refresh error that ends at the endpoint before a failed status check keeps the public route", async () => {
    const { home, log } = await setUp();
    const kept = log.split("\n").find((line) => line.startsWith("  Codex is signed in, but its test request failed: "))!;
    const unsure = "  Codex's test request failed: Failed to refresh token: error sending request for url (https://auth.openai.com/oauth/token), and codex login status could not tell whether Codex is signed in: it printed nothing. Setup keeps the sign-in it may have and starts no new one.";
    writeFileSync(join(logs(home), "setup.log"), log.replace(kept, unsure));
    const sent = await triageOn(home, ["--send"], [], {}, undefined, undefined, realOrigin);
    expect(sent.opened).toHaveLength(1);
  });

  test("the Codex endpoint keeps the public route only on setup's own sign-in line", async () => {
    const { home, log } = await setUp();
    const quoted = "Failed to refresh token: error sending request for url (https://auth.openai.com/oauth/token): operation timed out";
    for (const line of [`  ✗ apply failed: ${quoted}`, `  ${quoted}`, `  note: Codex is signed in, but its test request failed: ${quoted}`]) {
      writeFileSync(join(logs(home), "setup.log"), `${log}${line}\n`);
      const result = await triageOn(home, ["--send"], [], {}, undefined, undefined, realOrigin);
      expect({ line, opened: result.opened.length, refused: result.output.includes(refusal) }).toEqual({ line, opened: 0, refused: true });
    }
  });

  test("the profile's context repo keeps the public route only when it is the verified profile repo itself", async () => {
    const { home, profileDir } = await setUp();
    const profilePath = join(profileDir, "hedge.json");
    const profile = JSON.parse(readFileSync(profilePath, "utf8"));
    for (const repo of ["acme/team-pack", "nora/nora-hedge/acme/team-pack", "https://github.com/acme/team-pack"]) {
      writeJson(profilePath, { ...profile, settings: { ...profile.settings, "context.repo": repo } });
      const result = await triageOn(home, ["--send"], [], {}, undefined, undefined, realOrigin);
      expect({ repo, opened: result.opened.length, refused: result.output.includes(refusal) }).toEqual({ repo, opened: 0, refused: true });
    }
    writeJson(profilePath, { ...profile, settings: { ...profile.settings, "memory.repo": "nora/nora-hedge" } });
    const memory = await triageOn(home, ["--send"], [], {}, undefined, undefined, realOrigin);
    expect(memory.opened).toEqual([]);
    expect(memory.output).toContain(refusal);
    writeJson(profilePath, { ...profile, settings: { ...profile.settings, "context.repo": "Nora/Nora-Hedge" } });
    expect((await triageOn(home, ["--send"], [], {}, undefined, undefined, realOrigin)).opened).toHaveLength(1);
  });

  test("records other than the transcript get none of its allowances", async () => {
    const { home } = await setUp();
    const refresh = "Failed to refresh token: error sending request for url (https://auth.openai.com/oauth/token): operation timed out";
    for (const error of [refresh, "created nora/nora-hedge failed"]) {
      writeJson(join(logs(home), "setup-failed.json"), { at: "2026-11-11T10:03:00.000Z", error });
      const result = await triageOn(home, ["--send"], [], {}, undefined, undefined, realOrigin);
      expect({ error, opened: result.opened.length, refused: result.output.includes(refusal) }).toEqual({ error, opened: 0, refused: true });
    }
  });

  test("a note that names the profile repo by its bare name opens the issue without it", async () => {
    const { home } = await setUp();
    const sent = await triageOn(home, ["--send", "--note", "nora-hedge has no answers"], [], {}, undefined, undefined, realOrigin);
    expect(sent.opened).toHaveLength(1);
    expect(sent.opened[0]).toContain("# hedge triage: <profile repo> has no answers");
    expect(sent.opened[0]!.toLowerCase()).not.toContain("nora-hedge");
  });

  test("a secret or an email next to a known name in a note leaves no part of either in the issue", async () => {
    const { home } = await setUp();
    const hidden = ["hunter", "2pass"].join("");
    const notes: Array<[string, string]> = [
      [`proxy http://nora-hedge:${hidden}@proxy says 407`, hidden],
      [`call failed with token${equals}nora-hedge.${hidden}`, hidden],
      [`PASSWORD${equals}nora-hedge.${hidden}`, hidden],
      ["codex session: Nora Quill's login expired", "Quill"],
      ["mail nora+nora-hedge@example.com bounced", "example.com"],
      ["Contact nora-hedge@private-company.example.com", "private-company"],
    ];
    for (const [note, part] of notes) {
      const sent = await triageOn(home, ["--send", "--note", note], [], {}, undefined, undefined, realOrigin);
      expect({ note, opened: sent.opened.length, leaked: sent.opened.join("").includes(part) }).toEqual({ note, opened: 1, leaked: false });
    }
  });

  test("the issue names the profile repo's owner only as <profile owner>", async () => {
    const { home } = await setUp();
    const sent = await triageOn(home, ["--send", "--note", "nora cannot finish setup"], [], {}, undefined, undefined, realOrigin);
    expect(sent.opened).toHaveLength(1);
    expect(sent.opened[0]).toContain("<profile owner> cannot finish setup");
  });

  test("a note gets none of the setup records' allowances", async () => {
    const { home } = await setUp();
    for (const note of ["nora/nora-hedge does not load", "Failed to refresh token: error sending request for url (https://auth.openai.com/oauth/token): operation timed out"]) {
      const result = await triageOn(home, ["--send", "--note", note], [], {}, undefined, undefined, realOrigin);
      expect({ note, opened: result.opened.length, refused: result.output.includes(refusal) }).toEqual({ note, opened: 0, refused: true });
    }
  });

  const samePlace: Array<[string, string, string]> = [
    ["a private repo where setup names the profile repo", "the private repo nora/nora-hedge in", "the private repo acme/team-pack in"],
    ["a private repo after the profile repo and a slash", "✓ Created the private repo nora/nora-hedge\n", "✓ Created the private repo nora/nora-hedge/acme/team-pack\n"],
    ["a private repo before the profile repo and a slash", "✓ Created the private repo nora/nora-hedge\n", "✓ Created the private repo acme/nora/nora-hedge\n"],
    ["a private repo glued to the profile repo by a dot", "✓ Created the private repo nora/nora-hedge\n", "✓ Created the private repo nora/nora-hedge.acme/team-pack\n"],
    ["a private repo after the profile repo and a comma", "in nora/nora-hedge. Every", "in nora/nora-hedge, acme/team-pack. Every"],
    ["a private repo typed at the profile prompt", "of a profile repo that exists) \n", "of a profile repo that exists) acme/team-pack\n"],
    ["another profile repo name typed at the profile prompt", "of a profile repo that exists) \n", "of a profile repo that exists) team-pack\n"],
    ["a private Git URL where Codex names its endpoint", "(https://auth.openai.com/oauth/token)", "(https://git.example.org/acme/team-pack)"],
    ["a private repo after the Codex endpoint", "(https://auth.openai.com/oauth/token)", "(https://auth.openai.com/oauth/token/acme/team-pack)"],
    ["the Codex endpoint inside a private URL", "for url (https://auth.openai.com/oauth/token)", "for url https://git.example.org?repo=acme%2Fteam-pack&next=(https://auth.openai.com/oauth/token)"],
    ["the Codex endpoint after another error", "Failed to refresh token: error sending request for url (https://auth.openai.com/oauth/token)", "Failed to fetch acme%2Fteam-pack: error sending request for url (https://auth.openai.com/oauth/token)"],
  ];

  test("refuses the public route for a private name in the place of each allowed token", async () => {
    const { home, log } = await setUp();
    for (const [, allowed, private_] of samePlace) {
      expect(log).toContain(allowed);
      writeFileSync(join(logs(home), "setup.log"), log.replace(allowed, private_));
      const result = await triageOn(home, ["--send"], [], {}, undefined, undefined, realOrigin);
      expect({ case: private_, opened: result.opened.length, refused: result.output.includes(refusal) }).toEqual({ case: private_, opened: 0, refused: true });
    }
  });

  test("refuses the public route when the profile checkout's origin is a team repo in the form setup clones and the transcript names that repo", async () => {
    const { home, profileDir, log } = await setUp();
    git(profileDir, "remote", "set-url", "origin", "https://github.com/nora/team-pack.git");
    writeFileSync(join(logs(home), "setup.log"), log.replaceAll("nora/nora-hedge", "nora/team-pack"));
    const profilePath = join(profileDir, "hedge.json");
    const profile = JSON.parse(readFileSync(profilePath, "utf8"));
    writeJson(profilePath, { ...profile, settings: { ...profile.settings, "context.repo": "nora/team-pack" } });
    const result = await triageOn(home, ["--send"], [], {}, undefined, undefined, realOrigin);
    expect(result.opened).toEqual([]);
    expect(result.output).toContain(refusal);
  });

  test("refuses the public route when the profile checkout's origin is not the HTTPS GitHub URL setup clones, not Hedge's default profile repo, only an enclosing checkout's, only a Git hook's repository's, only a rewritten URL, one of two URLs from any config file, a URL with spaces, Git variables that hide a URL, or gone with an origin in the global Git config", async () => {
    const { home, profileDir } = await setUp();
    for (const origin of ["https://notgithub.com/nora/nora-hedge.git", "https://git.example.org/github.com/nora/nora-hedge.git", "https://github.com/nora/nora-hedge/", "https://github.com/nora/nora-hedge", "git@github.com:nora/nora-hedge.git", "ssh://git@github.com/nora/nora-hedge.git", "https://github.com/nora/nora-hedge.git.git"]) {
      git(profileDir, "remote", "set-url", "origin", origin);
      const result = await triageOn(home, ["--send"], [], {}, undefined, undefined, realOrigin);
      expect({ origin, opened: result.opened.length, refused: result.output.includes(refusal) }).toEqual({ origin, opened: 0, refused: true });
    }
    git(profileDir, "remote", "set-url", "origin", "https://git.example.org/nora/nora-hedge.git");
    git(profileDir, "config", "url.https://github.com/.insteadOf", "https://git.example.org/");
    expect(git(profileDir, "remote", "get-url", "origin")).toBe("https://github.com/nora/nora-hedge.git");
    const rewritten = await triageOn(home, ["--send"], [], {}, undefined, undefined, realOrigin);
    expect(rewritten.opened).toEqual([]);
    expect(rewritten.output).toContain(refusal);
    git(profileDir, "config", "--remove-section", "url.https://github.com/");
    git(profileDir, "remote", "set-url", "origin", "https://github.com/acme/team-pack.git");
    git(profileDir, "config", "--add", "remote.origin.url", "https://github.com/nora/nora-hedge.git");
    const twoUrls = await triageOn(home, ["--send"], [], {}, undefined, undefined, realOrigin);
    expect(twoUrls.opened).toEqual([]);
    expect(twoUrls.output).toContain(refusal);
    git(profileDir, "config", "--unset-all", "remote.origin.url");
    git(profileDir, "config", "remote.origin.url", "https://github.com/nora/nora-hedge.git");
    const extraUrl = join(home, "extra-url.gitconfig");
    writeFileSync(extraUrl, '[remote "origin"]\n\turl = https://github.com/acme/team-pack.git\n');
    const ownUrl = join(home, "own-url.gitconfig");
    const extras: Array<[string, () => void, () => void]> = [
      ["an empty second URL", () => git(profileDir, "config", "--add", "remote.origin.url", ""), () => git(profileDir, "config", "--unset", "remote.origin.url", "^$")],
      ["a URL with a trailing space", () => git(profileDir, "config", "remote.origin.url", "https://github.com/nora/nora-hedge.git "), () => git(profileDir, "config", "remote.origin.url", "https://github.com/nora/nora-hedge.git")],
      ["a second URL in an included file", () => git(profileDir, "config", "include.path", extraUrl), () => git(profileDir, "config", "--unset", "include.path")],
      [
        "the only URL in an included file",
        () => {
          writeFileSync(ownUrl, '[remote "origin"]\n\turl = https://github.com/nora/nora-hedge.git\n');
          git(profileDir, "config", "--unset", "remote.origin.url");
          git(profileDir, "config", "include.path", ownUrl);
        },
        () => {
          git(profileDir, "config", "--unset", "include.path");
          git(profileDir, "config", "remote.origin.url", "https://github.com/nora/nora-hedge.git");
        },
      ],
      [
        "a second URL in the worktree config",
        () => {
          git(profileDir, "config", "extensions.worktreeConfig", "true");
          git(profileDir, "config", "--worktree", "remote.origin.url", "https://github.com/acme/team-pack.git");
        },
        () => {
          git(profileDir, "config", "--worktree", "--unset", "remote.origin.url");
          git(profileDir, "config", "--unset", "extensions.worktreeConfig");
        },
      ],
    ];
    for (const [extra, add, remove] of extras) {
      add();
      const result = await triageOn(home, ["--send"], [], {}, undefined, undefined, realOrigin);
      remove();
      expect({ extra, opened: result.opened.length, refused: result.output.includes(refusal) }).toEqual({ extra, opened: 0, refused: true });
      expect((await triageOn(home, ["--send"], [], {}, undefined, undefined, realOrigin)).opened).toHaveLength(1);
    }
    git(profileDir, "remote", "set-url", "origin", "https://github.com/nora/team-pack.git");
    writeFileSync(join(logs(home), "setup.log"), readFileSync(join(logs(home), "setup.log"), "utf8").replaceAll("nora/nora-hedge", "nora/team-pack"));
    const renamed = await triageOn(home, ["--send"], [], {}, undefined, undefined, realOrigin);
    expect(renamed.opened).toEqual([]);
    expect(renamed.output).toContain(refusal);
    writeFileSync(join(logs(home), "setup.log"), readFileSync(join(logs(home), "setup.log"), "utf8").replaceAll("nora/team-pack", "nora/nora-hedge"));
    git(profileDir, "remote", "set-url", "origin", "https://github.com/nora/nora-hedge.git");
    expect((await triageOn(home, ["--send"], [], {}, undefined, undefined, realOrigin)).opened).toHaveLength(1);
    renameSync(join(profileDir, ".git"), join(home, ".git"));
    git(home, "config", "core.worktree", home);
    expect(git(profileDir, "remote", "get-url", "origin")).toBe("https://github.com/nora/nora-hedge.git");
    const enclosing = await triageOn(home, ["--send"], [], {}, undefined, undefined, realOrigin);
    expect(enclosing.opened).toEqual([]);
    expect(enclosing.output).toContain(refusal);
    renameSync(join(home, ".git"), join(profileDir, ".git"));
    git(profileDir, "config", "--unset", "core.worktree");
    const hook = join(home, "hook-repo");
    git(home, "init", "-q", hook);
    git(hook, "remote", "add", "origin", "https://github.com/nora/nora-hedge.git");
    git(profileDir, "remote", "set-url", "origin", "https://github.com/nora/team-pack.git");
    Object.assign(process.env, { GIT_DIR: join(hook, ".git"), GIT_COMMON_DIR: join(hook, ".git") });
    const hooked = await triageOn(home, ["--send"], [], {}, undefined, undefined, realOrigin).finally(() => {
      delete process.env.GIT_DIR;
      delete process.env.GIT_COMMON_DIR;
    });
    expect(hooked.opened).toEqual([]);
    expect(hooked.output).toContain(refusal);
    git(profileDir, "remote", "set-url", "origin", "https://github.com/nora/nora-hedge.git");
    git(profileDir, "config", "include.path", extraUrl);
    process.env.GIT_CONFIG = join(profileDir, ".git", "config");
    const narrowed = await triageOn(home, ["--send"], [], {}, undefined, undefined, realOrigin).finally(() => {
      delete process.env.GIT_CONFIG;
    });
    git(profileDir, "config", "--unset", "include.path");
    expect(narrowed.opened).toEqual([]);
    expect(narrowed.output).toContain(refusal);
    const homeConfig = join(home, ".gitconfig");
    const keptHomeConfig = existsSync(homeConfig) ? readFileSync(homeConfig, "utf8") : "";
    writeFileSync(homeConfig, `${keptHomeConfig}\n[remote "origin"]\n\turl = https://github.com/acme/team-pack.git\n`);
    const hidden = await triageOn(home, ["--send"], [], {}, undefined, undefined, realOrigin);
    expect(hidden.opened).toEqual([]);
    expect(hidden.output).toContain(refusal);
    writeFileSync(homeConfig, `${keptHomeConfig}\n[remote "origin"]\n\turl = https://github.com/nora/nora-hedge.git\n`);
    git(profileDir, "remote", "remove", "origin");
    const gone = await triageOn(home, ["--send"], [], {}, undefined, undefined, realOrigin);
    expect(gone.opened).toEqual([]);
    expect(gone.output).toContain(refusal);
  });
});
