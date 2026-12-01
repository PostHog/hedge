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
const rulesPack = { schema: 1, name: "acme", summary: "Team rules only.", profileOrg: "acme" };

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

const run = (home: string, args: string[], fetch = teamSource(), options: { member?: boolean; polls?: { github?: number }; onApply?: () => void } = {}) =>
  hedgeSetup(home, args, [], fakeMachine(home, options.polls ?? {}, { org: options.member ?? true }), fetch, 0, "linux", options.onApply);

const teamsPath = (home: string) => join(home, ".config/hedge/teams.json");
const teamsFile = (home: string) => (existsSync(teamsPath(home)) ? JSON.parse(readFileSync(teamsPath(home), "utf8")) : undefined);

function newMachine(home: string) {
  rmSync(join(home, ".config/hedge"), { recursive: true });
  rmSync(profilePath(home), { recursive: true });
}

async function teamMachine(home: string, args: string[] = []) {
  const made = await run(home, [...quiet, ...team, "--preset", "starter", ...inOrg, ...args]);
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

    const signedIn = await run(home, quiet);
    expect(signedIn.code).toBe(0);
    expect(signedIn.output).toContain("  ✓ Reusing your repo acme/nora-hedge");
    expect(signedIn.output).not.toContain(personalLine);
    expect(existsSync(githubRepo(home, "nora/nora-hedge"))).toBe(false);
    expect(await pushedAnswers(home, "acme/nora-hedge")).toMatchObject({ packs: ["pull-requests", "acme", "communication"], sources: expect.arrayContaining([teamRef]) });
  });

  test("a rerun without the flag keeps the team source and its pack", async () => {
    const home = temp.make("home-");
    await teamMachine(home);
    const rerun = await run(home, [...quiet, "--add", "communication"]);
    expect(rerun.code).toBe(0);
    expect(await pushedAnswers(home, "acme/nora-hedge")).toMatchObject({ packs: ["pull-requests", "acme", "communication"], sources: expect.arrayContaining([teamRef]) });
  });

  test("a team source that does not load, loads only from the cache, or has no packs stops with exit 1 and saves nothing for it", async () => {
    for (const fetch of [unreachable, cachedOnly(), teamSource({ [teamRef.repo]: [] })]) {
      const home = temp.make("home-");
      const failed = await run(home, [...quiet, ...team, "--preset", "starter", ...inOrg], fetch);
      expect(failed.code).toBe(1);
      expect(failed.output).toContain("--team acme/team-pack");
      expect(existsSync(githubRepo(home, "acme/nora-hedge"))).toBe(false);
      expect(existsSync(githubRepo(home, "nora/nora-hedge"))).toBe(false);
      expect(machineFile(home).profileDir).toBeUndefined();
      expect(machineFile(home).setup?.draft?.sources ?? []).not.toContainEqual(teamRef);
      expect(teamsFile(home)).toEqual([]);
    }

    const home = temp.make("home-");
    expect((await run(home, [...quiet, "--preset", "starter", "--devbox", "skip"])).code).toBe(0);
    const before = await pushedAnswers(home);
    const joined = await run(home, [...quiet, ...team], unreachable);
    expect(joined.code).toBe(1);
    expect(joined.output).toContain("--team acme/team-pack");
    expect(await pushedAnswers(home)).toEqual(before);
    expect(teamsFile(home)).toEqual([]);
  });

  test("an owner where the account is no active member stops with exit 1 and one line that says so", async () => {
    const home = temp.make("home-");
    const refused = await run(home, [...quiet, ...team, "--preset", "starter"], teamSource(), { member: false });
    expect(refused.code).toBe(1);
    expect(refused.output).toContain("--team acme/team-pack: your GitHub account is not an active member of the acme org");
    expect(refused.output).not.toContain(personalLine);
    expect(existsSync(githubRepo(home, "nora/nora-hedge"))).toBe(false);
    expect(teamsFile(home)).toEqual([]);
  });

  test("a resume after the GitHub sign-in with a new flag loads the team, and a stopped run's entry loads on a later run", async () => {
    const home = temp.make("home-");
    const stopped = await hedgeSetup(home, ["--preset", "starter", "--plan", "claude"], [], fakeMachine(home, {}, { org: true }), teamSource());
    expect([stopped.code, stopped.prompts]).toEqual([130, ["Press ↵ to keep them, or e to change them: "]]);
    expect(stopped.output).toContain("  ✓ Sign in to GitHub: already done");
    const resumed = await run(home, [...quiet, ...team, "--preset", "starter", ...inOrg]);
    expect(resumed.code).toBe(0);
    expect(resumed.output).toContain("  ✓ You are in the acme org, so the Acme pack is ticked");
    expect(await pushedAnswers(home, "acme/nora-hedge")).toMatchObject({ packs: ["pull-requests", "acme"], sources: expect.arrayContaining([teamRef]) });

  });

  test("a set-up machine whose join stopped at a team question joins on a later run that answers it, without the flag", async () => {
    const asks = teamSource({ [teamRef.repo]: [{ ...acmePack, settings: [{ key: "acme.handle", question: "What is your team handle?", type: "string", ask: "setup" }] }] });
    const home = temp.make("home-");
    expect((await run(home, [...quiet, "--preset", "starter", "--devbox", "skip"], asks)).code).toBe(0);
    const before = await pushedAnswers(home);
    const stopped = await run(home, [...quiet, ...team], asks);
    expect(stopped.code).toBe(2);
    expect(stopped.output).toContain("--set acme.handle=");
    expect(await pushedAnswers(home)).toEqual(before);
    const answered = await run(home, [...quiet, "--set", "acme.handle=nora"], asks);
    expect(answered.code).toBe(0);
    expect(await pushedAnswers(home)).toMatchObject({ packs: ["pull-requests", "acme"], sources: expect.arrayContaining([teamRef]), settings: expect.objectContaining({ "acme.handle": "nora" }) });
  });

  test("a set-up machine that joins with --workflows for a team workflow saves that workflow", async () => {
    const home = temp.make("home-");
    expect((await run(home, [...quiet, "--preset", "starter", "--devbox", "skip"])).code).toBe(0);
    const joined = await run(home, [...quiet, ...team, "--workflows", "acme-reviews=off"]);
    expect(joined.code).toBe(0);
    expect(await pushedAnswers(home)).toMatchObject({ packs: ["pull-requests", "acme"], workflows: expect.objectContaining({ "acme-reviews": false }) });
  });

  test("the source that passed the fresh check is the one setup adds, even when a second fetch would fail", async () => {
    const home = temp.make("home-");
    const served = teamSource();
    let fetches = 0;
    const once = async (ref: SourceRef) => (++fetches === 1 ? served(ref) : unreachable(ref));
    const joined = await run(home, [...quiet, ...team, "--preset", "starter", ...inOrg], once);
    expect(joined.code).toBe(0);
    expect(await pushedAnswers(home, "acme/nora-hedge")).toMatchObject({ packs: ["pull-requests", "acme"], sources: expect.arrayContaining([teamRef]) });
  });

  test("a team pack named like a pack Hedge has stops with exit 1 and saves nothing for it", async () => {
    const home = temp.make("home-");
    const clash = await run(home, [...quiet, ...team, "--preset", "starter"], teamSource({ [teamRef.repo]: [{ schema: 1, name: "memory", summary: "Team memory." }] }));
    expect(clash.code).toBe(1);
    expect(clash.output).toContain("--team acme/team-pack: its pack memory has the name of a pack Hedge already has");
    expect(existsSync(githubRepo(home, "nora/nora-hedge"))).toBe(false);
    const retried = await run(home, [...quiet, "--preset", "starter", "--devbox", "skip"]);
    expect(retried.code).toBe(0);
    expect((await pushedAnswers(home)).sources).not.toContainEqual(teamRef);
  });

  test("a team pack named like a pack of a team source already in the teams file stops with exit 1 and saves nothing for it", async () => {
    const home = temp.make("home-");
    const beta = { org: "beta", source: { name: "beta", repo: "beta/packs", ref: "main" } };
    mkdirSync(join(home, ".config/hedge"), { recursive: true });
    writeFileSync(teamsPath(home), JSON.stringify([beta]));
    const served = teamSource({ [teamRef.repo]: [acmePack], [beta.source.repo]: [{ ...acmePack, profileOrg: "beta" }] });
    const clash = await run(home, [...quiet, ...team, "--preset", "starter", "--devbox", "skip"], served);
    expect(clash.code).toBe(1);
    expect(clash.output).toContain("--team acme/team-pack: its pack acme has the name of a pack Hedge already has");
    expect(teamsFile(home)).toEqual([beta]);
    const retried = await run(home, [...quiet, "--preset", "starter", ...inOrg], served);
    expect(retried.code).toBe(0);
    expect(await pushedAnswers(home, "beta/nora-hedge")).toMatchObject({ sources: expect.arrayContaining([beta.source]) });
    expect((await pushedAnswers(home, "beta/nora-hedge")).sources).not.toContainEqual(teamRef);
  });

  test("a fresh join that setup refuses with exit 2 after the sign-in leaves no team behind", async () => {
    const home = temp.make("home-");
    const refused = await run(home, [...quiet, ...team, "--preset", "starter", "--workflows", "typo=off"]);
    expect(refused.code).toBe(2);
    expect(refused.output).toContain("typo");
    expect(teamsFile(home)).toEqual([]);
    const retried = await run(home, [...quiet, "--preset", "starter", "--devbox", "skip"]);
    expect(retried.code).toBe(0);
    expect((await pushedAnswers(home)).sources).not.toContainEqual(teamRef);
  });

  test("a command that setup refuses with exit 2 leaves no team behind, and an empty --team is refused", async () => {
    const home = temp.make("home-");
    const refused = await run(home, [...quiet, ...team, "--preset", "typo"]);
    expect(refused.code).toBe(2);
    expect(teamsFile(home)).toBeUndefined();
    expect((await run(home, [...quiet, "--preset", "starter", "--devbox", "skip"])).code).toBe(0);
    expect((await pushedAnswers(home)).sources).not.toContainEqual(teamRef);

    const empty = await run(temp.make("home-"), [...quiet, "--team", ""]);
    expect(empty.code).toBe(2);
    expect(empty.output).toContain("hedge setup: --team needs a value");
  });

  test("a run that stopped after the profile gets the flag's team into the profile file", async () => {
    const home = temp.make("home-");
    const stopped = await run(home, [...quiet, "--preset", "starter", "--devbox", "skip"], teamSource(), {
      onApply: () => {
        throw new Error("apply stopped");
      },
    });
    expect(stopped.code).toBe(1);
    expect(existsSync(join(profilePath(home), "hedge.json"))).toBe(true);
    const joined = await run(home, [...quiet, ...team]);
    expect(joined.code).toBe(0);
    expect(JSON.parse(readFileSync(join(profilePath(home), "hedge.json"), "utf8"))).toMatchObject({ packs: ["pull-requests", "acme"], sources: expect.arrayContaining([teamRef]) });
    expect(await pushedAnswers(home)).toMatchObject({ sources: expect.arrayContaining([teamRef]) });
  });

  test("the flag's source name, held for another repo by the teams file, the draft or the profile, stops with exit 2 and names both; every other source keeps main's silent skip", async () => {
    const home = temp.make("home-");
    await teamMachine(home);
    const before = await pushedAnswers(home, "acme/nora-hedge");
    const refused = await run(home, [...quiet, "--team", "Acme/other-pack"]);
    expect(refused.code).toBe(2);
    expect(refused.output).toContain("hedge setup: --team Acme/other-pack: the source name acme is taken by acme/team-pack");

    rmSync(teamsPath(home));
    const fromProfile = await run(home, [...quiet, "--team", "acme/other-pack"]);
    expect(fromProfile.code).toBe(2);
    expect(fromProfile.output).toContain("hedge setup: --team acme/other-pack: the source name acme is taken by acme/team-pack");
    expect(teamsFile(home)).toBeUndefined();

    newMachine(home);
    const found = await run(home, [...quiet, "--team", "acme/other-pack"], teamSource({ [teamRef.repo]: [acmePack], "acme/other-pack": [acmePack] }));
    expect(found.code).toBe(2);
    expect(found.output).toContain("hedge setup: --team acme/other-pack: the source name acme is taken by acme/team-pack");
    expect(teamsFile(home)).toEqual([]);
    expect(await pushedAnswers(home, "acme/nora-hedge")).toEqual(before);
    expect((await run(home, [...quiet, ...team])).code).toBe(0);
    expect((await pushedAnswers(home, "acme/nora-hedge")).sources.filter((source: SourceRef) => source.name === "acme")).toEqual([teamRef]);

    const same = await run(home, [...quiet, ...team]);
    expect(same.code).toBe(0);
    expect(await pushedAnswers(home, "acme/nora-hedge")).toEqual(before);

    writeFileSync(teamsPath(home), JSON.stringify([{ org: "acme", source: { ...teamRef, repo: "acme/other-pack" } }]));
    const skipped = await run(home, quiet, teamSource({ [teamRef.repo]: [acmePack], "acme/other-pack": [{ ...acmePack, name: "other" }] }));
    expect(skipped.code).toBe(0);
    expect(await pushedAnswers(home, "acme/nora-hedge")).toEqual(before);
  });

  test("a member's second machine finds the org profile only with the flag", async () => {
    const home = temp.make("home-");
    await teamMachine(home);
    newMachine(home);
    const without = await hedgeSetup(home, ["--preset", "starter", "--plan", "claude", "--devbox", "skip"], ["", ""], fakeMachine(home, {}, { org: true }), teamSource());
    expect(without.code).toBe(0);
    expect(without.output).toContain(personalLine);
    expect(without.output).toContain("  ✓ Created the private repo nora/nora-hedge");

    const other = temp.make("home-");
    await teamMachine(other);
    newMachine(other);
    const withFlag = await run(other, [...quiet, ...team]);
    expect(withFlag.code).toBe(0);
    expect(withFlag.output).toContain("  ✓ Reusing your repo acme/nora-hedge");
    expect(withFlag.output).not.toContain(personalLine);
  });

  test("without the flag, a new person gets a profile in their own account and the line about a team command", async () => {
    const home = temp.make("home-");
    const result = await hedgeSetup(home, ["--preset", "starter", "--plan", "claude"], ["", ""]);
    expect(result.code).toBe(0);
    expect(result.output).toContain(personalLine);
    expect(result.output).toContain("  ✓ Created the private repo nora/nora-hedge");
    expect(existsSync(githubRepo(home, "acme/nora-hedge"))).toBe(false);
    expect(teamsFile(home)).toBeUndefined();
  });

  test("--add and --remove take the team pack by name with the flag, and on a team machine whose teams file is gone", async () => {
    const home = temp.make("home-");
    const removed = await run(home, [...quiet, ...team, "--preset", "starter", "--remove", "acme", "--devbox", "skip"]);
    expect(removed.code).toBe(0);
    expect(await pushedAnswers(home)).toMatchObject({ packs: ["pull-requests"], sources: expect.arrayContaining([teamRef]) });
    const added = await run(home, [...quiet, ...team, "--add", "acme"]);
    expect(added.code).toBe(0);
    expect((await pushedAnswers(home)).packs).toEqual(["pull-requests", "acme"]);

    rmSync(teamsPath(home));
    const offline = await run(home, [...quiet, "--remove", "acme", "--devbox", "skip"], unreachable);
    expect(offline.code).toBe(0);
    expect((await pushedAnswers(home)).packs).toEqual(["pull-requests"]);
    const back = await run(home, [...quiet, "--add", "acme"]);
    expect(back.code).toBe(0);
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

  test("the SSH devbox question is skipped for a loaded ownDevbox pack, also by its old name, and asked for an unknown or rules-only pack", async () => {
    const home = temp.make("home-");
    const skipped = await run(home, [...quiet, ...team, "--preset", "starter", ...inOrg]);
    expect(skipped.code).toBe(0);
    expect(skipped.output).not.toContain(devboxAsked);

    const oldName = temp.make("home-");
    expect((await run(oldName, [...quiet, ...team, "--preset", "starter", ...inOrg])).code).toBe(0);
    const profile = join(profilePath(oldName), "hedge.json");
    writeFileSync(profile, JSON.stringify({ ...JSON.parse(readFileSync(profile, "utf8")), packs: ["pull-requests", "acme-old"] }, null, 2));
    const renamed = await run(oldName, quiet);
    expect(renamed.code).toBe(0);
    expect(renamed.output).not.toContain(devboxAsked);

    const unknown = await run(oldName, quiet, unreachable);
    expect(unknown.code).toBe(0);
    expect(unknown.output).toContain(devboxAsked);

    const rules = temp.make("home-");
    const asked = await run(rules, [...quiet, ...team, "--preset", "starter", ...inOrg], teamSource({ [teamRef.repo]: [rulesPack] }));
    expect(asked.code).toBe(0);
    expect(asked.output).toContain(devboxAsked);
  });

  test("an existing team machine after the update, with no teams file, runs as before", async () => {
    const home = temp.make("home-");
    await teamMachine(home);
    rmSync(teamsPath(home));
    const before = await pushedAnswers(home, "acme/nora-hedge");
    const rerun = await run(home, quiet);
    expect(rerun.code).toBe(0);
    expect(rerun.output).not.toContain(devboxAsked);
    expect(await pushedAnswers(home, "acme/nora-hedge")).toEqual(before);
    expect(teamsFile(home)).toBeUndefined();
  });

  test("refuses a value that is no owner/repo, starts with a hyphen, or names Hedge's own or a default source", async () => {
    for (const value of ["acme", "acme/team/pack", "-acme/pack", "acme/-pack", "PostHog/hedge", "silthus/agent-skills", "engine/pack", "agent-skills/pack"]) {
      const home = temp.make("home-");
      const refused = await run(home, [...quiet, "--team", value]);
      expect(refused.code).toBe(2);
      expect(refused.output).toContain(`hedge setup: --team ${value}`);
      expect(teamsFile(home)).toBeUndefined();
    }
  });

  test("a teams file that cannot be read stops setup with exit 1 and names the file", async () => {
    const home = temp.make("home-");
    mkdirSync(join(home, ".config/hedge"), { recursive: true });
    for (const text of ["{not json", JSON.stringify([{ org: "acme" }])]) {
      writeFileSync(teamsPath(home), text);
      const stopped = await run(home, [...quiet, "--preset", "starter"]);
      expect(stopped.code).toBe(1);
      expect(stopped.output).toContain(teamsPath(home));
    }
  });

  test("a pack's ownDevbox must be true or false", async () => {
    const dir = temp.make("packs-");
    mkdirSync(join(dir, "packs/acme"), { recursive: true });
    writeFileSync(join(dir, "packs/acme/pack.json"), JSON.stringify({ ...acmePack, ownDevbox: "yes" }));
    await expect(loadPacks(dir)).rejects.toThrow("ownDevbox must be true or false");
  });
});
