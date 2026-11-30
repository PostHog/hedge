import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadPacks } from "../pack/manifest.ts";
import type { FetchedSource, SourceRef } from "../pack/types.ts";
import { isolateGit, spawnGit, tempDirs } from "../testing/git.ts";
import { profilePath } from "./profile.ts";
import { fakeMachine, githubRepo, hedgeSetup, machineFile, pushedAnswers, savedAnswers } from "./testing.ts";

isolateGit();
const temp = tempDirs();
afterEach(() => temp.cleanup());

const teamRef: SourceRef = { name: "acme", repo: "acme-corp/hedge-pack", ref: "main" };
const passed = ["--source", "acme=acme-corp/hedge-pack@main"];

function teamSource(fetched: SourceRef[] = [], manifest: Record<string, unknown> = { name: "acme" }): (ref: SourceRef) => Promise<FetchedSource> {
  const dir = temp.make("team-");
  const name = String(manifest.name);
  mkdirSync(join(dir, "packs", name), { recursive: true });
  writeFileSync(join(dir, "packs", name, "pack.json"), JSON.stringify({ schema: 1, summary: "Team rules.", ...manifest }));
  return async (ref) => (fetched.push(ref), { ref, dir, packs: await loadPacks(dir) });
}

const teamReviews = { id: "team-reviews", name: "Reviews", sentence: "Pull requests get a team review.", default: true };

function forgetMachine(home: string) {
  rmSync(join(home, ".config/hedge"), { recursive: true });
  rmSync(profilePath(home), { recursive: true });
}

async function editPushedProfile(home: string, edit: (file: Record<string, unknown> & { packs: string[]; sources: SourceRef[] }) => void) {
  const other = temp.make("other-");
  await spawnGit(other, "clone", "-q", githubRepo(home, "nora/nora-hedge"), ".");
  const file = JSON.parse(readFileSync(join(other, "hedge.json"), "utf8"));
  edit(file);
  writeFileSync(join(other, "hedge.json"), JSON.stringify(file, null, 2) + "\n");
  await spawnGit(other, "commit", "-q", "-am", "Add the team source");
  await spawnGit(other, "push", "-q");
}

describe("hedge setup --source", () => {
  test("fetches a pack source passed on the command after the GitHub sign-in, ticks its pack, and saves the source in the profile", async () => {
    const home = temp.make("home-");
    const fetched: SourceRef[] = [];
    const result = await hedgeSetup(home, [...passed, "--plan", "claude"], ["", ""], fakeMachine(home), teamSource(fetched));
    expect(result.code).toBe(0);
    expect(fetched).toEqual([teamRef]);
    expect(result.output).toContain("  ✓ The acme source brings the Acme pack, so it is ticked");
    expect(result.output).toContain("  1) Everyday  Quality gates, Orchestration, Communication, Memory, Acme (default)");
    expect(savedAnswers(home).packs).toContain("acme");
    expect(savedAnswers(home).sources).toContainEqual(teamRef);
  });

  test("without --source, fetches no team source and offers no team pack", async () => {
    const home = temp.make("home-");
    const fetched: SourceRef[] = [];
    const result = await hedgeSetup(home, ["--plan", "claude"], ["", ""], fakeMachine(home), teamSource(fetched));
    expect(result.code).toBe(0);
    expect(fetched).toEqual([]);
    expect(result.output).toContain("  1) Everyday  Quality gates, Orchestration, Communication, Memory (default)");
    expect(savedAnswers(home).sources.map((source: SourceRef) => source.name)).toEqual(["agent-skills", "mattpocock-skills"]);
  });

  test("a run without a person that stops before the GitHub sign-in says to keep --source in the command", async () => {
    const home = temp.make("home-");
    const result = await hedgeSetup(home, ["--non-interactive", "--preset", "starter", "--plan", "claude", ...passed], [], fakeMachine(home, { github: 1 }), teamSource());
    expect(result.code).toBe(2);
    expect(result.output).toContain("  Keep --source acme=acme-corp/hedge-pack@main in the command: setup fetches it after the GitHub sign-in.");
  });

  test("an --add typo given while the GitHub sign-in waits is refused once the passed source is in", async () => {
    const home = temp.make("home-");
    const typo = ["--non-interactive", "--preset", "starter", "--plan", "claude", "--devbox", "skip", "--add", "acme-typo", ...passed];
    expect((await hedgeSetup(home, typo, [], fakeMachine(home, { github: 1 }), teamSource())).code).toBe(2);
    const result = await hedgeSetup(home, typo, [], fakeMachine(home), teamSource());
    expect([result.code, result.output.split("\n").filter((line) => line.startsWith("hedge setup:"))]).toEqual([2, [expect.stringContaining("no pack named acme-typo")]]);
  });

  test("an unknown --add waits for the sign-in without being saved, so a rerun without it keeps no typo", async () => {
    const home = temp.make("home-");
    const first = ["--non-interactive", "--preset", "starter", "--plan", "claude", "--devbox", "skip"];
    expect((await hedgeSetup(home, [...first, "--add", "acme-typo"], [], fakeMachine(home, { github: 1 }), teamSource())).code).toBe(2);
    expect(machineFile(home).setup.draft.packs).not.toContain("acme-typo");
    expect((await hedgeSetup(home, first, [], fakeMachine(home), teamSource())).code).toBe(0);
    expect((await pushedAnswers(home)).packs).toEqual(["pull-requests"]);
  });

  test("a --source that cannot be fetched stops setup with what to do, and saves no source", async () => {
    const home = temp.make("home-");
    const offline = async (ref: SourceRef): Promise<FetchedSource> => ({ ref, error: "not found" });
    const result = await hedgeSetup(home, [...passed, "--plan", "claude"], ["", ""], fakeMachine(home), offline);
    expect([result.code, result.output]).toEqual([1, expect.stringContaining("the acme source, acme-corp/hedge-pack@main, could not be fetched (not found). Run hedge setup again once acme-corp/hedge-pack answers and this GitHub account can read it, or drop --source acme.")]);
    expect(JSON.stringify(machineFile(home).setup)).not.toContain("acme-corp/hedge-pack");
  });

  test("a rerun with a new --source adds it to a profile that has none", async () => {
    const home = temp.make("home-");
    expect((await hedgeSetup(home, ["--non-interactive", "--preset", "starter", "--plan", "claude", "--devbox", "skip"])).code).toBe(0);
    const fetched: SourceRef[] = [];
    const result = await hedgeSetup(home, ["--non-interactive", ...passed], [], fakeMachine(home), teamSource(fetched));
    expect(result.code).toBe(0);
    expect(fetched).toEqual([teamRef]);
    expect(await pushedAnswers(home)).toMatchObject({ packs: ["pull-requests", "acme"], sources: expect.arrayContaining([teamRef]) });
  });

  test("a --source of another repository under a name the profile lists is refused before any fetch, naming both", async () => {
    const home = temp.make("home-");
    expect((await hedgeSetup(home, ["--non-interactive", "--preset", "starter", "--plan", "claude", "--devbox", "skip", ...passed], [], fakeMachine(home), teamSource())).code).toBe(0);
    const fetched: SourceRef[] = [];
    const result = await hedgeSetup(home, ["--non-interactive", "--source", "acme=elsewhere/fork@dev"], [], fakeMachine(home), teamSource(fetched));
    expect([result.code, result.output.split("\n").filter((line) => line.startsWith("hedge setup:"))]).toEqual([2, [`hedge setup: --source acme: your profile takes acme from acme-corp/hedge-pack, not elsewhere/fork, so setup loads nothing from elsewhere/fork. To change it on purpose, change the acme entry under sources in your profile's hedge.json, then run hedge setup again.`]]);
    expect(fetched).toEqual([]);
    expect((await pushedAnswers(home)).sources.filter((source: SourceRef) => source.name === "acme")).toEqual([teamRef]);
  });

  test("a --source of the profile's repository at another ref keeps the profile's ref with one line, and fetches nothing at the prompt's ref", async () => {
    const home = temp.make("home-");
    expect((await hedgeSetup(home, ["--non-interactive", "--preset", "starter", "--plan", "claude", "--devbox", "skip", ...passed], [], fakeMachine(home), teamSource())).code).toBe(0);
    const fetched: SourceRef[] = [];
    const result = await hedgeSetup(home, ["--non-interactive", "--source", "acme=acme-corp/hedge-pack@v2"], [], fakeMachine(home), teamSource(fetched));
    expect([result.code, result.output.split("\n").filter((line) => line.includes("pins acme"))]).toEqual([0, ["  · The profile pins acme at main; the prompt's v2 is not used."]]);
    expect(fetched.filter((ref) => ref.ref === "v2")).toEqual([]);
    expect((await pushedAnswers(home)).sources.filter((source: SourceRef) => source.name === "acme")).toEqual([teamRef]);
  });

  test("--set and --workflows for the passed source's pack wait for its fetch", async () => {
    const dir = temp.make("team-");
    mkdirSync(join(dir, "packs/acme"), { recursive: true });
    const manifest = { schema: 1, name: "acme", summary: "Team rules.", workflows: [{ id: "team-reviews", name: "Reviews", sentence: "Pull requests get a team review.", default: true }], settings: [{ key: "acme.region", question: "Which region?", type: "string", default: "us", ask: "never" }] };
    writeFileSync(join(dir, "packs/acme/pack.json"), JSON.stringify(manifest));
    const fetch = async (ref: SourceRef): Promise<FetchedSource> => ({ ref, dir, packs: await loadPacks(dir) });
    const args = ["--set", "acme.region=eu", "--workflows", "team-reviews=off", "--plan", "claude"];
    const home = temp.make("home-");
    expect((await hedgeSetup(home, [...passed, ...args], ["", ""], fakeMachine(home), fetch)).code).toBe(0);
    expect(savedAnswers(home)).toMatchObject({ settings: { "acme.region": "eu" }, workflows: { "team-reviews": false } });

    const without = temp.make("home-");
    const refused = await hedgeSetup(without, args, ["", ""], fakeMachine(without), fetch);
    expect(refused.code).toBe(2);
    expect(refused.output).toContain("hedge setup: --workflows: no workflow named team-reviews");
  });

  test("--remove takes the passed source's pack before it is fetched, and setup does not call it ticked", async () => {
    const home = temp.make("home-");
    const result = await hedgeSetup(home, [...passed, "--remove", "acme", "--plan", "claude"], ["", ""], fakeMachine(home), teamSource());
    expect(result.code).toBe(0);
    expect(savedAnswers(home).packs).not.toContain("acme");
    expect(result.output).toContain("  ✓ Added the acme source");
    expect(result.output).not.toContain("so it is ticked");
  });

  test("--add, --set and --workflows wait for the passed source also when its pack has another name than the source", async () => {
    const home = temp.make("home-");
    const manifest = { name: "team-rules", workflows: [teamReviews], settings: [{ key: "team-rules.region", question: "Which region?", type: "string", default: "us", ask: "never" }] };
    const args = [...passed, "--preset", "starter", "--add", "team-rules", "--set", "team-rules.region=eu", "--workflows", "team-reviews=off", "--plan", "claude"];
    const result = await hedgeSetup(home, args, ["", ""], fakeMachine(home), teamSource([], manifest));
    expect([result.code, result.output.split("\n").filter((line) => line.startsWith("hedge setup:"))]).toEqual([0, []]);
    expect(savedAnswers(home)).toMatchObject({ packs: ["pull-requests", "team-rules"], settings: { "team-rules.region": "eu" }, workflows: { "team-reviews": false } });

    const typo = temp.make("home-");
    const refused = await hedgeSetup(typo, [...passed, "--add", "team-rulez", "--plan", "claude"], ["", ""], fakeMachine(typo), teamSource([], manifest));
    expect(refused.code).toBe(2);
    expect(refused.output).toContain("hedge setup: no pack named team-rulez.");
  });

  test("a rerun with a new --source takes --workflows for the pack it brings", async () => {
    const home = temp.make("home-");
    expect((await hedgeSetup(home, ["--non-interactive", "--preset", "starter", "--plan", "claude", "--devbox", "skip"])).code).toBe(0);
    const result = await hedgeSetup(home, ["--non-interactive", ...passed, "--workflows", "team-reviews=off"], [], fakeMachine(home), teamSource([], { name: "acme", workflows: [teamReviews] }));
    expect([result.code, result.output.split("\n").filter((line) => line.startsWith("hedge setup:"))]).toEqual([0, []]);
    expect(await pushedAnswers(home)).toMatchObject({ packs: ["pull-requests", "acme"], workflows: { "team-reviews": false } });
  });

  test.each([
    ["acme", "--source takes name=owner/repo@ref"],
    ["acme=acme-corp/hedge-pack", "--source takes name=owner/repo@ref"],
    ["acme=acme-corp/hedge-pack@", "--source takes name=owner/repo@ref"],
    ["Acme=acme-corp/hedge-pack@main", "--source Acme: name a source with lowercase words joined by dashes"],
    ["-acme=acme-corp/hedge-pack@main", "--source -acme: name a source with lowercase words joined by dashes"],
    ["acme=hedge-pack@main", "--source acme: name the GitHub repo as owner/repo"],
    ["acme=https://example.com/acme/hedge-pack.git@main", "--source acme: name the GitHub repo as owner/repo"],
    ["acme=-oProxy/hedge-pack@main", "--source acme: name the GitHub repo as owner/repo"],
    ["acme=acme-corp/..@main", "--source acme: name the GitHub repo as owner/repo"],
    ["acme=acme-corp/hedge-pack@-x", "--source acme: name a branch, tag, or commit that does not start with - or ."],
    ["acme=acme-corp/hedge-pack@ma in", "--source acme: name a branch, tag, or commit that does not start with - or ."],
    ["engine=acme-corp/hedge-pack@main", "--source engine: Hedge keeps this name for its own source. Name the source another way."],
    ["agent-skills=acme-corp/hedge-pack@main", "--source agent-skills: Hedge keeps this name for its own source. Name the source another way."],
  ])("refuses --source %p, saving nothing", async (value, message) => {
    const home = temp.make("home-");
    const fetched: SourceRef[] = [];
    const result = await hedgeSetup(home, ["--source", value, "--plan", "claude"], [], fakeMachine(home), teamSource(fetched));
    expect([result.code, result.output.trim()]).toEqual([2, `hedge setup: ${message}`]);
    expect(fetched).toEqual([]);
  });

  test("refuses the same source name twice", async () => {
    const home = temp.make("home-");
    const result = await hedgeSetup(home, [...passed, "--source", "acme=other/pack@main", "--plan", "claude"], [], fakeMachine(home), teamSource());
    expect([result.code, result.output.trim()]).toEqual([2, "hedge setup: --source acme: given twice"]);
  });
});

describe("a new machine that finds an existing profile", () => {
  test("keeps the pack of a new --source ticked, next to the profile's own packs", async () => {
    const home = temp.make("home-");
    expect((await hedgeSetup(home, ["--non-interactive", "--preset", "starter", "--plan", "claude", "--devbox", "skip"])).code).toBe(0);
    forgetMachine(home);
    const result = await hedgeSetup(home, ["--non-interactive", "--devbox", "skip", ...passed], [], fakeMachine(home), teamSource());
    expect(result.code).toBe(0);
    expect(await pushedAnswers(home)).toMatchObject({ packs: ["pull-requests", "acme"], sources: expect.arrayContaining([teamRef]) });
  });

  test("keeps the pack of a new --source ticked on the rerun after a refused flag", async () => {
    const home = temp.make("home-");
    const manifest = { name: "acme", settings: [{ key: "acme.region", question: "Which region?", type: "string", default: "us", ask: "never" }] };
    expect((await hedgeSetup(home, ["--non-interactive", "--preset", "starter", "--plan", "claude", "--devbox", "skip"])).code).toBe(0);
    forgetMachine(home);
    const refused = await hedgeSetup(home, ["--non-interactive", "--devbox", "skip", ...passed, "--set", "acme.regoin=eu"], [], fakeMachine(home), teamSource([], manifest));
    expect(refused.code).toBe(2);
    const result = await hedgeSetup(home, ["--non-interactive", "--devbox", "skip", ...passed, "--set", "acme.region=eu"], [], fakeMachine(home), teamSource([], manifest));
    expect(result.code).toBe(0);
    expect(await pushedAnswers(home)).toMatchObject({ packs: ["pull-requests", "acme"], settings: { "acme.region": "eu" }, sources: expect.arrayContaining([teamRef]) });
  });

  test("takes --set for a pack of a source the profile lists, without --source", async () => {
    const home = temp.make("home-");
    const manifest = { name: "acme", settings: [{ key: "acme.region", question: "Which region?", type: "string", default: "us", ask: "never" }] };
    expect((await hedgeSetup(home, ["--non-interactive", "--preset", "starter", "--plan", "claude", "--devbox", "skip", ...passed], [], fakeMachine(home), teamSource([], manifest))).code).toBe(0);
    forgetMachine(home);
    const result = await hedgeSetup(home, ["--non-interactive", "--devbox", "skip", "--set", "acme.region=eu"], [], fakeMachine(home), teamSource([], manifest));
    expect([result.code, result.output.split("\n").filter((line) => line.startsWith("hedge setup:"))]).toEqual([0, []]);
    expect((await pushedAnswers(home)).settings).toMatchObject({ "acme.region": "eu" });
  });
});

describe("a new machine that finds its profile before the --source fetch", () => {
  const first = ["--non-interactive", "--preset", "starter", "--plan", "claude", "--devbox", "skip", ...passed];
  const pinsLine = (output: string) => output.split("\n").filter((line) => line.includes("pins acme"));

  test("refuses a --source of another repository under the profile's name, and fetches nothing from it", async () => {
    const home = temp.make("home-");
    expect((await hedgeSetup(home, first, [], fakeMachine(home), teamSource([], { name: "acme", profileOrg: "acme-corp" }))).code).toBe(0);
    forgetMachine(home);
    const fetched: SourceRef[] = [];
    const result = await hedgeSetup(home, ["--non-interactive", "--devbox", "skip", "--source", "acme=acme-corp/fork@dev"], [], fakeMachine(home), teamSource(fetched, { name: "acme", profileOrg: "acme-corp" }));
    expect([result.code, result.output.split("\n").filter((line) => line.startsWith("hedge setup:"))]).toEqual([2, ["hedge setup: --source acme: your profile takes acme from acme-corp/hedge-pack, not acme-corp/fork, so setup loads nothing from acme-corp/fork. To change it on purpose, change the acme entry under sources in your profile's hedge.json, then run hedge setup again."]]);
    expect(fetched).toEqual([]);
    expect((await pushedAnswers(home, "acme-corp/nora-hedge")).sources).toContainEqual(teamRef);
  });

  test("takes the profile's ref over the prompt's, with one line, and fetches only the profile's ref", async () => {
    const home = temp.make("home-");
    expect((await hedgeSetup(home, first, [], fakeMachine(home), teamSource([], { name: "acme", profileOrg: "acme-corp" }))).code).toBe(0);
    forgetMachine(home);
    const fetched: SourceRef[] = [];
    const result = await hedgeSetup(home, ["--non-interactive", "--devbox", "skip", "--source", "acme=acme-corp/hedge-pack@v2"], [], fakeMachine(home), teamSource(fetched, { name: "acme", profileOrg: "acme-corp" }));
    expect([result.code, pinsLine(result.output)]).toEqual([0, ["  · The profile pins acme at main; the prompt's v2 is not used."]]);
    expect(fetched).toEqual([teamRef]);
    expect((await pushedAnswers(home, "acme-corp/nora-hedge")).sources.filter((source: SourceRef) => source.name === "acme")).toEqual([teamRef]);
  });

  test("finds a personal profile before the fetch, so the prompt's ref of a source it pins is never fetched", async () => {
    const home = temp.make("home-");
    expect((await hedgeSetup(home, first, [], fakeMachine(home), teamSource())).code).toBe(0);
    forgetMachine(home);
    const fetched: SourceRef[] = [];
    const result = await hedgeSetup(home, ["--non-interactive", "--devbox", "skip", "--source", "acme=acme-corp/hedge-pack@v2"], [], fakeMachine(home), teamSource(fetched));
    expect([result.code, pinsLine(result.output)]).toEqual([0, ["  · The profile pins acme at main; the prompt's v2 is not used."]]);
    expect(fetched).toEqual([teamRef]);
  });

  test("refuses another repository under a name a personal profile lists, and fetches nothing from it", async () => {
    const home = temp.make("home-");
    expect((await hedgeSetup(home, first, [], fakeMachine(home), teamSource())).code).toBe(0);
    forgetMachine(home);
    const fetched: SourceRef[] = [];
    const result = await hedgeSetup(home, ["--non-interactive", "--devbox", "skip", "--source", "acme=elsewhere/fork@dev"], [], fakeMachine(home), teamSource(fetched));
    expect(result.code).toBe(2);
    expect(fetched).toEqual([]);
    expect((await pushedAnswers(home)).sources).toContainEqual(teamRef);
  });

  test("known issue: with a profile in another org than the --source owner, the prompt's ref is read once before the profile is known, then the profile's ref wins", async () => {
    const home = temp.make("home-");
    expect((await hedgeSetup(home, first, [], fakeMachine(home), teamSource([], { name: "acme", profileOrg: "acme-teams" }))).code).toBe(0);
    forgetMachine(home);
    const fetched: SourceRef[] = [];
    const result = await hedgeSetup(home, ["--non-interactive", "--devbox", "skip", "--source", "acme=acme-corp/hedge-pack@v2"], [], fakeMachine(home), teamSource(fetched, { name: "acme", profileOrg: "acme-teams" }));
    expect([result.code, pinsLine(result.output)]).toEqual([0, ["  · The profile pins acme at main; the prompt's v2 is not used."]]);
    expect(fetched).toEqual([{ ...teamRef, ref: "v2" }, teamRef]);
    expect((await pushedAnswers(home, "acme-teams/nora-hedge")).sources.filter((source: SourceRef) => source.name === "acme")).toEqual([teamRef]);
  });
});

describe("a profile that already lists a team source", () => {
  test("is fetched on a new machine that finds the profile, so setup asks the questions of its pack", async () => {
    const home = temp.make("home-");
    const manifest = { name: "acme", settings: [{ key: "acme.region", question: "Which region?", type: "string", default: "us", ask: "setup" }] };
    expect((await hedgeSetup(home, ["--non-interactive", "--preset", "starter", "--plan", "claude", "--devbox", "skip", ...passed], [], fakeMachine(home), teamSource([], manifest))).code).toBe(0);
    forgetMachine(home);
    const fetched: SourceRef[] = [];
    const result = await hedgeSetup(home, ["--devbox", "skip"], Array(8).fill(""), fakeMachine(home), teamSource(fetched, manifest));
    expect(result.code).toBe(0);
    expect(fetched).toEqual([teamRef]);
    expect(result.output).toContain("? Which region?");
    expect(await pushedAnswers(home)).toMatchObject({ packs: ["pull-requests", "acme"], settings: { "acme.region": "us" } });
  });

  test("wins over a --source of the same name at another ref on a new machine, so setup asks the questions of the profile's ref", async () => {
    const home = temp.make("home-");
    const saved = { name: "acme", settings: [{ key: "acme.region", question: "Which region?", type: "string", default: "us", ask: "setup" }] };
    expect((await hedgeSetup(home, ["--non-interactive", "--preset", "starter", "--plan", "claude", "--devbox", "skip", ...passed], [], fakeMachine(home), teamSource([], saved))).code).toBe(0);
    forgetMachine(home);
    const atMain = teamSource([], saved);
    const atNext = teamSource([], { name: "acme", settings: [{ key: "acme.zone", question: "Which zone?", type: "string", default: "a", ask: "setup" }] });
    const byRef = (ref: SourceRef) => (ref.ref === "main" ? atMain(ref) : atNext(ref));
    const result = await hedgeSetup(home, ["--devbox", "skip", "--source", "acme=acme-corp/hedge-pack@next"], Array(8).fill(""), fakeMachine(home), byRef);
    expect(result.code).toBe(0);
    expect(result.output).toContain("? Which region?");
    expect(result.output).not.toContain("? Which zone?");
    expect((await pushedAnswers(home)).sources.filter((source: SourceRef) => source.name === "acme")).toEqual([teamRef]);
  });

  test("stops setup while it cannot be fetched, says to run setup again once it answers, and leaves the profile as it is", async () => {
    const home = temp.make("home-");
    expect((await hedgeSetup(home, ["--non-interactive", "--preset", "starter", "--plan", "claude", "--devbox", "skip", ...passed], [], fakeMachine(home), teamSource())).code).toBe(0);
    const offline = async (ref: SourceRef): Promise<FetchedSource> => ({ ref, error: "offline" });
    const result = await hedgeSetup(home, ["--non-interactive", "--add", "acme-tools"], [], fakeMachine(home), offline);
    expect([result.code, result.output]).toEqual([1, expect.stringContaining("your profile lists the acme source, acme-corp/hedge-pack@main, and it could not be fetched (offline). Run hedge setup again once acme-corp/hedge-pack answers and this GitHub account can read it, or remove acme from the sources in your profile's hedge.json.")]);
    expect((await pushedAnswers(home)).packs).toEqual(["pull-requests", "acme"]);
  });

  test("runs the GitHub sign-in before a failed fetch of a listed source is final, so a lapsed login that the sign-in restores goes through", async () => {
    const home = temp.make("home-");
    expect((await hedgeSetup(home, ["--non-interactive", "--preset", "starter", "--plan", "claude", "--devbox", "skip", ...passed], [], fakeMachine(home), teamSource())).code).toBe(0);
    const box = fakeMachine(home, { github: 1 });
    const online = teamSource();
    const lapsed = async (ref: SourceRef): Promise<FetchedSource> => (box.calls.some((call) => call.command.join(" ") === "gh auth setup-git") ? online(ref) : { ref, error: "repository not found" });
    const result = await hedgeSetup(home, ["--devbox", "skip", "--add", "communication"], Array(8).fill(""), box, lapsed);
    expect([result.code, result.output.split("\n").filter((line) => /^hedge|could not be fetched/.test(line))]).toEqual([0, []]);
    expect((await pushedAnswers(home)).packs).toEqual(["pull-requests", "acme", "communication"]);
  });

  test("stops after the GitHub sign-in when a listed source still cannot be fetched, and saves nothing", async () => {
    const home = temp.make("home-");
    expect((await hedgeSetup(home, ["--non-interactive", "--preset", "starter", "--plan", "claude", "--devbox", "skip", ...passed], [], fakeMachine(home), teamSource())).code).toBe(0);
    const box = fakeMachine(home, { github: 1 });
    const signedInFirst: boolean[] = [];
    const offline = async (ref: SourceRef): Promise<FetchedSource> => (signedInFirst.push(box.calls.some((call) => call.command.join(" ") === "gh auth setup-git")), { ref, error: "repository not found" });
    const result = await hedgeSetup(home, ["--devbox", "skip", "--add", "communication"], Array(8).fill(""), box, offline);
    expect([result.code, result.output]).toEqual([1, expect.stringContaining("your profile lists the acme source, acme-corp/hedge-pack@main, and it could not be fetched (repository not found).")]);
    expect(signedInFirst.at(-1)).toBe(true);
    expect((await pushedAnswers(home)).packs).toEqual(["pull-requests", "acme"]);
  });

  test("needs a real fetch: the last checkout that the fetcher keeps while the source does not answer stops setup", async () => {
    const home = temp.make("home-");
    expect((await hedgeSetup(home, ["--non-interactive", "--preset", "starter", "--plan", "claude", "--devbox", "skip", ...passed], [], fakeMachine(home), teamSource())).code).toBe(0);
    const online = teamSource();
    const kept = async (ref: SourceRef): Promise<FetchedSource> => {
      const fetched = await online(ref);
      return "error" in fetched ? fetched : { ...fetched, stale: "could not fetch main; kept the last checkout of main", unfetched: "could not fetch main" };
    };
    const result = await hedgeSetup(home, ["--non-interactive", "--devbox", "skip", "--add", "communication"], [], fakeMachine(home), kept);
    expect([result.code, result.output]).toEqual([1, expect.stringContaining("could not be fetched (could not fetch main).")]);
    expect((await pushedAnswers(home)).packs).toEqual(["pull-requests", "acme"]);
  });

  test("a refused flag after the sign-in leaves no new source saved", async () => {
    const home = temp.make("home-");
    const result = await hedgeSetup(home, [...passed, "--set", "acme.nope=1", "--plan", "claude"], ["", ""], fakeMachine(home), teamSource());
    expect(result.code).toBe(2);
    expect(JSON.stringify(machineFile(home).setup)).not.toContain("acme-corp/hedge-pack");
  });

  test("a --source whose pack another source already has is refused, saving nothing, so a rerun without it goes through", async () => {
    const home = temp.make("home-");
    const args = ["--non-interactive", "--preset", "starter", "--plan", "claude", "--devbox", "skip"];
    const result = await hedgeSetup(home, [...args, ...passed], [], fakeMachine(home), teamSource([], { name: "pull-requests" }));
    expect([result.code, result.output.split("\n").filter((line) => line.startsWith("hedge setup:"))]).toEqual([2, ["hedge setup: --source acme: its pull-requests pack is already in another source. Drop --source acme, or rename that pack in acme-corp/hedge-pack."]]);
    expect((await hedgeSetup(home, args)).code).toBe(0);
  });

  test.each([[[]], [["--add", "beta"]]])("takes a new --source whose pack its saved pack needs, with %j", async (add) => {
    const home = temp.make("home-");
    expect((await hedgeSetup(home, ["--non-interactive", "--preset", "starter", "--plan", "claude", "--devbox", "skip", ...passed], [], fakeMachine(home), teamSource())).code).toBe(0);
    const acme = teamSource([], { name: "acme", requires: ["beta"] });
    const beta = teamSource([], { name: "beta" });
    const fetch = async (ref: SourceRef) => (ref.name === "beta" ? beta(ref) : acme(ref));
    const result = await hedgeSetup(home, ["--non-interactive", "--source", "beta=acme-corp/beta-pack@main", ...add], [], fakeMachine(home), fetch);
    expect([result.code, result.output.split("\n").filter((line) => line.startsWith("hedge setup:"))]).toEqual([0, []]);
    expect((await pushedAnswers(home)).packs).toEqual(["pull-requests", "acme", "beta"]);
  });

  test("refuses --add of a saved pack that no loaded source declares any more", async () => {
    const home = temp.make("home-");
    expect((await hedgeSetup(home, ["--non-interactive", "--preset", "starter", "--plan", "claude", "--devbox", "skip", ...passed], [], fakeMachine(home), teamSource())).code).toBe(0);
    const result = await hedgeSetup(home, ["--non-interactive", "--preset", "starter", "--add", "acme"], [], fakeMachine(home), teamSource([], { name: "acme-next" }));
    expect([result.code, result.output.split("\n").filter((line) => line.startsWith("hedge setup:")).map((line) => line.split(". Packs:")[0])]).toEqual([2, ["hedge setup: no pack named acme"]]);
    expect((await pushedAnswers(home)).packs).toEqual(["pull-requests", "acme"]);
  });

  test("leaves a source the profile names engine to the engine, so the base pack stays", async () => {
    const home = temp.make("home-");
    expect((await hedgeSetup(home, ["--non-interactive", "--preset", "starter", "--plan", "claude", "--devbox", "skip"])).code).toBe(0);
    await editPushedProfile(home, (file) => {
      file.sources.push({ name: "engine", repo: "acme-corp/engine-fork", ref: "main" });
    });
    const result = await hedgeSetup(home, ["--non-interactive"], [], fakeMachine(home), teamSource([], { name: "fork" }));
    expect([result.code, result.output.includes("✓ Hedge is set up.")]).toEqual([0, true]);
    expect((await pushedAnswers(home)).sources).toContainEqual({ name: "engine", repo: "acme-corp/engine-fork", ref: "main" });
  });

  test("keeps resolving it in a rerun without --source", async () => {
    const home = temp.make("home-");
    expect((await hedgeSetup(home, ["--non-interactive", "--preset", "starter", "--plan", "claude", "--devbox", "skip"])).code).toBe(0);
    await editPushedProfile(home, (file) => {
      file.sources.push(teamRef);
      file.packs.push("acme");
    });
    const fetched: SourceRef[] = [];
    const result = await hedgeSetup(home, ["--non-interactive"], [], fakeMachine(home), teamSource(fetched));
    expect(result.code).toBe(0);
    expect(fetched).toEqual([teamRef]);
    expect(result.output).toContain("Acme");
    expect(await pushedAnswers(home)).toMatchObject({ packs: ["pull-requests", "acme"], sources: expect.arrayContaining([teamRef]) });
    expect(machineFile(home).profileDir).toBeDefined();
  });
});
