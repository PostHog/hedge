import { afterEach, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadPacks } from "../pack/manifest.ts";
import type { FetchedSource, PackSetting, SourceRef } from "../pack/types.ts";
import { isolateGit, spawnGit, tempDirs } from "../testing/git.ts";
import { profilePath, profileTopic } from "./profile.ts";
import { fakeMachine, githubRepo, hedgeSetup, markRepo, pushedAnswers } from "./testing.ts";

isolateGit();
const temp = tempDirs();
afterEach(() => temp.cleanup());

const starter = ["--preset", "starter", "--plan", "claude"];

function teamSource(pack: { profileOrg?: string; settings?: PackSetting[] }): (ref: SourceRef) => Promise<FetchedSource> {
  const dir = temp.make("team-");
  mkdirSync(join(dir, "packs/posthog"), { recursive: true });
  writeFileSync(join(dir, "packs/posthog/pack.json"), JSON.stringify({ schema: 1, name: "posthog", summary: "Team rules.", ...pack }));
  return async (ref) => ({ ref, dir, packs: await loadPacks(dir) });
}

const teamSetup = (home: string, args: string[], replies: string[] = [], options: { renamed?: Record<string, string>; createFails?: string } = {}) => hedgeSetup(home, args, replies, fakeMachine(home, {}, { org: true, ...options }), teamSource({ profileOrg: "acme" }));
async function bareRepo(home: string, repo: string) {
  mkdirSync(githubRepo(home, repo), { recursive: true });
  await spawnGit(githubRepo(home, repo), "init", "-q", "--bare", "-b", "main");
}

const ownerLine = "  --set base.profileOwner=<org|own>   Where should your profile repo live?";

describe("hedge setup asks where the profile repo goes when a team pack keeps profiles in its org", () => {
  test("a run without a person creates no repo and lists the question with its answers", async () => {
    for (const flag of ["--chat", "--non-interactive"]) {
      const home = temp.make("home-");
      const result = await teamSetup(home, [flag, ...starter, "--devbox", "skip"]);
      expect(result.code).toBe(2);
      expect(result.output).toContain(ownerLine);
      expect(existsSync(githubRepo(home, "acme/nora-hedge"))).toBe(false);
      expect(existsSync(githubRepo(home, "nora/nora-hedge"))).toBe(false);
    }
  });

  test("own puts the profile in the person's account, saves the choice, and prints no move hint on a rerun", async () => {
    const home = temp.make("home-");
    const result = await teamSetup(home, ["--chat", ...starter, "--devbox", "skip", "--set", "base.profileOwner=own"]);
    expect(result.code).toBe(0);
    expect(result.output).toContain("  ✓ Created the private repo nora/nora-hedge");
    expect(existsSync(githubRepo(home, "acme/nora-hedge"))).toBe(false);
    expect((await pushedAnswers(home)).settings).toEqual({ "base.profileOwner": "own" });

    rmSync(join(home, ".config/hedge"), { recursive: true });
    rmSync(profilePath(home), { recursive: true });
    const rerun = await teamSetup(home, ["--chat", ...starter, "--devbox", "skip"]);
    expect(rerun.code).toBe(0);
    expect(rerun.output).toContain("  ✓ Reusing your repo nora/nora-hedge");
    expect(rerun.output).not.toContain("To move yours there");
  });

  test("org puts the profile in the org", async () => {
    const home = temp.make("home-");
    const result = await teamSetup(home, ["--chat", ...starter, "--devbox", "skip", "--set", "base.profileOwner=org"]);
    expect(result.code).toBe(0);
    expect(result.output).toContain("  ✓ Created the private repo acme/nora-hedge in the acme org");
    expect(existsSync(githubRepo(home, "nora/nora-hedge"))).toBe(false);
  });

  test("in a terminal it recommends the org, and a name typed after picking the own account wins", async () => {
    const home = temp.make("home-");
    const result = await teamSetup(home, [...starter, "--devbox", "skip"], ["", "2", "my-hedge", ""]);
    expect(result.code).toBe(0);
    expect(result.output).toContain("? Where should your profile repo live?");
    expect(result.output).toContain("  1) In the acme GitHub org: teammates and their agents can read it, but you may not be allowed to delete or move it (default)");
    expect(result.output).toContain("  2) In your own GitHub account: only you can read it, and you can delete or move it");
    expect(result.output).toContain("  ✓ Created the private repo nora/my-hedge");
    expect(existsSync(githubRepo(home, "acme/nora-hedge"))).toBe(false);
    expect(existsSync(githubRepo(home, "nora/nora-hedge"))).toBe(false);
  });

  test("asks nothing when the profile exists, and the move hint names how to keep it in the account", async () => {
    const home = temp.make("home-");
    expect((await hedgeSetup(home, ["--chat", ...starter, "--devbox", "skip"])).code).toBe(0);
    rmSync(join(home, ".config/hedge"), { recursive: true });
    rmSync(profilePath(home), { recursive: true });

    const rerun = await teamSetup(home, ["--chat", ...starter, "--devbox", "skip"]);
    expect(rerun.code).toBe(0);
    expect(rerun.output).not.toContain(ownerLine);
    expect(rerun.output).toContain("  · Your team keeps profiles in the acme org. To move yours there, run:");
    expect(rerun.output).toContain("    To keep it in your account and stop this note, run: hedge set base.profileOwner=own");

    const chosen = await teamSetup(home, ["--chat", ...starter, "--devbox", "skip", "--set", "base.profileOwner=org"]);
    expect(chosen.code).toBe(0);
    expect(chosen.output).toContain("  · Your team keeps profiles in the acme org. To move yours there, run:");
  });

  test.each(["own", " own "])("own, given as %p, stops and writes nothing when a profile repo of the person's exists in the org, even beside a public legacy profile", async (given) => {
    const home = temp.make("home-");
    await bareRepo(home, "acme/nora-hedge");
    await bareRepo(home, "nora/hedge-profile");
    const result = await hedgeSetup(home, ["--chat", ...starter, "--devbox", "skip", "--set", `base.profileOwner=${given}`], [], fakeMachine(home, {}, { org: true, publicRepos: ["nora/hedge-profile"] }), teamSource({ profileOrg: "acme" }));
    expect(result.code).toBe(1);
    expect(result.output).toContain("You chose to keep your profile in your own GitHub account, but acme/nora-hedge in the acme org is a Hedge profile of yours, so Hedge pushes nothing. To use it, run hedge setup again with --set base.profileOwner=org. To keep your profile in your account, ask an acme owner to move or delete acme/nora-hedge, then run hedge setup again.");
    expect(existsSync(githubRepo(home, "nora/nora-hedge"))).toBe(false);
    expect(await spawnGit(githubRepo(home, "acme/nora-hedge"), "branch", "--list")).toBe("");
    expect(await spawnGit(githubRepo(home, "nora/hedge-profile"), "branch", "--list")).toBe("");
  });

  test("own reuses the person's profile with a typed name, found by its topic, even when an old copy sits in the org", async () => {
    const home = temp.make("home-");
    expect((await teamSetup(home, [...starter, "--devbox", "skip"], ["", "2", "my-hedge", ""])).code).toBe(0);
    await bareRepo(home, "acme/nora-hedge");
    rmSync(join(home, ".config/hedge"), { recursive: true });
    rmSync(profilePath(home), { recursive: true });

    const rerun = await teamSetup(home, ["--chat", ...starter, "--devbox", "skip", "--set", "base.profileOwner=own"]);
    expect(rerun.code).toBe(0);
    expect(rerun.output).toContain("  ✓ Reusing your repo nora/my-hedge");
    expect(await spawnGit(githubRepo(home, "acme/nora-hedge"), "branch", "--list")).toBe("");
  });

  test("own with the team pack removed ignores the org, and creates the profile in the person's account", async () => {
    const home = temp.make("home-");
    await bareRepo(home, "acme/nora-hedge");
    const result = await teamSetup(home, ["--chat", ...starter, "--devbox", "skip", "--remove", "posthog", "--set", "base.profileOwner=own"]);
    expect(result.code).toBe(0);
    expect(result.output).toContain("  ✓ Created the private repo nora/nora-hedge");
    expect(await spawnGit(githubRepo(home, "acme/nora-hedge"), "branch", "--list")).toBe("");
  });

  test("stops when the clone's repo moved to the person's account under another name, and moving it back on GitHub gets setup going again", async () => {
    const home = temp.make("home-");
    expect((await teamSetup(home, ["--chat", ...starter, "--devbox", "skip", "--set", "base.profileOwner=org"])).code).toBe(0);
    mkdirSync(join(githubRepo(home, "nora/my-hedge"), ".."), { recursive: true });
    renameSync(githubRepo(home, "acme/nora-hedge"), githubRepo(home, "nora/my-hedge"));
    rmSync(join(home, ".config/hedge"), { recursive: true });

    const rerun = await teamSetup(home, ["--chat", ...starter, "--devbox", "skip"], [], { renamed: { "acme/nora-hedge": "nora/my-hedge" } });
    expect(rerun.code).toBe(1);
    expect(rerun.output).toContain("is a clone of acme/nora-hedge, which GitHub now redirects to nora/my-hedge, so Hedge pushes nothing to it. Point the clone's origin at your profile repo, or move the repo on GitHub, then run hedge setup again.");
    expect(existsSync(githubRepo(home, "nora/nora-hedge"))).toBe(false);

    renameSync(githubRepo(home, "nora/my-hedge"), githubRepo(home, "acme/nora-hedge"));
    const working = await teamSetup(home, ["--chat", ...starter, "--devbox", "skip"]);
    expect(working.code).toBe(0);
    expect(working.output).toContain("  ✓ Reusing your repo acme/nora-hedge");
  });

  test("own reuses the person's private profile, even when an old copy sits in the org", async () => {
    const home = temp.make("home-");
    expect((await teamSetup(home, ["--chat", ...starter, "--devbox", "skip", "--set", "base.profileOwner=own"])).code).toBe(0);
    await bareRepo(home, "acme/nora-hedge");
    rmSync(join(home, ".config/hedge"), { recursive: true });
    rmSync(profilePath(home), { recursive: true });

    const rerun = await teamSetup(home, ["--chat", ...starter, "--devbox", "skip", "--set", "base.profileOwner=own"]);
    expect(rerun.code).toBe(0);
    expect(rerun.output).toContain("  ✓ Reusing your repo nora/nora-hedge");
    expect(await spawnGit(githubRepo(home, "acme/nora-hedge"), "branch", "--list")).toBe("");
  });

  test("stops, and writes nothing, when the clone's repo moved to another profile name, and reuses it once the clone points there", async () => {
    const home = temp.make("home-");
    expect((await teamSetup(home, ["--chat", ...starter, "--devbox", "skip", "--set", "base.profileOwner=own"])).code).toBe(0);
    mkdirSync(join(githubRepo(home, "acme/nora-hedge"), ".."), { recursive: true });
    renameSync(githubRepo(home, "nora/nora-hedge"), githubRepo(home, "acme/nora-hedge"));
    rmSync(join(home, ".config/hedge"), { recursive: true });

    const before = await spawnGit(githubRepo(home, "acme/nora-hedge"), "rev-parse", "main");
    const moved = { renamed: { "nora/nora-hedge": "acme/nora-hedge" } };
    const kept = await teamSetup(home, ["--chat", ...starter, "--devbox", "skip", "--set", "base.profileOwner=own"], [], moved);
    expect(kept.code).toBe(1);
    expect(kept.output).toContain(`${profilePath(home)} is a clone of nora/nora-hedge, which GitHub now redirects to acme/nora-hedge, so Hedge pushes nothing to it. Point the clone's origin at your profile repo, or move the repo on GitHub, then run hedge setup again.`);

    const stopped = await teamSetup(home, ["--chat", ...starter, "--devbox", "skip", "--set", "base.profileOwner=org"], [], moved);
    expect(stopped.code).toBe(1);
    expect(stopped.output).toContain(`${profilePath(home)} is a clone of nora/nora-hedge, which GitHub now redirects to acme/nora-hedge, so Hedge pushes nothing to it. Point the clone's origin at your profile repo, or move the repo on GitHub, then run hedge setup again.`);
    expect(existsSync(githubRepo(home, "nora/nora-hedge"))).toBe(false);
    expect(await spawnGit(githubRepo(home, "acme/nora-hedge"), "rev-parse", "main")).toBe(before);

    await spawnGit(profilePath(home), "remote", "set-url", "origin", "https://github.com/acme/nora-hedge.git");
    const rerun = await teamSetup(home, ["--chat", ...starter, "--devbox", "skip", "--set", "base.profileOwner=org"], [], moved);
    expect(rerun.code).toBe(0);
    expect(rerun.output).toContain("  ✓ Reusing your repo acme/nora-hedge");
    expect(rerun.output).not.toContain(ownerLine);
  });

  test("own stops, and writes nothing, on a machine whose clone is of the profile in the org", async () => {
    const home = temp.make("home-");
    expect((await teamSetup(home, ["--chat", ...starter, "--devbox", "skip", "--set", "base.profileOwner=org"])).code).toBe(0);
    const before = await spawnGit(githubRepo(home, "acme/nora-hedge"), "rev-parse", "main");

    const rerun = await teamSetup(home, ["--chat", ...starter, "--devbox", "skip", "--set", "base.profileOwner=own"]);
    expect(rerun.code).toBe(1);
    expect(rerun.output).toContain("You chose to keep your profile in your own GitHub account, but acme/nora-hedge in the acme org is a Hedge profile of yours, so Hedge pushes nothing.");
    expect(await spawnGit(githubRepo(home, "acme/nora-hedge"), "rev-parse", "main")).toBe(before);
    expect(existsSync(githubRepo(home, "nora/nora-hedge"))).toBe(false);
  });

  test("own reuses a private legacy profile without the profile topic, even when a copy sits in the org", async () => {
    const home = temp.make("home-");
    expect((await teamSetup(home, ["--chat", ...starter, "--devbox", "skip", "--set", "base.profileOwner=own"])).code).toBe(0);
    renameSync(githubRepo(home, "nora/nora-hedge"), githubRepo(home, "nora/hedge-profile"));
    rmSync(join(githubRepo(home, "nora/hedge-profile"), "topics"), { force: true });
    await bareRepo(home, "acme/nora-hedge");
    rmSync(join(home, ".config/hedge"), { recursive: true });
    rmSync(profilePath(home), { recursive: true });

    const rerun = await teamSetup(home, ["--chat", ...starter, "--devbox", "skip", "--set", "base.profileOwner=own"]);
    expect(rerun.code).toBe(0);
    expect(rerun.output).toContain("  ✓ Reusing your repo nora/hedge-profile");
    expect(await spawnGit(githubRepo(home, "acme/nora-hedge"), "branch", "--list")).toBe("");
  });

  test("own looks up no legacy profile when the machine's clone or the person's profile name already resolves", async () => {
    const home = temp.make("home-");
    expect((await teamSetup(home, ["--chat", ...starter, "--devbox", "skip", "--set", "base.profileOwner=own"])).code).toBe(0);
    await bareRepo(home, "nora/hedge-profile");
    rmSync(join(home, ".config/hedge"), { recursive: true });
    const legacyFails = () => fakeMachine(home, {}, { org: true, lookupFails: "nora/hedge-profile" });

    const rerun = await hedgeSetup(home, ["--chat", ...starter, "--devbox", "skip", "--set", "base.profileOwner=own"], [], legacyFails(), teamSource({ profileOrg: "acme" }));
    expect(rerun.code).toBe(0);
    expect(rerun.output).toContain("  ✓ Reusing your repo nora/nora-hedge");

    rmSync(join(home, ".config/hedge"), { recursive: true });
    rmSync(profilePath(home), { recursive: true });
    const fresh = await hedgeSetup(home, ["--chat", ...starter, "--devbox", "skip", "--set", "base.profileOwner=own"], [], legacyFails(), teamSource({ profileOrg: "acme" }));
    expect(fresh.code).toBe(0);
    expect(fresh.output).toContain("  ✓ Reusing your repo nora/nora-hedge");
  });

  test("own stops, and writes nothing, at the machine's org clone even with the team pack removed", async () => {
    const home = temp.make("home-");
    expect((await teamSetup(home, ["--chat", ...starter, "--devbox", "skip", "--set", "base.profileOwner=org"])).code).toBe(0);
    const before = await spawnGit(githubRepo(home, "acme/nora-hedge"), "rev-parse", "main");

    const rerun = await teamSetup(home, ["--chat", ...starter, "--devbox", "skip", "--remove", "posthog", "--set", "base.profileOwner=own"]);
    expect(rerun.code).toBe(1);
    expect(rerun.output).toContain("You chose to keep your profile in your own GitHub account, but acme/nora-hedge in the acme org is a Hedge profile of yours, so Hedge pushes nothing.");
    expect(await spawnGit(githubRepo(home, "acme/nora-hedge"), "rev-parse", "main")).toBe(before);
  });

  test("own prefers a private legacy profile over an older Fleet profile", async () => {
    const home = temp.make("home-");
    expect((await teamSetup(home, ["--chat", ...starter, "--devbox", "skip", "--set", "base.profileOwner=own"])).code).toBe(0);
    renameSync(githubRepo(home, "nora/nora-hedge"), githubRepo(home, "nora/hedge-profile"));
    await bareRepo(home, "nora/fleet-profile");
    rmSync(join(home, ".config/hedge"), { recursive: true });
    rmSync(profilePath(home), { recursive: true });

    const rerun = await teamSetup(home, ["--chat", ...starter, "--devbox", "skip", "--set", "base.profileOwner=own"]);
    expect(rerun.code).toBe(0);
    expect(rerun.output).toContain("  ✓ Reusing your repo nora/hedge-profile");
  });

  test("stops, and writes nothing, when the clone's repo was renamed to a name that is no profile name", async () => {
    const home = temp.make("home-");
    expect((await teamSetup(home, ["--chat", ...starter, "--devbox", "skip", "--set", "base.profileOwner=org"])).code).toBe(0);
    const before = await spawnGit(githubRepo(home, "acme/nora-hedge"), "rev-parse", "main");
    renameSync(githubRepo(home, "acme/nora-hedge"), githubRepo(home, "acme/nora-hedge-archive"));
    rmSync(join(home, ".config/hedge"), { recursive: true });

    const rerun = await teamSetup(home, ["--chat", ...starter, "--devbox", "skip"], [], { renamed: { "acme/nora-hedge": "acme/nora-hedge-archive" } });
    expect(rerun.code).toBe(1);
    expect(rerun.output).toContain(`${profilePath(home)} is a clone of acme/nora-hedge, which GitHub now redirects to acme/nora-hedge-archive, so Hedge pushes nothing to it. Point the clone's origin at your profile repo, or move the repo on GitHub, then run hedge setup again.`);
    expect(existsSync(githubRepo(home, "acme/nora-hedge"))).toBe(false);
    expect(await spawnGit(githubRepo(home, "acme/nora-hedge-archive"), "rev-parse", "main")).toBe(before);
  });

  test("falls back to the person's account when the org refuses a profile name that GitHub redirects to a renamed repo, and names the redirect it ends", async () => {
    const home = temp.make("home-");
    await bareRepo(home, "acme/nora-hedge-old");
    await bareRepo(home, "nora/nora-hedge-old");
    const result = await teamSetup(home, ["--chat", ...starter, "--devbox", "skip", "--set", "base.profileOwner=org"], [], { renamed: { "acme/nora-hedge": "acme/nora-hedge-old", "nora/nora-hedge": "nora/nora-hedge-old" }, createFails: "acme" });
    expect(result.code).toBe(0);
    expect(result.output).toContain("  ✓ Created the private repo nora/nora-hedge");
    expect(result.output).toContain("  · nora/nora-hedge was renamed to nora/nora-hedge-old. Hedge makes a new profile under the old name, which ends that redirect: clones of the old name no longer reach nora/nora-hedge-old.");
    expect(await spawnGit(githubRepo(home, "acme/nora-hedge-old"), "branch", "--list")).toBe("");
  });

  test("in a terminal it names the redirect a new profile would end before it asks, and a no creates nothing", async () => {
    const home = temp.make("home-");
    await bareRepo(home, "nora/nora-hedge-old");
    const result = await teamSetup(home, [...starter, "--devbox", "skip"], ["", "2", "n"], { renamed: { "nora/nora-hedge": "nora/nora-hedge-old" } });
    const note = result.output.indexOf("  · nora/nora-hedge was renamed to nora/nora-hedge-old. Hedge makes a new profile under the old name");
    expect(note).toBeGreaterThan(-1);
    expect(note).toBeLessThan(result.output.indexOf("Go ahead?"));
    expect(result.output).toContain("  Nothing was created.");
    expect(existsSync(githubRepo(home, "nora/nora-hedge"))).toBe(false);
    expect(await spawnGit(githubRepo(home, "nora/nora-hedge-old"), "branch", "--list")).toBe("");
  });

  test("in a terminal it names the redirect a typed name would end before it asks again, and a no creates nothing", async () => {
    const home = temp.make("home-");
    await bareRepo(home, "nora/my-hedge-old");
    const result = await teamSetup(home, [...starter, "--devbox", "skip"], ["", "2", "my-hedge", "n"], { renamed: { "nora/my-hedge": "nora/my-hedge-old" } });
    const note = result.output.indexOf("  · nora/my-hedge was renamed to nora/my-hedge-old. Hedge makes a new profile under the old name");
    expect(note).toBeGreaterThan(-1);
    expect(note).toBeLessThan(result.output.lastIndexOf("Go ahead?"));
    expect(result.output).toContain("  Nothing was created.");
    expect(existsSync(githubRepo(home, "nora/my-hedge"))).toBe(false);
  });

  test("in a terminal it asks again before the fallback to the person's account ends a redirect, and a no creates nothing", async () => {
    const home = temp.make("home-");
    await bareRepo(home, "nora/nora-hedge-old");
    const result = await teamSetup(home, [...starter, "--devbox", "skip"], ["", "", "", "n"], { renamed: { "nora/nora-hedge": "nora/nora-hedge-old" }, createFails: "acme" });
    const note = result.output.indexOf("  · nora/nora-hedge was renamed to nora/nora-hedge-old. Hedge makes a new profile under the old name");
    expect(note).toBeGreaterThan(result.output.indexOf("did not let you create acme/nora-hedge"));
    expect(note).toBeLessThan(result.output.lastIndexOf("Go ahead? (Y/n)"));
    expect(result.output).toContain("  Nothing was created.");
    expect(existsSync(githubRepo(home, "nora/nora-hedge"))).toBe(false);
  });

  test("own sends a renamed org profile to the person's account even with the team pack removed", async () => {
    const home = temp.make("home-");
    expect((await teamSetup(home, ["--chat", ...starter, "--devbox", "skip", "--set", "base.profileOwner=org"])).code).toBe(0);
    renameSync(githubRepo(home, "acme/nora-hedge"), githubRepo(home, "acme/nora-hedge-archive"));
    rmSync(join(home, ".config/hedge"), { recursive: true });

    const rerun = await teamSetup(home, ["--chat", ...starter, "--devbox", "skip", "--remove", "posthog", "--set", "base.profileOwner=own"], [], { renamed: { "acme/nora-hedge": "acme/nora-hedge-archive" } });
    expect(rerun.code).toBe(1);
    expect(rerun.output).toContain("is a clone of acme/nora-hedge, which GitHub now redirects to acme/nora-hedge-archive, so Hedge pushes nothing to it. Point the clone's origin at your profile repo, or move the repo on GitHub, then run hedge setup again.");
  });

  test("own reuses a private profile found by its topic, even beside a public legacy profile with the same topic", async () => {
    const home = temp.make("home-");
    expect((await teamSetup(home, [...starter, "--devbox", "skip"], ["", "2", "my-hedge", ""])).code).toBe(0);
    await bareRepo(home, "nora/hedge-profile");
    markRepo(home, "nora/hedge-profile", profileTopic("nora"));
    await bareRepo(home, "acme/nora-hedge");
    rmSync(join(home, ".config/hedge"), { recursive: true });
    rmSync(profilePath(home), { recursive: true });

    const rerun = await hedgeSetup(home, ["--chat", ...starter, "--devbox", "skip", "--set", "base.profileOwner=own"], [], fakeMachine(home, {}, { org: true, publicRepos: ["nora/hedge-profile"] }), teamSource({ profileOrg: "acme" }));
    expect(rerun.code).toBe(0);
    expect(rerun.output).toContain("  ✓ Reusing your repo nora/my-hedge");
    expect(await spawnGit(githubRepo(home, "nora/hedge-profile"), "branch", "--list")).toBe("");
  });

  test("with the team pack removed but org chosen, setup still finds the person's profile in the org on a fresh machine", async () => {
    const home = temp.make("home-");
    expect((await teamSetup(home, ["--chat", ...starter, "--devbox", "skip", "--set", "base.profileOwner=org"])).code).toBe(0);
    rmSync(join(home, ".config/hedge"), { recursive: true });
    rmSync(profilePath(home), { recursive: true });

    const rerun = await teamSetup(home, ["--chat", ...starter, "--devbox", "skip", "--remove", "posthog", "--set", "base.profileOwner=org"]);
    expect(rerun.code).toBe(0);
    expect(rerun.output).toContain("  ✓ Reusing your repo acme/nora-hedge");
    expect(existsSync(githubRepo(home, "nora/nora-hedge"))).toBe(false);
  });

  test("own never picks a public legacy profile, even with the team pack removed", async () => {
    const home = temp.make("home-");
    expect((await teamSetup(home, ["--chat", ...starter, "--devbox", "skip", "--set", "base.profileOwner=org"])).code).toBe(0);
    await bareRepo(home, "nora/hedge-profile");
    rmSync(join(home, ".config/hedge"), { recursive: true });
    rmSync(profilePath(home), { recursive: true });

    const rerun = await hedgeSetup(home, ["--chat", ...starter, "--devbox", "skip", "--remove", "posthog", "--set", "base.profileOwner=own"], [], fakeMachine(home, {}, { org: true, publicRepos: ["nora/hedge-profile"] }), teamSource({ profileOrg: "acme" }));
    expect(rerun.code).toBe(0);
    expect(rerun.output).toContain("  ✓ Created the private repo nora/nora-hedge");
    expect(await spawnGit(githubRepo(home, "nora/hedge-profile"), "branch", "--list")).toBe("");
  });

  test.each([[[]], [["--remove", "posthog"]]])("own refuses a public legacy profile that carries the profile topic, and writes nothing, with extra flags %p", async (extra: string[]) => {
    const home = temp.make("home-");
    await bareRepo(home, "acme/nora-hedge");
    await bareRepo(home, "nora/hedge-profile");
    markRepo(home, "nora/hedge-profile", profileTopic("nora"));
    const result = await hedgeSetup(home, ["--chat", ...starter, "--devbox", "skip", ...extra, "--set", "base.profileOwner=own"], [], fakeMachine(home, {}, { org: true, publicRepos: ["nora/hedge-profile"] }), teamSource({ profileOrg: "acme" }));
    expect(result.code).toBe(1);
    expect(result.output).toContain("nora/hedge-profile is not private. Make it private, then run hedge setup again.");
    expect(await spawnGit(githubRepo(home, "nora/hedge-profile"), "branch", "--list")).toBe("");
    expect(await spawnGit(githubRepo(home, "acme/nora-hedge"), "branch", "--list")).toBe("");
  });

  test("counts a profile name that GitHub redirects to a renamed repo as free, and creates the profile under that name", async () => {
    const home = temp.make("home-");
    await bareRepo(home, "acme/nora-hedge-old");
    const result = await teamSetup(home, ["--chat", ...starter, "--devbox", "skip", "--set", "base.profileOwner=org"], [], { renamed: { "acme/nora-hedge": "acme/nora-hedge-old" } });
    expect(result.code).toBe(0);
    expect(result.output).not.toContain("Reusing your repo");
    expect(result.output).toContain("  · acme/nora-hedge was renamed to acme/nora-hedge-old. Hedge makes a new profile under the old name, which ends that redirect: clones of the old name no longer reach acme/nora-hedge-old.");
    expect(result.output).toContain("  ✓ Created the private repo acme/nora-hedge in the acme org");
    expect((await pushedAnswers(home, "acme/nora-hedge")).packs).toContain("posthog");
  });
});

describe("hedge setup --chat with an optional setting that setup asks", () => {
  const slack = () => teamSource({ settings: [{ key: "posthog.slackUserId", question: "What is your Slack member ID?", type: "string", optional: true, ask: "setup" }] });
  const run = (home: string, args: string[]) => hedgeSetup(home, ["--chat", ...starter, "--devbox", "skip", ...args], [], fakeMachine(home, {}, { org: true }), slack());

  const question = "  --set posthog.slackUserId=<value>   What is your Slack member ID? Optional: --set posthog.slackUserId= skips it.";

  test("lists it as a question that names the empty answer that skips it", async () => {
    const home = temp.make("home-");
    const asked = await run(home, []);
    expect(asked.code).toBe(2);
    expect(asked.output).toContain(question);
  });

  test("skips it on an empty answer, saves nothing, and does not ask again on the next run", async () => {
    const home = temp.make("home-");
    const skipped = await run(home, ["--set", "posthog.slackUserId="]);
    expect(skipped.code).toBe(0);
    expect(skipped.output).toContain("  ✓ Skipped. Set it later with hedge set posthog.slackUserId=<value>.");
    expect((await pushedAnswers(home)).settings).toEqual({});

    const again = await run(home, []);
    expect(again.code).toBe(0);
    expect(again.output).not.toContain(question);
  });

  test("saves a value", async () => {
    const home = temp.make("home-");
    const saved = await run(home, ["--set", "posthog.slackUserId=U123"]);
    expect(saved.code).toBe(0);
    expect((await pushedAnswers(home)).settings).toEqual({ "posthog.slackUserId": "U123" });
  });

  test("a run with --non-interactive still skips it", async () => {
    const home = temp.make("home-");
    const result = await hedgeSetup(home, ["--non-interactive", ...starter, "--devbox", "skip"], [], fakeMachine(home, {}, { org: true }), slack());
    expect(result.code).toBe(0);
    expect(result.output).toContain("  ✓ Skipped. Set it later with hedge set posthog.slackUserId=<value>.");
  });
});
