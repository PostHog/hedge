import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadPacks } from "../pack/manifest.ts";
import type { FetchedSource, SourceRef } from "../pack/types.ts";
import { isolateGit, spawnGit, tempDirs } from "../testing/git.ts";
import { fetchSource, repoKey, repoUrl } from "../pack/sources.ts";
import { profilePath } from "./profile.ts";
import { sourceCache } from "./setup.ts";
import { engineRoot, fakeMachine, githubRepo, hedgeSetup, machineFile, pushedAnswers } from "./testing.ts";

isolateGit();
const temp = tempDirs();
afterEach(() => temp.cleanup());

const team = ["--team", "acme/team-pack"];
const teamRef = { name: "acme", repo: "acme/team-pack", ref: "main" };
const quiet = ["--non-interactive", "--plan", "claude"];
const inOrg = ["--set", "base.profileOwner=org"];
const personalLine = "  If your team gave you a setup command, run that instead.";

const acmePack = {
  schema: 1,
  name: "acme",
  summary: "Team rules.",
  profileOrg: "acme",
  settings: [{ key: "acme.handle", question: "What is your team handle?", type: "string", ask: "setup", optional: true }],
  workflows: [{ id: "acme-reviews", name: "Team reviews", default: true, sentence: "Agents ask the team for reviews." }],
};
const betaPack = { schema: 1, name: "beta", summary: "Other team rules.", workflows: [{ id: "beta-reviews", name: "Beta reviews", default: true, sentence: "Agents ask beta for reviews." }] };

type Served = Record<string, Array<{ name: string }>>;

function teamSource(repos: Served = { [teamRef.repo]: [acmePack] }): (ref: SourceRef) => Promise<FetchedSource> {
  const dirs = new Map<string, string>();
  for (const [repo, packs] of Object.entries(repos)) {
    const dir = temp.make("team-");
    mkdirSync(join(dir, "packs"));
    for (const pack of packs) {
      mkdirSync(join(dir, "packs", pack.name));
      writeFileSync(join(dir, "packs", pack.name, "pack.json"), JSON.stringify(pack));
    }
    dirs.set(repoKey(repo), dir);
  }
  return async (ref) => {
    const dir = dirs.get(repoKey(ref.repo));
    return dir ? { ref, dir, packs: await loadPacks(dir) } : { ref, error: `${ref.repo} not found` };
  };
}

const unreachable = async (ref: SourceRef): Promise<FetchedSource> => ({ ref, error: "repository not found" });

const run = (home: string, args: string[], fetch = teamSource(), replies: string[] = []) => hedgeSetup(home, args, replies, fakeMachine(home), fetch);

function editSources(home: string, change: (source: SourceRef) => SourceRef) {
  const profile = join(profilePath(home), "hedge.json");
  const saved = JSON.parse(readFileSync(profile, "utf8"));
  writeFileSync(profile, JSON.stringify({ ...saved, sources: saved.sources.map(change) }, null, 2) + "\n");
}

async function cacheTeam(home: string, packs: Array<{ name: string }>, servedRef?: string) {
  const dir = join(sourceCache(home), teamRef.name);
  mkdirSync(join(dir, "packs"), { recursive: true });
  for (const pack of packs) {
    mkdirSync(join(dir, "packs", pack.name));
    writeFileSync(join(dir, "packs", pack.name, "pack.json"), JSON.stringify(pack));
  }
  await spawnGit(dir, "init", "-q");
  await spawnGit(dir, "add", "-A");
  await spawnGit(dir, "commit", "-q", "--allow-empty", "-m", "cached");
  const commit = await spawnGit(dir, "rev-parse", "HEAD");
  const asked = servedRef ? { ref: servedRef, asked: teamRef.ref } : { ref: teamRef.ref };
  writeFileSync(join(dir, ".git", "hedge-source.json"), JSON.stringify({ repo: repoUrl(teamRef.repo), commit, ...asked }));
}

function newMachine(home: string) {
  rmSync(join(home, ".config/hedge"), { recursive: true });
  rmSync(profilePath(home), { recursive: true });
}

describe("hedge setup --team", () => {
  test("a fresh machine with the flag finds the profile in the team's org and keeps its packs", async () => {
    const home = temp.make("home-");
    const first = await run(home, [...quiet, ...team, "--preset", "starter", ...inOrg]);
    expect(first.code).toBe(0);
    expect(await pushedAnswers(home, "acme/nora-hedge")).toMatchObject({ packs: ["pull-requests", "acme"], sources: expect.arrayContaining([teamRef]) });

    newMachine(home);
    const fresh = await run(home, [...quiet, ...team]);
    expect(fresh.code).toBe(0);
    expect(fresh.output).toContain("  ✓ Reusing your repo acme/nora-hedge");
    expect(fresh.output).not.toContain(personalLine);
    expect(existsSync(githubRepo(home, "nora/nora-hedge"))).toBe(false);
    expect(await pushedAnswers(home, "acme/nora-hedge")).toMatchObject({ packs: ["pull-requests", "acme"], sources: expect.arrayContaining([teamRef]) });
  });

  test("a rerun without the flag keeps the team source and its pack", async () => {
    const home = temp.make("home-");
    expect((await run(home, [...quiet, ...team, "--preset", "starter", ...inOrg])).code).toBe(0);
    const rerun = await run(home, [...quiet, "--add", "communication"]);
    expect(rerun.code).toBe(0);
    expect(await pushedAnswers(home, "acme/nora-hedge")).toMatchObject({ packs: ["pull-requests", "acme", "communication"], sources: expect.arrayContaining([teamRef]) });
  });

  test("a team source that does not load stops with exit 1 before setup saves or pushes anything", async () => {
    const home = temp.make("home-");
    const failed = await run(home, [...quiet, ...team, "--preset", "starter", ...inOrg], unreachable);
    expect(failed.code).toBe(1);
    expect(failed.output).toContain("acme/team-pack");
    expect(failed.output).toContain("repository not found");
    expect(existsSync(githubRepo(home, "acme/nora-hedge"))).toBe(false);
    expect(existsSync(githubRepo(home, "nora/nora-hedge"))).toBe(false);
    expect(machineFile(home).profileDir).toBeUndefined();
    expect(machineFile(home).setup?.draft?.sources ?? []).not.toContainEqual(teamRef);

    expect(machineFile(home).setup?.draft?.settings ?? {}).toEqual({});
    expect((await run(home, [...quiet, "--preset", "starter", "--devbox", "skip"])).code).toBe(0);
    const before = await pushedAnswers(home);
    const joined = await run(home, [...quiet, ...team], unreachable);
    expect(joined.code).toBe(1);
    expect(joined.output).toContain("acme/team-pack");
    expect(await pushedAnswers(home)).toEqual(before);
  });

  test("without the flag, a new person gets a profile in their own account and the line about a team command", async () => {
    const home = temp.make("home-");
    const result = await hedgeSetup(home, ["--preset", "starter", "--plan", "claude"], ["", ""]);
    expect(result.code).toBe(0);
    expect(result.output).toContain(personalLine);
    expect(result.output).toContain("  ✓ Created the private repo nora/nora-hedge");
    expect(existsSync(githubRepo(home, "acme/nora-hedge"))).toBe(false);
  });

  test("--add and --remove take the team pack by name on the first pass of a fresh machine", async () => {
    const home = temp.make("home-");
    const removed = await run(home, [...quiet, ...team, "--preset", "starter", "--remove", "acme", "--devbox", "skip"]);
    expect(removed.code).toBe(0);
    expect(await pushedAnswers(home)).toMatchObject({ packs: ["pull-requests"], sources: expect.arrayContaining([teamRef]) });
    const added = await run(home, [...quiet, ...team, "--add", "acme"]);
    expect(added.code).toBe(0);
    expect((await pushedAnswers(home)).packs).toEqual(["pull-requests", "acme"]);

    const outsider = temp.make("home-");
    const refused = await run(outsider, [...quiet, "--preset", "starter", "--add", "acme"]);
    expect(refused.code).toBe(2);
    expect(refused.output).toContain("hedge setup: no pack named acme");
  });

  test("team workflow and setting flags wait for the flag's source on the first pass of a fresh machine", async () => {
    const home = temp.make("home-");
    const result = await run(home, [...quiet, ...team, "--preset", "starter", ...inOrg, "--workflows", "acme-reviews=off", "--set", "acme.handle=nora"]);
    expect(result.code).toBe(0);
    expect(await pushedAnswers(home, "acme/nora-hedge")).toMatchObject({ workflows: { "acme-reviews": false }, settings: { "acme.handle": "nora" } });

    const outsider = temp.make("home-");
    const refused = await run(outsider, [...quiet, "--preset", "starter", "--set", "acme.handle=nora"]);
    expect(refused.code).toBe(2);
    expect(refused.output).toContain("hedge setup: --set acme.handle: no pack has this setting");
  });

  test("a picked team pack makes its own devbox, so setup asks for no SSH devbox", async () => {
    const home = temp.make("home-");
    const withTeam = await run(home, [...quiet, ...team, "--preset", "starter", ...inOrg]);
    expect(withTeam.code).toBe(0);
    expect(withTeam.output).not.toContain("No devbox for now");

    const without = temp.make("home-");
    const asked = await run(without, [...quiet, ...team, "--preset", "starter", "--remove", "acme"]);
    expect(asked.code).toBe(0);
    expect(asked.output).toContain("  ✓ No devbox for now. Add one later with hedge machine add <host>.");
  });

  test("a rerun with the flag keeps the commit the profile pins its team source to", async () => {
    const home = temp.make("home-");
    expect((await run(home, [...quiet, ...team, "--preset", "starter", ...inOrg])).code).toBe(0);
    const pin = "0123456789abcdef0123456789abcdef01234567";
    const pinned = { ...teamRef, ref: pin };
    const profile = join(profilePath(home), "hedge.json");
    const saved = JSON.parse(readFileSync(profile, "utf8"));
    writeFileSync(profile, JSON.stringify({ ...saved, sources: saved.sources.map((source: SourceRef) => (source.name === "acme" ? pinned : source)) }, null, 2) + "\n");
    const loads = teamSource();
    const onlyThePin = async (ref: SourceRef) => (ref.ref === pin ? loads(ref) : unreachable(ref));
    const rerun = await run(home, [...quiet, ...team, "--add", "communication"], onlyThePin);
    expect(rerun.code).toBe(0);
    expect(await pushedAnswers(home, "acme/nora-hedge")).toMatchObject({ packs: ["pull-requests", "acme", "communication"], sources: expect.arrayContaining([pinned]) });
    const otherCase = await run(home, [...quiet, "--team", "ACME/Team-Pack", "--remove", "communication"], onlyThePin);
    expect(otherCase.code).toBe(0);
    expect(await pushedAnswers(home, "acme/nora-hedge")).toMatchObject({ packs: ["pull-requests", "acme"], sources: expect.arrayContaining([pinned]) });
  });

  test("refuses a team source that is no owner/repo, or whose name or repo the engine or a default source takes", async () => {
    for (const source of ["acme", "acme/", "acme/team/pack", "engine/team-pack", "agent-skills/tools", "memory/team-pack", "mattpocock/skills", "PostHog/hedge", "posthog/Hedge.git", "mattpocock/skills.git"]) {
      const home = temp.make("home-");
      const result = await run(home, [...quiet, "--team", source]);
      expect(result.code).toBe(2);
      expect(result.output).toContain(`hedge setup: --team ${source}`);
    }
  });

  test("refuses an owner named like a Hedge pack before it reads the profile, also for a repo the profile holds", async () => {
    const home = temp.make("home-");
    expect((await run(home, [...quiet, ...team, "--preset", "starter", ...inOrg])).code).toBe(0);
    editSources(home, (source) => (source.name === "acme" ? { ...source, repo: "memory/team-pack" } : source));
    const held = await run(home, [...quiet, "--team", "memory/team-pack"], teamSource({ "memory/team-pack": [acmePack] }));
    expect(held.code).toBe(2);
    expect(held.output).toContain("is the name of a Hedge pack");
    const profile = join(profilePath(home), "hedge.json");
    writeFileSync(profile, "not json");
    const broken = await run(home, [...quiet, "--team", "memory/team-pack"]);
    expect(broken.code).toBe(2);
    expect(broken.output).toContain("is the name of a Hedge pack");
    expect(readFileSync(profile, "utf8")).toBe("not json");
  });

  test("a run that stopped after the GitHub sign-in and goes on with the flag keeps the team's existing profile", async () => {
    const home = temp.make("home-");
    expect((await run(home, [...quiet, ...team, "--preset", "starter", ...inOrg, "--add", "communication"])).code).toBe(0);
    newMachine(home);
    const stopped = await run(home, ["--plan", "claude"]);
    expect(stopped.code).not.toBe(0);
    expect(machineFile(home).setup?.done).toContain("github");

    const resumed = await run(home, [...quiet, ...team]);
    expect(resumed.code).toBe(0);
    expect(resumed.output).toContain("  ✓ Reusing your repo acme/nora-hedge");
    expect(existsSync(githubRepo(home, "nora/nora-hedge"))).toBe(false);
    expect(await pushedAnswers(home, "acme/nora-hedge")).toMatchObject({ packs: ["pull-requests", "acme", "communication"], sources: expect.arrayContaining([teamRef]) });
  });

  test("a fresh machine loads every team source of the profile it finds", async () => {
    const home = temp.make("home-");
    const both = teamSource({ [teamRef.repo]: [acmePack], "beta/tools": [betaPack] });
    expect((await run(home, [...quiet, ...team, "--preset", "starter", ...inOrg], both)).code).toBe(0);
    expect((await run(home, [...quiet, "--team", "beta/tools"], both)).code).toBe(0);
    newMachine(home);
    const fresh = await run(home, [...quiet, ...team, "--add", "communication"], both);
    expect(fresh.code).toBe(0);
    expect(fresh.output).not.toContain("could not be fetched");
    expect(await pushedAnswers(home, "acme/nora-hedge")).toMatchObject({ packs: ["pull-requests", "acme", "beta", "communication"], sources: expect.arrayContaining([teamRef, { name: "beta", repo: "beta/tools", ref: "main" }]) });
  });

  test("a fresh machine without the flag loads the team source its personal profile holds", async () => {
    const home = temp.make("home-");
    expect((await run(home, [...quiet, ...team, "--preset", "starter", "--set", "base.profileOwner=own"])).code).toBe(0);
    expect((await pushedAnswers(home)).sources).toContainEqual(teamRef);
    newMachine(home);
    const fresh = await run(home, [...quiet, "--add", "communication"]);
    expect(fresh.code).toBe(0);
    expect(fresh.output).not.toContain("No devbox for now");
    expect(await pushedAnswers(home)).toMatchObject({ packs: ["pull-requests", "acme", "communication"], sources: expect.arrayContaining([teamRef]) });
  });

  test("the flag on a fresh machine adds the team to a personal profile that lacks it, minus --remove", async () => {
    const home = temp.make("home-");
    expect((await run(home, [...quiet, "--preset", "starter", "--devbox", "skip"])).code).toBe(0);
    newMachine(home);
    const joined = await run(home, [...quiet, ...team]);
    expect(joined.code).toBe(0);
    expect(await pushedAnswers(home)).toMatchObject({ packs: ["pull-requests", "acme"], sources: expect.arrayContaining([teamRef]) });

    const other = temp.make("home-");
    expect((await run(other, [...quiet, "--preset", "starter", "--devbox", "skip"])).code).toBe(0);
    newMachine(other);
    const removed = await run(other, [...quiet, ...team, "--remove", "acme", "--devbox", "skip"]);
    expect(removed.code).toBe(0);
    expect(await pushedAnswers(other)).toMatchObject({ packs: ["pull-requests"], sources: expect.arrayContaining([teamRef]) });
  });

  test("refuses to switch a team source the profile holds to another repo of the same owner", async () => {
    const home = temp.make("home-");
    const both = teamSource({ [teamRef.repo]: [acmePack], "acme/new-pack": [acmePack] });
    expect((await run(home, [...quiet, ...team, "--preset", "starter", ...inOrg], both)).code).toBe(0);
    const before = await pushedAnswers(home, "acme/nora-hedge");
    const switched = await run(home, [...quiet, "--team", "acme/new-pack"], both);
    expect(switched.code).toBe(2);
    expect(switched.output).toContain("your profile takes the source acme from another repo, so setup did not switch it to acme/new-pack");

    newMachine(home);
    const fresh = await run(home, [...quiet, "--team", "acme/new-pack"], both);
    expect(fresh.code).toBe(2);
    expect(machineFile(home).setup?.draft?.sources ?? []).not.toContainEqual({ ...teamRef, repo: "acme/new-pack" });
    expect(fresh.output).toContain("your profile takes the source acme from another repo, so setup did not switch it to acme/new-pack");
    expect(fresh.output).not.toContain("acme/team-pack");
    expect(await pushedAnswers(home, "acme/nora-hedge")).toEqual(before);
  });

  test("the flag stops setup when the source the profile already holds does not load, and a rerun without it goes on", async () => {
    const home = temp.make("home-");
    expect((await run(home, [...quiet, ...team, "--preset", "starter", ...inOrg])).code).toBe(0);
    const before = await pushedAnswers(home, "acme/nora-hedge");
    rmSync(join(home, ".cache"), { recursive: true, force: true });
    const stopped = await run(home, [...quiet, ...team, "--add", "communication"], unreachable);
    expect(stopped.code).toBe(1);
    expect(stopped.output).toContain("the team source acme/team-pack from --team could not be loaded (repository not found)");
    expect(await pushedAnswers(home, "acme/nora-hedge")).toEqual(before);

    const goesOn = await run(home, [...quiet, "--add", "communication"], unreachable);
    expect(goesOn.output).toContain("  · The acme pack could not be fetched (repository not found). Setup goes on without it.");
  });

  test("a team source without packs stops with exit 1", async () => {
    const home = temp.make("home-");
    const remote = temp.make("remote-");
    mkdirSync(join(remote, "docs"), { recursive: true });
    writeFileSync(join(remote, "docs/README.md"), "No packs yet.\n");
    await spawnGit(remote, "init", "-q", "-b", "main");
    await spawnGit(remote, "add", ".");
    await spawnGit(remote, "commit", "-qm", "Empty");
    const fromRemote = (async (ref: SourceRef, cache?: string) => ({ ...(await fetchSource({ ...ref, repo: remote }, cache!)), ref })) as typeof unreachable;
    for (let attempt = 0; attempt < 2; attempt++) {
      const empty = await run(home, [...quiet, ...team, "--preset", "starter"], fromRemote);
      expect(empty.code).toBe(1);
      expect(empty.output).toContain("the team source acme/team-pack from --team could not be loaded (it has no packs)");
      expect(existsSync(githubRepo(home, "nora/nora-hedge"))).toBe(false);
    }
    mkdirSync(join(remote, "packs/acme"), { recursive: true });
    writeFileSync(join(remote, "packs/acme/pack.json"), JSON.stringify(acmePack));
    await spawnGit(remote, "add", ".");
    await spawnGit(remote, "commit", "-qm", "Team pack");
    const loaded = await run(home, [...quiet, ...team, "--preset", "starter", "--set", "base.profileOwner=own"], fromRemote);
    expect(loaded.code).toBe(0);
    expect((await pushedAnswers(home)).packs).toEqual(["pull-requests", "acme"]);
  });

  test("a setting from --set is saved on a rerun with the flag of a source the profile holds", async () => {
    const home = temp.make("home-");
    expect((await run(home, [...quiet, ...team, "--preset", "starter", ...inOrg])).code).toBe(0);
    const rerun = await run(home, [...quiet, ...team, "--set", "acme.handle=nora"]);
    expect(rerun.code).toBe(0);
    expect((await pushedAnswers(home, "acme/nora-hedge")).settings).toMatchObject({ "acme.handle": "nora" });
  });

  test("--add takes the source's name only until the fetch shows the source has no pack of that name", async () => {
    const home = temp.make("home-");
    const tools = teamSource({ "acme/tools": [{ ...betaPack, name: "acme-rules" }] });
    const refused = await run(home, [...quiet, "--team", "acme/tools", "--preset", "starter", "--add", "acme"], tools);
    expect(refused.code).toBe(2);
    expect(refused.output).toContain("hedge setup: no pack named acme");
  });

  test("a flag that the fetched source refuses on a fresh machine leaves the found personal profile without the source", async () => {
    const home = temp.make("home-");
    expect((await run(home, [...quiet, "--preset", "starter", "--devbox", "skip"])).code).toBe(0);
    newMachine(home);
    const tools = teamSource({ "acme/tools": [{ ...betaPack, name: "acme-rules" }] });
    const refused = await run(home, [...quiet, "--team", "acme/tools", "--add", "acme"], tools);
    expect(refused.code).toBe(2);
    expect(refused.output).toContain("hedge setup: no pack named acme");
    expect((await run(home, [...quiet, "--devbox", "skip"], tools)).code).toBe(0);
    expect((await pushedAnswers(home)).sources.map((source: SourceRef) => source.repo)).not.toContain("acme/tools");
  });

  test("the flag for a repo the profile holds under another name takes the saved entry, also on a fresh machine", async () => {
    const home = temp.make("home-");
    expect((await run(home, [...quiet, ...team, "--preset", "starter", ...inOrg])).code).toBe(0);
    const renamed = { ...teamRef, name: "tools" };
    editSources(home, (source) => (source.name === "acme" ? renamed : source));
    const rerun = await run(home, [...quiet, ...team, "--add", "communication"]);
    expect(rerun.code).toBe(0);
    const pushed = await pushedAnswers(home, "acme/nora-hedge");
    expect(pushed.packs).toEqual(["pull-requests", "acme", "communication"]);
    expect(pushed.sources.filter((source: SourceRef) => source.repo === teamRef.repo)).toEqual([renamed]);

    newMachine(home);
    const fresh = await run(home, [...quiet, ...team, "--add", "memory"]);
    expect(fresh.code).toBe(0);
    const again = await pushedAnswers(home, "acme/nora-hedge");
    expect(again.packs).toEqual(["pull-requests", "acme", "communication", "memory"]);
    expect(again.sources.filter((source: SourceRef) => source.repo === teamRef.repo)).toEqual([renamed]);
  });

  test("the flag takes a saved source whose repo is a GitHub URL of the same repo", async () => {
    for (const repo of ["https://github.com/acme/team-pack.git", "ssh://git@ssh.github.com:443/acme/team-pack.git", "ssh://git@github.com:22/acme/team-pack.git", "https://github.com:443/acme/team-pack.git", "github.com:acme/team-pack.git", "https://www.github.com/acme/team-pack.git"]) {
      const home = temp.make("home-");
      expect((await run(home, [...quiet, ...team, "--preset", "starter", ...inOrg])).code).toBe(0);
      const url = { ...teamRef, repo };
      editSources(home, (source) => (source.name === "acme" ? url : source));
      const rerun = await run(home, [...quiet, ...team, "--add", "communication"]);
      expect(rerun.code).toBe(0);
      expect((await pushedAnswers(home, "acme/nora-hedge")).sources.filter((source: SourceRef) => source.name === "acme")).toEqual([url]);
    }
  });

  test("shows and records a saved team source without the credentials in its URL", async () => {
    const home = temp.make("home-");
    expect((await run(home, [...quiet, ...team, "--preset", "starter", ...inOrg])).code).toBe(0);
    const secret = ["pretend", "pass", "x"].join("-");
    editSources(home, (source) => (source.name === "acme" ? { ...source, repo: `https://nora:${secret}@github.com/acme/team-pack.git` } : source));
    await spawnGit(profilePath(home), "commit", "-qam", "Use a URL with credentials");
    await spawnGit(profilePath(home), "push", "-q", "origin", "HEAD:main");
    const stopped = await run(home, [...quiet, ...team], unreachable);
    expect(stopped.code).toBe(1);
    expect(stopped.output).not.toContain(secret);
    newMachine(home);
    expect((await run(home, [...quiet, ...team])).code).toBe(0);
    const logs = join(home, ".local/state/hedge/logs");
    for (const name of readdirSync(logs)) expect(readFileSync(join(logs, name), "utf8")).not.toContain(secret);
  });

  test("on a fresh machine, refuses a name the found profile holds for another repo without showing the credentials of the flag's saved URL", async () => {
    const home = temp.make("home-");
    expect((await run(home, [...quiet, ...team, "--preset", "starter", ...inOrg])).code).toBe(0);
    const secret = ["pretend", "pass", "x"].join("-");
    const profile = join(profilePath(home), "hedge.json");
    const saved = JSON.parse(readFileSync(profile, "utf8"));
    const sources = saved.sources.map((source: SourceRef) => (source.name === "acme" ? { ...source, repo: `https://nora:${secret}@github.com/acme/team-pack.git` } : source));
    writeFileSync(profile, JSON.stringify({ ...saved, sources: [...sources, { ...teamRef, repo: "acme/other-pack" }] }, null, 2) + "\n");
    await spawnGit(profilePath(home), "commit", "-qam", "Hold the name twice");
    await spawnGit(profilePath(home), "push", "-q", "origin", "HEAD:main");
    newMachine(home);
    const fresh = await run(home, [...quiet, ...team]);
    expect(fresh.code).toBe(2);
    expect(fresh.output).toContain("from another repo");
    expect(fresh.output).not.toContain(secret);
    const logs = join(home, ".local/state/hedge/logs");
    for (const name of readdirSync(logs)) expect(readFileSync(join(logs, name), "utf8")).not.toContain(secret);
  });

  test("shows and records no place that Git names in the error of a team source that does not load", async () => {
    const home = temp.make("home-");
    expect((await run(home, [...quiet, ...team, "--preset", "starter", ...inOrg])).code).toBe(0);
    const profile = join(profilePath(home), "hedge.json");
    const saved = JSON.parse(readFileSync(profile, "utf8"));
    writeFileSync(profile, JSON.stringify({ ...saved, sources: [...saved.sources, { name: "beta", repo: "/export/beta-packs.git", ref: "main" }] }, null, 2) + "\n");
    const loads = teamSource();
    const redirected = async (ref: SourceRef): Promise<FetchedSource> => ({ ref, error: "fatal: unable to access 'https://example.test/hidden-target/': redirect to /srv/hidden-target.git and git@example.test:hidden-target.git" });
    const warned = await run(home, [...quiet], (ref) => (ref.name === "beta" ? redirected(ref) : loads(ref)));
    expect(warned.code).toBe(0);
    expect(warned.output).toContain("The beta pack could not be fetched");
    const stopped = await run(home, [...quiet, ...team], redirected);
    expect(stopped.code).toBe(1);
    for (const output of [warned.output, stopped.output]) expect(output).not.toContain("hidden-target");
    const logs = join(home, ".local/state/hedge/logs");
    for (const name of readdirSync(logs)) expect(readFileSync(join(logs, name), "utf8")).not.toContain("hidden-target");
  });

  test("records no team source that a found profile's pack names in a setup question", async () => {
    const home = temp.make("home-");
    const secretRepo = "acme/beta-secret";
    const betaUrl = `https://github.com/${secretRepo}.git`;
    const asking = { ...betaPack, settings: [{ key: "beta.channel", question: `Which channel of ${secretRepo} do you use?`, type: "string", ask: "setup", optional: true }] };
    const fetch = teamSource({ [teamRef.repo]: [acmePack], [betaUrl]: [asking] });
    expect((await run(home, [...quiet, ...team, "--preset", "starter", ...inOrg], fetch)).code).toBe(0);
    const profile = join(profilePath(home), "hedge.json");
    const saved = JSON.parse(readFileSync(profile, "utf8"));
    writeFileSync(profile, JSON.stringify({ ...saved, sources: [...saved.sources, { name: "beta", repo: betaUrl, ref: "main" }], packs: [...saved.packs, "beta"] }, null, 2) + "\n");
    await spawnGit(profilePath(home), "commit", "-qam", "Add a second team source");
    await spawnGit(profilePath(home), "push", "-q", "origin", "HEAD:main");
    newMachine(home);
    const fresh = await run(home, [...team, "--plan", "claude"], fetch, ["", "", "", "", "", "", ""]);
    expect(fresh.output).toContain(secretRepo);
    const logs = join(home, ".local/state/hedge/logs");
    for (const name of readdirSync(logs)) expect(readFileSync(join(logs, name), "utf8")).not.toContain(secretRepo);
  });

  test("on a fresh machine, a cached team source at another ref does not decide the picks before the fetch", async () => {
    const home = temp.make("home-");
    const oldAcme = { schema: 1, name: "acme", summary: "Old team rules.", profileOrg: "acme", requires: ["memory"] };
    await cacheTeam(home, [oldAcme], "release");
    const result = await run(home, [...quiet, ...team, "--preset", "starter", ...inOrg]);
    expect(result.code).toBe(0);
    expect((await pushedAnswers(home, "acme/nora-hedge")).packs).toEqual(["pull-requests", "acme"]);
  });

  test("a fresh machine loads the found profile's pinned team source, and stops when that pin does not load", async () => {
    const home = temp.make("home-");
    expect((await run(home, [...quiet, ...team, "--preset", "starter", ...inOrg])).code).toBe(0);
    const pin = "0123456789abcdef0123456789abcdef01234567";
    editSources(home, (source) => (source.name === "acme" ? { ...source, ref: pin } : source));
    await spawnGit(profilePath(home), "commit", "-qam", "Pin the team source");
    await spawnGit(profilePath(home), "push", "-q", "origin", "HEAD:main");
    const before = await pushedAnswers(home, "acme/nora-hedge");
    expect(before.sources).toContainEqual({ ...teamRef, ref: pin });
    newMachine(home);
    const remote = temp.make("remote-");
    mkdirSync(join(remote, "packs/acme"), { recursive: true });
    writeFileSync(join(remote, "packs/acme/pack.json"), JSON.stringify(acmePack));
    await spawnGit(remote, "init", "-q", "-b", "main");
    await spawnGit(remote, "add", ".");
    await spawnGit(remote, "commit", "-qm", "Team pack");
    const fromRemote = async (ref: SourceRef, cache?: string) => ({ ...(await fetchSource({ ...ref, repo: remote }, cache!)), ref });
    const stopped = await run(home, [...quiet, ...team, "--add", "communication"], fromRemote as typeof unreachable);
    expect(stopped.code).toBe(1);
    expect(stopped.output).toContain(`the team source acme/team-pack from --team could not be loaded (only main loads, not ${pin})`);
    expect(await pushedAnswers(home, "acme/nora-hedge")).toEqual(before);
    const again = await run(home, [...quiet, ...team, "--add", "communication"], fromRemote as typeof unreachable);
    expect(again.code).toBe(1);
    expect(await pushedAnswers(home, "acme/nora-hedge")).toEqual(before);
  });

  test("on a fresh machine, workflow flags may name a pack of another team source that the found profile holds", async () => {
    const home = temp.make("home-");
    const both = teamSource({ [teamRef.repo]: [acmePack], "beta/tools": [betaPack] });
    expect((await run(home, [...quiet, ...team, "--preset", "starter", ...inOrg], both)).code).toBe(0);
    expect((await run(home, [...quiet, "--team", "beta/tools"], both)).code).toBe(0);
    newMachine(home);
    const fresh = await run(home, [...quiet, ...team, "--workflows", "beta-reviews=off"], both);
    expect(fresh.code).toBe(0);
    expect(await pushedAnswers(home, "acme/nora-hedge")).toMatchObject({ packs: ["pull-requests", "acme", "beta"], workflows: { "beta-reviews": false } });
  });

  test("two saved sources of one repo at different refs both load", async () => {
    const home = temp.make("home-");
    expect((await run(home, [...quiet, ...team, "--preset", "starter", ...inOrg])).code).toBe(0);
    const profile = join(profilePath(home), "hedge.json");
    const saved = JSON.parse(readFileSync(profile, "utf8"));
    const second = { name: "acme-beta", repo: teamRef.repo, ref: "beta" };
    writeFileSync(profile, JSON.stringify({ ...saved, sources: [...saved.sources, second], packs: [...saved.packs, "beta"] }, null, 2) + "\n");
    const byRef = { main: teamSource(), beta: teamSource({ [teamRef.repo]: [betaPack] }) };
    const fetch = (ref: SourceRef) => (ref.ref === "beta" ? byRef.beta : byRef.main)(ref);
    const rerun = await run(home, [...quiet, "--workflows", "acme-reviews=off,beta-reviews=off"], fetch);
    expect(rerun.code).toBe(0);
    expect(await pushedAnswers(home, "acme/nora-hedge")).toMatchObject({ packs: ["pull-requests", "acme", "beta"], workflows: { "acme-reviews": false, "beta-reviews": false } });
  });

  test("the flag takes the saved entry of its own name when the profile holds its repo under two names", async () => {
    const home = temp.make("home-");
    expect((await run(home, [...quiet, ...team, "--preset", "starter", ...inOrg])).code).toBe(0);
    const profile = join(profilePath(home), "hedge.json");
    const saved = JSON.parse(readFileSync(profile, "utf8"));
    const legacy = { name: "acme-legacy", repo: teamRef.repo, ref: "legacy" };
    writeFileSync(profile, JSON.stringify({ ...saved, sources: [legacy, ...saved.sources] }, null, 2) + "\n");
    const loads = teamSource();
    const onlyMain = async (ref: SourceRef) => (ref.ref === "main" ? loads(ref) : unreachable(ref));
    const rerun = await run(home, [...quiet, ...team, "--add", "communication"], onlyMain);
    expect(rerun.code).toBe(0);
    expect((await pushedAnswers(home, "acme/nora-hedge")).packs).toEqual(["pull-requests", "acme", "communication"]);
  });

  test("a rerun with the flag removes a saved team pack that the source has renamed since", async () => {
    const home = temp.make("home-");
    expect((await run(home, [...quiet, ...team, "--preset", "starter", ...inOrg])).code).toBe(0);
    const renamedPack = { schema: 1, name: "acme-renamed", summary: "Renamed rules.", profileOrg: "acme" };
    const renamed = teamSource({ [teamRef.repo]: [renamedPack] });
    const rerun = await run(home, [...quiet, ...team, "--remove", "acme"], renamed);
    expect(rerun.output).not.toContain("no pack named acme");
    expect(rerun.code).toBe(0);
    expect((await pushedAnswers(home, "acme/nora-hedge")).packs).not.toContain("acme");
  });

  test("a fresh machine with the flag removes a pack of the found profile that the source has renamed since", async () => {
    const home = temp.make("home-");
    expect((await run(home, [...quiet, ...team, "--preset", "starter", ...inOrg])).code).toBe(0);
    newMachine(home);
    const renamedPack = { schema: 1, name: "acme-renamed", summary: "Renamed rules.", profileOrg: "acme" };
    const fresh = await run(home, [...quiet, ...team, "--remove", "acme"], teamSource({ [teamRef.repo]: [renamedPack] }));
    expect(fresh.code).toBe(0);
    expect((await pushedAnswers(home, "acme/nora-hedge")).packs).not.toContain("acme");
  });

  test("on a fresh machine, --remove takes the source's name while a stale cache of the source lacks that pack", async () => {
    const home = temp.make("home-");
    const renamedPack = { schema: 1, name: "acme-renamed", summary: "Renamed rules.", profileOrg: "acme" };
    await cacheTeam(home, [renamedPack]);
    const result = await run(home, [...quiet, ...team, "--preset", "starter", ...inOrg, "--remove", "acme"]);
    expect(result.code).toBe(0);
    expect((await pushedAnswers(home, "acme/nora-hedge")).packs).toEqual(["pull-requests", "acme-renamed"]);
  });

  test("on a fresh machine, team workflow and setting flags wait for the fetch while the cache holds the source empty or at another ref", async () => {
    const oldAcme = { schema: 1, name: "acme", summary: "Old team rules.", settings: [{ key: "acme.handle", question: "Use a handle?", type: "boolean", ask: "setup", optional: true }] };
    for (const [packs, servedRef] of [[[], undefined], [[oldAcme], "release"]] as const) {
      const home = temp.make("home-");
      await cacheTeam(home, [...packs], servedRef);
      const result = await run(home, [...quiet, ...team, "--preset", "starter", ...inOrg, "--workflows", "acme-reviews=off", "--set", "acme.handle=nora"]);
      expect(result.output).not.toContain("hedge setup: ");
      expect(result.code).toBe(0);
      expect(await pushedAnswers(home, "acme/nora-hedge")).toMatchObject({ workflows: { "acme-reviews": false }, settings: { "acme.handle": "nora" } });
    }
  });

  test("refuses the flag when the profile holds its name for a repo that Git reads as another place", async () => {
    for (const repo of ["github:acme/team-pack", "acme/team-pack/"]) {
      const home = temp.make("home-");
      expect((await run(home, [...quiet, ...team, "--preset", "starter", ...inOrg])).code).toBe(0);
      editSources(home, (source) => (source.name === "acme" ? { ...teamRef, repo } : source));
      const rerun = await run(home, [...quiet, ...team, "--add", "communication"]);
      expect(rerun.code).toBe(2);
      expect(rerun.output).toContain("from another repo");
    }
  });

  test("a saved entry of the flag's source at another ref that fails stays a warning", async () => {
    const home = temp.make("home-");
    expect((await run(home, [...quiet, ...team, "--preset", "starter", ...inOrg])).code).toBe(0);
    const profile = join(profilePath(home), "hedge.json");
    const saved = JSON.parse(readFileSync(profile, "utf8"));
    writeFileSync(profile, JSON.stringify({ ...saved, sources: [...saved.sources, { ...teamRef, ref: "legacy" }] }, null, 2) + "\n");
    const loads = teamSource();
    const rerun = await run(home, [...quiet, ...team, "--add", "communication"], (ref) => (ref.ref === "legacy" ? unreachable(ref) : loads(ref)));
    expect(rerun.code).toBe(0);
    expect((await pushedAnswers(home, "acme/nora-hedge")).packs).toContain("communication");
  });
  test("a saved entry of the flag's source at another ref does not replace the flag's ref in the catalog", async () => {
    const home = temp.make("home-");
    expect((await run(home, [...quiet, ...team, "--preset", "starter", ...inOrg])).code).toBe(0);
    const profile = join(profilePath(home), "hedge.json");
    const saved = JSON.parse(readFileSync(profile, "utf8"));
    writeFileSync(profile, JSON.stringify({ ...saved, sources: [...saved.sources, { ...teamRef, ref: "legacy" }] }, null, 2) + "\n");
    const byRef = { main: teamSource(), legacy: teamSource({ [teamRef.repo]: [betaPack] }) };
    const rerun = await run(home, [...quiet, ...team, "--workflows", "acme-reviews=off"], (ref) => (ref.ref === "legacy" ? byRef.legacy : byRef.main)(ref));
    expect(rerun.code).toBe(0);
    expect((await pushedAnswers(home, "acme/nora-hedge")).workflows).toMatchObject({ "acme-reviews": false });
  });
});
