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
});

describe("hedge setup on a fresh machine that finds a profile of the person's in the org and one in the account", () => {
  const twoProfiles = async () => {
    const home = temp.make("home-");
    await bareRepo(home, "acme/nora-hedge");
    await bareRepo(home, "nora/nora-hedge");
    return home;
  };
  const untouched = async (home: string, repo: string) => expect(await spawnGit(githubRepo(home, repo), "branch", "--list")).toBe("");

  test("a run without a person writes to neither and lists the question", async () => {
    for (const flag of ["--chat", "--non-interactive"]) {
      const home = await twoProfiles();
      const result = await teamSetup(home, [flag, ...starter, "--devbox", "skip"]);
      expect(result.code).toBe(2);
      expect(result.output).toContain(ownerLine);
      await untouched(home, "acme/nora-hedge");
      await untouched(home, "nora/nora-hedge");
    }
  });

  test("in a terminal it names both and asks, and own reuses the account's profile", async () => {
    const home = await twoProfiles();
    const result = await teamSetup(home, [...starter, "--devbox", "skip"], ["2", ""]);
    expect(result.code).toBe(0);
    expect(result.output).toContain("  · You have two Hedge profiles: acme/nora-hedge in the acme org and nora/nora-hedge in your account.");
    expect(result.output).toContain("  ✓ Reusing your repo nora/nora-hedge");
    await untouched(home, "acme/nora-hedge");
  });

  test.each([
    ["own", "nora/nora-hedge", "acme/nora-hedge"],
    ["org", "acme/nora-hedge", "nora/nora-hedge"],
  ])("a given %p reuses %p and leaves %p alone", async (owned, used, left) => {
    const home = await twoProfiles();
    const result = await teamSetup(home, ["--chat", ...starter, "--devbox", "skip", "--set", `base.profileOwner=${owned}`]);
    expect(result.code).toBe(0);
    expect(result.output).toContain(`  ✓ Reusing your repo ${used}`);
    await untouched(home, left);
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
