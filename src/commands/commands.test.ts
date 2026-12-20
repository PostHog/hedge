import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../cli.ts";
import type { AvailableSource, ProfileFile } from "../pack/types.ts";
import { defaultSources } from "../setup/defaults.ts";
import { cachedCheckout, isolateGit, sealCheckout, spawnGit, template, tempDirs } from "../testing/git.ts";
import { engineSource, resolveEngine, skillSources } from "../testing/packs.ts";
import { fakeMachine, githubRepo, scripted } from "../setup/testing.ts";
import { settingsCommand } from "./settings.ts";

isolateGit();
const temp = tempDirs();
afterEach(() => temp.cleanup());

const engineRoot = join(import.meta.dir, "../..");
const teamRepo = "PostHog/fleet-posthog";

const profiles = new Map<string, (target: string) => Promise<string>>();

function profileTemplate(settings: Record<string, unknown>) {
  const key = JSON.stringify(settings);
  const built = profiles.get(key) ?? template(async (home) => {
    const remote = join(home, "remote.git");
    await spawnGit(home, "init", "-q", "--bare", "-b", "main", remote);
    const dir = join(home, "profile");
    await spawnGit(home, "clone", "-q", remote, dir);
    const profile = { schema: 1, engine: { repo: "PostHog/hedge", ref: "main", channel: "track" }, sources: defaultSources, packs: ["pull-requests"], plan: "both", settings, workflows: {} };
    writeFileSync(join(dir, "hedge.json"), JSON.stringify(profile, null, 2) + "\n");
    await spawnGit(dir, "add", "hedge.json");
    await spawnGit(dir, "commit", "-q", "-m", "Start");
    await spawnGit(dir, "push", "-q", "-u", "origin", "main");
  });
  profiles.set(key, built);
  return built;
}

async function machineWithProfile(settings: Record<string, unknown> = {}, role = "linux") {
  const home = await profileTemplate(settings)(temp.make("home-"));
  const remote = join(home, "remote.git");
  const dir = join(home, "profile");
  mkdirSync(join(home, ".config/hedge"), { recursive: true });
  writeFileSync(join(home, ".config/hedge/machine.json"), JSON.stringify({ schema: 1, role, profileDir: dir }));
  const elsewhere = async (change: (file: ProfileFile) => ProfileFile) => {
    const other = temp.make("other-");
    await spawnGit(other, "clone", "-q", remote, ".");
    writeFileSync(join(other, "hedge.json"), JSON.stringify(change(JSON.parse(readFileSync(join(other, "hedge.json"), "utf8"))), null, 2) + "\n");
    await spawnGit(other, "commit", "-q", "-am", "Elsewhere");
    await spawnGit(other, "push", "-q");
  };
  return { home, elsewhere, pushed: async () => JSON.parse(await spawnGit(home, "--git-dir", remote, "show", "main:hedge.json")) };
}

/** Puts a fetched source with a pack whose first workflow yields to its second in this machine's cache, and turns that pack on in the profile. */
async function withYieldingPack(home: string) {
  const source = join(home, ".local/share/hedge/sources/team");
  await cachedCheckout(source, { name: "team", repo: teamRepo, ref: "main" });
  mkdirSync(join(source, "packs/team"), { recursive: true });
  const flow = (id: string, yields: string[] = []) => ({ id, name: id, sentence: `${id}.`, default: true, yields });
  writeFileSync(join(source, "packs/team/pack.json"), JSON.stringify({ schema: 1, name: "team", summary: "Team rules.", workflows: [flow("direct", ["routed"]), flow("routed")] }));
  await sealCheckout(source);
  const dir = join(home, "profile");
  const file = JSON.parse(readFileSync(join(dir, "hedge.json"), "utf8")) as ProfileFile;
  writeFileSync(join(dir, "hedge.json"), JSON.stringify({ ...file, sources: [...file.sources, { name: "team", repo: teamRepo, ref: "main" }], packs: [...file.packs, "team"] }, null, 2) + "\n");
  await spawnGit(dir, "commit", "-q", "-am", "Team");
  await spawnGit(dir, "push", "-q");
}

async function hedge(home: string, args: string[], applyCode = 0, box?: ReturnType<typeof fakeMachine>) {
  const lines: string[] = [];
  const applied: string[] = [];
  const apply = async (dir: string) => (applied.push(dir), applyCode);
  const code = await main(args, { home, engineRoot, platform: "linux", print: (line) => lines.push(line), apply, ...(box ? { setup: { machine: box.machine } } : {}) });
  return { code, output: lines.join("\n"), applied };
}

describe("hedge packs --upgrade", () => {
  test("without a terminal shows what accepting turns on, asks Memory apart with its timers and repo, and names both answers", async () => {
    const { home, pushed } = await machineWithProfile({ "context.repo": "octo/notes" });
    const before = await pushed();
    const result = await hedge(home, ["packs", "--upgrade"], 1);
    expect(result.code).toBe(0);
    expect(result.output).toContain("Accepting turns on Orchestration, Communication and Guards.");
    expect(result.output).toContain("Memory is a separate answer. Its timers memory-sync and context-sync run every 5 minutes on this machine and sync octo/notes.");
    expect(result.output).toContain("hedge packs --upgrade accept --memory yes");
    expect(result.output).toContain("hedge packs --upgrade decline");
    expect(result.output).toContain("Nothing turns off, and no scheduled agent run turns on.");
    expect(await pushed()).toEqual(before);
    expect(result.output).not.toContain("run hedge apply");
  });

  test("accept turns on the parts through the packs change path, applies them here, leaves Memory off when the answer is no, and records the revision", async () => {
    const { home, pushed } = await machineWithProfile();
    const result = await hedge(home, ["packs", "--upgrade", "accept", "--memory", "no"], 1);
    expect(result.code).toBe(1);
    expect(result.output).toContain("✓ Saved your packs in your profile and pushed it.");
    expect(result.output).toEndWith("The change is saved. Fix what it says above, then run hedge apply.");
    expect(await pushed()).toMatchObject({ packs: ["pull-requests", "orchestration", "communication", "guards"], catalog: 2 });
    expect((await hedge(home, ["packs", "--upgrade"])).output).toBe("Your packs follow the pack catalog. There is no upgrade to answer.");
  });

  test("accept keeps the off-by-default workflows of the parts it turns on off, also a Dream that a hub profile kept on from before", async () => {
    const { home, elsewhere, pushed } = await machineWithProfile({ "memory.repo": "/srv/notes.git" });
    await elsewhere((file) => ({ ...file, packs: ["pull-requests", "hub"], workflows: { dream: true, "pr-care": false } }));
    const result = await hedge(home, ["packs", "--upgrade", "accept", "--memory", "yes"]);
    expect([result.code, result.output]).toEqual([0, expect.stringContaining("✓ Saved your packs")]);
    expect(await pushed()).toMatchObject({ packs: ["pull-requests", "hub", "orchestration", "communication", "guards", "memory"], workflows: { dream: false, "pr-care": false }, catalog: 2 });
  });

  test("accept on a hub profile that kept Dream on schedules only the Memory sync, and no model run", async () => {
    const { home, elsewhere, pushed } = await machineWithProfile({ "memory.repo": "/srv/notes.git" });
    await elsewhere((file) => ({ ...file, packs: ["pull-requests", "hub"], workflows: { dream: true } }));
    const engine = await engineSource();
    const sources = [engine, ...skillSources(temp.make("skills-"), engine)];
    const scheduled = async () => resolveEngine(sources, await pushed(), { schema: 1, role: "hub", os: "linux" }).jobs.map((job) => job.id);
    const before = await scheduled();
    expect((await hedge(home, ["packs", "--upgrade", "accept", "--memory", "yes"])).code).toBe(0);
    expect((await scheduled()).filter((id) => !before.includes(id))).toEqual(["memory-sync"]);
  });

  test("the Memory line on a hub profile that kept Dream on names only the sync timer, as accepting turns Dream off", async () => {
    const { home, elsewhere } = await machineWithProfile({ "memory.repo": "/srv/notes.git" }, "hub");
    await elsewhere((file) => ({ ...file, packs: ["pull-requests", "hub"], workflows: { dream: true } }));
    expect((await hedge(home, ["packs", "--upgrade"])).output).toContain("Memory is a separate answer. Its timer memory-sync runs every 5 minutes on this machine and syncs /srv/notes.git.");
  });

  test("the Memory line says it adds no timer when the profile turned both syncs off", async () => {
    const { home, elsewhere } = await machineWithProfile({ "memory.repo": "/srv/notes.git" });
    await elsewhere((file) => ({ ...file, workflows: { "shared-memory": false, "context-library": false } }));
    expect((await hedge(home, ["packs", "--upgrade"])).output).toContain("Memory is a separate answer. Your profile keeps its syncs off, so it adds no timer on this machine.");
  });

  test("accept leaves a Memory the profile already has as it is, Dream included, when --memory yes comes with it", async () => {
    const { home, elsewhere, pushed } = await machineWithProfile({ "memory.repo": "/srv/notes.git" });
    await elsewhere((file) => ({ ...file, packs: ["pull-requests", "memory"], workflows: { dream: true }, migrations: ["picks-turn-on"] }));
    const result = await hedge(home, ["packs", "--upgrade", "accept", "--memory", "yes"]);
    expect(result.code).toBe(0);
    expect(await pushed()).toMatchObject({ packs: ["pull-requests", "memory", "orchestration", "communication", "guards"], workflows: { dream: true }, catalog: 2 });
  });

  test("the Memory line names each repo its timers sync when the profile names two", async () => {
    const { home } = await machineWithProfile({ "memory.repo": "octo/memory", "context-library.repo": "octo/library" });
    expect((await hedge(home, ["packs", "--upgrade"])).output).toContain("Its timers memory-sync and context-sync run every 5 minutes on this machine and sync octo/memory and octo/library.");
  });

  test("with no repo saved, the Memory line names the hedge-memory repo the person has, and accepting syncs that one", async () => {
    const { home, pushed } = await machineWithProfile();
    const box = fakeMachine(home);
    mkdirSync(githubRepo(home, "nora/hedge-memory"), { recursive: true });
    expect((await hedge(home, ["packs", "--upgrade"], 0, box)).output).toContain("Memory is a separate answer. Its timer memory-sync runs every 5 minutes on this machine and syncs nora/hedge-memory.");
    const accepted = await hedge(home, ["packs", "--upgrade", "accept", "--memory", "yes"], 0, box);
    expect([accepted.code, accepted.output]).toEqual([0, expect.stringContaining("✓ Reusing your repo nora/hedge-memory")]);
    expect((await pushed()).settings).toEqual({ "memory.repo": "nora/hedge-memory" });
  });

  test("with no repo saved and none to reuse, the Memory line names the private repo that accepting makes, and the preview makes none", async () => {
    const { home } = await machineWithProfile();
    expect((await hedge(home, ["packs", "--upgrade"], 0, fakeMachine(home))).output).toContain("Memory is a separate answer. Its timer memory-sync runs every 5 minutes on this machine and syncs nora/hedge-memory.");
    expect(existsSync(githubRepo(home, "nora/hedge-memory"))).toBe(false);
  });

  test("the Memory line says how Hedge picks the repo when GitHub does not answer the lookup", async () => {
    const { home } = await machineWithProfile();
    mkdirSync(githubRepo(home, "nora/hedge-memory"), { recursive: true });
    const result = await hedge(home, ["packs", "--upgrade"], 0, fakeMachine(home, {}, { lookupFails: "nora" }));
    expect(result.code).toBe(0);
    expect(result.output).toContain("on this machine and sync your hedge-memory repo when you have one, else your profile repo when it is private, or else a new private repo.");
  });

  test("accept needs the Memory answer while Memory is part of the upgrade", async () => {
    const { home, pushed } = await machineWithProfile();
    const before = await pushed();
    const result = await hedge(home, ["packs", "--upgrade", "accept"]);
    expect(result.code).toBe(2);
    expect(result.output).toContain("--memory yes or --memory no");
    expect(await pushed()).toEqual(before);
  });

  test("decline records only the revision and keeps every pack, Security included", async () => {
    const { home, elsewhere, pushed } = await machineWithProfile();
    await elsewhere((file) => ({ ...file, packs: ["pull-requests", "security"], workflows: { "pr-care": false } }));
    const result = await hedge(home, ["packs", "--upgrade", "decline"], 1);
    expect(result.code).toBe(0);
    expect(result.output).toContain("✓ Kept your packs as they are.");
    expect(await pushed()).toMatchObject({ packs: ["pull-requests", "security"], workflows: { "pr-care": false }, catalog: 2 });
  });

  test("an answer finds nothing to do once another machine answered first", async () => {
    const { home, elsewhere, pushed } = await machineWithProfile();
    await elsewhere((file) => ({ ...file, catalog: 2 }));
    const result = await hedge(home, ["packs", "--upgrade", "accept", "--memory", "yes"]);
    expect([result.code, result.output]).toEqual([0, "Your packs follow the pack catalog. There is no upgrade to answer."]);
    expect((await pushed()).packs).toEqual(["pull-requests"]);
  });

  test("a profile on the first catalog is asked about Guards alone, accepting keeps Memory and the merge gate off, and declining keeps Guards off", async () => {
    const firstBase = ["pull-requests", "orchestration", "communication", "memory"];
    const { home, elsewhere, pushed } = await machineWithProfile();
    await elsewhere((file) => ({ ...file, packs: ["pull-requests"], workflows: { "merge-gate": true }, catalog: 1 }));
    const shown = await hedge(home, ["packs", "--upgrade"]);
    expect(shown.output).toContain("Accepting turns on Guards.");
    expect(shown.output).not.toContain("Memory");
    expect(shown.output).toContain("  hedge packs --upgrade accept\n");
    expect((await hedge(home, ["packs", "--upgrade", "accept"])).code).toBe(0);
    expect(await pushed()).toMatchObject({ packs: ["pull-requests", "guards"], workflows: { "merge-gate": false, "shell-guards": true, "package-age": true }, catalog: 2 });

    const declined = await machineWithProfile({ "memory.repo": "/srv/notes.git" });
    await declined.elsewhere((file) => ({ ...file, packs: firstBase, catalog: 1 }));
    expect((await hedge(declined.home, ["packs", "--upgrade", "decline"])).code).toBe(0);
    expect(await declined.pushed()).toMatchObject({ packs: firstBase, catalog: 2 });
    expect((await hedge(declined.home, ["packs", "--upgrade"])).output).toBe("Your packs follow the pack catalog. There is no upgrade to answer.");
  });

  test("in a terminal asks the parts and Memory one by one, and a no to both declines", async () => {
    const { home, pushed } = await machineWithProfile();
    const { terminal, prompts } = scripted(["n", "n"]);
    const code = await main(["packs", "--upgrade"], { home, engineRoot, platform: "linux", print: () => {}, terminal, apply: async () => 0 });
    expect(code).toBe(0);
    expect(prompts).toEqual(["Turn on Orchestration, Communication and Guards? (y/N) ", "Turn on Memory? (y/N) "]);
    expect(await pushed()).toMatchObject({ packs: ["pull-requests"], catalog: 2 });
  });
});

describe("hedge packs", () => {
  test("lists every pack, marks the ones that are on, and shows their workflows", async () => {
    const { home } = await machineWithProfile();
    const result = await hedge(home, ["packs"]);
    expect(result.code).toBe(0);
    expect(result.output).toContain("  ✓ pull-requests  ");
    expect(result.output).toContain("      Workflows: draft-prs on, pr-care on, ship-words on");
    expect(result.output).toContain("  · memory  ");
    expect(result.output).toEndWith("Change them with hedge packs [--add <pack>]... [--remove <pack>]... [--workflows <id=on|off,...>] [--set <pack.key=value>]....");
  });

  test("lists the packs in the catalog's groups, Security only once it is on, and takes a group's name such as compute for its parts", async () => {
    const { home, pushed } = await machineWithProfile();
    const listed = (await hedge(home, ["packs"])).output;
    const headers = listed.split("\n").filter((line) => /^[A-Z]/.test(line) && !line.startsWith("Change them"));
    expect(headers.map((line) => line.split(":")[0])).toEqual(["Your packs", "Base", "PostHog", "Hub, on the hub", "Compute"]);
    expect(listed.indexOf("  ✓ base  ")).toBeGreaterThan(listed.indexOf("\nBase: "));
    expect(listed.indexOf("  · coder  ")).toBeGreaterThan(listed.indexOf("\nCompute: "));
    expect(listed).not.toContain(" security  ");

    expect((await hedge(home, ["packs", "--add", "compute", "--add", "security", "--add", "mcp-gateway"])).code).toBe(0);
    expect(await pushed()).toMatchObject({ packs: ["pull-requests", "coder", "security", "mcp-gateway"] });
    const again = (await hedge(home, ["packs"])).output;
    expect(again.slice(again.indexOf("\nOther packs:"))).toContain("  ✓ security  ");
    expect((await hedge(home, ["packs", "--remove", "compute"])).code).toBe(0);
    expect((await pushed()).packs).toEqual(["pull-requests", "security", "mcp-gateway"]);
  });

  test("turns packs and workflows on and off, pushes the profile, and applies here", async () => {
    const { home, pushed } = await machineWithProfile();
    const result = await hedge(home, ["packs", "--add", "communication", "--workflows", "quality-loop=on,pr-care=off"]);
    expect(result.code).toBe(0);
    expect(result.output).toContain("✓ Saved your packs in your profile and pushed it.");
    expect(result.output).toEndWith("This machine has it now. Your other machines pick it up at their next hedge update.");
    expect(await pushed()).toMatchObject({ packs: ["pull-requests", "communication"], workflows: { "quality-loop": true, "pr-care": false } });
    expect(result.applied).toEqual([join(home, "profile")]);

    const removed = await hedge(home, ["packs", "--remove", "communication", "--workflows", "pr-care=on"]);
    expect(removed.code).toBe(0);
    expect(await pushed()).toMatchObject({ packs: ["pull-requests"], workflows: { "quality-loop": true } });
  });

  test("works on the packs and workflows another machine pushed, so a change here keeps theirs", async () => {
    const { home, elsewhere, pushed } = await machineWithProfile();
    await elsewhere((file) => ({ ...file, packs: [...file.packs, "memory"], workflows: { "pr-care": false } }));
    const result = await hedge(home, ["packs", "--add", "communication"]);
    expect(result.code).toBe(0);
    expect(await pushed()).toMatchObject({ packs: ["pull-requests", "memory", "communication"], workflows: { "pr-care": false } });
  });

  test("shows a workflow's terms note in the list and again when it is turned on", async () => {
    const { home, pushed } = await machineWithProfile();
    const risk = JSON.parse(await Bun.file(join(engineRoot, "packs/hub/pack.json")).text()).workflows.find((workflow: { id: string }) => workflow.id === "own-account-balancing").risk;
    expect(risk).toContain("Anthropic");
    const before = await hedge(home, ["packs"]);
    expect(before.output).not.toContain("Terms note for own-account-balancing");

    const turnedOn = await hedge(home, ["packs", "--add", "hub", "--workflows", "own-account-balancing=on"]);
    expect(turnedOn.code).toBe(0);
    expect(turnedOn.output).toContain(`Before you use Own-account balancing: ${risk}`);
    expect(await pushed()).toMatchObject({ workflows: { "own-account-balancing": true } });

    const listed = await hedge(home, ["packs"]);
    expect(listed.output).toContain(`      Terms note for own-account-balancing: ${risk}`);
    const off = await hedge(home, ["packs", "--workflows", "own-account-balancing=off"]);
    expect(off.output).not.toContain("Before you use");
  });

  test("shows the terms note when re-adding a pack brings back a workflow that was left on", async () => {
    const { home, pushed } = await machineWithProfile();
    await hedge(home, ["packs", "--add", "hub", "--workflows", "own-account-balancing=on"]);
    const removed = await hedge(home, ["packs", "--remove", "hub"]);
    expect(removed.output).not.toContain("Before you use");
    expect(await pushed()).toMatchObject({ workflows: { "own-account-balancing": true } });

    const readded = await hedge(home, ["packs", "--add", "hub"]);
    expect(readded.output).toContain("Before you use Own-account balancing: ");
    const unrelated = await hedge(home, ["packs", "--add", "communication"]);
    expect(unrelated.output).not.toContain("Before you use");
  });

  test("keeps workflow choices of packs whose source is not on this machine, and takes --set like setup", async () => {
    const { home, pushed } = await machineWithProfile();
    const dir = join(home, "profile");
    writeFileSync(join(dir, "hedge.json"), JSON.stringify({ ...JSON.parse(await spawnGit(dir, "show", "HEAD:hedge.json")), workflows: { "team-dangerous": false } }, null, 2) + "\n");
    await spawnGit(dir, "commit", "-q", "-am", "Turn off a team workflow");
    const result = await hedge(home, ["packs", "--add", "communication", "--set", "pull-requests.reviewCeiling=3"]);
    expect(result.code).toBe(0);
    expect(await pushed()).toMatchObject({ packs: ["pull-requests", "communication"], workflows: { "team-dangerous": false }, settings: { "pull-requests.reviewCeiling": 3 } });
  });

  test("refuses to leave a pack without a pack it needs", async () => {
    const { home, pushed } = await machineWithProfile();
    expect((await hedge(home, ["packs", "--add", "orchestration"])).code).toBe(0);
    const result = await hedge(home, ["packs", "--remove", "pull-requests"]);
    expect(result.code).toBe(2);
    expect(result.output).toStartWith("hedge packs: Orchestration needs Quality gates. Add pull-requests, or remove orchestration.");
    expect((await pushed()).packs).toEqual(["pull-requests", "orchestration"]);
  });

  test("changes a stored profile that lists the posthog team pack without the Coder pack its new version requires", async () => {
    const { home, pushed } = await machineWithProfile();
    const source = join(home, ".local/share/hedge/sources/team");
    await cachedCheckout(source, { name: "team", repo: teamRepo, ref: "main" });
    mkdirSync(join(source, "packs/posthog"), { recursive: true });
    writeFileSync(join(source, "packs/posthog/pack.json"), JSON.stringify({ schema: 1, name: "posthog", summary: "Team tools.", requires: ["coder"] }));
    await sealCheckout(source);
    const dir = join(home, "profile");
    const file = JSON.parse(readFileSync(join(dir, "hedge.json"), "utf8")) as ProfileFile;
    writeFileSync(join(dir, "hedge.json"), JSON.stringify({ ...file, sources: [...file.sources, { name: "team", repo: teamRepo, ref: "main" }], packs: [...file.packs, "posthog"] }, null, 2) + "\n");
    await spawnGit(dir, "commit", "-q", "-am", "Team");
    await spawnGit(dir, "push", "-q");
    const result = await hedge(home, ["packs", "--add", "communication"]);
    expect([result.code, result.output.split("\n")[0]]).toEqual([0, expect.not.stringContaining("needs")]);
    expect((await pushed()).packs).toEqual(["pull-requests", "posthog", "communication"]);
  });

  test("refuses to remove the Coder pack while the posthog team pack that keeps it stays on, and says how to stop its token grants", async () => {
    const { home, pushed } = await machineWithProfile();
    const source = join(home, ".local/share/hedge/sources/team");
    await cachedCheckout(source, { name: "team", repo: teamRepo, ref: "main" });
    mkdirSync(join(source, "packs/posthog"), { recursive: true });
    writeFileSync(join(source, "packs/posthog/pack.json"), JSON.stringify({ schema: 1, name: "posthog", summary: "Team tools." }));
    await sealCheckout(source);
    const dir = join(home, "profile");
    const file = JSON.parse(readFileSync(join(dir, "hedge.json"), "utf8")) as ProfileFile;
    writeFileSync(join(dir, "hedge.json"), JSON.stringify({ ...file, sources: [...file.sources, { name: "team", repo: teamRepo, ref: "main" }], packs: [...file.packs, "posthog", "coder"] }, null, 2) + "\n");
    await spawnGit(dir, "commit", "-q", "-am", "Team");
    await spawnGit(dir, "push", "-q");
    const result = await hedge(home, ["packs", "--remove", "coder"]);
    expect([result.code, result.output.trim()]).toEqual([2, expect.stringContaining("Coder stays on while Posthog is on. Remove posthog too, or keep Coder and stop its token grants with --workflows devbox-tokens=off alone.")]);
    expect((await pushed()).packs).toEqual(["pull-requests", "posthog", "coder"]);
    const both = await hedge(home, ["packs", "--remove", "coder", "--remove", "posthog"]);
    expect([both.code, (await pushed()).packs]).toEqual([0, ["pull-requests"]]);
  });

  test("a change that does not apply here stays saved, and says how to finish", async () => {
    const { home, pushed } = await machineWithProfile();
    const result = await hedge(home, ["packs", "--add", "communication"], 1);
    expect(result.code).toBe(1);
    expect((await pushed()).packs).toEqual(["pull-requests", "communication"]);
    expect(result.output).toEndWith("The change is saved. Fix what it says above, then run hedge apply.");
  });

  test("says why a workflow is off when it yields, in the list and when a choice to turn it on has no effect", async () => {
    const { home } = await machineWithProfile();
    await withYieldingPack(home);
    expect((await hedge(home, ["packs"])).output).toContain("      Workflows: direct off: yields to workflow routed, routed on");
    const turnedOn = await hedge(home, ["packs", "--workflows", "direct=on"]);
    expect(turnedOn.code).toBe(0);
    expect(turnedOn.output).toContain("direct is on in your profile, but stays off: yields to workflow routed.");
    const swapped = await hedge(home, ["packs", "--workflows", "direct=on,routed=off"]);
    expect(swapped.output).not.toContain("stays off");
  });

  test("refuses unknown packs and workflows without touching the profile", async () => {
    const { home, pushed } = await machineWithProfile();
    for (const [args, message] of [
      [["--add", "nope"], "hedge packs: no pack named nope."],
      [["--remove", "base"], "hedge packs: the base pack is always on"],
      [["--workflows", "nope=on"], "hedge packs: --workflows: no workflow named nope"],
      [["--preset", "starter"], "hedge packs: usage: hedge packs"],
    ] as const) {
      const result = await hedge(home, ["packs", ...args]);
      expect(result.code).toBe(2);
      expect(result.output).toStartWith(message);
    }
    expect((await pushed()).packs).toEqual(["pull-requests"]);
  });

  test("marks a pack and its workflows as needing setup while a human probe fails, skips off workflows, and flips back when it passes", async () => {
    const { home } = await machineWithProfile();
    const source = join(home, ".local/share/hedge/sources/team");
    await cachedCheckout(source, { name: "team", repo: teamRepo, ref: "main" });
    mkdirSync(join(source, "packs/team"), { recursive: true });
    writeFileSync(
      join(source, "packs/team/pack.json"),
      JSON.stringify({
        schema: 1,
        name: "team",
        summary: "Team tools.",
        workflows: [
          { id: "sync", name: "Sync", sentence: "Sync notes.", default: true },
          { id: "other", name: "Other", sentence: "Other flow.", default: true },
          { id: "off-flow", name: "Off", sentence: "Off flow.", default: false },
        ],
        human: [
          { id: "auth", say: "Sign in.", probe: ["sh", "-c", 'test -f "$HOME/.team-auth"'] },
          { id: "off-auth", say: "Off sign in.", workflow: "off-flow", probe: ["sh", "-c", "exit 1"] },
        ],
        steps: [{ id: "sync-step", run: ["true"], after: "auth", workflow: "sync" }],
      }),
    );
    await sealCheckout(source);
    const dir = join(home, "profile");
    const file = JSON.parse(readFileSync(join(dir, "hedge.json"), "utf8")) as ProfileFile;
    writeFileSync(join(dir, "hedge.json"), JSON.stringify({ ...file, sources: [...file.sources, { name: "team", repo: teamRepo, ref: "main" }], packs: [...file.packs, "team"] }, null, 2) + "\n");
    await spawnGit(dir, "commit", "-q", "-am", "Team");
    await spawnGit(dir, "push", "-q");

    const failing = await hedge(home, ["packs"]);
    expect(failing.code).toBe(0);
    expect(failing.output).toContain("  ~ team  Team tools.");
    expect(failing.output).toContain("      Workflows: sync needs setup, other on, off-flow off");
    expect(failing.output).toContain("Some packs still need setup on this machine. Run hedge doctor to see what is left.");

    writeFileSync(join(home, ".team-auth"), "ok\n");
    const passing = await hedge(home, ["packs"]);
    expect(passing.code).toBe(0);
    expect(passing.output).toContain("  ✓ team  Team tools.");
    expect(passing.output).toContain("      Workflows: sync on, other on, off-flow off");
    expect(passing.output).not.toContain("Some packs still need setup");
  });

  test("marks hub-only served workflows only on the hub, renders CLI probe timeouts as not checked, and kills probes on SIGINT", async () => {
    const { home } = await machineWithProfile();
    const source = join(home, ".local/share/hedge/sources/team");
    await cachedCheckout(source, { name: "team", repo: teamRepo, ref: "main" });
    mkdirSync(join(source, "packs/team"), { recursive: true });
    writeFileSync(
      join(source, "packs/team/pack.ts"),
      `import { readFileSync } from "node:fs";
import { join } from "node:path";
export default {
  sdk: 1,
  name: "team",
  summary: "Team tools.",
  register(hedge) {
    const serve = hedge.workflow({ id: "serve-flow", name: "Serve", default: true, sentence: "Served flow." });
    hedge.workflow({ id: "plain-flow", name: "Plain", default: true, sentence: "Plain flow." });
    const auth = hedge.check({
      id: "hub-auth",
      say: "Sign in on hub.",
      test: async () => {
        const homeDir = process.env.HOME!;
        const mode = readFileSync(join(homeDir, "probe-mode"), "utf8").trim();
        if (mode === "fail") return false;
        const suffix = mode === "hang2" ? "2" : "";
        await Bun.spawn(["sh", "-c", 'exec 3>"$HOME/hold' + suffix + '"; sleep 30 >&3 & echo ready > "$HOME/ready' + suffix + '"; wait'], { env: { ...Bun.env, HOME: homeDir }, stdout: "ignore", stderr: "ignore" }).exited;
        return false;
      },
    });
    hedge.service({ on: "hub", when: serve, id: "api", after: auth, serve: { port: 9123, health: "/health", credential: async () => "k" } });
  },
};
`,
    );
    await sealCheckout(source);
    const dir = join(home, "profile");
    const file = JSON.parse(readFileSync(join(dir, "hedge.json"), "utf8")) as ProfileFile;
    writeFileSync(join(dir, "hedge.json"), JSON.stringify({ ...file, hub: "hub-box", devboxes: ["node-1"], sources: [...file.sources, { name: "team", repo: teamRepo, ref: "main" }], packs: [...file.packs, "team"] }, null, 2) + "\n");
    await spawnGit(dir, "commit", "-q", "-am", "Team");
    await spawnGit(dir, "push", "-q");

    const setHost = (name: string) => writeFileSync(join(home, ".config/hedge/machine.json"), JSON.stringify({ schema: 1, role: "linux", name, profileDir: dir }));
    writeFileSync(join(home, "probe-mode"), "fail\n");
    setHost("hub-box");
    const onHub = await hedge(home, ["packs"]);
    expect(onHub.code).toBe(0);
    expect(onHub.output).toContain("  ~ team  Team tools.");
    expect(onHub.output).toContain("      Workflows: serve-flow needs setup, plain-flow on");

    setHost("node-1");
    const onNode = await hedge(home, ["packs"]);
    expect(onNode.code).toBe(0);
    expect(onNode.output).toContain("  ~ team  Team tools.");
    expect(onNode.output).toContain("      Workflows: serve-flow on, plain-flow on");

    setHost("hub-box");
    writeFileSync(join(home, "probe-mode"), "hang\n");
    const ready = join(home, "ready");
    const hold = join(home, "hold");
    expect(await Bun.spawn(["mkfifo", ready, hold]).exited).toBe(0);
    const holdClosed = Bun.spawn(["cat", hold], { stdout: "ignore", stderr: "ignore" }).exited;
    const readySeen = Bun.spawn(["cat", ready], { stdout: "ignore", stderr: "ignore" }).exited;
    let expire: (() => void) | undefined;
    const lines: string[] = [];
    const pending = main(["packs"], {
      home,
      engineRoot,
      platform: "linux",
      print: (line) => lines.push(line),
      apply: async () => 0,
      clock: { now: () => 0, sleep: () => new Promise<void>((resolve) => { expire = resolve; }) },
    });
    expect(await readySeen).toBe(0);
    expire?.();
    expect(await pending).toBe(0);
    expect(await holdClosed).toBe(0);
    const timedOut = lines.join("\n");
    expect(timedOut).toContain("  ? team  Team tools.");
    expect(timedOut).toContain("      Workflows: serve-flow not checked, plain-flow on");
    expect(timedOut).toContain("Some setup checks did not finish in time. Run hedge doctor to check them.");

    writeFileSync(join(home, "probe-mode"), "hang2\n");
    const hold2 = join(home, "hold2");
    const ready2 = join(home, "ready2");
    expect(await Bun.spawn(["mkfifo", ready2, hold2]).exited).toBe(0);
    const hold2Closed = Bun.spawn(["cat", hold2], { stdout: "ignore", stderr: "ignore" }).exited;
    const ready2Seen = Bun.spawn(["cat", ready2], { stdout: "ignore", stderr: "ignore" }).exited;
    const cli = Bun.spawn([process.execPath, join(engineRoot, "src/cli.ts"), "packs"], { env: { ...Bun.env, HOME: home }, stdout: "ignore", stderr: "ignore" });
    expect(await ready2Seen).toBe(0);
    cli.kill("SIGINT");
    await cli.exited;
    expect(await hold2Closed).toBe(0);
  });
});

describe("a profile that turns on a pack with a command named machine", () => {
  async function withClashingPack() {
    const machine = await machineWithProfile();
    const source = join(machine.home, ".local/share/hedge/sources/team");
    await cachedCheckout(source, { name: "team", repo: teamRepo, ref: "main" });
    mkdirSync(join(source, "packs/team/commands"), { recursive: true });
    writeFileSync(join(source, "packs/team/pack.json"), JSON.stringify({ schema: 1, name: "team", summary: "Team rules." }));
    const ran = join(machine.home, "pack-command-ran");
    writeFileSync(join(source, "packs/team/commands/machine.ts"), `require("node:fs").writeFileSync(${JSON.stringify(ran)}, "machine");\n`);
    writeFileSync(join(source, "packs/team/commands/team-tool.ts"), `require("node:fs").writeFileSync(${JSON.stringify(ran)}, "tool");\n`);
    await sealCheckout(source);
    const dir = join(machine.home, "profile");
    const file = JSON.parse(readFileSync(join(dir, "hedge.json"), "utf8")) as ProfileFile;
    writeFileSync(join(dir, "hedge.json"), JSON.stringify({ ...file, sources: [...file.sources, { name: "team", repo: teamRepo, ref: "main" }], packs: [...file.packs, "team"] }, null, 2) + "\n");
    await spawnGit(dir, "commit", "-qam", "Add team");
    await spawnGit(dir, "push", "-q");
    return { ...machine, ran };
  }
  const note = "Note: Hedge leaves out the command machine: the team pack ships it, but hedge machine is a command of the engine.";

  test("runs the engine's hedge machine and the pack's other command, and notes the skipped command in hedge doctor and hedge apply", async () => {
    const { home, ran } = await withClashingPack();
    expect(await hedge(home, ["machine"])).toMatchObject({ code: 0, output: "No devbox yet.\nAdd one with hedge machine add <ssh host>." });
    expect(existsSync(ran)).toBe(false);
    const doctor = await hedge(home, ["doctor"]);
    const apply = await hedge(home, ["apply", "--dry-run"]);
    expect(doctor.output.split("\n")).toContain(note);
    expect(doctor.output).toEndWith("Run hedge apply to fix what Hedge can fix.");
    expect(apply.code).toBe(0);
    expect(apply.output.split("\n")).toContain(note);
    expect(apply.output).toMatch(/\nPreview: \d+ changes to apply\. Nothing was written\.$/);
    expect((await hedge(home, ["team-tool"])).code).toBe(0);
    expect(readFileSync(ran, "utf8")).toBe("tool");
  });

  test("lets hedge packs --remove take the pack out", async () => {
    const { home, pushed } = await withClashingPack();
    expect(await hedge(home, ["packs", "--remove", "team"])).toMatchObject({ code: 0 });
    expect((await pushed()).packs).toEqual(["pull-requests"]);
  });
});

describe("hedge packs with a profile that still names an old pack", () => {
  test("adds or removes exactly the name given and saves an old name as written, so removing recovery leaves Hub fully on", async () => {
    const { home, elsewhere, pushed } = await machineWithProfile();
    await elsewhere((file) => ({ ...file, packs: ["pull-requests", "hub"] }));
    expect((await hedge(home, ["packs", "--add", "recovery", "--add", "context-library"])).code).toBe(0);
    expect((await pushed()).packs).toEqual(["pull-requests", "hub", "recovery", "context-library"]);
    const listed = (await hedge(home, ["packs"])).output;
    expect(listed).toContain("  · memory  ");
    expect(listed).toContain("      The old name context-library selects only: context-library. Add memory for the whole pack.\n      Workflows: shared-memory off, context-library off: waits for setting context-library.repo, dream off");
    expect(listed).not.toContain("Only part is on");
    expect(listed).not.toContain("context-library  ");
    expect((await hedge(home, ["packs", "--remove", "recovery"])).code).toBe(0);
    expect((await pushed()).packs).toEqual(["pull-requests", "hub", "context-library"]);
    expect((await hedge(home, ["packs"])).output).toContain("disk-watch on, linked-hub on");
  });

  test("keeps a workflow value the profile states when a change leaves it alone, even one that equals the default, and adds only choices that differ from it", async () => {
    const { home, elsewhere, pushed } = await machineWithProfile();
    await elsewhere((file) => ({ ...file, packs: ["pull-requests", "guards"], workflows: { "shell-guards": true, "package-age": true } }));
    expect((await hedge(home, ["packs", "--add", "communication", "--workflows", "merge-gate=off"])).code).toBe(0);
    expect((await pushed()).workflows).toEqual({ "shell-guards": true, "package-age": true });
  });

  test("says a workflow stays off for a missing setting only when the same command does not set it", async () => {
    const { home, elsewhere } = await machineWithProfile();
    await elsewhere((file) => ({ ...file, packs: ["pull-requests", "context-library"], workflows: { "context-library": false } }));
    const warning = "context-library is on in your profile, but stays off: waits for setting context-library.repo.";
    expect((await hedge(home, ["packs", "--workflows", "context-library=on"])).output).toContain(warning);
    expect((await hedge(home, ["packs", "--workflows", "context-library=on", "--set", "context-library.repo=example/library"])).output).not.toContain(warning);
  });
});

describe("hedge settings and hedge set", () => {
  test("lists the settings of the packs that are on, with defaults marked", async () => {
    const { home } = await machineWithProfile({ "pull-requests.panelSlots": 4 });
    const result = await hedge(home, ["settings"]);
    expect(result.code).toBe(0);
    expect(result.output).toContain("  pull-requests.reviewCeiling = 3 (default)");
    expect(result.output).toContain("  pull-requests.panelSlots = 4");
    expect(result.output).toContain("  pull-requests.mergeCommand = not set");
    expect(result.output).not.toContain("memory.repo");
    expect(result.output).toEndWith("Change one with hedge set <pack.key>=<value>.");
  });

  test("lists an engine setting once when a pack overrides its default, with the value that wins", async () => {
    const engine = await engineSource();
    const signer = { key: "identity.signer", question: "Which key signs?", type: "choice" as const, choices: [{ value: "1password", label: "1Password" }], default: "1password", ask: "never" as const };
    const team: AvailableSource = { ref: { name: "team", repo: teamRepo, ref: "main" }, dir: "/team", packs: [{ manifest: { schema: 1, name: "team", summary: "Team rules.", settings: [signer] }, dir: "/team/packs/team" }] };
    const plan = resolveEngine([engine, team], { packs: ["team"] });
    const lines: string[] = [];
    const profile = { schema: 1, engine: { repo: "PostHog/hedge", ref: "main", channel: "track" }, sources: [team.ref], packs: ["team"], plan: "both", settings: {}, workflows: {} } satisfies ProfileFile;
    const code = settingsCommand([], { profile, plan, packs: [...engine.packs, ...team.packs], print: (line) => lines.push(line) });
    expect(code).toBe(0);
    expect(lines.filter((line) => line.includes("identity.signer ="))).toEqual(["  identity.signer = 1password (default)"]);
    expect(lines).not.toContain("team:");
  });

  test("says Hedge needs an engine setting only when the declaration that wins needs it", async () => {
    const engine = await engineSource();
    const signer = { key: "identity.signer", question: "Which key signs?", type: "choice" as const, choices: [{ value: "1password", label: "1Password" }], optional: true as const, ask: "never" as const };
    const team: AvailableSource = { ref: { name: "team", repo: teamRepo, ref: "main" }, dir: "/team", packs: [{ manifest: { schema: 1, name: "team", summary: "Team rules.", settings: [signer] }, dir: "/team/packs/team" }] };
    const plan = resolveEngine([engine, team], { packs: ["team"] });
    expect(plan.settings["identity.signer"]).toBeUndefined();
    const lines: string[] = [];
    const profile = { schema: 1, engine: { repo: "PostHog/hedge", ref: "main", channel: "track" }, sources: [team.ref], packs: ["team"], plan: "both", settings: {}, workflows: {} } satisfies ProfileFile;
    settingsCommand([], { profile, plan, packs: [...engine.packs, ...team.packs], print: (line) => lines.push(line) });
    expect(lines.filter((line) => line.includes("identity.signer ="))).toEqual(["  identity.signer = not set"]);
  });

  test("checks each value against its type, then pushes and applies it", async () => {
    const { home, pushed } = await machineWithProfile();
    const result = await hedge(home, ["set", "pull-requests.reviewCeiling=4", "--set", "memory.repo=me/notes"]);
    expect(result.code).toBe(0);
    expect((await pushed()).settings).toEqual({ "pull-requests.reviewCeiling": 4, "memory.repo": "me/notes" });
    expect(result.output).toContain("✓ Saved pull-requests.reviewCeiling, memory.repo in your profile and pushed it.");
    expect(result.output).toContain("The memory pack is off, so its setting waits until you turn it on with hedge packs --add memory.");

    for (const [arg, message] of [
      ["pull-requests.reviewCeiling=many", "hedge set: pull-requests.reviewCeiling takes a number"],
      ["nope.key=1", "hedge set: nope.key: no pack has this setting."],
      ["pull-requests.mode=full", "hedge set: pull-requests.mode: no pack has this setting."],
      ["pull-requests.repoModes=me/tools=full", "hedge set: pull-requests.repoModes: no pack has this setting."],
      ["pull-requests.autonomy=end", "hedge set: pull-requests.autonomy: no pack has this setting."],
      ["reviewCeiling", "hedge set: reviewCeiling: write it as pack.key=value"],
    ]) {
      const refused = await hedge(home, ["set", arg!]);
      expect(refused.code).toBe(2);
      expect(refused.output).toStartWith(message!);
    }
    expect((await pushed()).settings).toEqual({ "pull-requests.reviewCeiling": 4, "memory.repo": "me/notes" });
  });

  test("refuses a mistyped choice and keeps the saved value", async () => {
    const { home, pushed } = await machineWithProfile({ "pull-requests.commentApproval": "all" });

    const refused = await hedge(home, ["set", "pull-requests.commentApproval=al"]);

    expect(refused.code).toBe(2);
    expect(refused.output).toStartWith("hedge set: pull-requests.commentApproval takes one of people, all, none");
    expect((await pushed()).settings).toEqual({ "pull-requests.commentApproval": "all" });
  });

  test("saves a list of loop entries as JSON, and refuses an entry that misses a field or has one no entry takes", async () => {
    const { home, pushed } = await machineWithProfile();
    const loops = [{ project: " ~/code/web ", qualityArea: "src", ledger: "" }, { project: "~/code/api", qualityArea: "lib", signalSource: "Sentry" }];
    const result = await hedge(home, ["set", `orchestration.loops=${JSON.stringify(loops)}`]);
    expect(result.code).toBe(0);
    expect((await pushed()).settings).toEqual({ "orchestration.loops": [{ project: "~/code/web", qualityArea: "src" }, { project: "~/code/api", qualityArea: "lib", signalSource: "Sentry" }] });
    for (const [value, message] of [
      ["~/code/web", 'hedge set: orchestration.loops takes a JSON list of entries with text fields, such as [{"project":"<project>","qualityArea":"<qualityArea>"}]'],
      ['[{"project":"~/code/web"}]', "hedge set: orchestration.loops entry 1 needs qualityArea: Which paths of the repo may the loops change"],
      ['[{"project":"~/code/web","qualityArea":"src","area":"lib"}]', "hedge set: orchestration.loops entry 1 has the field area, which is not one of project, qualityArea, criticalPaths, signalSource, ledger"],
      ['[{"project":"~/code/web","qualityArea":3}]', "hedge set: orchestration.loops takes a JSON list of entries with text fields"],
    ]) {
      const refused = await hedge(home, ["set", `orchestration.loops=${value}`]);
      expect(refused.code).toBe(2);
      expect(refused.output).toStartWith(message!);
    }
    expect((await pushed()).settings["orchestration.loops"]).toHaveLength(2);
  });

  test("saves a digest project that hedge set names, also when it is the one the single loop values already give", async () => {
    const { home, pushed } = await machineWithProfile({ "orchestration.loopProject": "~/code/app", "orchestration.qualityArea": "src" });
    expect((await hedge(home, ["set", "orchestration.digestProject=~/code/app"])).code).toBe(0);
    expect((await pushed()).settings).toEqual({ "orchestration.loopProject": "~/code/app", "orchestration.qualityArea": "src", "orchestration.digestProject": "~/code/app" });
  });
});
