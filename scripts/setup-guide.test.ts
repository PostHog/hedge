import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../src/cli.ts";
import { loadPacks } from "../src/pack/manifest.ts";
import { fetchSource } from "../src/pack/sources.ts";
import { sourceCache } from "../src/setup/setup.ts";
import { saveMachine } from "../src/profile/profile.ts";
import { profilePath } from "../src/setup/profile.ts";
import { devboxesOf } from "../packs/hub/lib/machine.ts";
import { legacyPaths } from "../src/legacy.ts";
import { cliFixtures } from "../src/testing/cli.ts";
import { fakeMachine, hedgeSetup, pushedAnswers, repoTopics, savedAnswers, scripted } from "../src/setup/testing.ts";
import { isolateGit, spawnGit, tempDirs } from "../src/testing/git.ts";
import { fakeCoder } from "../src/testing/coder.ts";
import { needsHubPacks } from "../src/setup/defaults.ts";
import { neededTools } from "../src/setup/preflight.ts";
import { macLine, promptLabels, startPrompt } from "../page/model.ts";
import { pageData } from "./build-page.ts";

isolateGit();
const temp = tempDirs();
const cli = cliFixtures(temp);
afterEach(() => temp.cleanup());

const root = join(import.meta.dir, "..");
const guide = () => readFileSync(join(root, "SETUP.md"), "utf8");
const notePaths = () => readdirSync(join(root, "packs")).map((pack) => join("packs", pack, "SETUP.md")).filter((path) => existsSync(join(root, path)));

const blocksIn = (text: string) => [...text.matchAll(/^( *)```\w*\n([\s\S]*?)^ *```$/gm)].map((match) => match[2]!.replace(new RegExp(`^ {0,${match[1]!.length}}`, "gm"), ""));

const coderValueOptions = new Set(["--client-tls-ca-file", "--client-tls-cert-file", "--client-tls-key-file", "--global-config", "--header", "--header-command", "--token", "--url"]);
function coderSubcommands(code: string) {
  return code.replace(/\\\n/g, "").split("\n").flatMap((line) => {
    const words = (line.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map((word) => word.replace(/^["']|["']$/g, ""));
    return words.flatMap((word, at) => {
      if (word !== "coder") return [];
      let next = at + 1;
      while (words[next]?.startsWith("-")) next += coderValueOptions.has(words[next]!) ? 2 : 1;
      return words[next] ? [words[next]!] : [];
    });
  });
}
const wrappedSpans = (text: string) => [...text.replace(/^ *```[\s\S]*?^ *```$/gm, "").replace(/\s+/g, " ").matchAll(/`([^`]+)`/g)].map((match) => match[1]!);
const cliParameterChanges = (markdown: string) => [...new Set([...codeIn(markdown), ...wrappedSpans(markdown)])].filter((code) => coderSubcommands(code).some((name) => ["update", "restart", "start"].includes(name)));
function codeIn(text: string) {
  const blocks = blocksIn(text);
  const spans = [...text.replace(/^ *```[\s\S]*?^ *```$/gm, "").matchAll(/`([^`\n]+)`/g)].map((match) => match[1]!);
  return [...blocks, ...spans];
}
const guidePath = "$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH";
const manifests = async () => (await loadPacks(root)).map((pack) => pack.manifest);
const words = (text: string) => text.replace(/\s+/g, " ");
const step = (number: number) => {
  const from = guide().indexOf(`\n## ${number}. `);
  const to = guide().indexOf("\n## ", from + 1);
  return guide().slice(from, to < 0 ? undefined : to);
};
const macHeading = "\n## Hedge on this Mac\n";
const linuxHeading = "\n## Hedge on a Linux machine\n";
const coderHeading = "\n## Coder workspaces (only when asked or using a Coder-backed team pack)\n";
const cloudPath = () => guide().slice(0, guide().indexOf(macHeading));
const macPath = () => guide().slice(guide().indexOf(macHeading), guide().indexOf(linuxHeading));
const linuxPath = () => guide().slice(guide().indexOf(linuxHeading));
const outsideCoder = () => guide().slice(0, guide().indexOf(coderHeading)) + guide().slice(guide().indexOf(macHeading));
const runsCoder = (code: string) => coderSubcommands(code).length > 0 || /(^|[\s;&|'"(])coder\s/.test(code) || code.includes("coder.com/install.sh");
const macStep = (title: string) => {
  const from = macPath().indexOf(`\n### ${title}\n`);
  const to = macPath().indexOf("\n### ", from + 1);
  return macPath().slice(from, to < 0 ? undefined : to);
};
const macSetupArgs = () => macPath().match(/; hedge setup (--chat .+)$/m)![1]!;
const hubStep = () => step(9);
const beforeSteps = (heading: string) => guide().slice(guide().indexOf(heading), guide().indexOf("\n## 1. "));
const onHubLine = (command: string) => `ssh coder.<hub> 'export PATH="${guidePath}"; ${command}'`;
const setupArgs = () => guide().match(/; hedge setup (--chat [^']+)'/)![1]!;

const profileLookup = () => words(macStep("Mac 1. Check this Mac")).match(/look for their profile[^`]*`([^`]+)`/)![1]!;

function lookupGh(login: string, orgs: string[], repos: string[], topics: Record<string, string[]> = {}) {
  const dir = temp.make("gh-");
  const owner = login.toLowerCase();
  writeFileSync(join(dir, "repos"), repos.map((repo) => `${repo}\n`).join(""));
  const owned = repos.filter((repo) => repo.split("/")[0]!.toLowerCase() === owner);
  writeFileSync(join(dir, "listed"), JSON.stringify(owned.map((nameWithOwner) => ({ nameWithOwner, repositoryTopics: topics[nameWithOwner]?.map((name) => ({ name })) ?? null }))));
  const bin = fakeTools({ gh: `expr=""; prev=""; for arg in "$@"; do [ "$prev" = --jq ] && expr=$arg; prev=$arg; done
case "$1 $2 $3" in
  "api user --jq") echo '{"login":"${login}"}' ;;
  "api --paginate user/orgs") echo '${JSON.stringify(orgs.map((org) => ({ login: org })))}' ;;
  "repo view "*) grep -qixF "$3" "${dir}/repos" || exit 1; printf '{"nameWithOwner":"%s"}' "$(grep -ixF "$3" "${dir}/repos")" ;;
  "repo list ${owner}") cat "${dir}/listed" ;;
  *) exit 1 ;;
esac | jq -r "$expr"` });
  return (shell = "sh") => Bun.spawnSync([shell, "-c", profileLookup()], { env: { HOME: temp.make("home-"), PATH: `${bin}:/usr/bin:/bin` } }).stdout.toString().trim().split("\n").filter(Boolean);
}

function fakeTools(tools: Record<string, string>) {
  const bin = temp.make("bin-");
  for (const [name, body] of Object.entries(tools)) {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  }
  return bin;
}

async function runShell(script: string, env: Record<string, string>, stdin?: string) {
  const child = Bun.spawn(["sh", "-c", script], { env, stdin: stdin === undefined ? "ignore" : new Blob([stdin]), stdout: "pipe", stderr: "pipe" });
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code, stdout, stderr };
}

const remotePart = (command: string) => command.slice(command.indexOf("'") + 1, command.lastIndexOf("'"));
const blockWith = (text: string, start: string, holding = "") => blocksIn(text).find((block) => block.startsWith(start) && block.includes(holding))!.trim();

function flagValues(flag: string) {
  const code = [guide(), ...notePaths().map((path) => readFileSync(join(root, path), "utf8"))].flatMap(codeIn).join("\n");
  return [...code.matchAll(new RegExp(`${flag} (\\S+)`, "g"))].map((match) => match[1]!.replace(/'$/, "")).filter((value) => !value.startsWith("<"));
}

const presets = () => JSON.parse(readFileSync(join(root, "presets.json"), "utf8")) as Array<{ id: string; packs: string[] }>;

function packRows() {
  return [...guide().matchAll(/^\| `([a-z-]+)` \| ([^|]+) \| ([^|]+) \| ([^|]+) \|$/gm)].map((match) => ({ name: match[1]!, summary: match[2]!, note: match[4]! }));
}

async function hedgeCommands() {
  let usage = "";
  await main(["help"], { home: "/nonexistent", engineRoot: root, platform: "darwin", print: (line) => (usage += `${line}\n`) });
  const commandFiles = (dir: string) => (existsSync(join(dir, "commands")) ? readdirSync(join(dir, "commands")).filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts")).map((name) => name.slice(0, -3)) : []);
  const shipped = (await loadPacks(root)).flatMap(({ dir, code }) => [...Object.keys(code?.commands ?? {}), ...commandFiles(dir)]);
  return new Set(["help", ...shipped, ...[...usage.matchAll(/^ {2}hedge ([a-z][a-z-]*)/gm)].map((match) => match[1])]);
}

describe("the agent setup guide", () => {
  test("runs only hedge commands that exist", async () => {
    const known = await hedgeCommands();
    const code = [guide(), ...notePaths().map((path) => readFileSync(join(root, path), "utf8"))].flatMap(codeIn);
    const used = code.flatMap((span) => [...span.matchAll(/\bhedge ([a-z][a-z-]*)\b/g)].map((match) => match[1]));
    expect(used.length).toBeGreaterThan(0);
    expect(used.filter((command) => !known.has(command!))).toEqual([]);
  });

  test("turns workflows on or off only by ids that exist", async () => {
    const workflows = new Set((await manifests()).flatMap((manifest) => (manifest.workflows ?? []).map((workflow) => workflow.id)));
    const pairs = flagValues("--workflows").flatMap((value) => value.split(","));
    expect(pairs.length).toBeGreaterThan(0);
    expect(pairs.filter((pair) => !/^[a-z-]+=(on|off)$/.test(pair) || !workflows.has(pair.split("=")[0]!))).toEqual([]);
  });

  test("sets only settings that exist", async () => {
    const settings = new Set((await manifests()).flatMap((manifest) => (manifest.settings ?? []).map((setting) => setting.key)));
    const keys = flagValues("--set").map((value) => value.split("=")[0]!);
    expect(keys.length).toBeGreaterThan(0);
    expect(keys.filter((key) => !settings.has(key))).toEqual([]);
  });

  test("its hedge setup command sets up each preset to the end, or stops only at a step that a note of its packs walks through", async () => {
    const noteAnswers: Record<string, string[]> = { slack: ["--set", "slack.userId=U012ABCDEF"] };
    const noteSteps: Record<string, string> = { slack: "Pair this machine with the shared Hedge Slack app" };
    for (const preset of presets()) {
      const home = temp.make("home-");
      const args = [...setupArgs().replace("<id>", preset.id).replace("<claude|codex|both>", "both").split(" "), ...preset.packs.flatMap((pack) => noteAnswers[pack] ?? [])];
      const result = await hedgeSetup(home, args, [], fakeMachine(home));
      const stops = preset.packs.flatMap((pack) => (noteSteps[pack] ? [noteSteps[pack]] : []));
      const needs = [...result.output.matchAll(/^ {2}Needs you: (.+)$/gm)].map((match) => match[1]!);
      expect({ code: result.code, prompts: result.prompts, packs: savedAnswers(home).packs, needs: needs.map((line) => stops.find((stop) => line.startsWith(stop)) ?? line) }).toEqual({ code: stops.length ? 2 : 0, prompts: [], packs: preset.packs, needs: stops });
    }
  });

  test("on a fresh Coder hub, step 7 names the hub right after hedge setup, which stops at the incident.io alert source, and the note's hedge page setup and dry run work there with or without hedge hub here", async () => {
    const hedgeCommandsOf = (text: string) => codeIn(text).flatMap((code) => [...code.matchAll(/; hedge ([a-z][a-z-]*(?: [a-z][a-z-]*)?)/g)].map((match) => match[1]!));
    const inStep7 = hedgeCommandsOf(step(7));
    expect(inStep7.slice(inStep7.indexOf("setup"), inStep7.indexOf("setup") + 2)).toEqual(["setup", "hub here"]);
    expect(codeIn(readFileSync(join(root, "packs/incident-io/SETUP.md"), "utf8")).join("\n")).toContain(`; hedge page --key setup-check --title "Setup check" --dry-run'`);

    let alerts = 0;
    const incident = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => (alerts++, new Response("{}", { status: 202 })) });
    const sourceUrl = `http://127.0.0.1:${incident.port}/v2/alert_events/http/hedgesetupcheck`;
    const runOnHub = async (order: "guide" | "without hub here") => {
      const home = temp.make("hub-home-");
      const box = fakeMachine(home);
      const io = scripted([]);
      const env = { CODER: "true", CODER_AGENT_URL: "https://coder.example.com", CODER_WORKSPACE_NAME: "hedge-hub" };
      const onHub = (args: string[], stdin?: string) => main(args, { home, engineRoot: root, platform: "linux", env, hostname: () => "hedge-hub", print: io.terminal.print, fail: io.terminal.print, terminal: io.terminal, apply: async () => 0, stdin: () => new Response(stdin ?? "").body!, setup: { machine: box.machine, clock: box.clock, doctor: async () => 0, env, timeZone: "UTC" } });
      const args = setupArgs().replace("<id>", "starter").replace("<claude|codex|both>", "codex").split(" ");
      const setUp = await onHub(["setup", ...args, "--add", "incident-io", "--workflows", "page-owner=on"]);
      const needs = [...io.output().matchAll(/^ {2}Needs you: (.+)$/gm)].map((match) => match[1]!);
      if (order === "guide") expect(await onHub(["hub", "here"])).toBe(0);
      const saved = await onHub(["page", "setup", sourceUrl], "token-from-the-secret-prompt\n");
      const dryRun = await onHub(["page", "--key", "setup-check", "--title", "Setup check", "--dry-run"]);
      return { setUp, needs, saved, dryRun, output: io.output() };
    };
    try {
      for (const order of ["without hub here", "guide"] as const) {
        const run = await runOnHub(order);
        expect({ order, setUp: run.setUp, needs: run.needs.map((line) => line.slice(0, line.indexOf(" for the"))), saved: run.saved, dryRun: run.dryRun }).toEqual({ order, setUp: 2, needs: ["Save your incident.io alert source"], saved: 0, dryRun: 0 });
        expect(run.output).toContain("hedge page: saved the alert source.");
        expect(run.output).toContain("hedge page: dry run, nothing sent.");
      }
      expect(alerts).toBe(0);
    } finally {
      incident.stop(true);
    }
  });

  test("on the hub, its hedge setup command waits for GitHub and ChatGPT in the browser, stops for Claude, and finishes after the guide's Claude sign-in in a terminal", async () => {
    const home = temp.make("home-");
    const args = setupArgs().replace("<id>", "everyday").replace("<claude|codex|both>", "both").split(" ");
    const hub = fakeMachine(home, { github: 5, claude: 1, chatgpt: 4 });
    const first = await hedgeSetup(home, args, [], hub);
    expect(first.code).toBe(2);
    expect(first.output).toContain("  Needs you: Sign in to Claude\n  In a terminal, run: claude auth login\n");
    expect(codeIn(step(7))).toContain(`ssh -t coder.<hub> 'export PATH="${guidePath}"; claude auth login'\n`);
    await hub.machine.run(["claude", "auth", "login"], { input: true });
    const again = await hedgeSetup(home, args, [], hub);
    expect(again.code).toBe(0);
    expect(again.output).toContain("✓ Ready to use. Start a new thread in T3 Code now.");
  });

  test("offers every pack setup can turn on, in the words of its own summary", async () => {
    const rows = packRows();
    const packs = (await loadPacks(root)).map((pack) => pack.manifest).filter((manifest) => manifest.name !== "base");
    expect(rows.map((row) => row.name).sort()).toEqual(packs.map((manifest) => manifest.name).sort());
    expect(rows.filter((row) => row.summary !== packs.find((manifest) => manifest.name === row.name)?.summary)).toEqual([]);
  });

  test("gives each pack its own setup note that is in the repo, or says it needs none, and names every note the packs hold", () => {
    const rows = packRows();
    const notes = rows.filter((row) => row.note.startsWith("`")).map((row) => ({ name: row.name, path: row.note.slice(1, -1) }));
    expect(notes.length).toBeGreaterThan(0);
    expect(rows.filter((row) => !row.note.startsWith("`") && row.note !== "None")).toEqual([]);
    expect(notes.filter(({ name, path }) => path !== `packs/${name}/SETUP.md` || !existsSync(join(root, path)))).toEqual([]);
    const held = readdirSync(join(root, "packs")).filter((pack) => existsSync(join(root, "packs", pack, "SETUP.md")));
    expect(notes.map((note) => note.name).sort()).toEqual(held.sort());
  });

  test("steps 4 and 5 give the hub a 200 GB disk and each node a 500 GB disk", () => {
    expect(words(step(4))).toContain("one **hub** with a 200 GB disk and one **node** with a 500 GB disk");
    expect(words(step(5))).toContain("Give the hub a 200 GB disk and each node a 500 GB disk.");
  });

  test("the guide's one coder create command passes the disk, region, dotfiles, and every other parameter with --parameter, with --preset none and --yes", () => {
    const creates = codeIn(guide()).filter((code) => code.startsWith("coder create "));
    expect(creates).toEqual(["coder create <name> --template <template> --preset none --parameter <disk parameter>=<200 or 500> --parameter <region parameter>=<region> --parameter <dotfiles parameter>=git@github.com:<profile repo>.git --parameter <other parameter>=<value> --yes\n"]);
    expect(words(step(5))).toContain("Pass each parameter with its own `--parameter`, also those where the default is right, so Coder asks nothing");
  });

  test("no command line in the guide or a pack note has --rich-parameter-file, --parameter-default, coder secret, or a --parameter value that the shell fills in", () => {
    const lines = [guide(), ...notePaths().map((path) => readFileSync(join(root, path), "utf8"))].flatMap(codeIn).flatMap((code) => code.split("\n"));
    expect(lines.filter((line) => /--parameter[ =][^ =]*=[^ ]*[$`]|--rich-parameter-file|--parameter-default|coder secret /.test(line))).toEqual([]);
  });

  test("checks each new workspace with the engine's own check, given only the parameters the guide sets and no private value, and replaces a workspace whose fixed parameter is wrong before setup", () => {
    const code = codeIn(step(5));
    const fetched = code.find((line) => line.includes("/scripts/check-workspace.sh -o "))!;
    const script = fetched.match(/main\/(scripts\/check-workspace\.sh)/)![1]!;
    expect(existsSync(join(root, script))).toBe(true);
    expect(code).toContain("sh ~/.cache/hedge-setup/check-workspace.sh <name> <parameter>=<value> <parameter>=<value>\n");
    expect(code.join("\n")).not.toMatch(/\$dir\/session|Coder-Session-Token/);
    expect(words(step(5))).toContain("the disk size, the region, the instance type, and the dotfiles repo. Never pass a private value to the check");
    expect(words(step(5))).toContain("A parameter that the template does not let change, such as the disk size or the region, needs a new workspace: ask, then `coder delete <name>` and create it again, before setup touches it.");
  });

  test("changes a parameter in the workspace's Settings in the Coder web app, as the check says, and never with the Coder CLI", () => {
    const texts = [guide(), readFileSync(join(root, "docs/getting-started.md"), "utf8")];
    expect(texts.flatMap(cliParameterChanges)).toEqual([]);
    const flagged = (markdown: string) => cliParameterChanges(markdown).length > 0;
    const rejected = ["Run `coder start`.", "Run `coder --verbose restart hub`.", "Run `CODER_URL=x coder --url x 'restart'\nhub`.", "```sh\na && coder update hub\n```\n", "```sh\ncoder --verbose \\\n  restart hub\n```\n", "```sh\ncoder re\\\nstart hub\n```\n", "1. Step:\n\n   ```sh\n   coder\\\n     restart hub\n   ```\n"];
    const kept = ["Keep `coder create start --template dev`.", "Keep `coder schedule start hub`.", "Its restart command can ask for a parameter."];
    expect([rejected.map(flagged), kept.map(flagged)]).toEqual([rejected.map(() => true), kept.map(() => false)]);
    for (const text of texts) expect(text.replace(/\s+/g, " ")).toContain("**Settings → Parameters**");
    const printed = fakeCoder(temp, { parameters: { instance_type: "m7g.xlarge" }, mutable: { instance_type: true } }).check(["instance_type=m7g.4xlarge"]);
    expect([printed.code, printed.output]).toEqual([1, "x instance_type is not the value you passed. In the Coder web app, set it under Settings, Parameters, and submit.\nok hedge-hub runs and stays on\n"]);
  });

  test("reads the parameters of the template's active version with the engine's script, prints no free-text default, no default or option of a masked, password or secret-named field, hides every field with auth in its words, a Git author name included, and keeps the session token off every command line", async () => {
    const fixtures = temp.make("coder-");
    writeFileSync(join(fixtures, "templates.json"), JSON.stringify([{ Template: { name: "other", active_version_id: "v-other" } }, { Template: { name: "dev", active_version_id: "v-active" } }]));
    const credential = ["ghp", "fixture", "default", "credential"].join("-");
    const key = ["fixture", "ssh", "key", "default"].join("-");
    const masked = ["masked", "fixture", "default"].join("-");
    const maskedOption = ["masked", "fixture", "option"].join("-");
    const password = String(Date.now() % 9000 + 1000);
    const namedOption = ["named", "fixture", "option"].join("-");
    const authorized = ["authorized", "fixture", "default"].join("-");
    const authorRole = ["author", "role", "default"].join("-");
    const otherAuthorRole = ["author", "role", "option"].join("-");
    writeFileSync(join(fixtures, "parameters.json"), JSON.stringify([
      { name: "disk_size", display_name: "Disk size", type: "number", mutable: false, default_value: "100", options: [] },
      { name: "region", type: "string", default_value: "us-east-1", options: [{ value: "us-east-1" }, { value: "eu-central-1" }] },
      { name: "dotfiles_uri", type: "string", mutable: true, default_value: "" },
      { name: "jetbrains", type: "bool", default_value: "false" },
      { name: "github_pat", display_name: "GitHub", description: "A personal access token", type: "string", mutable: true, default_value: credential },
      { name: "ssh_key", type: "string", default_value: key },
      { name: "agent_config", description: "Settings", type: "string", default_value: masked, styling: { mask_input: true }, options: [{ value: masked }, { value: maskedOption }] },
      { name: "pin", type: "number", form_type: "password", default_value: password },
      { name: "api_key", type: "string", default_value: namedOption, options: [{ value: namedOption }] },
      { name: "scratch", type: "string", ephemeral: true, default_value: "x" },
      { name: "git_name", display_name: "Git author name", description: "The name on your commits", type: "string", mutable: true, default_value: "", options: [] },
      { name: "git_email", display_name: "Git author email", type: "string", default_value: "", options: [] },
      { name: "authorization", type: "string", default_value: authorized, options: [{ value: authorized }] },
      { name: "authority", type: "string", default_value: authorized, options: [{ value: authorized }] },
      { name: "commit_author_name", type: "string", default_value: "", options: [] },
      { name: "gitAuthorName", display_name: "Git authorship", type: "string", default_value: "", options: [] },
      { name: "authOrgPin", type: "number", default_value: password },
      { name: "AUTHORIZATION", type: "string", default_value: authorized, options: [{ value: authorized }] },
      { name: "AuthorIsationCode", type: "number", default_value: password, options: [{ value: password }] },
      { name: "author_pin", type: "number", default_value: password },
      { name: "author_role", display_name: "Author role", type: "string", default_value: authorRole, options: [{ value: authorRole }, { value: otherAuthorRole }] },
      { name: "aUTH_PIN", type: "number", default_value: password },
      { name: "author_name_pin", display_name: "Author name PIN", type: "string", default_value: authorRole, options: [{ value: authorRole }] },
      { name: "pin_code", display_name: "Git author name", type: "string", default_value: authorRole, options: [{ value: authorRole }] },
      { name: "author", type: "string", default_value: authorRole, options: [{ value: authorRole }] },
      { name: "git_author_name", description: "Your auth code", type: "string", default_value: authorRole, options: [{ value: authorRole }] },
    ]));
    const bin = fakeTools({
      coder: `case "$*" in\n  "templates list -o json") cat "${fixtures}/templates.json" ;;\n  "whoami -o json") printf '[{"url":"https://coder.example.com"}]' ;;\n  "login token") echo stored-session ;;\n  *) exit 1 ;;\nesac`,
      curl: `for url; do :; done\n[ "$(cat)" = "Coder-Session-Token: $CODER_ACCEPTS" ] || exit 22\n[ "$url" = https://coder.example.com/api/v2/templateversions/v-active/rich-parameters ] || exit 22\nprintf '%s ' "$@" > "${fixtures}/curl-args"\ncat "${fixtures}/parameters.json"`,
    });
    const code = codeIn(step(5));
    expect(code).toContainEqual(expect.stringContaining("https://raw.githubusercontent.com/PostHog/hedge/main/scripts/template-parameters.sh -o ~/.cache/hedge-setup/template-parameters.sh"));
    const command = code.find((line) => line.startsWith("sh ~/.cache/hedge-setup/template-parameters.sh "))!.trim().replace("~/.cache/hedge-setup/template-parameters.sh", join(root, "scripts/template-parameters.sh")).replace("<template>", "dev");
    const env = { PATH: `${bin}:${process.env.PATH}`, HOME: fixtures };

    const stored = await runShell(command, { ...env, CODER_ACCEPTS: "stored-session" });
    const fromEnvironment = await runShell(command, { ...env, CODER_SESSION_TOKEN: "environment-session", CODER_ACCEPTS: "environment-session" });

    expect([stored.code, stored.stderr]).toEqual([0, ""]);
    expect(stored.stdout).toBe(["disk_size (Disk size): number, default 100", "region: string, default us-east-1, options us-east-1 | eu-central-1", "dotfiles_uri: string, mutable, no default", "jetbrains: bool, default false", "github_pat (GitHub): string, mutable, secret, default hidden", "ssh_key: string, default hidden", "agent_config: string, secret, default hidden", "pin: number, secret, default hidden", "api_key: string, secret, default hidden", "scratch: string, ephemeral, default hidden", "git_name (Git author name): string, mutable, secret, no default", "git_email (Git author email): string, secret, no default", "authorization: string, secret, default hidden", "authority: string, secret, default hidden", "commit_author_name: string, secret, no default", "gitAuthorName (Git authorship): string, secret, no default", "authOrgPin: number, secret, default hidden", "AUTHORIZATION: string, secret, default hidden", "AuthorIsationCode: number, secret, default hidden", "author_pin: number, secret, default hidden", "author_role (Author role): string, secret, default hidden", "aUTH_PIN: number, secret, default hidden", "author_name_pin (Author name PIN): string, secret, default hidden", "pin_code (Git author name): string, secret, default hidden", "author: string, secret, default hidden", "git_author_name: string, secret, default hidden", ""].join("\n"));
    for (const value of [credential, key, masked, maskedOption, password, namedOption, authorized, authorRole, otherAuthorRole]) expect(stored.stdout).not.toContain(value);
    expect([fromEnvironment.code, fromEnvironment.stdout]).toEqual([0, stored.stdout]);
    expect(readFileSync(join(fixtures, "curl-args"), "utf8")).not.toContain("session");
    expect(blocksIn(guide()).join("\n")).not.toContain("coder templates pull");
  });

  test("tells the person why a secret git_name or git_email is marked, keeps its default, names a real secret by its description, and leaves it to the Coder web form", () => {
    const create = words(step(5));
    expect(create).toContain("When a secret is `git_name` or `git_email`, tell them that the word \"author\" in a Git author name or email makes the script mark it a secret. When the form describes it as only their Git commit name or email, they keep its default, or type their own when it has none. When its description names a token, a key, or a password, it is a real secret. You never ask for it.");
    expect(create).toContain("When the template has no secret parameter, run `coder create`.");
  });

  test("gives the dotfiles the private profile's SSH address, names the dotfiles branch, and says a fresh node's start script fails until hedge devbox add", () => {
    expect(words(guide())).not.toMatch(/dotfiles parameter[^.]*https:\/\/github\.com\/<|`https:\/\/github\.com\/<repo>`/);
    expect(words(step(5))).toContain("| The dotfiles | Pass the profile repo of item 3, as `git@github.com:<profile repo>.git`. |");
    expect(words(step(5))).toContain("| The dotfiles branch, such as `dotfiles_branch` |");
    expect(words(step(7))).toContain("change the dotfiles parameter of each workspace to `git@github.com:<repo>.git`");
    expect(words(step(5))).toContain("each `ssh coder.<node>` prints `A startup script exited with an error` and the start log. That is expected");
  });

  test("checks the hub's own Coder session before it makes a token, and when Coder forbids tokens, asks for one as a file", () => {
    const code = codeIn(step(7)).join("\n");
    const whoami = code.indexOf(blockWith(step(7), "ssh coder.<hub> '", "coder whoami"));
    expect(whoami).toBeGreaterThanOrEqual(0);
    expect(whoami).toBeLessThan(code.indexOf("coder tokens create | ssh coder.<hub>"));
    expect(words(step(7))).toContain("When `coder tokens create` prints `rbac: forbidden`, the Coder deployment forbids its members to make tokens");
  });

  test("signs the hub in with a new token only at the HTTPS Coder address, never at the workspace agent's plain HTTP address, and never downloads coder", async () => {
    const step7 = step(7);
    const code = codeIn(step7).join("\n");
    for (const fallback of ["<hub coder address>", "coder.internal", "coderv2/url", "/bin/coder-linux"]) expect(step7).not.toContain(fallback);
    const tokenLogin = blockWith(step7, "coder tokens create | ssh coder.<hub> '");
    expect(tokenLogin).not.toMatch(/curl|http:\/\//);
    expect(tokenLogin).toContain('"$c" login --use-token-as-session <coder address> &&');
    expect(code.indexOf(blockWith(step7, "ssh coder.<hub> '", "/healthz"))).toBeLessThan(code.indexOf("coder tokens create | ssh coder.<hub>"));
    expect(step7).not.toMatch(/http:\/\/|paste the token|unencrypted/);
    expect(words(step7)).toContain("When it does not print `reachable`, make no token. Stop, and tell the person that the hub does not reach Coder over HTTPS, so this guide cannot sign it in.");

    const probe = remotePart(blockWith(step7, "ssh coder.<hub> '", "/healthz"));
    let requests = 0;
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (request) => { requests += 1; return new URL(request.url).pathname.startsWith("/proxy") ? new Response(null, { status: 302, headers: { location: "/login" } }) : new Response("ok"); } });
    const hermetic = (command: string) => command.replace("/opt/homebrew/bin:/usr/local/bin:", "");
    const withCoder = fakeTools({ coder: "exit 0" });
    try {
      const local = `http://127.0.0.1:${server.port}`;
      const plain = await runShell(probe.replaceAll("<coder address>", local), { PATH: `${withCoder}:/usr/bin:/bin`, HOME: temp.make("hub-") });
      const unguarded = await runShell(probe.replace(" --proto =https", "").replaceAll("<coder address>", local), { PATH: `${withCoder}:/usr/bin:/bin`, HOME: temp.make("hub-") });
      const followingHome = temp.make("hub-");
      writeFileSync(join(followingHome, ".curlrc"), "location\n");
      const redirected = await runShell(probe.replace(" --proto =https", "").replaceAll("<coder address>", `${local}/proxy`), { PATH: `${withCoder}:/usr/bin:/bin`, HOME: followingHome });
      const withoutCoder = await runShell(hermetic(probe).replace(" --proto =https", "").replaceAll("<coder address>", local), { PATH: "/usr/bin:/bin", HOME: temp.make("hub-") });
      expect([plain.code === 0, plain.stdout, unguarded.stdout, redirected.code === 0, redirected.stdout, requests]).toEqual([false, "", "reachable\n", false, "", 2]);
      expect([withoutCoder.code, withoutCoder.stdout, withoutCoder.stderr, requests]).toEqual([1, "", "The hub has no coder command.\n", 2]);
    } finally {
      server.stop(true);
    }

    const home = temp.make("hub-");
    const tools = fakeTools({ curl: "exit 1" });
    const noCoder = await runShell(remotePart(tokenLogin).replace("/opt/homebrew/bin:/usr/local/bin:", "").replaceAll("<coder address>", "https://coder.example.com"), { PATH: `${tools}:/usr/bin:/bin`, HOME: home }, ["fixture", "session", "token"].join("-"));
    expect([noCoder.code, noCoder.stderr]).toEqual([1, "The hub has no coder command.\n"]);
    expect(existsSync(join(home, ".local/bin/coder"))).toBe(false);

    const plainHome = temp.make("hub-");
    const coder = fakeTools({ coder: `printf '%s' "$*" > "${plainHome}/coder-called"` });
    const plainLogin = await runShell(remotePart(tokenLogin).replaceAll("<coder address>", "http://coder.example.com"), { PATH: `${coder}:/usr/bin:/bin`, HOME: plainHome }, ["fixture", "session", "token"].join("-"));
    expect([plainLogin.code, plainLogin.stderr]).toEqual([1, "The Coder address does not start with https://.\n"]);
    expect(existsSync(join(plainHome, "coder-called"))).toBe(false);
  });

  test("the hub reads the whole Coder token from standard input, also without a final new line, and refuses an empty one", async () => {
    const fixtures = temp.make("coder-");
    const bin = fakeTools({ coder: `case "$1" in\n  login) printf '%s|%s' "$*" "$CODER_SESSION_TOKEN" > "${fixtures}/login" ;;\n  config-ssh) touch "${fixtures}/ssh-config" ;;\n  *) exit 1 ;;\nesac` });
    const remote = remotePart(blockWith(step(7), "coder tokens create | ssh coder.<hub> '")).replaceAll("<coder address>", "https://coder.example.com");
    const env = { PATH: `${bin}:/usr/bin:/bin`, HOME: fixtures };
    const token = ["fixture", "session", "token"].join("-");

    const fromFile = await runShell(remote, env, token);
    expect(fromFile.code).toBe(0);
    expect(readFileSync(join(fixtures, "login"), "utf8")).toBe(`login --use-token-as-session https://coder.example.com|${token}`);
    expect(existsSync(join(fixtures, "ssh-config"))).toBe(true);

    const fromPipe = await runShell(remote, env, `${token}2\n`);
    expect([fromPipe.code, readFileSync(join(fixtures, "login"), "utf8")]).toEqual([0, `login --use-token-as-session https://coder.example.com|${token}2`]);

    const empty = await runShell(remote, { ...env, HOME: temp.make("coder-") }, "\n");
    expect([empty.code, empty.stderr]).toEqual([1, "No Coder token came in.\n"]);
  });

  test("writes the hub's SSH config with its own copy of coder in ~/.local/bin, never the workspace agent's copy, when the hub is signed in and when it signs in with a token", async () => {
    const agent = fakeTools({ coder: `case "$1" in\n  whoami|login) ;;\n  config-ssh) readlink -f "$0" > "$HOME/proxy-command" ;;\n  *) exit 1 ;;\nesac` });
    const env = (home: string) => ({ PATH: `${agent}:/usr/bin:/bin`, HOME: home });
    const signedIn = temp.make("hub-");
    const withToken = temp.make("hub-");
    const linkedHome = (target: string) => {
      const home = temp.make("hub-");
      mkdirSync(join(home, ".local/bin"), { recursive: true });
      symlinkSync(target, join(home, ".local/bin/coder"));
      return home;
    };
    const [linkedSignedIn, linkedWithToken] = [linkedHome(join(agent, "coder")), linkedHome(join(agent, "coder"))];
    const [folderSignedIn, folderWithToken] = [linkedHome(agent), linkedHome(agent)];
    const check = remotePart(blockWith(step(7), "ssh coder.<hub> '", "coder whoami"));
    const tokenLogin = remotePart(blockWith(step(7), "coder tokens create | ssh coder.<hub> '")).replaceAll("<coder address>", "https://coder.example.com");
    const token = ["fixture", "session", "token"].join("-");

    const results = [await runShell(check, env(signedIn)), await runShell(tokenLogin, env(withToken), token), await runShell(check, env(linkedSignedIn)), await runShell(tokenLogin, env(linkedWithToken), token), await runShell(check, env(folderSignedIn)), await runShell(tokenLogin, env(folderWithToken), token)];

    expect(results.map((result) => result.code)).toEqual([0, 0, 0, 0, 0, 0]);
    for (const home of [signedIn, withToken, linkedSignedIn, linkedWithToken, folderSignedIn, folderWithToken]) expect(readFileSync(join(home, "proxy-command"), "utf8").trim()).toBe(join(home, ".local/bin/coder"));
    for (const home of [linkedSignedIn, linkedWithToken, folderSignedIn, folderWithToken]) expect(lstatSync(join(home, ".local/bin/coder")).isSymbolicLink()).toBe(false);
  });

  test("on a rerun, says the profile's packs win over the page's picks", () => {
    expect(words(step(1))).toContain("The profile's packs win over the picks from the page.");
    expect(words(beforeSteps("## Picks from the page"))).toContain("the packs in their profile win over the page's picks");
  });

  test("checks only the earlier hub the person names, never every workspace", () => {
    expect(words(step(1))).toContain("Check only the workspace they name. Never check every workspace");
    expect(words(step(1))).not.toContain("For each workspace that runs");
  });

  test("names the hub before setup runs again when the gateway needs it, for the To do line of code 2 and the Fix line of the last check", () => {
    expect(words(step(7))).toContain("a line `To do: This machine cannot reach the MCP gateway` or `Fix: This machine cannot reach the MCP gateway` means that the profile turns on the MCP gateway, and the gateway needs a named hub. Run `hedge hub status` on the hub. When it prints `The hub: not named.`, run the `hedge hub here` of item 4 now.");
  });

  test("the Hub note sends the proxy's Claude callback from a file to the waiting sign-in, past the hub's proxy, and never shows its code", async () => {
    const received: string[] = [];
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (request) => (received.push(new URL(request.url).pathname + new URL(request.url).search), new Response("signed in\n")) });
    try {
      const note = readFileSync(join(root, "packs/hub/SETUP.md"), "utf8");
      const remote = remotePart(blockWith(note, "ssh coder.<hub> '", "url = "));
      const code = ["one", "time", "fixture"].join("-");
      const proxy = "http://127.0.0.1:9";
      const sent = await runShell(remote, { PATH: process.env.PATH ?? "", http_proxy: proxy, HTTP_PROXY: proxy, all_proxy: proxy }, `http://localhost:${server.port}/callback?code=${code}&state=s`);
      expect(sent.code).toBe(0);
      expect(received).toEqual([`/callback?code=${code}&state=s`]);
      expect(`${sent.stdout}${sent.stderr}`).not.toContain(code);
      expect(words(note)).toContain("Ask for that whole address with the secret prompt, delivered as a file");
    } finally {
      server.stop(true);
    }
  });

  test("adds the profile folder that the hub applies as its T3 Code project, also a Coder dotfiles checkout", async () => {
    const home = temp.make("hub-");
    const checkout = join(home, ".config/coderv2/dotfiles");
    await saveMachine(home, { schema: 1, role: "hub", name: "hedge-hub", profileDir: checkout });
    const bin = fakeTools({ t3: `printf '%s\\n' "$@" > "${home}/t3-args"` });
    const remote = remotePart(blockWith(step(11), "ssh coder.<hub> '", "t3 project add"));
    const added = await runShell(remote, { PATH: `${bin}:/usr/bin:/bin`, HOME: home });
    expect(added.code).toBe(0);
    expect(readFileSync(join(home, "t3-args"), "utf8")).toBe(["project", "add", "--title", "hedge-profile", checkout, ""].join("\n"));
  });

  test("follows a team pack's own setup note first, at the path where setup keeps that team's pack", async () => {
    expect(words(hubStep())).toContain("When step 7 printed that a team pack is ticked");
    const notePath = codeIn(hubStep()).join("\n").match(/~\/\S+\/packs\/<pack>\/SETUP\.md/)?.[0];
    const home = temp.make("home-");
    const teamRepo = temp.make("team-pack-");
    cpSync(join(root, "packs", "hub"), join(teamRepo, "packs", "hub"), { recursive: true });
    await spawnGit(teamRepo, "init", "-q", "-b", "main");
    await spawnGit(teamRepo, "add", ".");
    await spawnGit(teamRepo, "commit", "-q", "-m", "team pack");
    const source = await fetchSource({ name: "team", repo: teamRepo, ref: "main" }, sourceCache(home));
    const pack = "packs" in source ? source.packs.find((loaded) => loaded.manifest.name === "hub") : undefined;
    const guidePathOfNote = notePath?.replace("~", home).replace("<source>", "team").replace("<pack>", "hub");
    expect(guidePathOfNote).toBe(join(pack!.dir, "SETUP.md"));
    expect(existsSync(guidePathOfNote!)).toBe(true);
  });

  test("keeps the hub and the nodes running while the Mac sleeps, and checks the running build's stop time after", () => {
    const text = guide();
    const schedule = text.indexOf("`coder schedule stop <name> manual`");
    const check = text.indexOf("sh ~/.cache/hedge-setup/check-workspace.sh <name>");
    expect([schedule >= 0, check >= 0, schedule < check]).toEqual([true, true, true]);
  });

  test("a change to an earlier setup ends at step 8, so step 9's first-install defaults never turn off a workflow the person did not name", () => {
    expect(words(step(1))).toContain("Then check the hub as in step 8, and end with the `/hedge` overview of step 11. Skip step 9: its command sets first-install defaults, such as `mcp-gateway=off`, that would change what they did not name.");
    expect(words(hubStep())).toContain("Item 2 runs only on a first setup, because its command sets first-install defaults.");
  });

  test("a rerun of setup still adds each node that step 5 created, and skips only the first-install pack defaults", () => {
    expect(words(step(1))).toContain("Skip step 5 for the hub.");
    expect(words(hubStep())).toContain("On a rerun of setup (step 1), skip item 2, and run items 1, 3, and 4 for each node that step 5 created.");
    expect(words(hubStep())).not.toContain("This step runs only on a first setup");
  });

  async function boxAddress(box: (home: string) => ReturnType<typeof fakeMachine>) {
    const home = temp.make("home-");
    expect((await hedgeSetup(home, ["--preset", "starter", "--plan", "claude"], ["", ""])).code).toBe(0);
    const [destination, command] = codeIn(step(10)).map((line) => line.match(/^ssh ([^']+?) '[^']*; hedge (machine address)'\n$/)?.slice(1)).find(Boolean) ?? [];
    const io = scripted([]);
    const code = await main(command!.split(" "), { home, engineRoot: root, platform: "linux", print: io.terminal.print, terminal: io.terminal, setup: { machine: box(home).machine } });
    return { destination, code, output: io.output() };
  }

  test("pairs a box that T3 Code does not list through the address its live T3 server gives, also when t3 connect status prints none, and never through the loopback pairing URL", async () => {
    const code = codeIn(step(10));
    const address = code.indexOf(`ssh <ssh host> 'export PATH="${guidePath}"; hedge machine address'\n`);
    const token = code.indexOf(`ssh <ssh host> 'export PATH="${guidePath}"; t3 pair --ttl 10m --label t3-app'\n`);
    expect([address >= 0, address < token]).toEqual([true, true]);
    expect(await boxAddress((home) => fakeMachine(home, {}, { connectHere: true }))).toEqual({ destination: "<ssh host>", code: 0, output: "https://here.relay.example" });
    expect(words(step(10))).toContain("`<ssh host>` is the box's SSH host on the Mac: `coder.<name>` for a Coder workspace. For a plain Linux machine, give the Mac the same SSH host as the hub has for it in step 9.");
    expect(words(step(10))).toContain("On an engine from before `hedge machine`, run `hedge devbox address` instead.");
    expect(words(step(10))).toContain("Give the person the address and the token after `Token:`.");
    expect(words(step(10))).toContain("Never give the `Pairing URL` it prints");
  });

  test("stops where the address lookup says it found none, makes no token without an address, and sends no box through an update", async () => {
    const pairing = words(step(10));
    const off = await boxAddress((home) => fakeMachine(home));
    const none = await boxAddress((home) => fakeMachine(home, {}, { connectHere: true, serverWithoutLinkState: ["here"] }));
    expect([off.code, none.code]).toEqual([1, 1]);
    expect(off.output).toContain("T3 Connect is off");
    expect(pairing).toContain("When it says that T3 Connect is off, start it on that box as in item 5 of step 7");
    expect(none.output).toContain("gives no tunnel address");
    expect(pairing).toContain("When it says that T3 Code gives no tunnel address, stop, and make no token. Tell the person that this box does not report its address yet, and pair it later.");
    expect(pairing.indexOf("Make a pairing token only once you have the address")).toBeGreaterThan(pairing.indexOf("gives no tunnel address"));
    expect(pairing).not.toContain("agent-update");
    expect(pairing).not.toContain("tunnelHostname");
  });

  test("checks each workspace with a hedge doctor that sets the guide's PATH over SSH", () => {
    expect(codeIn(guide())).toContain(`ssh coder.<name> 'export PATH="${guidePath}"; hedge doctor'\n`);
  });

  test("says how to add a node later", () => {
    expect(words(hubStep())).toContain("To add a node later, when the load grows, create it as in step 5 with the next node name and a 500 GB disk, then run item 3 above for it");
  });

  test("signs the hub in to Coder, sets Hedge up there, names it the hub, turns the hub packs on there, and only then adds each node from the hub", () => {
    const code = codeIn(guide()).join("\n");
    const order = [
      code.indexOf("coder tokens create | ssh coder.<hub>"),
      code.indexOf(`; hedge setup --chat `),
      code.indexOf(onHubLine("hedge hub here")),
      code.indexOf(onHubLine("hedge packs --add hub --workflows mcp-gateway=off")),
      code.indexOf(`ssh -t coder.<hub> 'export PATH="${guidePath}"; hedge machine add coder.<node>'`),
    ];
    expect(order.every((at) => at >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  test("on the cloud path, installs nothing from Hedge on the Mac: every hedge command runs over SSH on a cloud box", () => {
    const local = blocksIn(cloudPath()).flatMap((code) => code.split("\n")).filter((line) => /(^|[;&|] *)(hedge|sh [^ ]*get\.sh) /.test(line) && !line.includes("ssh "));
    expect(local).toEqual([]);
    expect(codeIn(cloudPath()).filter((code) => /(^|[\s;&|])sh [^ ]*get\.sh|get\.sh[^\n]*\|\s*sh\b/.test(code) && !code.includes("ssh "))).toEqual([]);
  });

  test("on the cloud path, leaves an earlier Fleet on the Mac as it is and runs no launchctl command that turns a job off", () => {
    const text = words(cloudPath());
    expect(text).toContain("Hedge does not move an earlier Fleet on a Mac yet, so leave it as it is.");
    expect(new Set(codeIn(cloudPath()).filter((code) => /launchctl (bootout|disable)/.test(code)))).toEqual(new Set(["launchctl bootout gui/$(id -u)/<label>", "launchctl disable"]));
  });

  test("says how to use each line the page's prompt can carry", async () => {
    const data = await pageData({ audience: "public" });
    const prompt = startPrompt(data, { off: [] });
    const labels = [...prompt.matchAll(/^- ([^:]+): /gm)].map((match) => match[1]!);
    expect(new Set(labels)).toEqual(new Set(Object.values(promptLabels).filter((label) => label !== promptLabels.intro)));
    const [, intro] = prompt.split("\n\n");
    expect(words(guide())).toContain(`\`${intro!.split("\n")[0]}\``);
    const picks = beforeSteps("## Picks from the page");
    const rows = [...picks.matchAll(/^\| `([^`|]+)` \| [^|]+ \|$/gm)].map((match) => match[1]!);
    expect(rows).toEqual(labels);
  });

  test("still says how to use each line that only a prompt from the earlier page carries, and skips the hub packs when that prompt names none", () => {
    const picks = words(beforeSteps("## Picks from the page"));
    expect(picks).toContain("A prompt from an earlier page can carry more lines. Use them too:");
    expect(picks).toContain("- `Workflows on the first setup` and `Workflows once the hub runs`: add the list to the command of that step as `--workflows`, without the spaces.");
    expect(picks).toContain("- `Setting`: add `--set <key>=<value>` to the setup command in step 7, once for each line.");
    expect(picks).toContain("`none` means no pack, so skip item 2.");
    expect(words(guide())).toContain("With picks from the page, leave out `--add hub` when the line does not name `hub`:");
  });

  test("takes a first setup with every pack switched off, and leaves workflows and settings to each pack's setup note", async () => {
    const data = await pageData({ audience: "public" });
    const text = words(guide());
    expect(startPrompt(data, { off: data.startPacks })).toContain("- Packs on the first setup: none");
    expect(text).toContain("`none` means no pack.");
    expect(text).toContain("The page names packs only. Each pack's setup note still asks which of its workflows to turn on and which settings it needs.");
  });

  test("offers in step 9 the packs the page keeps for a hub, and every other pack on the first setup", () => {
    const offer = (name: string) => guide().match(new RegExp(`^\\| \`${name}\` \\| [^|]+ \\| ([^|]+) \\|`, "m"))?.[1];
    expect(needsHubPacks.map(offer)).toEqual(needsHubPacks.map(() => "Step 9"));
    const others = packRows().map((row) => row.name).filter((name) => !needsHubPacks.includes(name));
    expect(others.map(offer)).toEqual(others.map(() => "Always"));
  });

  test("offers the Hub pack and the packs that need a running hub in step 9, each with its setup note", () => {
    const later = packRows().filter((row) => ["hub", "mcp-gateway"].includes(row.name));
    expect(later.map((row) => row.note)).toEqual(["`packs/hub/SETUP.md`", "`packs/mcp-gateway/SETUP.md`"]);
    for (const name of ["hub", "mcp-gateway"]) expect(words(hubStep())).toContain(`\`packs/${name}/SETUP.md\``);
  });

  test("gives every command in the guide and the pack notes the same PATH, with Bun's Homebrew folders on it", () => {
    const notes = readdirSync(join(root, "packs")).map((pack) => join(root, "packs", pack, "SETUP.md")).filter(existsSync);
    const paths = [guide(), ...notes.map((path) => readFileSync(path, "utf8"))].flatMap((text) => [...text.matchAll(/export PATH="([^"]+)"/g)].map((match) => match[1]));
    expect(paths.length).toBeGreaterThan(1);
    expect(new Set(paths)).toEqual(new Set([guidePath]));
  });

  test("names only files that are in the repo", () => {
    const files = [...guide().matchAll(/`([\w./-]+\.(?:json|md|svg|ts|sh|html))`|\]\((?!https?:|#|\/)([^)#\s]+)/g)].map((match) => (match[1] ?? match[2])!);
    expect(files.length).toBeGreaterThan(0);
    expect(files.filter((file) => !existsSync(join(root, file)))).toEqual([]);
  });

  test("signs in to Coder with a token from the secret prompt, and says where to make it", () => {
    expect(words(step(1))).toContain("make one at `<coder address>/cli-auth`");
    expect(codeIn(step(1))).toContain('CODER_SESSION_TOKEN="$(cat <file>)" coder login <coder address>\n');
  });

  test("explains a workflow in one plain line the first time it tells the person what Hedge is, whatever they know", () => {
    const show = words(step(3));
    expect(show).toContain("A **workflow** is one way of working that agents follow, such as a draft pull request for every fix.");
    expect(show.indexOf("**workflow**")).toBeLessThan(show.indexOf("**pack**"));
  });

  test("uses each long wait to explain one thing, from each step that waits", () => {
    const waits = words(beforeSteps("## While something runs"));
    for (const topic of ["**T3 Code's inbox.**", "**The Slack trigger.**", "**Threads on nodes.**", "**What runs each night.**"]) expect(waits).toContain(topic);
    for (const number of [5, 7, 9]) expect([number, words(step(number))]).toEqual([number, expect.stringContaining("(see \"While something runs\")")]);
  });

  test("when the person takes Hedge's version of a kept file, the old file is in the backup folder the guide names", async () => {
    const backups = codeIn(guide()).find((code) => code.startsWith("~/.local/state/hedge/backups"));
    const home = temp.make("home-");
    mkdirSync(join(home, ".codex"), { recursive: true });
    writeFileSync(join(home, ".codex/AGENTS.md"), "my own codex rules\n");
    const kept = await cli.hedge(["apply", "--profile", cli.profileDir()], home);
    const adopt = kept.output.match(/Run (hedge apply --adopt \S+) to take Hedge's version/)?.[1];
    expect(adopt).toBe("hedge apply --adopt .codex/AGENTS.md");
    expect((await cli.hedge([...adopt!.split(" ").slice(1), "--profile", cli.profileDir()], home)).code).toBe(0);
    const folder = backups!.replace("~", home).replace(/\/$/, "");
    expect(readdirSync(folder).map((run) => readFileSync(join(folder, run, ".codex/AGENTS.md"), "utf8"))).toEqual(["my own codex rules\n"]);
  });

  test("rules moved to the profile's About me file reach the agents after the packs' rules", async () => {
    expect(words(guide())).toContain("to the \"About me\" file in their profile, which agents read after the packs' rules");
    const home = temp.make("home-");
    expect((await cli.hedge(["apply", "--profile", cli.profileDir([], "# About me\n\nI like small diffs.\n")], home)).code).toBe(0);
    expect(readFileSync(join(home, ".claude/rules/hedge.md"), "utf8")).toContain("I like small diffs.");
  });

  test("a second setup without --preset, as the guide says, reuses the profile and keeps its packs, workflows, and settings", async () => {
    expect(words(step(1))).toContain("In the step 7 command, leave out `--preset`, and name only what changes with `--add`, `--remove`, and `--workflows`.");
    const command = setupArgs().replace("<claude|codex|both>", "codex");
    const home = temp.make("home-");
    const box = fakeMachine(home);
    const first = await hedgeSetup(home, [...command.replace("<id>", "everyday").split(" "), "--add", "guards", "--workflows", "oom-survival=on", "--set", "orchestration.tracker=nora/maps"], [], box);
    const again = await hedgeSetup(home, [...command.replace("--preset <id> ", "").split(" "), "--add", "integrations"], [], box);
    expect({ first: first.code, again: again.code }).toEqual({ first: 0, again: 0 });
    expect(again.output).toContain("Reusing your repo nora/nora-hedge");
    expect(savedAnswers(home).packs).toEqual([...presets().find((preset) => preset.id === "everyday")!.packs, "guards", "integrations"]);
    expect(savedAnswers(home).workflows["oom-survival"]).toBe(true);
    expect(savedAnswers(home).settings["orchestration.tracker"]).toBe("nora/maps");
  });

  async function hubHome() {
    const home = temp.make("home-");
    expect((await hedgeSetup(home, ["--preset", "starter", "--plan", "claude"], ["", ""])).code).toBe(0);
    const io = scripted([]);
    const hedge = (args: string[], box = fakeMachine(home, { "box:coder": 1 })) => main(args, { home, engineRoot: root, platform: "linux", print: io.terminal.print, terminal: io.terminal, setup: { machine: box.machine } });
    return { home, io, hedge };
  }
  const onHub = (text: string, pattern: string) => codeIn(text).map((line) => line.match(new RegExp(`^ssh (?:-t )?coder\\.<hub> '[^']*; (hedge machine ${pattern})'\\n$`))?.[1]).find(Boolean);

  test("the guide's cleanup command, run on the hub, takes the old node out of the profile, so it leaves the hub's list of machines", async () => {
    const remove = onHub(hubStep(), "remove [^']+");
    expect(remove).toBe("hedge machine remove coder.<old name>");
    expect(words(hubStep())).toContain("`hedge devbox add`, `hedge devbox remove`, and `hedge devbox address` are the same commands, and the only names on an engine from before `hedge machine`.");
    const { home, hedge } = await hubHome();
    expect(await hedge(["machine", "add", "coder.old-node"])).toBe(0);
    const profile = { HEDGE_PROFILE_DIR: profilePath(home) };
    expect(devboxesOf(profile, home)).toContain("coder.old-node");
    expect(await hedge(remove!.replace("<old name>", "old-node").split(" ").slice(1))).toBe(0);
    expect(devboxesOf(profile, home)).not.toContain("coder.old-node");
  });

  test("the guide's plain Linux add, run on the hub, refuses a machine without the tools the guide names, and adds it once they are there", async () => {
    const add = onHub(hubStep(), "add <ssh host>");
    expect(add).toBe("hedge machine add <ssh host>");
    expect(words(hubStep())).toContain("Its `~/.local/share/hedge/profile` holds no other Hedge profile. The check does not look for a profile in another folder.");
    const named = [...(words(hubStep()).match(/It has ([^.]+)\./)?.[1] ?? "").matchAll(/`([^`]+)`/g)].map((match) => match[1]!);
    const { home, io, hedge } = await hubHome();
    const args = add!.replace("<ssh host>", "node-2").split(" ").slice(1);
    expect(await hedge(args, fakeMachine(home, { "box:coder": 1 }, { target: { missing: neededTools } }))).toBe(1);
    const refused = io.output().match(/node-2 has no ([^.]+), which Hedge needs/)?.[1] ?? "";
    expect(named.toSorted()).toEqual(refused.split(/, or |, | or /).toSorted());
    expect(await hedge(args)).toBe(0);
    expect(io.output()).toContain("node-2 is your devbox now.");
  });

  test("the guide has the person give a plain Linux machine its SSH host for the hub before the add, and says when the add checks it", () => {
    expect(words(hubStep())).toContain("Hedge on the machine reaches the hub over SSH under the hub's host in the profile: `coder.<hub>` for a Coder hub, or the name `hedge hub here` saved, such as `my-hub`. `hedge hub status` prints it. It uses that host for the hub's served ports, such as the MCP gateway, for credentials the hub serves, and for commands that run on the hub.");
    expect(words(hubStep())).toContain("for a Coder hub, with `coder login` and `coder config-ssh` there, and for any other hub, with a `Host` entry for the hub's address, as Linux 1 shows. Check it on the machine with `ssh -o BatchMode=yes <hub host> true` before the add.");
    expect(words(hubStep())).toContain("The add checks that route only when the profile pulls a credential from the hub: when the machine cannot reach the hub then, applying the profile there reports that it could not pull a credential from the hub, and says to run `ssh <hub host> true` on the machine to see why. Otherwise nothing checks the route before the machine uses the hub.");
    const code = codeIn(hubStep());
    expect(code).not.toContain(" -W ");
    expect(code).toContain(`ssh -t coder.<hub> 'export PATH="${guidePath}"; hedge machine add <ssh host>'\n`);
  });
  test("the guide promises no change only for the first check, and says it cannot pair a machine the Mac reaches only through a jump host", () => {
    expect(words(hubStep())).toContain("It checks the machine over SSH before it installs anything, and again right before it registers the machine. When the first check fails, it stops, changes nothing, and says what to fix. When the later check fails, it registers nothing.");
    expect(words(step(10))).toContain("Pairing a machine that the Mac reaches only through a jump host is not supported yet.");
    expect(step(10)).not.toContain("ProxyJump");
    expect(words(hubStep())).toContain("When it says the hub has not linked the node yet, run the command it prints. It names the node by the host the add was given, such as `coder.<node>` or a plain machine's SSH host.");
  });

  test("fetches only files that are in the repo", () => {
    const paths = [...guide().matchAll(/https:\/\/raw\.githubusercontent\.com\/PostHog\/hedge\/main\/(\S+?)[`)\s]/g)].map((match) => match[1]!);
    expect(paths.length).toBeGreaterThan(0);
    expect(paths.filter((path) => !existsSync(join(root, path)))).toEqual([]);
  });
});

describe("the path the agent setup guide picks", () => {
  test("asks a plain prompt where Hedge should run, with this machine recommended, and never routes it to Coder", () => {
    const top = words(guide().slice(0, guide().indexOf("\n## How you work")));
    const plain = top.slice(top.indexOf("**Every other prompt**"));
    expect({
      asks: plain.includes('run `uname -s`, then ask one question with your question tool, "Where should Hedge run?"'),
      mac: plain.includes("When `uname -s` prints `Darwin`, offer **This Mac** (recommended) and **A Linux machine over SSH**."),
      linux: plain.includes("When it prints `Linux`, offer **This Linux machine** (recommended) and **Another Linux machine over SSH**."),
      coderOnlyWhenAsked: [plain.slice(0, plain.indexOf("Follow steps 1 to 11 only when the person asks in their answer to use Coder workspaces")).includes("steps 1 to 11"), plain.includes('an answer that only names Coder, such as "no Coder", does not.')],
      macAcceptsTheRoute: words(macPath()).includes("Follow this part when the top of this guide routes you here: the prompt has the line `Where Hedge runs: this Mac`, or the person picked This Mac."),
      linuxAcceptsTheRoute: words(linuxPath()).includes("Follow this part when the person picked a Linux machine at the top of this guide."),
      noCoderAsksWhere: words(step(1)).includes("When they have no Coder deployment, stop the Coder path, and ask \"Where should Hedge run?\" as the top of this guide says, without Coder."),
      macOnLinuxAsks: words(macStep("Mac 1. Check this Mac")).includes('Then ask "Where should Hedge run?" with the Linux options at the top of this guide'),
    }).toEqual({ asks: true, mac: true, linux: true, coderOnlyWhenAsked: [false, true], macAcceptsTheRoute: true, linuxAcceptsTheRoute: true, noCoderAsksWhere: true, macOnLinuxAsks: true });
  });

  test("downloads, installs, and runs the Coder CLI only in the Coder section, which says it runs only when asked", () => {
    const outside = codeIn(outsideCoder()).filter(runsCoder);
    const inside = codeIn(guide().slice(guide().indexOf(coderHeading), guide().indexOf(macHeading))).filter(runsCoder);
    expect({ outside, inside: inside.length > 0, coderAfterRoute: guide().indexOf(coderHeading) > guide().indexOf("\n## While something runs") }).toEqual({ outside: [], inside: true, coderAfterRoute: true });
    expect(words(guide())).toContain("Follow steps 1 to 11 only on the Coder path at the top of this guide. Never start them for a plain setup prompt.");
  });

});

const macPacks = ["pull-requests", "orchestration", "communication", "memory", "guards", "integrations"];
const pickSets = () => [[], ["guards"], ["pull-requests", "orchestration", "integrations"], presets().find((preset) => preset.id === "everyday")!.packs, macPacks];
function setupFor(command: string, picks: string[]) {
  const everyday = presets().find((preset) => preset.id === "everyday")!.packs;
  const rest = picks.filter((pack) => pack !== "pull-requests").flatMap((pack) => ["--add", pack]);
  const preset = picks.length === everyday.length && everyday.every((pack) => picks.includes(pack)) ? ["--preset", "everyday"] : ["--preset", "starter", ...(picks.includes("pull-requests") ? [] : ["--remove", "pull-requests"]), ...rest];
  const args = command.replace("<claude|codex|both>", "claude").split(" ");
  const at = args.indexOf("--preset");
  return [...args.slice(0, at), ...preset, ...args.slice(at + 2)];
}

describe("the learning and the pack picks of the agent setup guide", () => {

  test("asks only what to learn before the install, and the packs after it, in one multi-select of the packs that run on a Mac", () => {
    const learn = words(macStep("Mac 2. Ask what they want to learn"));
    const pick = words(macStep("Mac 4. Pick the packs"));
    const offered = [...macStep("Mac 4. Pick the packs").matchAll(/^- [^(\n]+\(`([a-z-]+)`\)/gm)].map((match) => match[1]!);
    expect({
      learnOnly: [learn.includes('"What parts of Hedge do you want to learn about?"'), /\*\*Packs\*\*|\*\*AI plan\*\*|Which packs/.test(learn)],
      order: macPath().indexOf("### Mac 2.") < macPath().indexOf("### Mac 3.") && macPath().indexOf("### Mac 3.") < macPath().indexOf("### Mac 4. Pick the packs"),
      afterInstall: pick.includes("Ask this once the install is done and the person has read the **Packs** explainer"),
      multiSelect: pick.includes('Ask a multi-select question with your question tool, "Which packs do you want on this Mac?"'),
      recommends: pick.includes("Recommend the Everyday four: Quality gates, Orchestration, Communication, and Memory."),
      offered,
      later: pick.includes("Hub, Slack, Paging (incident.io), and MCP gateway need an always-on Linux hub"),
      planOnlyWithCodex: pick.includes("ask the **AI plan** question of step 6 only when `command -v codex` finds Codex here. Otherwise the plan is `claude`."),
    }).toEqual({ learnOnly: [true, false], order: true, afterInstall: true, multiSelect: true, recommends: true, offered: macPacks, later: true, planOnlyWithCodex: true });
    expect(words(linuxPath())).toContain("Ask a multi-select question with your question tool, \"Which packs do you want on this machine?\"");
  });

  test("builds a hedge setup command that setup takes for any multi-select of the Mac packs", async () => {
    expect(words(macStep("Mac 5. Set up Hedge"))).toContain("When they picked exactly the Everyday four, `<id>` is `everyday`. Otherwise use `--preset starter`, add `--remove pull-requests` when they did not pick Quality gates, and add `--add <pack>` once per other pack they picked.");
    for (const picks of pickSets()) {
      const home = temp.make("home-");
      const result = await hedgeSetup(home, setupFor(macSetupArgs(), picks), [], fakeMachine(home), undefined, 0, "darwin");
      expect({ code: result.code, prompts: result.prompts, packs: savedAnswers(home).packs.toSorted() }).toEqual({ code: 0, prompts: [], packs: picks.toSorted() });
    }
  });

  test("shows the lesson without a second question once the person picked something to learn, at its full path, with the page as the fallback", async () => {
    const waits = words(beforeSteps("## While something runs"));
    const mac = words(macStep("Mac: while something runs"));
    const download = blockWith(beforeSteps("## While something runs"), "mkdir -p ~/.cache/hedge-setup && curl", "what-hedge-is.mp4");
    const run = async (curlWorks: boolean) => {
      const home = temp.make("home-");
      const bin = fakeTools({ curl: curlWorks ? 'while [ "$1" != -o ]; do shift; done; echo video > "$2"' : "exit 6" });
      const { code } = await runShell(download, { HOME: home, PATH: `${bin}:/usr/bin:/bin` });
      return { code, video: existsSync(join(home, ".cache/hedge-setup/what-hedge-is.mp4")) };
    };
    expect({ works: await run(true), fails: await run(false) }).toEqual({ works: { code: 0, video: true }, fails: { code: 6, video: false } });
    expect(waits).toContain("Then read the home folder with `echo \"$HOME\"`, and show the video in your reply with its full path, never with `~`, such as `![What Hedge is](/Users/<login>/.cache/hedge-setup/what-hedge-is.mp4)`, and under it the lesson page `https://posthog.github.io/hedge/learn/what-hedge-is/`");
    expect(waits).toContain("when the download fails, give the page link only.");
    expect(mac).toContain("When the person picked any topic in Mac 2, start with the three-minute lesson \"What Hedge is\" as soon as the install runs. Do not ask whether to show it");
    expect(words(linuxPath())).toContain("the lesson without a question, then the explainers they picked");
  });
});

describe("the end of each setup path in the agent setup guide", () => {
  test("ends every path, also a change that creates no node, with the overview of the hedge skill that Base links, and gives Mac and Linux the add-hedge-machine skill", async () => {
    const base = (await loadPacks(root)).find((pack) => pack.manifest.name === "base")!;
    const linked = (base.manifest.skills ?? []).map((path) => `packs/base/${path}/SKILL.md`);
    const skill = words(step(11)).match(/`~\/\.claude\/skills\/([^/`]+)\/SKILL\.md` or `~\/\.agents\/skills\/\1\/SKILL\.md`/)?.[1];
    const overview = skill && `packs/base/skills/${skill}/SKILL.md`;
    const section = (text: string, heading: string) => words(text.slice(text.indexOf(`\n${heading}\n`)));
    const mac = section(macPath(), "### Mac 6. Hand over");
    const linux = section(linuxPath(), "### Linux 8. Hand over");
    expect({
      overview,
      linked: linked.includes(overview ?? ""),
      noNode: [words(step(1)).includes("end with the `/hedge` overview of step 11"), words(hubStep()).includes("goes from step 8 to the `/hedge` overview of step 11")],
      macLinux: [mac, linux].map((text) => [text.includes("end setup as step 11 says, with the `/hedge` overview"), text.includes("`/add-hedge-machine`")]),
      shipsAddMachine: linked.includes("packs/base/skills/add-hedge-machine/SKILL.md"),
    }).toEqual({ overview: "packs/base/skills/hedge/SKILL.md", linked: true, noNode: [true, true], macLinux: [[true, true], [true, true]], shipsAddMachine: true });
  });
});

test("the hub, Mac, and Linux paths ask the usage question with no recommended answer, and pass the answer as a flag setup takes", () => {
  expect(words(step(6))).toContain('- **Usage.** "Share anonymous usage with the Hedge team?", with "Share" and "Do not share". Recommend neither.');
  expect(words(step(2))).toContain("**Usage**, with the options of step 6.");
  for (const path of [macPath(), linuxPath()]) expect(words(path)).toContain("Also ask the **Usage** question of step 6.");
  for (const path of [step(7), macPath()]) expect(words(path)).toContain("Add `--share-usage on` or `--share-usage off` from the **Usage**");
  expect(words(linuxPath())).toContain("Add the usage and visit flags as Mac 5 says.");
});

test("the hub, Mac, and Linux paths pass a visit code from the prompt to setup, whatever the usage answer", () => {
  expect(words(step(6))).toContain("When the prompt has a `Visit code` line, also say that sharing links the install to that visit of the Hedge site");
  expect(words(step(7))).toContain("When the prompt has a `Visit code` line, add `--visit <code>` with that code, whatever the answer: setup links the visit only when they share.");
  expect(words(macPath())).toContain("Add `--visit <code>` as step 7 says.");
});

describe("the Linux path of the agent setup guide", () => {
  const linuxStep = (title: string) => {
    const from = linuxPath().indexOf(`\n### ${title}\n`);
    const to = linuxPath().indexOf("\n### ", from + 1);
    return linuxPath().slice(from, to < 0 ? undefined : to);
  };

  test("runs every command on the Linux machine over SSH or here, and none with Coder", () => {
    const lines = blocksIn(linuxPath()).flatMap((code) => code.split("\n")).filter((line) => /\b(hedge|t3|get\.sh)\b/.test(line));
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.filter((line) => !line.startsWith("ssh <ssh host> '"))).toEqual([]);
    expect(codeIn(linuxPath()).filter(runsCoder)).toEqual([]);
  });

  test("its new SSH entry, put before an existing config as Linux 1 says, leads the new host to the person's machine and leaves every other host as it was", () => {
    const entry = blockWith(linuxStep("Linux 1. Reach the machine"), "Host <ssh host>");
    const old = "User root\nPort 2222\nHost other\n  HostName 198.51.100.4\nHost *\n  User nobody\n  ServerAliveInterval 30\n";
    const dir = temp.make("ssh-");
    writeFileSync(join(dir, "old"), old);
    const filled = entry.replace("<ssh host>", "my-vm").replace("<address>", "203.0.113.7").replace("<user>", "ada").replace("<key path>", "/keys/My Key");
    writeFileSync(join(dir, "new"), `${filled}\n${old}`);
    const resolve = (file: string, host: string) => Bun.spawnSync(["ssh", "-G", "-F", join(dir, file), host]).stdout.toString().split("\n").filter((line) => /^(hostname|user|port|identityfile|serveraliveinterval) /.test(line));
    expect(resolve("new", "my-vm")).toEqual(["user ada", "hostname 203.0.113.7", "port 2222", "serveraliveinterval 30", "identityfile /keys/My Key"]);
    expect(resolve("new", "other")).toEqual(resolve("old", "other"));
    const rules = words(linuxStep("Linux 1. Reach the machine"));
    expect([rules.includes("`ssh -G <ssh host>` must print `hostname <ssh host>`, the name itself"), rules.includes("prints the same as `ssh -G -F ~/.ssh/config <host>`")]).toEqual([true, true]);
  });

  test("its machine check passes a ready machine, names each missing tool that hedge machine add needs, and finds the user manager without XDG_RUNTIME_DIR in the SSH session", async () => {
    const check = remotePart(blockWith(linuxStep("Linux 2. Check the machine"), "ssh -o BatchMode=yes <ssh host> '", "for tool in"));
    const machine = async (missing: string[], linger: string) => {
      const tools = Object.fromEntries(neededTools.filter((tool) => !missing.includes(tool)).map((tool) => [tool, "true"]));
      const bin = fakeTools({ ...tools, uname: "echo Linux x86_64", id: '[ "$1" = -u ] && echo 1000 || echo ada', systemctl: '[ "$XDG_RUNTIME_DIR" = /run/user/1000 ]', loginctl: `echo Linger=${linger}` });
      symlinkSync("/bin/sh", join(bin, "sh"));
      return (await runShell(check, { HOME: temp.make("home-"), PATH: bin })).stdout.trim().split("\n");
    };
    expect(await machine([], "yes")).toEqual(["Linux x86_64", "1000", "user manager: ok", "Linger=yes"]);
    expect(await machine(neededTools, "no")).toEqual(["Linux x86_64", "1000", ...neededTools.map((tool) => `missing: ${tool}`), "user manager: ok", "Linger=no"]);
  });

  test("its hedge setup command sets up each multi-select of Linux 5 on a plain Linux machine without a question or a devbox", async () => {
    const linuxSetupArgs = linuxPath().match(/; hedge setup (--chat [^']+)'/)![1]!;
    expect([linuxSetupArgs, words(linuxStep("Linux 6. Set up Hedge")).includes("Pick `<id>` and the packs as Mac 5 says.")]).toEqual(["--chat --devbox skip --preset <id> --plan <claude|codex|both>", true]);
    for (const picks of pickSets()) {
      const home = temp.make("home-");
      const result = await hedgeSetup(home, setupFor(linuxSetupArgs, picks), [], fakeMachine(home), undefined, 0, "linux");
      expect({ code: result.code, prompts: result.prompts, packs: savedAnswers(home).packs.toSorted(), devbox: result.output.includes("No devbox for now") }).toEqual({ code: 0, prompts: [], packs: picks.toSorted(), devbox: true });
    }
  });
});

describe("the Mac path of the agent setup guide", () => {
  test("routes the prompt line that asks for it to the Mac path, which comes after the cloud path's last step", () => {
    const top = words(guide().slice(0, guide().indexOf("\n## How you work")));
    const route = top.match(/`Where Hedge runs: this Mac`, follow \[[^\]]+\]\(#([^)]+)\)/)![1];
    const anchor = macHeading.trim().slice(3).toLowerCase().replace(/[^a-z0-9 -]/g, "").replace(/ /g, "-");
    expect({ route, after: guide().indexOf(macHeading) > guide().indexOf("\n## 11. ") }).toEqual({ route: anchor, after: true });
  });

  test("the start prompt of the Hedge page carries the line that routes to the Mac path, on a line of its own", async () => {
    const top = words(guide().slice(0, guide().indexOf("\n## How you work")));
    const prompt = startPrompt(await pageData({ audience: "public" }), { off: [] });
    expect([top.includes(`\`${macLine}\``), prompt.split("\n").filter((line) => line === macLine).length]).toEqual([true, 1]);
  });

  test("its install command runs get.sh here with the PATH line, which goes past every Mac check to the tools step on a new Mac, and installs nothing on a Mac that ran Fleet", async () => {
    const install = blockWith(macPath(), `export PATH="${guidePath}"; `, "get.sh --install-only");
    expect(install).toBe(`export PATH="${guidePath}"; sh ~/.cache/hedge-setup/get.sh --install-only`);
    const onMac = fakeTools({ uname: "echo Darwin", launchctl: "true", shasum: "true", ditto: "true", "xcode-select": 'case "$1" in -p) exit 2 ;; --install) echo requested ;; esac' });
    const run = async (fleet: boolean) => {
      const home = temp.make("home-");
      cpSync(join(root, "get.sh"), join(home, ".cache/hedge-setup/get.sh"));
      if (fleet) mkdirSync(join(home, ".config/fleet"), { recursive: true });
      const { code, stdout, stderr } = await runShell(install, { HOME: home, PATH: `${onMac}:/usr/bin:/bin` });
      return { code, output: `${stdout}${stderr}`, installed: existsSync(join(home, ".local/share/hedge")) };
    };
    expect(await run(false)).toMatchObject({ code: 1, output: expect.stringContaining("Hedge needs Apple's Command Line Tools"), installed: false });
    expect(await run(true)).toEqual({ code: 1, output: "Hedge: Hedge does not move an earlier Fleet on a Mac yet, so get.sh installed nothing here. To set up Hedge on a Linux machine instead, follow https://posthog.github.io/hedge/#start\n", installed: false });
    expect(codeIn(macPath()).filter((line) => /\bssh |\bcoder |\bt3 (up|connect|pair)\b/.test(line))).toEqual([]);
  });

  test("its hedge setup command sets up each preset on a Mac without a question, a devbox or a hub", async () => {
    for (const preset of presets()) {
      const home = temp.make("home-");
      const args = macSetupArgs().replace("<id>", preset.id).replace("<claude|codex|both>", "claude").split(" ");
      const result = await hedgeSetup(home, [...args, ...(preset.packs.includes("slack") ? ["--set", "slack.userId=U012ABCDEF"] : [])], [], fakeMachine(home), undefined, 0, "darwin");
      const pairing = "Pair this machine with the shared Hedge Slack app";
      const needs = [...result.output.matchAll(/^ {2}Needs you: (.+)$/gm)].map((match) => (match[1]!.startsWith(pairing) ? pairing : match[1]!));
      expect({ code: result.code, prompts: result.prompts, packs: savedAnswers(home).packs, devbox: result.output.includes("No devbox for now"), needs }).toEqual({ code: preset.packs.includes("slack") ? 2 : 0, prompts: [], packs: preset.packs, devbox: true, needs: preset.packs.includes("slack") ? [pairing] : [] });
    }
  });

  test("a Mac where Hedge is set up already reruns its setup command without what Mac 1 leaves out, and keeps its profile's packs and AI plan", async () => {
    const home = temp.make("home-");
    const firstRun = macSetupArgs().replace("<id>", "starter").replace("<claude|codex|both>", "codex").split(" ");
    expect((await hedgeSetup(home, firstRun, [], fakeMachine(home), undefined, 0, "darwin")).code).toBe(0);
    const leftOut = [...(words(macStep("Mac 1. Check this Mac")).match(/in Mac 5 leave out ([^.:]+)/)?.[1] ?? "").matchAll(/`(--[a-z-]+)`/g)].map((match) => match[1]!);
    const asked = macSetupArgs().replace("<id>", "everyday").replace("<claude|codex|both>", "claude").split(" ");
    const rerun = await hedgeSetup(home, asked.filter((arg, index) => !leftOut.includes(arg) && !leftOut.includes(asked[index - 1]!)), [], fakeMachine(home), undefined, 0, "darwin");
    expect({ code: rerun.code, prompts: rerun.prompts, packs: savedAnswers(home).packs, plan: savedAnswers(home).plan }).toEqual({ code: 0, prompts: [], packs: ["pull-requests"], plan: "codex" });
  });

  test("follows Mac 1's profile lookup into Mac 4 on a new Mac: a found profile gets setup without what Mac 1 leaves out and keeps its packs and AI plan, and none found gets the picks", async () => {
    const check = words(macStep("Mac 1. Check this Mac"));
    const leftOut = [...(check.match(/in Mac 5 leave out ([^.:]+)/)?.[1] ?? "").matchAll(/`(--[a-z-]+)`/g)].map((match) => match[1]!);
    const picked = macSetupArgs().replace("<id>", "everyday").replace("<claude|codex|both>", "claude").split(" ");
    const newMac = async (withProfile: boolean) => {
      const home = temp.make("home-");
      if (withProfile) {
        const firstRun = macSetupArgs().replace("<id>", "starter").replace("<claude|codex|both>", "codex").split(" ");
        expect((await hedgeSetup(home, firstRun, [], fakeMachine(home), undefined, 0, "darwin")).code).toBe(0);
        rmSync(join(home, ".config/hedge"), { recursive: true });
        rmSync(profilePath(home), { recursive: true });
      }
      const remotes = join(home, "github-remotes");
      const repos = existsSync(remotes) ? readdirSync(remotes, { withFileTypes: true }).filter((entry) => entry.isDirectory()).flatMap(({ name: owner }) => readdirSync(join(remotes, owner)).filter((name) => name.endsWith(".git")).map((name) => `${owner}/${name.slice(0, -4)}`)) : [];
      const found = lookupGh("Nora", [], repos, Object.fromEntries(repos.map((repo) => [repo, repoTopics(home, repo)])))();
      const run = await hedgeSetup(home, found.length ? picked.filter((arg, index) => !leftOut.includes(arg) && !leftOut.includes(picked[index - 1]!)) : picked, [], fakeMachine(home), undefined, 0, "darwin");
      return { found: [...new Set(found)], code: run.code, prompts: run.prompts, pushed: await pushedAnswers(home), saved: { packs: savedAnswers(home).packs, plan: savedAnswers(home).plan } };
    };
    const everyday = presets().find((preset) => preset.id === "everyday")!.packs;
    expect({ foundLeavesOut: check.includes("Each line it prints is a profile of theirs. Then leave out the same questions and flags as on a Mac where Hedge is set up"), found: await newMac(true), none: await newMac(false) }).toMatchObject({
      foundLeavesOut: true,
      found: { found: ["nora/nora-hedge"], code: 0, prompts: [], pushed: { packs: ["pull-requests"], plan: "codex" }, saved: { packs: ["pull-requests"], plan: "codex" } },
      none: { found: [], code: 0, prompts: [], pushed: { packs: everyday, plan: "claude" }, saved: { packs: everyday, plan: "claude" } },
    });
  });

  test("asks whether the person has a profile on its own before the one call of Mac 2, also when GitHub shows none of theirs", () => {
    const [, when = "", how = ""] = words(macStep("Mac 1. Check this Mac")).match(/When ([^.]+), ask one \*\*Profile\*\* question ([^:]+):/) ?? [];
    expect({ inMac2: macStep("Mac 2. Ask what they want to learn").includes("**Profile**"), beforeMac2: how.includes("before Mac 2"), whenNoneFound: when.includes("finds none"), whenSignedOut: when.includes("`gh auth status` does not pass") }).toEqual({ inMac2: false, beforeMac2: true, whenNoneFound: true, whenSignedOut: true });
  });

  test("its profile lookup finds a profile of the person in their own repos and in each org they belong to, and no one else's", async () => {
    const orgs = ["team-org", "other-org"];
    const found = (shell: string, repos: string[], topics: Record<string, string[]> = {}) => lookupGh("Ada", orgs, repos, topics)(shell);
    const own = ["ada/ada-hedge", "Ada/hedge-profile", "ada/fleet-profile", "Team-Org/ada-hedge", "team-org/hedge-profile-ada", "other-org/fleet-profile-ada"];
    for (const shell of ["sh", ...(Bun.which("zsh") ? ["zsh"] : [])]) {
      const results = own.map((repo) => found(shell, [repo, "team-org/hedge-profile", "someone/ada-hedge"]).length === 1);
      expect({ own: results, topic: found(shell, ["ada/my-setup"], { "ada/my-setup": ["hedge-for-ada"] }), none: found(shell, ["team-org/hedge-profile", "team-org/bob-hedge", "someone/ada-hedge", "someone/my-setup"], { "someone/my-setup": ["hedge-for-ada"] }) }).toEqual({ own: own.map(() => true), topic: ["ada/my-setup"], none: [] });
    }
  });

  test("its check for an earlier Fleet finds each Fleet folder, command and launchd job that get.sh would stop or import, and nothing on a new Mac", async () => {
    const check = words(macStep("Mac 1. Check this Mac")).match(/Look for an earlier Fleet with `([^`]+)`/)![1]!;
    const found = async (fleet: { path?: string; loaded?: string }) => {
      const home = temp.make("home-");
      mkdirSync(join(home, "Library/LaunchAgents"), { recursive: true });
      writeFileSync(join(home, "Library/LaunchAgents/com.example.other.plist"), "");
      if (fleet.path) mkdirSync(join(home, fleet.path), { recursive: true });
      const launchctl = fakeTools({ launchctl: `printf "PID\\tStatus\\tLabel\\n-\\t0\\tcom.example.agent\\n${fleet.loaded ? `-\\t0\\t${fleet.loaded}\\n` : ""}"` });
      return (await runShell(check, { HOME: home, PATH: `${launchctl}:/usr/bin:/bin` })).stdout.trim() !== "";
    };
    const cases = { newMac: {}, command: { path: ".local/bin/fleet" }, jobFile: { path: "Library/LaunchAgents/dev.fleet.update.plist" }, loadedJob: { loaded: "com.fleet.watch" }, ...Object.fromEntries(legacyPaths.map(([path]) => [path, { path }])) };
    const results = Object.fromEntries(await Promise.all(Object.entries(cases).map(async ([name, fleet]) => [name, await found(fleet)])));
    expect(results).toEqual({ newMac: false, command: true, jobFile: true, loadedJob: true, ...Object.fromEntries(legacyPaths.map(([path]) => [path, true])) });
    if (Bun.which("zsh")) {
      const launchctl = fakeTools({ launchctl: `printf "PID\\tStatus\\tLabel\\n"` });
      const zsh = Bun.spawnSync(["zsh", "-c", check], { env: { HOME: temp.make("home-"), PATH: `${launchctl}:/usr/bin:/bin` } });
      expect({ code: zsh.exitCode, err: zsh.stderr.toString() }).toEqual({ code: 1, err: "" });
    }
  });

  test("lets get.sh install gh on a Mac that lacks it, as get.sh does, and sends no one to install it by hand", () => {
    const install = words(macStep("Mac 3. Install Hedge on this Mac"));
    expect({ getShInstallsGh: /\bhas gh \|\| mac_gh\b/.test(readFileSync(join(root, "get.sh"), "utf8")), named: /what it adds when missing: [^.]*`gh`/.test(install), byHand: [...install.matchAll(/https?:\/\/[^\s`)]+/g)].some(([url]) => new URL(url).hostname === "cli.github.com") }).toEqual({ getShInstallsGh: true, named: true, byHand: false });
  });

  test("asks what the person wants to learn about, and gives each pick an explainer: a titled one while the install runs, and one from hedge explain after it", async () => {
    const question = words(macStep("Mac 2. Ask what they want to learn"));
    const options = question.match(/"What parts of Hedge do you want to learn about\?" with the options (.+?)\. /)![1]!.split(/, and |, /);
    const waits = macStep("Mac: while something runs");
    const titled = [...waits.matchAll(/^#### ([^:\n]+): /gm)].map((match) => match[1]!);
    const formed = [...words(waits).matchAll(/- \*\*([^*]+)\*\*: `(hedge explain [^`]+)`/g)].map((match) => ({ title: match[1]!, command: match[2]! }));
    expect({ options, titled, formed: formed.map(({ title }) => title) }).toEqual({ options: ["T3 Code", "Hedge", "Your profile", "Packs"], titled: ["Hedge", "T3 Code"], formed: ["Packs", "Your profile", "A pack"] });
    expect(formed[0]!.command.split(" ").slice(3)).toEqual(macPacks);
    for (const { command } of formed) {
      const args = command.replace("<owner>/<repo>", "ada/ada-hedge").replace("<pack>", "memory").split(" ").slice(1);
      for (const card of [[], ["--card"]]) {
        const lines: string[] = [];
        const code = await main([...args, ...card], { home: temp.make("home-"), engineRoot: root, platform: "darwin", env: {}, print: (line) => lines.push(line) });
        expect([command, card, code, lines.join("\n").startsWith("<!doctype html>")]).toEqual([command, card, 0, card.length > 0]);
      }
    }
    for (const number of [3, 5]) expect(words(macStep(macPath().match(new RegExp(`### (Mac ${number}\\. [^\\n]+)`))![1]!))).toContain('"Mac: while something runs"');
  });

  test("writes each explainer card to a new file that html_preview takes, here and from a Linux machine over SSH, and prints its full path", async () => {
    const show = macStep("Mac: while something runs");
    const here = blockWith(show, `export PATH="${guidePath}"; `, "hedge explain");
    const explainBlocks = blocksIn(linuxPath()).filter((block) => block.includes("hedge explain"));
    expect(explainBlocks).toHaveLength(1);
    const overSsh = explainBlocks[0]!.trim();
    const hedgeIn = (home: string) => {
      mkdirSync(join(home, ".local/bin"), { recursive: true });
      writeFileSync(join(home, ".local/bin/hedge"), `#!/bin/sh\nexec "${process.execPath}" "${join(root, "src/cli.ts")}" "$@"\n`);
      chmodSync(join(home, ".local/bin/hedge"), 0o755);
    };
    const remote = temp.make("remote-");
    hedgeIn(remote);
    const bin = fakeTools({ ssh: `shift; HOME="${remote}" exec sh -c "$*"` });
    for (const [block, hedgeHere] of [[here, true], [overSsh, false]] as const) {
      const home = temp.make("home-");
      if (hedgeHere) hedgeIn(home);
      const run = async (path = `${bin}:/usr/bin:/bin`) => {
        const { code, stdout } = await runShell(block.replace("<ssh host>", "box"), { HOME: home, TMPDIR: ".", PATH: path });
        const file = stdout.trim();
        return { code, file, card: file.startsWith(`${home}/`) && existsSync(file) ? readFileSync(file, "utf8").slice(0, 15) : "" };
      };
      const [first, second] = [await run(), await run()];
      expect({ first: { ...first, file: "" }, second: { ...second, file: "" }, apart: first.file !== second.file }).toEqual({ first: { code: 0, file: "", card: "<!doctype html>" }, second: { code: 0, file: "", card: "<!doctype html>" }, apart: true });
      const cards = () => readdirSync(home, { recursive: true }).filter((name) => String(name).endsWith(".html")).length;
      const before = cards();
      const failing = await run(`${fakeTools({ mktemp: "exit 1" })}:${bin}:/usr/bin:/bin`);
      expect({ failed: failing.code !== 0, file: failing.file, written: cards() - before }).toEqual({ failed: true, file: "", written: 0 });
    }
    expect(words(linuxPath())).toContain("On this Linux machine, run its command as it is written there.");
    expect(words(show)).toContain("Then call T3's `html_preview` tool with that path. Then call `html_render` with the same path, the headline of the card as `title`, and the `contentHeight` that `html_preview` returned as `height`.");
    expect(words(show)).toContain("When you have no such tools, or a call fails, run the same `hedge explain` command without `--card`");
    expect(words(show)).toContain("When `hedge explain` fails in both forms, tell the person in one line which explainer failed, with the last line of its error, show no more explainers, and go on with setup.");
  });

  test("ends the setup note of every pack setup can turn on with the short explainer that the Mac path's waits name", async () => {
    const heading = "\n## What this pack does for you\n";
    const explainers = packRows().map(({ name }) => {
      const path = join(root, "packs", name, "SETUP.md");
      const note = existsSync(path) ? readFileSync(path, "utf8").replace(/\r\n/g, "\n") : "";
      const text = note.includes(heading) ? note.slice(note.indexOf(heading) + heading.length) : "";
      return { name, sections: note.split(heading).length - 1, last: !text.includes("\n#"), code: text.includes("```"), words: text.split(/\s+/).filter(Boolean).length, design: /\b(modes?|autonomy|standing orders?|brake|arbiter|council|bloat judge)\b/i.test(text) };
    });
    const turnedOn = (await loadPacks(root)).map(({ manifest }) => manifest.name).filter((name) => name !== "base");
    expect(explainers.map(({ name }) => name).toSorted()).toEqual(turnedOn.toSorted());
    expect(explainers.filter((item) => item.sections !== 1 || !item.last || item.code || item.words < 20 || item.words > 90 || item.design)).toEqual([]);
  });

  test("an explainer promises only what its pack does: a private preview link, a refusal for a risky command only, and the nightly loop only with what its workflow needs", () => {
    const heading = "\n## What this pack does for you\n";
    const explainer = (name: string) => words(readFileSync(join(root, "packs", name, "SETUP.md"), "utf8").replace(/\r\n/g, "\n").split(heading)[1]!);
    const sentences = (text: string, word: RegExp) => text.split(/(?<=\.) /).filter((line) => word.test(line));
    const each = (lines: string[], claim: RegExp) => lines.length > 0 && lines.every((line) => claim.test(line));
    const loop = JSON.parse(readFileSync(join(root, "packs/pull-requests/pack.json"), "utf8")).workflows.find((workflow: { id: string }) => workflow.id === "quality-loop");
    const presets = JSON.parse(readFileSync(join(root, "presets.json"), "utf8")) as Array<{ name: string; workflows?: Record<string, boolean> }>;
    const loopText = sentences(explainer("pull-requests"), /loop|Mac|Everything/).join(" ");
    expect({
      preview: each(sentences(explainer("communication"), /preview/), /private/),
      injection: each(sentences(explainer("guards"), /injection/), /risky command/),
      loopNeeds: loop.needs.length > 0 && loop.needs.every((need: string) => loopText.includes(`needs an ${need}`)),
      notOnMacAlone: /a Mac alone does not run it/.test(loopText),
      loopPresets: presets.filter((preset) => preset.workflows?.["quality-loop"]).every((preset) => loopText.includes(preset.name)),
    }).toEqual({ preview: true, injection: true, loopNeeds: true, notOnMacAlone: true, loopPresets: true });
  });
});
