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
const personal = [...quiet, "--preset", "starter", "--devbox", "skip"];
const personalLine = "  If your team gave you a setup command, run that instead.";
const devboxAsked = "No devbox for now";

const acmePack = {
  schema: 1,
  name: "acme",
  summary: "Team rules.",
  profileOrg: "acme",
  ownDevbox: true,
  aliases: [{ name: "acme-old", workflows: ["acme-reviews"] }],
  settings: [{ key: "acme.handle", question: "What is your team handle?", type: "string", ask: "setup", optional: true }],
  workflows: [{ id: "acme-reviews", name: "Team reviews", default: true, sentence: "Agents ask the team for reviews." }],
};
const withoutField = { schema: 1, name: "acme", summary: "Team rules from before ownDevbox.", profileOrg: "acme" };

type Served = Record<string, Array<{ name: string } & Record<string, unknown>>>;

function teamSource(repos: Served = { [teamRef.repo]: [acmePack] }): (ref: SourceRef) => Promise<FetchedSource> {
  const dirs = new Map<string, string>();
  for (const [repo, packs] of Object.entries(repos)) {
    const dir = temp.make("team-");
    mkdirSync(join(dir, "packs"));
    for (const pack of packs) {
      mkdirSync(join(dir, "packs", pack.name));
      writeFileSync(join(dir, "packs", pack.name, "pack.json"), JSON.stringify(pack));
    }
    dirs.set(repo.toLowerCase(), dir);
  }
  return async (ref) => {
    const dir = dirs.get(ref.repo.toLowerCase());
    return dir ? { ref, dir, packs: await loadPacks(dir) } : { ref, error: `${ref.repo} not found` };
  };
}

const unreachable = async (ref: SourceRef): Promise<FetchedSource> => ({ ref, error: "repository not found" });
const cachedOnly = (fetch = teamSource()) => async (ref: SourceRef): Promise<FetchedSource> => ({ ...(await fetch(ref)), stale: "could not reach github.com" }) as FetchedSource;

const run = (home: string, args: string[], fetch = teamSource(), options: { member?: boolean; polls?: { github?: number } } = {}) =>
  hedgeSetup(home, args, [], fakeMachine(home, options.polls ?? {}, { org: options.member ?? true }), fetch);

const savedDone = (home: string): string[] => machineFile(home).setup?.done ?? [];

function newMachine(home: string) {
  rmSync(join(home, ".config/hedge"), { recursive: true });
  rmSync(profilePath(home), { recursive: true });
}

async function teamMachine(home: string, args: string[] = [], fetch = teamSource()) {
  const made = await run(home, [...quiet, ...team, "--preset", "starter", ...inOrg, ...args], fetch);
  if (made.code !== 0) throw new Error(made.output);
}

async function personalMachine(home: string, fetch = teamSource()) {
  const made = await run(home, personal, fetch);
  if (made.code !== 0) throw new Error(made.output);
}

describe("hedge setup --team", () => {
  test("a fresh signed-out machine with the flag waits for GitHub, then finds the profile in the team's org and keeps its packs", async () => {
    const home = temp.make("home-");
    await teamMachine(home, ["--add", "communication"]);
    newMachine(home);

    const waiting = await run(home, [...quiet, ...team], teamSource(), { polls: { github: 1 } });
    expect(waiting.code).toBe(2);
    expect(waiting.output).toContain("  Sign in to GitHub: do it once in a terminal, then run hedge setup again");

    const signedIn = await run(home, [...quiet, ...team]);
    expect(signedIn.code).toBe(0);
    expect(signedIn.output).toContain("  ✓ Reusing your repo acme/nora-hedge");
    expect(signedIn.output).not.toContain(personalLine);
    expect(existsSync(githubRepo(home, "nora/nora-hedge"))).toBe(false);
    expect(await pushedAnswers(home, "acme/nora-hedge")).toMatchObject({ packs: ["pull-requests", "acme", "communication"], sources: expect.arrayContaining([teamRef]) });
    const rerun = await run(home, quiet);
    expect(rerun.code).toBe(0);
    expect((await pushedAnswers(home, "acme/nora-hedge")).sources).toContainEqual(teamRef);
  });

  test("a rerun without the flag keeps the saved team source, its pack, and no devbox question", async () => {
    const home = temp.make("home-");
    await teamMachine(home);
    const before = await pushedAnswers(home, "acme/nora-hedge");
    const rerun = await run(home, quiet);
    expect(rerun.code).toBe(0);
    expect(rerun.output).not.toContain(devboxAsked);
    expect(await pushedAnswers(home, "acme/nora-hedge")).toEqual(before);
    const added = await run(home, [...quiet, "--add", "communication"]);
    expect(added.code).toBe(0);
    expect(await pushedAnswers(home, "acme/nora-hedge")).toMatchObject({ packs: ["pull-requests", "acme", "communication"], sources: expect.arrayContaining([teamRef]) });
  });

  test("a run with the flag that stops before the GitHub sign-in leaves no team, so a rerun without the flag takes the personal flow", async () => {
    const home = temp.make("home-");
    const waiting = await run(home, [...quiet, ...team, "--preset", "starter"], teamSource(), { polls: { github: 1 } });
    expect(waiting.code).toBe(2);
    const rerun = await run(home, personal);
    expect(rerun.code).toBe(0);
    expect(rerun.output).toContain(personalLine);
    expect(rerun.output).toContain("  ✓ Created the private repo nora/nora-hedge");
    expect((await pushedAnswers(home)).sources).not.toContainEqual(teamRef);
  });

  test("a non-member, a failed or cache-only fetch, no packs, and a pack name Hedge already has each stop with exit 1 and save nothing", async () => {
    const cases: Array<[string, (ref: SourceRef) => Promise<FetchedSource>, boolean, string]> = [
      ["non-member", teamSource(), false, "your GitHub account is not an active member of the acme org. --team takes a team repo in a GitHub org"],
      ["failed fetch", unreachable, true, "its packs could not be fetched"],
      ["cache only", cachedOnly(), true, "its packs could not be fetched fresh"],
      ["no packs", teamSource({ [teamRef.repo]: [] }), true, "it has no packs"],
      ["engine pack name", teamSource({ [teamRef.repo]: [{ schema: 1, name: "memory", summary: "Team memory." }] }), true, "its pack memory has the name of a pack Hedge already has"],
    ];
    for (const [label, fetch, member, says] of cases) {
      const home = temp.make("home-");
      const failed = await run(home, [...quiet, ...team, "--preset", "starter"], fetch, { member });
      expect([label, failed.code]).toEqual([label, 1]);
      expect(failed.output).toContain(`--team acme/team-pack: ${says}`);
      expect(existsSync(githubRepo(home, "acme/nora-hedge"))).toBe(false);
      expect(existsSync(githubRepo(home, "nora/nora-hedge"))).toBe(false);
      const draft = existsSync(join(home, ".config/hedge/machine.json")) ? machineFile(home).setup?.draft ?? {} : {};
      expect([draft.sources ?? [], draft.packs ?? [], Object.keys(draft.settings ?? {}).filter((key) => key.startsWith("acme."))]).toEqual([expect.not.arrayContaining([teamRef]), expect.not.arrayContaining(["acme"]), []]);
      const retried = await run(home, personal, fetch);
      expect(retried.code).toBe(0);
      expect((await pushedAnswers(home)).sources).not.toContainEqual(teamRef);
    }
  });

  test("a pack name that a saved team source already has stops a late flag with exit 1, before anything reopens", async () => {
    const home = temp.make("home-");
    const beta = { name: "beta", repo: "beta/packs", ref: "main" };
    const served = teamSource({ [teamRef.repo]: [acmePack], [beta.repo]: [{ schema: 1, name: "acme", summary: "Beta rules." }] });
    expect((await run(home, [...personal, "--team", beta.repo], served)).code).toBe(0);
    const before = await pushedAnswers(home);
    const done = savedDone(home);
    const clash = await run(home, [...quiet, ...team], served);
    expect(clash.code).toBe(1);
    expect(clash.output).toContain("--team acme/team-pack: its pack acme has the name of a pack Hedge already has");
    expect(savedDone(home)).toEqual(done);
    expect(await pushedAnswers(home)).toEqual(before);
  });

  test("a late flag that fails its checks changes nothing and leaves the finished steps as they were", async () => {
    const home = temp.make("home-");
    await personalMachine(home);
    const before = await pushedAnswers(home);
    const done = savedDone(home);
    for (const [fetch, member] of [[teamSource(), false], [unreachable, true]] as const) {
      const failed = await run(home, [...quiet, ...team], fetch, { member });
      expect(failed.code).toBe(1);
      expect(failed.output).toContain("--team acme/team-pack: ");
      expect(savedDone(home)).toEqual(done);
      expect(await pushedAnswers(home)).toEqual(before);
    }
  });

  test("a late flag on a machine past the GitHub sign-in loads the team with its setting and workflow; the same repo already saved reopens nothing", async () => {
    const home = temp.make("home-");
    await personalMachine(home);
    const joined = await run(home, [...quiet, ...team, "--set", "acme.handle=nora", "--workflows", "acme-reviews=off"]);
    expect(joined.code).toBe(0);
    expect(joined.output).toContain("  ✓ You are in the acme org, so the Acme pack is ticked");
    expect(await pushedAnswers(home)).toMatchObject({
      packs: ["pull-requests", "acme"],
      sources: expect.arrayContaining([teamRef]),
      settings: expect.objectContaining({ "acme.handle": "nora" }),
      workflows: expect.objectContaining({ "acme-reviews": false }),
    });

    const without = await run(home, quiet);
    expect(without.code).toBe(0);
    expect((await pushedAnswers(home)).sources).toContainEqual(teamRef);
    const again = await run(home, [...quiet, "--team", "Acme/Team-Pack"]);
    expect(again.code).toBe(0);
    expect(again.output).toBe(without.output);
  });

  test("a flag for another repo under a saved source's name stops with exit 1, names both repos, and changes nothing", async () => {
    const home = temp.make("home-");
    await personalMachine(home);
    expect((await run(home, [...quiet, ...team])).code).toBe(0);
    const before = await pushedAnswers(home);
    const done = savedDone(home);
    const other = await run(home, [...quiet, "--team", "acme/other"], teamSource({ [teamRef.repo]: [acmePack], "acme/other": [{ ...acmePack, name: "other" }] }));
    expect(other.code).toBe(1);
    expect(other.output).toContain("--team acme/other: the source name acme is taken by acme/team-pack");
    expect(savedDone(home)).toEqual(done);
    expect(await pushedAnswers(home)).toEqual(before);
  });

  test("without the flag, a new person gets a profile in their own account and the line about a team command", async () => {
    const home = temp.make("home-");
    const result = await hedgeSetup(home, ["--preset", "starter", "--plan", "claude"], ["", ""], fakeMachine(home, {}, { org: true }), teamSource());
    expect(result.code).toBe(0);
    expect(result.output).toContain(personalLine);
    expect(result.output).toContain("  ✓ Created the private repo nora/nora-hedge");
    expect(existsSync(githubRepo(home, "acme/nora-hedge"))).toBe(false);
    expect(existsSync(join(home, ".config/hedge/teams.json"))).toBe(false);
  });

  test("--add and --remove take the team pack by name with the flag", async () => {
    const home = temp.make("home-");
    const removed = await run(home, [...personal, ...team, "--remove", "acme"]);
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

  test("team workflow and setting flags wait for the flag's source on a fresh machine", async () => {
    const home = temp.make("home-");
    const result = await run(home, [...quiet, ...team, "--preset", "starter", ...inOrg, "--workflows", "acme-reviews=off", "--set", "acme.handle=nora"]);
    expect(result.code).toBe(0);
    expect(await pushedAnswers(home, "acme/nora-hedge")).toMatchObject({ workflows: { "acme-reviews": false }, settings: expect.objectContaining({ "acme.handle": "nora" }) });
  });

  test("the SSH devbox question is skipped for a loaded ownDevbox pack, also by its old name, and asked for an unknown pack", async () => {
    const home = temp.make("home-");
    const skipped = await run(home, [...quiet, ...team, "--preset", "starter", ...inOrg]);
    expect(skipped.code).toBe(0);
    expect(skipped.output).not.toContain(devboxAsked);

    const profile = join(profilePath(home), "hedge.json");
    writeFileSync(profile, JSON.stringify({ ...JSON.parse(readFileSync(profile, "utf8")), packs: ["pull-requests", "acme-old"] }, null, 2));
    const renamed = await run(home, quiet);
    expect(renamed.code).toBe(0);
    expect(renamed.output).not.toContain(devboxAsked);

    const unknown = await run(home, quiet, unreachable);
    expect(unknown.code).toBe(0);
    expect(unknown.output).toContain(devboxAsked);
  });

  test("across versions, a team manifest from before ownDevbox asks the devbox question, and the same pack with the field skips it", async () => {
    const older = temp.make("home-");
    const asked = await run(older, [...quiet, ...team, "--preset", "starter", ...inOrg], teamSource({ [teamRef.repo]: [withoutField] }));
    expect(asked.code).toBe(0);
    expect(asked.output).toContain(devboxAsked);

    const newer = temp.make("home-");
    const skipped = await run(newer, [...quiet, ...team, "--preset", "starter", ...inOrg], teamSource({ [teamRef.repo]: [{ ...withoutField, ownDevbox: true }] }));
    expect(skipped.code).toBe(0);
    expect(skipped.output).not.toContain(devboxAsked);
  });

  test("refuses a value that is no owner/repo, starts with a hyphen, or names Hedge's own or a default source, and an empty value", async () => {
    for (const value of ["acme", "acme/team/pack", "-acme/pack", "acme/-pack", "PostHog/hedge", "silthus/agent-skills", "engine/pack", "agent-skills/pack"]) {
      const home = temp.make("home-");
      const refused = await run(home, [...quiet, "--team", value]);
      expect(refused.code).toBe(2);
      expect(refused.output).toContain(`hedge setup: --team ${value}`);
      expect(existsSync(join(home, ".config/hedge/machine.json"))).toBe(false);
    }
    const empty = await run(temp.make("home-"), [...quiet, "--team", ""]);
    expect(empty.code).toBe(2);
    expect(empty.output).toContain("hedge setup: --team needs a value");
  });

  test("a pack's ownDevbox must be true or false", async () => {
    const dir = temp.make("packs-");
    mkdirSync(join(dir, "packs/acme"), { recursive: true });
    writeFileSync(join(dir, "packs/acme/pack.json"), JSON.stringify({ ...acmePack, ownDevbox: "yes" }));
    await expect(loadPacks(dir)).rejects.toThrow("ownDevbox must be true or false");
  });
});
