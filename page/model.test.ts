import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../src/cli.ts";
import { loadPacks } from "../src/pack/manifest.ts";
import { parseSetupFlags } from "../src/setup/flags.ts";
import { picksFrom } from "../src/setup/questions.ts";
import { loadCatalog } from "../src/setup/setup.ts";
import { engineRoot, fakeMachine, hedgeSetup, githubRepo, pushedAnswers, scripted } from "../src/setup/testing.ts";
import { isolateGit, tempDirs } from "../src/testing/git.ts";
import { pageData } from "../scripts/build-page.ts";
import { firstStart, installPrompt, macLine, promptData, setupSplit, startPrompt, toggleSelected, toggleStart, type PageData, type Start } from "./model.ts";

isolateGit();
const temp = tempDirs();
afterEach(() => temp.cleanup());
let data: PageData;
beforeAll(async () => {
  data = await pageData({ audience: "public" });
});

const root = join(import.meta.dir, "..");
const flip = (start: Start, ...names: string[]) => names.reduce((picked, name) => toggleStart(data, picked, name), start);
const select = (...names: string[]) => names.reduce((selected, name) => toggleSelected(data, selected, name), [] as string[]);
const everyPack = () => select(...data.packs.map((pack) => pack.name));
const line = (text: string, label: string) => text.match(new RegExp(`^- ${label}: (.*)$`, "m"))?.[1];
const step = (text: string, start: string) => text.split("\n").find((item) => /^\d+\. /.test(item) && item.includes(start));
const filledIn = (code: string): string => (/<[^<>\n]+>/.test(code) ? filledIn(code.replace(/<[^<>\n]+>/g, "value")) : code);
const parses = (code: string) => Bun.spawnSync(["sh", "-n"], { stdin: new TextEncoder().encode(filledIn(code)) }).exitCode === 0;
const remoteHereDocuments = (code: string) => [...code.matchAll(/\bssh(?:\s+-\S+)*\s+[^\s'"]+\s+sh -s <<'([A-Za-z_][A-Za-z0-9_]*)'\n([\s\S]*?)^\1$/gm)].map((match) => match[2]!);
const remoteCommands = (code: string) => [
  ...[...code.matchAll(/\bssh(?:\s+-\S+)*\s+[^\s'"]+\s+'([^']*)'/g)].map((match) => match[1]!),
  ...remoteHereDocuments(code),
];
const unparsedSnippets = (codes: string[]) => codes.filter((code) => !parses(code) || !remoteCommands(code).every(parses));
const sshSnippets = (note: string) =>
  [
    ...[...note.matchAll(/^( *)```sh\n([\s\S]*?)^ *```$/gm)].map((match) => match[2]!.replace(new RegExp(`^${match[1]!}`, "gm"), "")),
    ...[...note.replace(/^ *```[\s\S]*?^ *```$/gm, "").matchAll(/`([^`\n]+)`/g)].map((match) => match[1]!),
  ].filter((code) => /\bssh /.test(code));
const withHub = (code: string, hub: string) => code.replace(/(\bssh (?:-t )?)[^\s`'"]*<hub>[^\s`'"]*/g, `$1${hub}`);

async function hubWithHedge() {
  const home = temp.make("home-");
  expect((await hedgeSetup(home, ["--non-interactive", "--preset", "starter", "--plan", "claude"], [], fakeMachine(home))).code).toBe(0);
  const io = scripted([]);
  const hedge = (args: string[]) => main(args, { home, engineRoot, platform: "linux", print: io.terminal.print, terminal: io.terminal, apply: async () => 0, setup: { machine: fakeMachine(home).machine } });
  return { home, hedge, output: io.output };
}

async function hedgeCommands() {
  let usage = "";
  await main(["help"], { home: "/nonexistent", engineRoot: root, platform: "linux", print: (text) => (usage += `${text}\n`) });
  const commandFiles = (dir: string) => (existsSync(join(dir, "commands")) ? readdirSync(join(dir, "commands")).filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts")).map((name) => name.slice(0, -3)) : []);
  const shipped = (await loadPacks(root)).flatMap(({ dir, code }) => [...Object.keys(code?.commands ?? {}), ...commandFiles(dir)]);
  return new Set([...[...usage.matchAll(/^ {2}hedge ([a-z][a-z-]*)/gm)].map((match) => match[1]!), ...shipped]);
}

describe("the Getting started prompt", () => {
  const readmePrompt = () => readFileSync(join(root, "README.md"), "utf8").match(/```text\n\s*(Set up Hedge[^\n]+)\n/)![1]!;

  test("is the README's prompt, the line that sends the guide down the Mac path, the five packs the first setup turns on by default, and the Hub pack for once a hub runs", () => {
    expect(startPrompt(data, firstStart)).toBe(`${readmePrompt()}\n${macLine}\n\nMy picks from the Hedge page:\n- Packs on the first setup: pull-requests, orchestration, communication, guards, memory\n- Packs once the hub runs: hub`);
  });

  test("a pack that is switched off leaves the first setup, and comes back when it is switched on", () => {
    expect(line(startPrompt(data, flip(firstStart, "communication")), "Packs on the first setup")).toBe("pull-requests, orchestration, guards, memory");
    expect(startPrompt(data, flip(firstStart, "communication", "communication"))).toBe(startPrompt(data, firstStart));
    expect(line(startPrompt(data, flip(firstStart, "communication")), "Packs once the hub runs")).toBe("hub");
  });

  test("switches only the packs of the first setup", () => {
    expect(startPrompt(data, flip(firstStart, "hub", "slack", "base"))).toBe(startPrompt(data, firstStart));
  });

  test("its first setup packs, as the guide's one by one command, are the packs setup turns on", async () => {
    const catalog = await loadCatalog(root, [], temp.make("home-"));
    const starter = ["pull-requests", "guards"];
    for (const start of [firstStart, flip(firstStart, "orchestration"), flip(firstStart, "pull-requests"), flip(firstStart, "guards"), flip(firstStart, "pull-requests", "communication")]) {
      const packs = setupSplit(data, start).first;
      const flags = ["--preset", "starter", ...starter.filter((name) => !packs.includes(name)).flatMap((name) => ["--remove", name]), ...packs.filter((name) => !starter.includes(name)).flatMap((name) => ["--add", name])];
      expect(picksFrom(parseSetupFlags(flags), catalog).packs.toSorted()).toEqual(packs.toSorted());
    }
  });

  test("the data a page carries builds the same prompts as the full pack data", () => {
    const carried = JSON.parse(JSON.stringify(promptData(data)));
    expect(startPrompt(carried, flip(firstStart, "communication"))).toBe(startPrompt(data, flip(firstStart, "communication")));
    expect(installPrompt(carried, everyPack())).toBe(installPrompt(data, everyPack()));
  });
});

describe("the install prompt", () => {
  test("is empty until a pack is selected", () => {
    expect(installPrompt(data, [])).toBe("");
  });

  test("names the selected packs, finds where Hedge runs first, runs every command there, and names each setup note and one hedge packs command that adds them", () => {
    const guide = "https://raw.githubusercontent.com/PostHog/hedge/main/SETUP.md";
    expect(installPrompt(data, select("guards", "memory", "communication"))).toBe(
      [
        "Add these Hedge packs to my setup with me: Communication, Guards, and Memory.",
        "",
        `Hedge runs on this machine, or on my hub. Begin each command with the \`PATH\` line of ${guide}, also over SSH. Ask me each choice with your question tool, and run every command yourself.`,
        "",
        `1. Find where my Hedge runs. Run \`hedge hub status\` here. When it names a hub, the name after "The hub:" is the SSH name of the hub. Run each command of this prompt on the hub over SSH, or here when this machine is the hub. In each SSH command of a note, put that whole name in place of the host that holds \`<hub>\`. When it prints "The hub: not named." or "no profile on this machine", or \`hedge\` is not found, ask me where my Hedge runs: on this machine, on another machine that I reach over SSH, such as my hub or a Linux VM, or nowhere yet. When it runs here and this machine printed "The hub: not named.", run each command of this prompt here, without SSH. For another machine, ask me for its SSH name, and run \`hedge hub status\` there over SSH. When that names a hub, use the hub as above. When it prints "The hub: not named.", run each command of this prompt on that machine over SSH. When it prints anything else, or the SSH call fails, show me what it printed, and stop. When my Hedge runs nowhere yet, or here without a profile, offer to set it up first with ${guide}.`,
        "2. Run `hedge update` there, so it has the newest engine, packs, and profile. Then run `hedge hub status` there again. When it now names a hub that step 1 did not use, go on with that hub as step 1 says. Then run `hedge packs` there, and leave out each pack that is already on.",
        '3. Read the setup note of each pack. Ask me what it asks, and collect the flags that it names. Where a note names "the setup command" or "the command in item 2 of step 9", use the `hedge packs` command of this prompt. Do not run a step that a note puts after that command yet.',
        "   - Communication: ~/.local/share/hedge/engine/packs/communication/SETUP.md",
        "   - Guards: ~/.local/share/hedge/engine/packs/guards/SETUP.md",
        "   - Memory: ~/.local/share/hedge/engine/packs/memory/SETUP.md",
        "4. Turn the packs on with one command there, and add the flags that the notes name:",
        "   hedge packs --add communication --add guards --add memory",
        "5. Do the steps that each note puts after the command.",
        "6. Run `hedge doctor` there, and explain each line. Do each `To do:` line with me, and say what a sign-in is for before it opens.",
        "7. With a hub, my other machines take the change at their next `hedge update`. To give it to one now, run `hedge update` there.",
      ].join("\n"),
    );
  });

  test("for one pack without a setup note, such as a team pack, names that pack alone and no note", () => {
    const noteless = { ...data, packs: data.packs.map((pack) => (pack.name === "communication" ? { ...pack, setupNote: undefined } : pack)) };
    const text = installPrompt(noteless, select("communication"));
    expect(text.split("\n")[0]).toBe("Add this Hedge pack to my setup with me: Communication.");
    expect(text).not.toMatch(/\bnotes?\b/);
    expect(text).toContain("4. Run `hedge doctor` there");
    expect(text).toContain("3. Turn the packs on with one command there:\n   hedge packs --add communication\n");
  });

  test("selecting a pack selects the packs it requires, and taking one back takes back the packs that require it", () => {
    expect(select("orchestration")).toEqual(["pull-requests", "orchestration"]);
    expect(select("orchestration", "memory", "pull-requests")).toEqual(["memory"]);
    expect(select("base")).toEqual([]);
  });

  test("for any selection, finds where Hedge runs in the words hedge hub status prints, asks me where it runs before it runs anything without a hub, checks the hub again after the update, and names no cloud-only setup", async () => {
    for (const selected of [select("communication"), select("mcp-gateway"), select("memory", "slack"), everyPack()]) {
      const text = installPrompt(data, selected);
      const where = step(text, "Find where my Hedge runs")!;
      expect(where).toStartWith("1. Find where my Hedge runs. Run `hedge hub status` here.");
      expect(where).toContain('When it prints "The hub: not named." or "no profile on this machine", or `hedge` is not found, ask me where my Hedge runs: on this machine, on another machine that I reach over SSH, such as my hub or a Linux VM, or nowhere yet.');
      expect(where).toContain('When it runs here and this machine printed "The hub: not named.", run each command of this prompt here, without SSH.');
      expect(where).toContain('When it prints "The hub: not named.", run each command of this prompt on that machine over SSH. When it prints anything else, or the SSH call fails, show me what it printed, and stop.');
      expect(where.indexOf("ask me where my Hedge runs")).toBeLessThan(where.indexOf("run each command of this prompt here, without SSH"));
      expect(step(text, "Run `hedge update` there")).toContain("Then run `hedge hub status` there again. When it now names a hub that step 1 did not use, go on with that hub as step 1 says. Then run `hedge packs` there");
      expect(text).not.toMatch(/in the cloud|not on my Mac|Install nothing from Hedge here|cloud boxes/);
    }
    const mac = temp.make("home-");
    let printed = "";
    expect(await main(["hub", "status"], { home: mac, engineRoot, platform: "darwin", print: (text) => (printed += `${text}\n`) })).toBe(1);
    expect(printed).toContain("no profile on this machine");
    const box = await hubWithHedge();
    expect(await box.hedge(["hub", "status"])).toBe(0);
    expect(box.output()).toContain("\nThe hub: not named.");
    expect(await box.hedge(["hub", "here", "coder.hedge-hub"])).toBe(0);
    expect(await box.hedge(["hub", "status"])).toBe(0);
    expect(box.output()).toContain("\nThe hub: coder.hedge-hub");
  });

  test("for the packs that need a hub, offers to make a Linux machine that runs Hedge the hub or to set one up, and leaves those packs out when I turn both down", async () => {
    const guide = "https://raw.githubusercontent.com/PostHog/hedge/main/SETUP.md";
    const offer = "offer to make it the hub: run `hedge hub here <SSH name>` on it, with the SSH name that my other machines use for it.";
    const offered = data.packs.filter((pack) => /an always-on Linux hub\./.test(step(installPrompt(data, select(pack.name)), "Find where my Hedge runs") ?? "")).map((pack) => pack.name);
    expect(offered).toEqual(["slack", "incident-io", "mcp-gateway", "security", "hub"]);
    expect(step(installPrompt(data, select("communication", "memory")), "Find where my Hedge runs")).not.toContain("hedge hub here");
    expect(step(installPrompt(data, select("memory", "slack")), "Find where my Hedge runs")).toContain(`Slack needs an always-on Linux hub. When no hub is named, tell me. When my Hedge runs on a Linux machine that stays on, ${offer} Otherwise offer to set up a hub first with ${guide}. Before a command that adds Slack, run \`hedge hub status\` there, and go on with it only when it names the hub. When \`hedge hub here\` fails, stop and show me what it printed, also when \`hedge hub status\` names the hub after its local commit. When I turn both down, or no hub is named, leave Slack out of every command of this prompt, and stop when no pack is left.`);
    expect(step(installPrompt(data, select("security")), "Find where my Hedge runs")).toContain("MCP gateway and Security need an always-on Linux hub.");
    expect(step(installPrompt(data, select("security")), "Find where my Hedge runs")).toContain("leave MCP gateway and Security out of every command of this prompt");
    const box = await hubWithHedge();
    expect(await box.hedge(["hub", "here", "my-linux-vm"])).toBe(0);
    expect(await box.hedge(["hub", "status"])).toBe(0);
    expect(box.output()).toContain("\nThe hub: my-linux-vm.");
  });

  test("with the name that hedge hub status prints put in where it says, each setup note's SSH snippet and the command it runs on the hub parse with sh -n, and each SSH command outside a comment line names the hub as its host", async () => {
    const box = await hubWithHedge();
    expect(await box.hedge(["hub", "here", "coder.hedge-hub"])).toBe(0);
    expect(await box.hedge(["hub", "status"])).toBe(0);
    const hub = box.output().match(/The hub: (\S+)\.$/m)![1]!;
    const text = installPrompt(data, everyPack());
    expect(step(text, "Find where my Hedge runs")).toContain('the name after "The hub:" is the SSH name of the hub. Run each command of this prompt on the hub over SSH, or here when this machine is the hub. In each SSH command of a note, put that whole name in place of the host that holds `<hub>`.');
    const notes = [...[...text.matchAll(/^ {3}- [^:]+: ~\/\.local\/share\/hedge\/engine\/(\S+)$/gm)].map((match) => match[1]!), "packs/hub/SETUP.md"].map((path) => readFileSync(join(root, path), "utf8"));
    const filled = notes.flatMap(sshSnippets).map((code) => withHub(code, hub));
    expect(filled.filter((code) => code.includes("<hub>"))).toEqual([]);
    expect(unparsedSnippets(filled)).toEqual([]);
    expect(filled.flatMap(remoteCommands).length).toBeGreaterThan(filled.length / 2);
    const dangling = `ssh ${hub} 'hedge doctor &&'`;
    expect(unparsedSnippets([dangling])).toHaveLength(1);
    const recovery = sshSnippets(readFileSync(join(root, "packs/hub/SETUP.md"), "utf8"))
      .map((code) => withHub(code, hub))
      .find((code) => code.includes("sh -s <<"))!;
    expect(filled).toContain(recovery);
    const brokenRecovery = recovery.replace(/(sh -s <<[^\n]*\n)/, "$1fi\n");
    expect([unparsedSnippets([recovery]), unparsedSnippets([brokenRecovery])]).toEqual([[], [brokenRecovery]]);
    expect(filled.filter((code) => (code.match(/<</g) ?? []).length !== remoteHereDocuments(code).length)).toEqual([]);
    const run = filled.map((code) => code.split("\n").filter((line) => !/^\s*#/.test(line)).join("\n"));
    const hosts = run.flatMap((code) => [...code.matchAll(/\bssh((?:\s+-\S+)*)\s+([^\s'"]+)/g)].map((match) => match[2]!));
    expect(hosts.length).toBe(run.join("\n").match(/\bssh\s/g)!.length);
    expect(new Set(hosts)).toEqual(new Set([hub]));
  });

  test("names only hedge commands that exist", async () => {
    const known = await hedgeCommands();
    const used = [...installPrompt(data, everyPack()).matchAll(/\bhedge ([a-z][a-z-]*)\b/g)].map((match) => match[1]!);
    expect(new Set(used)).toEqual(new Set(["update", "packs", "hub", "doctor"]));
    expect(used.filter((command) => !known.has(command))).toEqual([]);
  });

  test("names the setup note of every pack that has one, at the path where a machine that runs Hedge keeps it", () => {
    const named = [...installPrompt(data, everyPack()).matchAll(/^ {3}- [^:]+: ~\/\.local\/share\/hedge\/engine\/(\S+)$/gm)].map((match) => match[1]!);
    const held = readdirSync(join(root, "packs")).filter((pack) => existsSync(join(root, "packs", pack, "SETUP.md")) && data.packs.some((item) => item.name === pack && !item.always));
    expect(named.toSorted()).toEqual(held.map((pack) => `packs/${pack}/SETUP.md`).toSorted());
  });

  test("Memory's note leaves the memory repo to the command, and the command of the prompt shares the profile repo on a Hedge that already runs", async () => {
    const note = readFileSync(join(root, "packs/memory/SETUP.md"), "utf8").replace(/\s+/g, " ");
    expect(note).toContain("add nothing to the command. `hedge setup` and `hedge packs --add memory` set `context.repo` to their profile repo unless `<their GitHub login>/hedge-memory` or `fleet-memory` exists already.");
    const hub = await hubWithHedge();
    const command = installPrompt(data, select("memory")).match(/^ {3}hedge (packs .*)$/m)![1]!;
    expect(await hub.hedge(command.split(" "))).toBe(0);
    expect(existsSync(githubRepo(hub.home, "nora/hedge-memory"))).toBe(false);
    expect(await pushedAnswers(hub.home)).toMatchObject({ packs: expect.arrayContaining(["memory"]), settings: { "context.repo": "nora/nora-hedge" } });
  });

  test("its command turns the selected packs on in the profile of a machine that runs Hedge", async () => {
    const hub = await hubWithHedge();
    const selected = select("communication", "guards");
    const command = installPrompt(data, selected).match(/^ {3}hedge (packs .*)$/m)![1]!;
    expect(await hub.hedge(command.split(" "))).toBe(0);
    expect((await pushedAnswers(hub.home)).packs).toEqual(expect.arrayContaining(selected));
  });
});
