import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadPacks } from "../pack/manifest.ts";
import type { FetchedSource, SourceRef } from "../pack/types.ts";
import { isolateGit, spawnGit, tempDirs } from "../testing/git.ts";
import { fetchSource, repoUrl } from "../pack/sources.ts";
const repoKey = (repo: string) => repo.toLowerCase();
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

async function cacheTeam(home: string, packs: Array<{ name: string }>) {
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
  writeFileSync(join(dir, ".git", "hedge-source.json"), JSON.stringify({ repo: repoUrl(teamRef.repo), commit, ref: teamRef.ref }));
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

  test("a fresh machine without the flag keeps the team source its personal profile holds, and asks for a devbox since that source is not loaded", async () => {
    const home = temp.make("home-");
    expect((await run(home, [...quiet, ...team, "--preset", "starter", "--set", "base.profileOwner=own"])).code).toBe(0);
    expect((await pushedAnswers(home)).sources).toContainEqual(teamRef);
    newMachine(home);
    const fresh = await run(home, [...quiet, "--add", "communication"]);
    expect(fresh.code).toBe(0);
    expect(fresh.output).toContain("No devbox for now");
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
    expect(switched.code).toBe(1);
    expect(switched.output).toContain("the team source acme/new-pack from --team could not be loaded (the source acme already comes from another repo here)");

    newMachine(home);
    const fresh = await run(home, [...quiet, "--team", "acme/new-pack"], both);
    expect(fresh.code).toBe(1);
    expect(machineFile(home).setup?.draft?.sources ?? []).not.toContainEqual({ ...teamRef, repo: "acme/new-pack" });
    expect(fresh.output).toContain("the team source acme/new-pack from --team could not be loaded (the source acme already comes from another repo here)");
    expect(fresh.output).not.toContain("acme/team-pack");
    expect(await pushedAnswers(home, "acme/nora-hedge")).toEqual(before);
  });

  test("a run that saved its picks while the GitHub sign-in waited keeps the team's org profile when it goes on", async () => {
    const home = temp.make("home-");
    expect((await run(home, [...quiet, ...team, "--preset", "starter", ...inOrg, "--add", "communication"])).code).toBe(0);
    newMachine(home);
    expect((await hedgeSetup(home, [...quiet, ...team, "--preset", "starter"], [], fakeMachine(home, { github: 1 }), teamSource())).code).toBe(2);
    expect(machineFile(home).setup?.draft?.packs).toEqual(["pull-requests"]);
    const resumed = await run(home, [...quiet, ...team]);
    expect(resumed.code).toBe(0);
    expect((await pushedAnswers(home, "acme/nora-hedge")).packs).toEqual(["pull-requests", "acme", "communication"]);
  });

  test("a profile with a pack that no loaded source has still takes --devbox", async () => {
    const home = temp.make("home-");
    expect((await run(home, [...quiet, "--preset", "starter", "--devbox", "skip"])).code).toBe(0);
    const profile = join(profilePath(home), "hedge.json");
    const saved = JSON.parse(readFileSync(profile, "utf8"));
    writeFileSync(profile, JSON.stringify({ ...saved, packs: [...saved.packs, "retired-pack"] }, null, 2) + "\n");
    await spawnGit(profilePath(home), "commit", "-qam", "Keep a retired pack");
    await spawnGit(profilePath(home), "push", "-q", "origin", "HEAD:main");
    newMachine(home);
    await run(home, [...quiet, "--devbox", "node-1"]);
    expect(machineFile(home).devboxes).toEqual(["node-1"]);
  });

  test("a team pack from a source loaded in this run still skips the SSH devbox question", async () => {
    const home = temp.make("home-");
    const result = await run(home, [...quiet, ...team, "--preset", "starter", ...inOrg, "--devbox", "node-1"]);
    expect(result.code).toBe(0);
    expect(result.output).not.toContain("devbox");
    expect(machineFile(home).devboxes ?? []).toEqual([]);
  });

  test("a profile that picks an engine pack by its old name still gets the SSH devbox question", async () => {
    const home = temp.make("home-");
    expect((await run(home, [...quiet, "--preset", "starter", "--devbox", "skip"])).code).toBe(0);
    const profile = join(profilePath(home), "hedge.json");
    const saved = JSON.parse(readFileSync(profile, "utf8"));
    writeFileSync(profile, JSON.stringify({ ...saved, packs: [...saved.packs, "context-library"] }, null, 2) + "\n");
    await spawnGit(profilePath(home), "commit", "-qam", "Pick memory by its old name");
    await spawnGit(profilePath(home), "push", "-q", "origin", "HEAD:main");
    newMachine(home);
    const fresh = await run(home, quiet);
    expect(fresh.output).toContain("  ✓ No devbox for now. Add one later with hedge machine add <host>.");
  });

  test("a rerun with the flag of a source the profile holds goes on as main's rerun does when its fetch fails", async () => {
    const home = temp.make("home-");
    expect((await run(home, [...quiet, ...team, "--preset", "starter", ...inOrg])).code).toBe(0);
    rmSync(sourceCache(home), { recursive: true, force: true });
    const rerun = await run(home, [...quiet, ...team, "--add", "communication"], unreachable);
    expect(rerun.output).toContain("  · The acme pack could not be fetched (repository not found). Setup goes on without it.");
    expect(rerun.code).toBe(0);
    expect((await pushedAnswers(home, "acme/nora-hedge")).packs).toContain("communication");
  });

  test("a team source whose fetch falls back to the cached checkout stops with exit 1", async () => {
    const home = temp.make("home-");
    const remote = temp.make("remote-");
    mkdirSync(join(remote, "packs/acme"), { recursive: true });
    writeFileSync(join(remote, "packs/acme/pack.json"), JSON.stringify(acmePack));
    await spawnGit(remote, "init", "-q", "-b", "main");
    await spawnGit(remote, "add", ".");
    await spawnGit(remote, "commit", "-qm", "Team pack");
    const fromRemote = (async (ref: SourceRef, cache?: string) => ({ ...(await fetchSource({ ...ref, repo: remote }, cache!)), ref })) as typeof unreachable;
    expect((await run(home, [...quiet, ...team, "--preset", "starter", ...inOrg], fromRemote)).code).toBe(0);
    const before = await pushedAnswers(home, "acme/nora-hedge");
    newMachine(home);
    rmSync(remote, { recursive: true, force: true });
    const fresh = await run(home, [...quiet, ...team, "--add", "communication"], fromRemote);
    expect(fresh.code).toBe(1);
    expect(fresh.output).toContain("the team source acme/team-pack from --team could not be loaded (only a cached copy loads: ");
    expect(await pushedAnswers(home, "acme/nora-hedge")).toEqual(before);
  });

  test("a flag that clashes with the found profile on a fresh machine saves none of the run's answers", async () => {
    const home = temp.make("home-");
    const both = teamSource({ [teamRef.repo]: [acmePack], "acme/other-pack": [acmePack] });
    expect((await run(home, [...quiet, ...team, "--preset", "starter", ...inOrg], both)).code).toBe(0);
    newMachine(home);
    const clash = await run(home, ["--non-interactive", "--plan", "codex", "--team", "acme/other-pack"], both);
    expect(clash.code).toBe(1);
    expect(machineFile(home).setup?.draft?.plan).toBeUndefined();
    expect((await run(home, [...quiet.filter((arg) => arg !== "--plan" && arg !== "claude"), ...team], both)).code).toBe(0);
    expect((await pushedAnswers(home, "acme/nora-hedge")).plan).toBe("claude");
  });

  test("a machine with a profile fetches its saved team sources at the GitHub sign-in", async () => {
    const home = temp.make("home-");
    expect((await run(home, [...quiet, ...team, "--preset", "starter", ...inOrg])).code).toBe(0);
    rmSync(sourceCache(home), { recursive: true, force: true });
    const file = join(home, ".config/hedge/machine.json");
    const machine = machineFile(home);
    writeFileSync(file, JSON.stringify({ ...machine, setup: { done: machine.setup.done.filter((id: string) => id !== "github") } }));
    const rerun = await run(home, [...quiet, "--workflows", "acme-reviews=off"]);
    expect(rerun.output).not.toContain("hedge setup: ");
    expect(rerun.code).toBe(0);
  });

  test("refuses the flag when any saved entry of its name comes from another repo", async () => {
    const home = temp.make("home-");
    expect((await run(home, [...quiet, ...team, "--preset", "starter", ...inOrg])).code).toBe(0);
    const profile = join(profilePath(home), "hedge.json");
    const saved = JSON.parse(readFileSync(profile, "utf8"));
    writeFileSync(profile, JSON.stringify({ ...saved, sources: [...saved.sources, { ...teamRef, repo: "acme/other-pack" }] }, null, 2) + "\n");
    const rerun = await run(home, [...quiet, ...team, "--add", "communication"]);
    expect(rerun.code).toBe(1);
    expect(rerun.output).toContain("the source acme already comes from another repo here");
  });

  test("a second saved entry under the flag's source name is skipped, as on main", async () => {
    const home = temp.make("home-");
    expect((await run(home, [...quiet, ...team, "--preset", "starter", ...inOrg])).code).toBe(0);
    const profile = join(profilePath(home), "hedge.json");
    const saved = JSON.parse(readFileSync(profile, "utf8"));
    writeFileSync(profile, JSON.stringify({ ...saved, sources: [...saved.sources, { ...teamRef, ref: "legacy" }] }, null, 2) + "\n");
    rmSync(sourceCache(home), { recursive: true, force: true });
    const loads = teamSource();
    const asked: string[] = [];
    const rerun = await run(home, [...quiet, ...team, "--add", "communication"], (ref) => (asked.push(ref.ref), loads(ref)));
    expect(rerun.code).toBe(0);
    expect(asked).toEqual(["main"]);
    expect((await pushedAnswers(home, "acme/nora-hedge")).packs).toContain("communication");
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

  test("on a fresh machine, a cached copy of the flag's source does not decide the picks before the fetch", async () => {
    const home = temp.make("home-");
    const oldAcme = { schema: 1, name: "acme", summary: "Old team rules.", profileOrg: "acme", requires: ["memory"] };
    await cacheTeam(home, [oldAcme]);
    const result = await run(home, [...quiet, ...team, "--preset", "starter", ...inOrg]);
    expect(result.code).toBe(0);
    expect((await pushedAnswers(home, "acme/nora-hedge")).packs).toEqual(["pull-requests", "acme"]);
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

  test("on a fresh machine, team workflow and setting flags wait for the fetch while the cache holds the source empty or old", async () => {
    const oldAcme = { schema: 1, name: "acme", summary: "Old team rules.", settings: [{ key: "acme.handle", question: "Use a handle?", type: "boolean", ask: "setup", optional: true }] };
    for (const packs of [[], [oldAcme]]) {
      const home = temp.make("home-");
      await cacheTeam(home, packs);
      const result = await run(home, [...quiet, ...team, "--preset", "starter", ...inOrg, "--workflows", "acme-reviews=off", "--set", "acme.handle=nora"]);
      expect(result.output).not.toContain("hedge setup: ");
      expect(result.code).toBe(0);
      expect(await pushedAnswers(home, "acme/nora-hedge")).toMatchObject({ workflows: { "acme-reviews": false }, settings: { "acme.handle": "nora" } });
    }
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
