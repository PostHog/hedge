import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../cli.ts";
import { loadPacks } from "../pack/manifest.ts";
import type { FetchedSource, PackSetting, SourceRef } from "../pack/types.ts";
import { isolateGit, spawnGit, tempDirs } from "../testing/git.ts";
import { parseSetupFlags } from "./flags.ts";
import { profilePath } from "./profile.ts";
import { packList, settingSteps, type Catalog, type Draft } from "./questions.ts";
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
  const context = { terminal, flags: parseSetupFlags(args), catalog: {} as Catalog, draft, timeZone, home: temp.make("home-"), answer: async (fields: Draft) => void Object.assign(draft, fields) };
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
    expect(Object.keys(pushed).sort()).toEqual(["engine", "migrations", "packs", "plan", "schema", "settings", "sources", "workflows"]);
  });

  test("gives way there too when a devbox setting is pushed after the profile is saved", async () => {
    const home = temp.make("home-");
    const team = { settings: [{ ...region, key: "acme.region" }, { ...teamName, key: "acme.team" }], pack: "acme", picks: ["--preset", "everyday", "--workflows", "pr-digest=on", "--devbox", "node-1"] };
    expect(await unattendedSetup(home, "Asia/Tokyo", { ...team, settings: [], set: ["orchestration.loopProject=~/code/app"] })).toBe(0);
    forget(home);
    expect(await unattendedSetup(home, "Europe/Lisbon", team)).toBe(2);
    await pushFromAnotherMachine(home, { "acme.region": "us" });
    expect(await unattendedSetup(home, "Europe/Lisbon", { ...team, set: ["acme.team=web", "orchestration.loopProject=~/code/web"] })).toBe(0);
    expect((await pushedAnswers(home)).settings).toEqual({ "acme.region": "us", "acme.team": "web", "context.repo": "nora/nora-hedge", "orchestration.loopProject": "~/code/web" });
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

describe("the hub's Coder address", () => {
  const coderUrl = async () => (await loadPacks(engineRoot)).flatMap((pack) => pack.manifest.settings ?? []).find((setting) => setting.key === "hub.coderUrl")!;

  async function askCoderUrl(home: string, args: string[] = [], draft: Draft = {}) {
    const lines: string[] = [];
    const asked: string[] = [];
    const terminal = { print: (line: string) => void lines.push(line), ask: async (prompt: string) => (asked.push(prompt), "https://typed.example.com") };
    const context = { terminal, flags: parseSetupFlags(args), catalog: {} as Catalog, draft, timeZone: "UTC", home, answer: async (fields: Draft) => void Object.assign(draft, fields) };
    const outcome = await settingSteps(context, [await coderUrl()])[0]!.run();
    return { outcome, asked, draft, output: lines.join("\n") };
  }

  const signedIn = (url: string) => {
    const home = temp.make("home-");
    mkdirSync(join(home, ".config/coderv2"), { recursive: true });
    writeFileSync(join(home, ".config/coderv2/url"), url);
    return home;
  };

  test("is not asked when the Coder CLI is signed in, and comes from its url file", async () => {
    const result = await askCoderUrl(signedIn("https://coder.example.com\n"));
    expect(result.asked).toEqual([]);
    expect(result.draft).toEqual({ settings: { "hub.coderUrl": "https://coder.example.com" }, inferred: ["hub.coderUrl"] });
    expect(result.output).toContain("✓ https://coder.example.com (from ~/.config/coderv2/url)");
  });

  test("takes a bare address, with a port and without a trailing slash", async () => {
    expect((await askCoderUrl(signedIn("http://coder.internal/\n"))).draft.settings).toEqual({ "hub.coderUrl": "http://coder.internal" });
    expect((await askCoderUrl(signedIn("https://coder.example.com:8443\n"))).draft.settings).toEqual({ "hub.coderUrl": "https://coder.example.com:8443" });
    for (const line of ["http://0xabc", "https://1234", "https://Coder.Example.com:443"]) expect((await askCoderUrl(signedIn(`${line}\n`))).draft.settings).toEqual({ "hub.coderUrl": line });
  });

  test("is not asked in an unattended setup either", async () => {
    const result = await askCoderUrl(signedIn("https://coder.example.com\n"), ["--non-interactive"]);
    expect(result.outcome).toBeUndefined();
    expect(result.draft.settings).toEqual({ "hub.coderUrl": "https://coder.example.com" });
  });

  test("keeps a saved answer in an unattended setup without reading the url file", async () => {
    const home = temp.make("home-");
    mkdirSync(join(home, ".config/coderv2/url"), { recursive: true });
    const result = await askCoderUrl(home, ["--non-interactive"], { settings: { "hub.coderUrl": "https://saved.example.com" } });
    expect(result.outcome).toBeUndefined();
    expect(result.output).toContain("✓ https://saved.example.com");
  });

  test("is still asked without a url file that holds a bare web address, and prints nothing of the file", async () => {
    const unreadable = temp.make("home-");
    mkdirSync(join(unreadable, ".config/coderv2/url"), { recursive: true });
    for (const home of [temp.make("home-"), signedIn("\n"), signedIn("not an address\n"), signedIn("ftp://coder.example.com\n"), unreadable, ...["https://coder.example.com//", "https://coder.example.com/cli-auth", "https://coder.example.com/?source=cli", "https://coder.example.com#", "https://me:pretend@coder.example.com", "https://co\tder.example.com", "https:coder.example.com", "https://coder.example.com:65536"].map((line) => signedIn(`${line}\n`))]) {
      const result = await askCoderUrl(home);
      expect(result.asked).toEqual(["Type a value: "]);
      expect(result.output).not.toContain("pretend");
      expect(result.draft.settings).toEqual({ "hub.coderUrl": "https://typed.example.com" });
      expect((await askCoderUrl(home, ["--non-interactive"])).outcome).toBe("unanswered");
    }
  });
});
