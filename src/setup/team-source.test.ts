import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadPacks } from "../pack/manifest.ts";
import type { FetchedSource, SourceRef } from "../pack/types.ts";
import { isolateGit, tempDirs } from "../testing/git.ts";
import { profilePath } from "./profile.ts";
import { fakeMachine, githubRepo, hedgeSetup, machineFile, pushedAnswers } from "./testing.ts";

isolateGit();
const temp = tempDirs();
afterEach(() => temp.cleanup());

const team = ["--team", "acme/team-pack"];
const teamRef = { name: "acme", repo: "acme/team-pack", ref: "main" };
const quiet = ["--non-interactive", "--plan", "claude"];
const inOrg = ["--set", "base.profileOwner=org"];
const personalLine = "  If your team gave you a setup command, run that instead.";

function teamSource(): (ref: SourceRef) => Promise<FetchedSource> {
  const dir = temp.make("team-");
  mkdirSync(join(dir, "packs/acme"), { recursive: true });
  const pack = {
    schema: 1,
    name: "acme",
    summary: "Team rules.",
    profileOrg: "acme",
    settings: [{ key: "acme.handle", question: "What is your team handle?", type: "string", ask: "setup", optional: true }],
    workflows: [{ id: "acme-reviews", name: "Team reviews", default: true, sentence: "Agents ask the team for reviews." }],
  };
  writeFileSync(join(dir, "packs/acme/pack.json"), JSON.stringify(pack));
  return async (ref) => (ref.repo === teamRef.repo ? { ref, dir, packs: await loadPacks(dir) } : { ref, error: `${ref.repo} not found` });
}

const unreachable = async (ref: SourceRef): Promise<FetchedSource> => ({ ref, error: "repository not found" });

const run = (home: string, args: string[], fetch = teamSource(), replies: string[] = []) => hedgeSetup(home, args, replies, fakeMachine(home), fetch);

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
  });

  test("refuses a team source that is no owner/repo, or whose name the engine or a default source takes", async () => {
    for (const source of ["acme", "acme/", "acme/team/pack", "engine/team-pack", "agent-skills/tools"]) {
      const home = temp.make("home-");
      const result = await run(home, [...quiet, "--team", source]);
      expect(result.code).toBe(2);
      expect(result.output).toContain(`hedge setup: --team ${source}`);
    }
  });
});
