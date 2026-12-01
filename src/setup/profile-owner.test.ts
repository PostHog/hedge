import { afterEach, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadPacks } from "../pack/manifest.ts";
import type { FetchedSource, PackSetting, SourceRef } from "../pack/types.ts";
import { isolateGit, spawnGit, tempDirs } from "../testing/git.ts";
import { profilePath } from "./profile.ts";
import { fakeMachine, githubRepo, githubRewrite, hedgeSetup, pushedAnswers, teamMachine } from "./testing.ts";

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

const teamSetup = (home: string, args: string[], replies: string[] = [], options: { createFails?: string; publicRepos?: string[]; orgs?: string[] } = {}) => hedgeSetup(home, args, replies, teamMachine(home, {}, options), teamSource({ profileOrg: "acme" }));

const cloneProfile = (home: string, repo: string) => spawnGit(home, "-c", githubRewrite(home), "clone", "-q", "--config", githubRewrite(home), `https://github.com/${repo}.git`, profilePath(home));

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

  test("own creates no repo while this machine's clone is of an org profile that GitHub no longer finds", async () => {
    const home = temp.make("home-");
    expect((await teamSetup(home, ["--chat", ...starter, "--devbox", "skip", "--set", "base.profileOwner=org"])).code).toBe(0);
    rmSync(githubRepo(home, "acme/nora-hedge"), { recursive: true, force: true });

    const rerun = await teamSetup(home, ["--chat", ...starter, "--devbox", "skip", "--set", "base.profileOwner=own"]);
    expect(rerun.code).toBe(1);
    expect(rerun.output).toContain(`hedge: ${profilePath(home)} is a clone of acme/nora-hedge, not nora/nora-hedge. Move it away or point its origin at nora/nora-hedge, then run hedge setup again.`);
    expect(existsSync(githubRepo(home, "nora/nora-hedge"))).toBe(false);
  });

  test("a failed org creation creates no repo in the account while this machine's clone is of the org profile", async () => {
    const home = temp.make("home-");
    expect((await teamSetup(home, ["--chat", ...starter, "--devbox", "skip", "--set", "base.profileOwner=org"])).code).toBe(0);
    rmSync(githubRepo(home, "acme/nora-hedge"), { recursive: true, force: true });
    rmSync(join(home, ".config/hedge"), { recursive: true });

    const rerun = await teamSetup(home, ["--chat", ...starter, "--devbox", "skip", "--set", "base.profileOwner=org"], [], { createFails: "acme" });
    expect(rerun.code).toBe(1);
    expect(rerun.output).toContain("hedge: The acme org did not let you create acme/nora-hedge (you cannot create repos in acme). base.profileOwner=org keeps your profile out of your own account, so Hedge wrote nothing");
    expect(existsSync(githubRepo(home, "nora/nora-hedge"))).toBe(false);
  });

  test("own writes nothing when another machine has made the org profile since", async () => {
    const home = temp.make("home-");
    expect((await teamSetup(home, ["--chat", ...starter, "--devbox", "skip", "--set", "base.profileOwner=org"])).code).toBe(0);
    rmSync(join(home, ".config/hedge"), { recursive: true });
    rmSync(profilePath(home), { recursive: true });

    const rerun = await teamSetup(home, ["--chat", ...starter, "--devbox", "skip", "--set", "base.profileOwner=own"]);
    expect(rerun.code).toBe(1);
    expect(rerun.output).toContain(`hedge: acme/nora-hedge is not in your own account, where base.profileOwner=own puts your profile. Hedge created no repo and saved no answers: move the repo there and run git -C ${profilePath(home)} remote set-url origin https://github.com/nora/nora-hedge.git, or set base.profileOwner=org, then run hedge setup again.`);
    expect((await pushedAnswers(home, "acme/nora-hedge")).settings).toEqual({ "base.profileOwner": "org" });
    expect(existsSync(githubRepo(home, "nora/nora-hedge"))).toBe(false);
  });

  test("own with a public legacy profile reuses it without saying only you can read it", async () => {
    const home = temp.make("home-");
    await spawnGit(home, "init", "-q", "--bare", "-b", "main", githubRepo(home, "nora/hedge-profile"));
    const result = await teamSetup(home, ["--chat", ...starter, "--devbox", "skip", "--set", "base.profileOwner=own"], [], { publicRepos: ["nora/hedge-profile"] });
    expect(result.code).toBe(0);
    expect(result.output).toContain("  ✓ Your profile repo lives in your own GitHub account");
    expect(result.output).toContain("  ✓ Reusing your repo nora/hedge-profile");
    expect(result.output).not.toContain("only you can read it");
  });

  test("a saved org answer with the team pack removed makes no repo", async () => {
    const home = temp.make("home-");
    const result = await hedgeSetup(home, ["--chat", ...starter, "--devbox", "skip", "--remove", "posthog", "--set", "base.profileOwner=org"], [], teamMachine(home), teamSource({ profileOrg: "acme" }));
    expect(result.code).toBe(1);
    expect(result.output).toContain("hedge: nora/nora-hedge, the repo Hedge would create, is not in your team's org, where base.profileOwner=org puts your profile. Hedge created no repo and saved no answers: add your team's pack again, or set base.profileOwner=own, then run hedge setup again.");
    expect(existsSync(githubRepo(home, "nora/nora-hedge"))).toBe(false);
    expect(existsSync(githubRepo(home, "acme/nora-hedge"))).toBe(false);
  });

  test("with no owner answer, a profile found by the owner step and gone by the profile step goes to the org first, as on main", async () => {
    const home = temp.make("home-");
    expect((await hedgeSetup(home, ["--chat", ...starter, "--devbox", "skip"])).code).toBe(0);
    rmSync(join(home, ".config/hedge"), { recursive: true });
    rmSync(profilePath(home), { recursive: true });
    const slack = teamSource({ profileOrg: "acme", settings: [{ key: "posthog.slackUserId", question: "What is your Slack member ID?", type: "string", ask: "setup" }] });
    const run = (args: string[]) => hedgeSetup(home, ["--chat", ...starter, "--devbox", "skip", ...args], [], teamMachine(home), slack);

    const first = await run([]);
    expect(first.code).toBe(2);
    expect(first.output).toContain("  ✓ Your profile repo is nora/nora-hedge");
    rmSync(githubRepo(home, "nora/nora-hedge"), { recursive: true, force: true });
    rmSync(profilePath(home), { recursive: true, force: true });

    const resumed = await run(["--set", "posthog.slackUserId=U1"]);
    expect(resumed.code).toBe(0);
    expect(resumed.output).toContain("  ✓ Created the private repo acme/nora-hedge in the acme org");
    expect(existsSync(githubRepo(home, "nora/nora-hedge"))).toBe(false);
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
    expect(result.output).toContain("  2) In your own GitHub account\n");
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
    expect(chosen.code).toBe(1);
    expect(chosen.output).toContain(`hedge: nora/nora-hedge is not in the acme org, where base.profileOwner=org puts your profile. Hedge created no repo and saved no answers: move the repo there and run git -C ${profilePath(home)} remote set-url origin https://github.com/acme/nora-hedge.git, or set base.profileOwner=own, then run hedge setup again.`);
    expect((await pushedAnswers(home)).settings).toEqual({});
  });

  test("with the team pack removed but org chosen, setup stops at the person's profile in the org on a fresh machine and uses it once cloned", async () => {
    const home = temp.make("home-");
    expect((await teamSetup(home, ["--chat", ...starter, "--devbox", "skip", "--set", "base.profileOwner=org"])).code).toBe(0);
    rmSync(join(home, ".config/hedge"), { recursive: true });
    rmSync(profilePath(home), { recursive: true });

    const args = ["--chat", ...starter, "--devbox", "skip", "--remove", "posthog", "--set", "base.profileOwner=org"];
    const stopped = await teamSetup(home, args, [], { orgs: ["acme"] });
    expect([stopped.code, stopped.output]).toEqual([1, expect.stringContaining("Hedge found your profile in a GitHub org: acme/nora-hedge. Hedge made and pushed nothing.")]);
    await cloneProfile(home, "acme/nora-hedge");
    const rerun = await teamSetup(home, ["--chat", "--devbox", "skip"], [], { orgs: ["acme"] });
    expect([rerun.code, rerun.output]).toEqual([0, expect.stringContaining("  ✓ Reusing your repo acme/nora-hedge")]);
    expect(existsSync(githubRepo(home, "nora/nora-hedge"))).toBe(false);
    expect((await pushedAnswers(home, "acme/nora-hedge")).packs).toContain("posthog");
    const removed = await teamSetup(home, args, [], { orgs: ["acme"] });
    expect(removed.code).toBe(0);
    expect((await pushedAnswers(home, "acme/nora-hedge")).packs).not.toContain("posthog");
  });
});

describe("hedge setup --chat with an optional setting that setup asks", () => {
  const slack = () => teamSource({ settings: [{ key: "posthog.slackUserId", question: "What is your Slack member ID?", type: "string", optional: true, ask: "setup" }] });
  const run = (home: string, args: string[]) => hedgeSetup(home, ["--chat", ...starter, "--devbox", "skip", ...args], [], teamMachine(home), slack());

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
    expect(saved.output).toContain("  ✓ Saved posthog.slackUserId");
    expect(saved.output).not.toContain("U123");
    expect((await pushedAnswers(home)).settings).toEqual({ "posthog.slackUserId": "U123" });
  });

  test("a run with --non-interactive still skips it", async () => {
    const home = temp.make("home-");
    const result = await hedgeSetup(home, ["--non-interactive", ...starter, "--devbox", "skip"], [], teamMachine(home), slack());
    expect(result.code).toBe(0);
    expect(result.output).toContain("  ✓ Skipped. Set it later with hedge set posthog.slackUserId=<value>.");
  });
});

describe("hedge setup on a new machine whose only profile is in a GitHub org", () => {
  const quiet = ["--non-interactive", "--devbox", "skip"];
  async function orgOnlyProfile() {
    const home = temp.make("home-");
    expect((await teamSetup(home, [...quiet, ...starter, "--set", "base.profileOwner=org"])).code).toBe(0);
    expect(existsSync(githubRepo(home, "acme/nora-hedge"))).toBe(true);
    rmSync(join(home, ".config/hedge"), { recursive: true });
    rmSync(profilePath(home), { recursive: true });
    return home;
  }
  const newMachine = (home: string, args: string[], replies: string[], options: Parameters<typeof fakeMachine>[2]) => hedgeSetup(home, args, replies, fakeMachine(home, {}, options), teamSource({ profileOrg: "acme" }));
  const unchanged = async (home: string, repo = "acme/nora-hedge") => {
    const answers = await pushedAnswers(home, repo);
    expect(answers.packs).toEqual(["pull-requests", "posthog"]);
    expect(answers.sources.map((source: SourceRef) => source.name)).toContain("posthog");
  };
  const head = (home: string, repo: string) => spawnGit(home, "--git-dir", githubRepo(home, repo), "rev-parse", "main");
  const failsFirst = { orgs: ["acme"], orgsFail: "HTTP 502: Bad Gateway", orgsFailTimes: 1 };
  const unlisted = "  · Hedge could not look for your profile in your GitHub orgs (HTTP 502: Bad Gateway), so it cannot tell whether one of them holds it.";
  const page = (orgs: string[], sso = "") => `HTTP/2.0 200 OK\r\nContent-Type: application/json\r\n${sso}\r\n${JSON.stringify(orgs.map((login) => ({ login })))}\n`;
  const stopped = (home: string, repos: string) => `Hedge found your profile in a GitHub org: ${repos}. Hedge made and pushed nothing. To use it, clone it to ${profilePath(home)} and run hedge setup again. To make a new profile in your own GitHub account instead, run hedge setup --set base.profileOwner=own.`;

  test("stops and names it without a person, in a chat run and with a person, and uses it once it is cloned", async () => {
    for (const [args, replies] of [[quiet, []], [["--chat", "--devbox", "skip"], []], [["--devbox", "skip"], Array(10).fill("")]] as const) {
      const home = await orgOnlyProfile();
      const before = await head(home, "acme/nora-hedge");
      const result = await newMachine(home, [...args, ...starter], [...replies], { orgs: ["acme"] });
      expect([result.code, result.output]).toEqual([1, expect.stringContaining(stopped(home, "acme/nora-hedge"))]);
      expect(await head(home, "acme/nora-hedge")).toBe(before);
      expect(existsSync(githubRepo(home, "nora/nora-hedge"))).toBe(false);
      await cloneProfile(home, "acme/nora-hedge");
      const again = await newMachine(home, [...args], [...replies], { orgs: ["acme"] });
      expect([again.code, again.output]).toEqual([0, expect.stringContaining("  ✓ Reusing your repo acme/nora-hedge")]);
      expect(existsSync(githubRepo(home, "nora/nora-hedge"))).toBe(false);
      await unchanged(home);
    }
  });

  test("stops at the save of a resumed run that sees the org profile only then, and a rerun after the clone uses it unchanged", async () => {
    const cases: Array<[Parameters<typeof fakeMachine>[2], (home: string, repo: string) => string]> = [
      [{ orgs: ["acme"] }, stopped],
      [{ orgs: ["acme"], orgsFail: "HTTP 502: Bad Gateway" }, () => "Hedge could not look for your profile in your GitHub orgs (HTTP 502: Bad Gateway)"],
    ];
    for (const [atSave, said] of cases) {
      const home = await orgOnlyProfile();
      const before = await pushedAnswers(home, "acme/nora-hedge");
      const first = await newMachine(home, ["--devbox", "skip"], [], { orgs: [] });
      expect([first.code, first.output]).toEqual([130, expect.stringContaining("Stopped. Run hedge setup again to pick up at")]);
      const resumed = await newMachine(home, [...quiet, ...starter], [], atSave);
      expect([resumed.code, resumed.output]).toEqual([1, expect.stringContaining("Welcome back.")]);
      expect(resumed.output).toContain(said(home, "acme/nora-hedge"));
      expect(existsSync(githubRepo(home, "nora/nora-hedge"))).toBe(false);
      await cloneProfile(home, "acme/nora-hedge");
      const again = await newMachine(home, quiet, [], { orgs: ["acme"] });
      expect([again.code, again.output]).toEqual([0, expect.stringContaining("  ✓ Reusing your repo acme/nora-hedge")]);
      const after = await pushedAnswers(home, "acme/nora-hedge");
      expect([after.packs, after.workflows]).toEqual([before.packs, before.workflows]);
      expect(existsSync(githubRepo(home, "nora/nora-hedge"))).toBe(false);
    }
  });

  test("stops at an org repo with one of the older profile names", async () => {
    for (const repo of ["acme/hedge-profile-nora", "acme/fleet-profile-nora"]) {
      const home = await orgOnlyProfile();
      renameSync(githubRepo(home, "acme/nora-hedge"), githubRepo(home, repo));
      const result = await newMachine(home, [...quiet, ...starter], [], { orgs: ["acme"] });
      expect([result.code, result.output]).toEqual([1, expect.stringContaining(stopped(home, repo))]);
      expect(existsSync(githubRepo(home, "nora/nora-hedge"))).toBe(false);
    }
  });

  test("names each repo when more than one org holds one", async () => {
    const home = await orgOnlyProfile();
    cpSync(githubRepo(home, "acme/nora-hedge"), githubRepo(home, "beta/nora-hedge"), { recursive: true });
    const result = await newMachine(home, [...quiet, ...starter], [], { orgs: ["acme", "beta"] });
    expect([result.code, result.output]).toEqual([1, expect.stringContaining("Hedge found your profile in a GitHub org: acme/nora-hedge, beta/nora-hedge.")]);
    expect(existsSync(githubRepo(home, "nora/nora-hedge"))).toBe(false);
  });

  test("reads every page of the org list", async () => {
    const home = await orgOnlyProfile();
    const result = await newMachine(home, [...quiet, ...starter], [], { orgsOutput: page(["other"]) + page(["acme"]) + page(["third"]) });
    expect([result.code, result.output]).toEqual([1, expect.stringContaining(stopped(home, "acme/nora-hedge"))]);
  });

  test("makes a new profile in the person's own account with base.profileOwner=own, whatever the orgs hold", async () => {
    for (const options of [{ orgs: ["acme"] }, { orgs: ["acme"], orgsFail: "HTTP 502: Bad Gateway" }]) {
      const home = await orgOnlyProfile();
      const before = await head(home, "acme/nora-hedge");
      const result = await newMachine(home, [...quiet, ...starter, "--set", "base.profileOwner=own"], [], options);
      expect([result.code, result.output]).toEqual([0, expect.stringContaining("  ✓ Created the private repo nora/nora-hedge")]);
      expect(result.output).not.toContain("Hedge found your profile in a GitHub org");
      expect(result.output).not.toContain("could not look for your profile");
      expect(await head(home, "acme/nora-hedge")).toBe(before);
    }
  });

  test("lists the orgs once in a run: the save uses the list from sign-in", async () => {
    const home = await orgOnlyProfile();
    const result = await newMachine(home, [...quiet, ...starter], [], { orgs: [], orgsAfterFirst: ["acme"] });
    expect([result.code, result.output]).toEqual([0, expect.stringContaining("  ✓ Created the private repo nora/nora-hedge")]);
  });

  test("uses the profile in the person's own account before any org", async () => {
    const home = await orgOnlyProfile();
    cpSync(githubRepo(home, "acme/nora-hedge"), githubRepo(home, "nora/nora-hedge"), { recursive: true });
    const own = temp.make("own-");
    await spawnGit(own, "clone", "-q", githubRepo(home, "nora/nora-hedge"), "profile");
    const file = join(own, "profile/hedge.json");
    const { [ "base.profileOwner" ]: _owner, ...settings } = JSON.parse(readFileSync(file, "utf8")).settings;
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), settings }, null, 2) + "\n");
    await spawnGit(join(own, "profile"), "commit", "-q", "-am", "a profile in the person's own account");
    await spawnGit(join(own, "profile"), "push", "-q", "origin", "main");
    const result = await newMachine(home, quiet, [], { orgs: ["acme"] });
    expect([result.code, result.output]).toEqual([0, expect.stringContaining("  ✓ Reusing your repo nora/nora-hedge")]);
  });

  test("stops and pushes nothing over the org profile when the org list fails at sign-in and works later in the run", async () => {
    for (const args of [quiet, ["--chat", "--devbox", "skip"]]) {
      const home = await orgOnlyProfile();
      const before = await head(home, "acme/nora-hedge");
      const result = await newMachine(home, [...args, ...starter], [], failsFirst);
      expect(result.code).toBe(1);
      expect(result.output).toContain("Hedge could not look for your profile in your GitHub orgs (HTTP 502: Bad Gateway)");
      expect(result.output).toContain("hedge setup --set base.profileOwner=own");
      expect(await head(home, "acme/nora-hedge")).toBe(before);
      expect(existsSync(githubRepo(home, "nora/nora-hedge"))).toBe(false);
    }
  });

  test("asks a person before it makes a profile in their own account when the org list fails, and No stops", async () => {
    const home = await orgOnlyProfile();
    const before = await head(home, "acme/nora-hedge");
    const stopped = await newMachine(home, ["--devbox", "skip", ...starter], [""], failsFirst);
    expect(stopped.code).toBe(1);
    expect(stopped.output).toContain(unlisted);
    expect(stopped.prompts).toContain("? Make a new profile in your own GitHub account? (y/N) ");
    expect(existsSync(githubRepo(home, "nora/nora-hedge"))).toBe(false);
    const own = await newMachine(home, ["--devbox", "skip", ...starter], ["y", ...Array(10).fill("")], failsFirst);
    expect([own.code, own.output]).toEqual([0, expect.stringContaining("  ✓ Created the private repo nora/nora-hedge")]);
    expect(await head(home, "acme/nora-hedge")).toBe(before);
  });

  test("stops when a later page is cut short for SAML, or gh prints no HTTP response or no JSON", async () => {
    const cases = [
      [page(["other"]) + page([], "X-Github-Sso: partial-results; organizations=1\r\n"), "GitHub left out the orgs that need SAML single sign-on for your gh token"],
      ['[{"login":"acme"}]\n', "gh printed no HTTP response"],
      ["HTTP/2.0 200 OK\r\nContent-Type: text/html\r\n\r\n<html>\n", "Hedge could not look for your profile in your GitHub orgs ("],
      ...['[{}]', '[{"login":5}]', '[{"login":""}]', "[null]", '{"message":"Not Found"}'].map((body) => [`HTTP/2.0 200 OK\r\nContent-Type: application/json\r\n\r\n${body}\n`, "Hedge could not look for your profile in your GitHub orgs ("] as const),
    ] as const;
    for (const [orgsOutput, said] of cases) {
      const home = await orgOnlyProfile();
      const result = await newMachine(home, [...quiet, ...starter], [], { orgsOutput });
      expect([result.code, result.output]).toEqual([1, expect.stringContaining(said)]);
      expect(existsSync(githubRepo(home, "nora/nora-hedge"))).toBe(false);
    }
  });

  test("treats an org list that GitHub cut short for SAML sign-on as a failed list", async () => {
    for (const args of [quiet, ["--chat", "--devbox", "skip"]]) {
      const home = await orgOnlyProfile();
      const result = await newMachine(home, [...args, ...starter], [], { orgs: [], orgsPartial: true });
      expect(result.code).toBe(1);
      expect(result.output).toContain("Hedge could not look for your profile in your GitHub orgs (GitHub left out the orgs that need SAML single sign-on for your gh token)");
      expect(existsSync(githubRepo(home, "nora/nora-hedge"))).toBe(false);
    }
    const home = await orgOnlyProfile();
    const asked = await newMachine(home, ["--devbox", "skip", ...starter], [""], { orgs: [], orgsPartial: true });
    expect(asked.code).toBe(1);
    expect(asked.prompts).toContain("? Make a new profile in your own GitHub account? (y/N) ");
    expect(existsSync(githubRepo(home, "nora/nora-hedge"))).toBe(false);
  });
});
