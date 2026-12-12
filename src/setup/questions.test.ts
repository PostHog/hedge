import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../cli.ts";
import { loadPacks } from "../pack/manifest.ts";
import type { FetchedSource, PackSetting, SourceRef } from "../pack/types.ts";
import { isolateGit, spawnGit, tempDirs } from "../testing/git.ts";
import { parseSetupFlags } from "./flags.ts";
import { profilePath } from "./profile.ts";
import { packList, packsStep, settingSteps, type Catalog, type Draft } from "./questions.ts";
import { engineRoot, fakeMachine, githubRepo, machineFile, pushedAnswers, scripted } from "./testing.ts";

isolateGit();
const temp = tempDirs();
afterEach(() => temp.cleanup());

const region: PackSetting = {
  key: "team.region",
  question: "Where should your devbox run?",
  type: "choice",
  choices: [
    { value: "us", label: "US" },
    { value: "eu", label: "EU" },
  ],
  default: "us",
  defaultByTimeZone: { "Europe/": "eu", "America/": "us" },
  ask: "setup",
};

const teamRegion: PackSetting = { ...region, key: "posthog.region" };

function teamSource(settings: PackSetting[], name = "posthog"): (ref: SourceRef) => Promise<FetchedSource> {
  const dir = temp.make("team-");
  mkdirSync(join(dir, "packs", name), { recursive: true });
  writeFileSync(join(dir, "packs", name, "pack.json"), JSON.stringify({ schema: 1, name, summary: "Team rules.", settings }));
  return async (ref) => ({ ref, dir, packs: await loadPacks(dir) });
}

async function unattendedSetup(home: string, timeZone: string, { settings = [teamRegion], plan = "claude", set = [] as string[], picks = ["--preset", "starter", "--devbox", "skip"], pack = "posthog" } = {}) {
  const io = scripted([]);
  const box = fakeMachine(home, {}, { org: true });
  return main(["setup", "--non-interactive", ...picks, "--plan", plan, ...set.flatMap((value) => ["--set", value])], { home, engineRoot, platform: "linux", print: io.terminal.print, terminal: io.terminal, apply: async () => 0, setup: { machine: box.machine, clock: box.clock, doctor: async () => 0, env: {}, timeZone, fetchSource: teamSource(settings, pack) } });
}

async function pushFromAnotherMachine(home: string, settings: Record<string, string>) {
  const other = temp.make("other-");
  await spawnGit(other, "clone", "-q", githubRepo(home, "nora/nora-hedge"), ".");
  const file = JSON.parse(readFileSync(join(other, "hedge.json"), "utf8"));
  writeFileSync(join(other, "hedge.json"), JSON.stringify({ ...file, settings: { ...file.settings, ...settings } }, null, 2) + "\n");
  await spawnGit(other, "commit", "-q", "-am", "Elsewhere");
  await spawnGit(other, "push", "-q");
}

async function ask(timeZone: string | undefined, args: string[] = []) {
  const lines: string[] = [];
  const draft: Draft = {};
  const terminal = { print: (line: string) => void lines.push(line), ask: async () => "" };
  const context = { terminal, flags: parseSetupFlags(args), catalog: {} as Catalog, draft, defaultPlan: "claude" as const, timeZone, answer: async (fields: Draft) => void Object.assign(draft, fields) };
  await settingSteps(context, [region])[0]!.run();
  return { settings: draft.settings, output: lines.join("\n") };
}

describe("a setting's time-zone default", () => {
  test("picks eu in Europe/Berlin", async () => {
    const result = await ask("Europe/Berlin");
    expect(result.output).toContain("  2) EU (default)");
    expect(result.settings).toEqual({ "team.region": "eu" });
  });

  test("picks us in America/New_York", async () => {
    expect((await ask("America/New_York")).settings).toEqual({ "team.region": "us" });
  });

  test("falls back to the static default in a zone the map does not name", async () => {
    const result = await ask("Asia/Tokyo");
    expect(result.output).toContain("  1) US (default)");
    expect(result.settings).toEqual({ "team.region": "us" });
  });

  test("--non-interactive saves the time-zone default to the pushed profile", async () => {
    const home = temp.make("home-");
    expect(await unattendedSetup(home, "Europe/Lisbon")).toBe(0);
    expect((await pushedAnswers(home)).settings).toEqual({ "posthog.region": "eu" });
  });

  test("--non-interactive on another machine keeps the region the profile already has", async () => {
    const home = temp.make("home-");
    expect(await unattendedSetup(home, "America/New_York")).toBe(0);
    rmSync(join(home, ".config/hedge"), { recursive: true });
    rmSync(profilePath(home), { recursive: true });
    expect(await unattendedSetup(home, "Europe/Lisbon")).toBe(0);
    expect((await pushedAnswers(home)).settings).toEqual({ "posthog.region": "us" });
  });

  test("--non-interactive on a machine whose profile clone is behind keeps the region another machine pushed", async () => {
    const home = temp.make("home-");
    expect(await unattendedSetup(home, "Europe/Lisbon", { settings: [] })).toBe(0);
    await pushFromAnotherMachine(home, { "posthog.region": "us" });
    expect(await unattendedSetup(home, "Europe/Lisbon", { plan: "both" })).toBe(0);
    expect(await pushedAnswers(home)).toMatchObject({ plan: "both", settings: { "posthog.region": "us" } });
  });

  test("treats a machine without a time zone as one the map does not name", async () => {
    const result = await ask(undefined);
    expect(result.output).toContain("  1) US (default)");
    expect(result.settings).toEqual({ "team.region": "us" });
  });
});

describe("a time-zone default that setup saved before it stopped", () => {
  const teamName: PackSetting = { key: "posthog.team", question: "Which team are you on?", type: "string", ask: "setup" };
  const forget = (home: string) => {
    rmSync(join(home, ".config/hedge"), { recursive: true });
    rmSync(profilePath(home), { recursive: true });
  };

  test("gives way to the answer another machine pushed while setup was stopped", async () => {
    const home = temp.make("home-");
    expect(await unattendedSetup(home, "Asia/Tokyo", { settings: [] })).toBe(0);
    forget(home);
    expect(await unattendedSetup(home, "Europe/Lisbon", { settings: [teamRegion, teamName] })).toBe(2);
    await pushFromAnotherMachine(home, { "posthog.region": "us" });
    expect(await unattendedSetup(home, "Europe/Lisbon", { settings: [teamRegion, teamName], set: ["posthog.team=web"] })).toBe(0);
    expect((await pushedAnswers(home)).settings).toEqual({ "posthog.region": "us", "posthog.team": "web" });
  });

  test("still lands when no machine answered it in the meantime", async () => {
    const home = temp.make("home-");
    expect(await unattendedSetup(home, "Europe/Lisbon", { settings: [teamRegion, teamName] })).toBe(2);
    expect(await unattendedSetup(home, "Europe/Lisbon", { settings: [teamRegion, teamName], set: ["posthog.team=web"] })).toBe(0);
    const pushed = await pushedAnswers(home);
    expect(pushed.settings).toEqual({ "posthog.region": "eu", "posthog.team": "web" });
    expect(Object.keys(pushed).sort()).toEqual(["catalog", "engine", "migrations", "packs", "plan", "schema", "settings", "sources", "workflows"]);
  });

  test("gives way there too when a devbox setting is pushed after the profile is saved", async () => {
    const home = temp.make("home-");
    const team = { settings: [{ ...region, key: "acme.region" }, { ...teamName, key: "acme.team" }], pack: "acme", picks: ["--preset", "everyday", "--workflows", "pr-digest=on", "--devbox", "node-1"] };
    expect(await unattendedSetup(home, "Asia/Tokyo", { ...team, settings: [], set: ["orchestration.digestProject=~/code/app"] })).toBe(0);
    forget(home);
    expect(await unattendedSetup(home, "Europe/Lisbon", team)).toBe(2);
    await pushFromAnotherMachine(home, { "acme.region": "us" });
    expect(await unattendedSetup(home, "Europe/Lisbon", { ...team, set: ["acme.team=web", "orchestration.digestProject=~/code/web"] })).toBe(0);
    expect((await pushedAnswers(home)).settings).toEqual({ "acme.region": "us", "acme.team": "web", "context.repo": "nora/nora-hedge", "orchestration.digestProject": "~/code/web" });
  });

  test("stays out of the draft an older engine would resume as answers", async () => {
    const home = temp.make("home-");
    expect(await unattendedSetup(home, "Europe/Lisbon", { settings: [teamRegion, teamName] })).toBe(2);
    expect(machineFile(home).setup.draft.settings ?? {}).toEqual({});
  });

  test("an explicit answer on the resumed run wins over another machine's", async () => {
    const home = temp.make("home-");
    expect(await unattendedSetup(home, "Asia/Tokyo", { settings: [] })).toBe(0);
    forget(home);
    expect(await unattendedSetup(home, "Europe/Lisbon", { settings: [teamRegion, teamName] })).toBe(2);
    await pushFromAnotherMachine(home, { "posthog.region": "us" });
    expect(await unattendedSetup(home, "Europe/Lisbon", { settings: [teamRegion, teamName], set: ["posthog.team=web", "posthog.region=eu"] })).toBe(0);
    expect((await pushedAnswers(home)).settings).toEqual({ "posthog.region": "eu", "posthog.team": "web" });
  });
});

describe("a pack's name in setup", () => {
  test("is its title, or its capitalised name without one", () => {
    const packs = [{ dir: "/team/packs/posthog", manifest: { schema: 1 as const, name: "posthog", title: "PostHog", summary: "Team rules." } }, { dir: "/packs/memory", manifest: { schema: 1 as const, name: "memory", summary: "Memory." } }];
    expect(packList(["posthog", "memory", "later"], { packs } as Catalog)).toBe("PostHog, Memory, later");
  });
});

describe("the one-by-one pack picker", () => {
  async function oneByOne(saved: Draft, answers: string[]) {
    const lines: string[] = [];
    const draft: Draft = { ...saved };
    const queue = ["e", "2", ...answers];
    const terminal = { print: (line: string) => void lines.push(line), ask: async () => queue.shift() ?? "" };
    const catalog = { packs: await loadPacks(engineRoot), teamPacks: [], teamsKnown: true } as unknown as Catalog;
    await packsStep({ terminal, flags: parseSetupFlags([]), catalog, draft, defaultPlan: "claude", timeZone: undefined, answer: async (fields) => void Object.assign(draft, fields) }).run();
    return { packs: draft.packs, workflows: draft.workflows, output: lines.join("\n") };
  }
  const untilGateway = Array(8).fill("");

  test("offers a gateway that Hub carries as on, so keeping every answer keeps it on", async () => {
    const result = await oneByOne({ packs: ["pull-requests", "hub"], workflows: {} }, []);
    expect(result.output).toContain("  MCP gateway comes with Hub, so it stays on while Hub is on.");
    expect(result).toMatchObject({ packs: ["pull-requests", "hub"], workflows: {} });
  });

  test("keeps the gateway on when a pack the profile keeps, such as Security, needs it", async () => {
    const result = await oneByOne({ packs: ["pull-requests", "hub", "security"], workflows: {} }, [...untilGateway, "n"]);
    expect(result.output).toContain("  Security needs MCP gateway, so it is on too.");
    expect(result.output).not.toContain("turns its mcp-gateway workflow off");
    expect(result).toMatchObject({ packs: ["pull-requests", "hub", "security"], workflows: {} });
  });

  test("turns the gateway off when the person turns Hub on and declines the gateway in the same pass", async () => {
    const result = await oneByOne({ packs: ["pull-requests"], workflows: {} }, [...Array(7).fill(""), "y", "n"]);
    expect(result.output).toContain("  MCP gateway comes with Hub, so Hedge turns its mcp-gateway workflow off.");
    expect(result).toMatchObject({ packs: ["pull-requests", "hub"], workflows: { "mcp-gateway": false } });
  });

  test("turns a gateway that the profile switched off back on when the person says yes to it", async () => {
    const result = await oneByOne({ packs: ["pull-requests", "hub"], workflows: { "mcp-gateway": false } }, [...untilGateway, "y"]);
    expect(result.output).toContain("  MCP gateway comes with Hub, so it stays on while Hub is on.");
    expect(result).toMatchObject({ packs: ["pull-requests", "hub"], workflows: { "mcp-gateway": true } });
  });

  test("turns the gateway back on also when the profile lists it and switched it off", async () => {
    const result = await oneByOne({ packs: ["pull-requests", "hub", "mcp-gateway"], workflows: { "mcp-gateway": false } }, [...untilGateway, "y"]);
    expect(result).toMatchObject({ packs: ["pull-requests", "hub", "mcp-gateway"], workflows: { "mcp-gateway": true } });
  });

  test("turns a declined gateway off by its workflow when nothing needs it", async () => {
    const result = await oneByOne({ packs: ["pull-requests", "hub"], workflows: {} }, [...untilGateway, "n"]);
    expect(result.output).toContain("  MCP gateway comes with Hub, so Hedge turns its mcp-gateway workflow off.");
    expect(result).toMatchObject({ packs: ["pull-requests", "hub"], workflows: { "mcp-gateway": false } });
  });
});
