import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadPacks } from "../pack/manifest.ts";
import type { FetchedSource, SourceRef } from "../pack/types.ts";
import { isolateGit, spawnGit, tempDirs } from "../testing/git.ts";
import { fakeMachine, githubRepo, hedgeSetup, machineFile, pushedAnswers, savedAnswers } from "./testing.ts";

isolateGit();
const temp = tempDirs();
afterEach(() => temp.cleanup());

const teamRef: SourceRef = { name: "acme", repo: "acme-corp/hedge-pack", ref: "main" };
const passed = ["--source", "acme=acme-corp/hedge-pack@main"];

function teamSource(fetched: SourceRef[] = []): (ref: SourceRef) => Promise<FetchedSource> {
  const dir = temp.make("team-");
  mkdirSync(join(dir, "packs/acme"), { recursive: true });
  writeFileSync(join(dir, "packs/acme/pack.json"), JSON.stringify({ schema: 1, name: "acme", summary: "Team rules." }));
  return async (ref) => (fetched.push(ref), { ref, dir, packs: await loadPacks(dir) });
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

  test("a source that cannot be fetched is named, and setup goes on without it", async () => {
    const home = temp.make("home-");
    const offline = async (ref: SourceRef): Promise<FetchedSource> => ({ ref, error: "could not fetch main from acme-corp/hedge-pack: not found" });
    const result = await hedgeSetup(home, [...passed, "--plan", "claude"], ["", ""], fakeMachine(home), offline);
    expect(result.code).toBe(0);
    expect(result.output).toContain("  · The acme source from acme-corp/hedge-pack could not be fetched (could not fetch main from acme-corp/hedge-pack: not found). Setup goes on without it.");
    expect(savedAnswers(home).sources.map((source: SourceRef) => source.name)).toEqual(["agent-skills", "mattpocock-skills"]);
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

  test("a --source whose name the profile already lists leaves the profile's source as it is, also while that source cannot be fetched", async () => {
    const home = temp.make("home-");
    expect((await hedgeSetup(home, ["--non-interactive", "--preset", "starter", "--plan", "claude", "--devbox", "skip", ...passed], [], fakeMachine(home), teamSource())).code).toBe(0);
    const fetched: SourceRef[] = [];
    const offline = async (ref: SourceRef): Promise<FetchedSource> => (fetched.push(ref), { ref, error: "offline" });
    const result = await hedgeSetup(home, ["--non-interactive", "--source", "acme=elsewhere/fork@dev"], [], fakeMachine(home), offline);
    expect(result.code).toBe(0);
    expect(fetched).toEqual([teamRef]);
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

  test("--remove takes the passed source's pack before it is fetched", async () => {
    const home = temp.make("home-");
    const result = await hedgeSetup(home, [...passed, "--remove", "acme", "--plan", "claude"], ["", ""], fakeMachine(home), teamSource());
    expect(result.code).toBe(0);
    expect(savedAnswers(home).packs).not.toContain("acme");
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

describe("a profile that already lists a team source", () => {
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
