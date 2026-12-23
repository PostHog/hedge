import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadPacks } from "../pack/manifest.ts";
import type { FetchedSource, PackSetting, SourceRef } from "../pack/types.ts";
import { isolateGit, spawnGit, tempDirs } from "../testing/git.ts";
import { profilePath } from "./profile.ts";
import { setup } from "./setup.ts";
import { engineRoot, fakeMachine, githubRepo, hedgeSetup, protectRepo, pushedAnswers, scripted } from "./testing.ts";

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

const teamSetup = (home: string, args: string[], replies: string[] = [], options: { createFails?: string; publicRepos?: string[] } = {}) => hedgeSetup(home, args, replies, fakeMachine(home, {}, { org: true, ...options }), teamSource({ profileOrg: "acme" }));

const ownerLine = "  --set base.profileOwner=<org|own>   Where should your profile repo live?";

describe("hedge setup asks where the profile repo goes when a team pack keeps profiles in its org", () => {
  test.each(["existing machine", "fresh machine", "legacy profile"])("protects a signed owner profile automatically during setup (%s)", async (where) => {
    const home = temp.make("home-");
    const args = ["--chat", ...starter, "--devbox", "skip", "--set", "base.profileOwner=org"];
    expect((await teamSetup(home, args)).code).toBe(0);
    const bare = githubRepo(home, where === "legacy profile" ? "acme/fleet-profile-nora" : "acme/nora-hedge");
    if (where === "legacy profile") renameSync(githubRepo(home, "acme/nora-hedge"), bare);
    const rule = join(bare, "protection.json");
    rmSync(rule);
    if (where !== "existing machine") {
      rmSync(join(home, ".config/hedge"), { recursive: true });
      rmSync(profilePath(home), { recursive: true });
    }
    const result = await teamSetup(home, args);
    expect(result.code).toBe(0);
    expect(JSON.parse(readFileSync(rule, "utf8")).pushAllowances.nodes).toEqual([{ actor: { id: "owner" } }]);
    expect((await teamSetup(home, args)).code).toBe(0);
  });

  test.each(["another-user", "unsigned"])("refuses to protect or use a profile without a valid owner signature (%s)", async (signer) => {
    const home = temp.make("home-");
    const args = ["--chat", ...starter, "--devbox", "skip", "--set", "base.profileOwner=org"];
    expect((await teamSetup(home, args)).code).toBe(0);
    const bare = githubRepo(home, "acme/nora-hedge");
    rmSync(join(bare, "protection.json"));
    writeFileSync(join(bare, "signer"), signer);
    const result = await teamSetup(home, args);
    expect(result.code).toBe(1);
    expect(existsSync(join(bare, "protection.json"))).toBe(false);
  });

  test("resumes an interrupted creation of an empty owner profile", async () => {
    const home = temp.make("home-");
    const bare = githubRepo(home, "acme/nora-hedge");
    await spawnGit(home, "init", "-q", "--bare", "-b", "main", bare);
    const result = await teamSetup(home, ["--non-interactive", ...starter, "--set", "base.profileOwner=org"]);
    expect(result.code).toBe(0);
    expect(JSON.parse(readFileSync(join(bare, "protection.json"), "utf8"))).toMatchObject({
      pattern: "main", restrictsPushes: true, blocksCreations: true, isAdminEnforced: true,
      requiresApprovingReviews: false, allowsForcePushes: false, allowsDeletions: false,
      pushAllowances: { totalCount: 1, nodes: [{ actor: { id: "owner" } }] },
    });
  });

  test.each(["own", "branch"])("does not change protection when setup rejects the selected %s", async (choice) => {
    const home = temp.make("home-");
    const args = ["--chat", ...starter, "--devbox", "skip"];
    expect((await teamSetup(home, [...args, "--set", "base.profileOwner=org"])).code).toBe(0);
    const rule = join(githubRepo(home, "acme/nora-hedge"), "protection.json");
    rmSync(rule);
    if (choice === "branch") await spawnGit(profilePath(home), "config", "branch.main.merge", "refs/heads/other");
    const result = await teamSetup(home, [...args, "--set", `base.profileOwner=${choice === "own" ? "own" : "org"}`]);
    expect(result.code).toBe(1);
    expect(existsSync(rule)).toBe(false);
  });

  test.each([
    "git@work:acme/nora-hedge.git",
    "https://nora@github.com/acme/nora-hedge.git",
    "ssh://git@ssh.github.com:443/acme/nora-hedge.git",
    "https://git.example.org/acme/nora-hedge.git",
    "multiple URLs",
    "rewritten local path",
  ])("stops before fetching an unverified profile origin (%s)", async (origin) => {
    const home = temp.make("home-");
    const args = ["--non-interactive", ...starter, "--devbox", "skip"];
    expect((await hedgeSetup(home, args)).code).toBe(0);
    const dir = profilePath(home);
    if (origin === "multiple URLs") await spawnGit(dir, "config", "--add", "remote.origin.url", "/tmp/other");
    else if (origin === "rewritten local path") {
      await spawnGit(dir, "remote", "set-url", "origin", "/tmp/profile");
      await spawnGit(dir, "config", "url.git@work:acme/.insteadOf", "/tmp/");
    } else await spawnGit(dir, "remote", "set-url", "origin", origin);
    const box = fakeMachine(home);
    const exec = box.machine.exec;
    let fetched = false;
    box.machine.exec = async (cmd, opts) => {
      if (cmd.includes("fetch")) {
        fetched = true;
        return { code: 1, output: "unexpected fetch", stdout: "" };
      }
      return exec(cmd, opts);
    };
    const result = await hedgeSetup(home, args, [], box);
    expect(fetched).toBe(false);
    expect(result.code).toBe(1);
    expect(result.output).toContain("verify the profile origin");
    expect(result.output).not.toContain(origin);
  });

  test("setup can still refresh a profile from a local repository", async () => {
    const home = temp.make("home-");
    const args = ["--non-interactive", ...starter, "--devbox", "skip"];
    expect((await hedgeSetup(home, args)).code).toBe(0);
    await spawnGit(profilePath(home), "remote", "set-url", "origin", githubRepo(home, "nora/nora-hedge"));
    expect((await hedgeSetup(home, args)).code).toBe(0);
  });

  test("a transfer redirect stops setup before fetching from the old personal URL", async () => {
    const home = temp.make("home-");
    const args = ["--non-interactive", ...starter, "--devbox", "skip"];
    expect((await hedgeSetup(home, args)).code).toBe(0);
    const box = fakeMachine(home);
    const exec = box.machine.exec;
    let fetched = false;
    box.machine.exec = async (cmd, opts) => {
      if (cmd[0] === "git" && cmd.includes("fetch")) fetched = true;
      if (cmd[2] === "repos/nora/nora-hedge") return { code: 0, stdout: "acme/nora-hedge\tOrganization\n", output: "acme/nora-hedge\tOrganization\n" };
      return exec(cmd, opts);
    };
    const result = await hedgeSetup(home, args, [], box);
    expect(fetched).toBe(false);
    expect(result.output).toContain("update the profile origin");
  });

  test.each([" own ", "invalid"])("validates %s before a policy change", async (value) => {
    const home = temp.make("home-");
    const args = ["--chat", ...starter, "--devbox", "skip", "--set"];
    expect((await teamSetup(home, [...args, "base.profileOwner=org"])).code).toBe(0);
    const rule = join(githubRepo(home, "acme/nora-hedge"), "protection.json");
    rmSync(rule);
    const result = await teamSetup(home, [...args, `base.profileOwner=${value}`]);
    expect(existsSync(rule)).toBe(false);
    expect(result.code).not.toBe(0);
    if (value === "invalid") expect(result.output).toContain("base.profileOwner takes one of org, own");
  });

  test("repository lookups distinguish personal and organization profiles and missing names", async () => {
    const home = temp.make("home-");
    const { machine } = fakeMachine(home);
    const lookup = (repo: string) => machine.exec(["gh", "api", `repos/${repo}`, "--jq", "[.full_name, .owner.type] | @tsv"]);
    expect((await lookup("nora/missing")).code).not.toBe(0);
    for (const owner of ["nora", "acme"]) {
      const repo = `${owner}/profile`;
      mkdirSync(githubRepo(home, repo), { recursive: true });
      expect((await lookup(repo)).stdout.trim()).toBe(`${repo}\t${owner === "nora" ? "User" : "Organization"}`);
    }
  });

  test("refuses an existing force push exception", async () => {
    const home = temp.make("home-");
    const args = ["--chat", ...starter, "--devbox", "skip", "--set", "base.profileOwner=org"];
    expect((await teamSetup(home, args)).code).toBe(0);
    const rule = join(githubRepo(home, "acme/nora-hedge"), "protection.json");
    const changed = JSON.stringify({ ...JSON.parse(readFileSync(rule, "utf8")), bypassForcePushAllowances: { totalCount: 1 } });
    writeFileSync(rule, changed);
    expect((await teamSetup(home, args)).code).toBe(1);
    expect(readFileSync(rule, "utf8")).toBe(changed);
  });

  test("the signed remote choice is checked before a fresh migration", async () => {
    const home = temp.make("home-");
    const args = ["--chat", ...starter, "--devbox", "skip"];
    expect((await teamSetup(home, [...args, "--set", "base.profileOwner=org"])).code).toBe(0);
    const path = join(profilePath(home), "hedge.json");
    const saved = JSON.parse(readFileSync(path, "utf8"));
    saved.settings["base.profileOwner"] = "own";
    writeFileSync(path, JSON.stringify(saved));
    await spawnGit(profilePath(home), "commit", "-qam", "Prefer my personal profile");
    await spawnGit(profilePath(home), "push", "-q");
    const rule = join(githubRepo(home, "acme/nora-hedge"), "protection.json");
    rmSync(rule);
    rmSync(join(home, ".config/hedge"), {recursive:true});
    rmSync(profilePath(home), {recursive:true});
    const result = await teamSetup(home, args);
    expect(existsSync(rule)).toBe(false);
    expect(result.output).toContain("base.profileOwner=own");
  });

  test.each(["sign-in", "account lookup", "fetch"])("preserves another machine's changes after a failed %s", async (failure) => {
    const home = temp.make("home-");
    const args = ["--chat", ...starter, "--devbox", "skip", "--set", "base.profileOwner=org"];
    expect((await teamSetup(home, args)).code).toBe(0);
    const remote = githubRepo(home, "acme/nora-hedge");
    const local = join(profilePath(home), "hedge.json");
    const original = JSON.parse(readFileSync(local, "utf8"));
    original.packs = ["pull-requests"];
    writeFileSync(local, JSON.stringify(original));
    await spawnGit(profilePath(home), "commit", "-qam", "Start with pull requests");
    await spawnGit(profilePath(home), "push", "-q");
    const writer = join(home, "writer");
    await spawnGit(home, "clone", "-q", remote, writer);
    const path = join(writer, "hedge.json");
    const saved = JSON.parse(readFileSync(path, "utf8"));
    saved.packs = [...new Set([...saved.packs, "guards"])];
    writeFileSync(path, JSON.stringify(saved));
    await spawnGit(writer, "commit", "-qam", "Enable guards");
    await spawnGit(writer, "push", "-q");
    const box = fakeMachine(home, {}, { org: true });
    const exec = box.machine.exec;
    let failed = false;
    let signedIn = false;
    box.machine.exec = async (cmd, options) => {
      if (cmd.join(" ") === "gh auth setup-git") signedIn = true;
      if (!failed && (failure === "fetch" ? cmd.includes("fetch") : cmd.join(" ") === "gh api user --jq .login")) {
        failed = true;
        return { code: 1, output: "offline", stdout: "" };
      }
      if (failure === "sign-in" && cmd.includes("fetch")) expect(signedIn).toBe(true);
      return exec(cmd, options);
    };
    const mode = failure === "sign-in" ? "--chat" : "--non-interactive";
    const result = await hedgeSetup(home, [mode, "--devbox", "skip", "--remove", "pull-requests"], [], box, teamSource({ profileOrg: "acme" }));
    expect(failed).toBe(true);
    const packs = (await pushedAnswers(home, "acme/nora-hedge")).packs;
    expect(packs).toContain("guards");
    if (mode === "--chat") {
      expect(result.code).toBe(0);
      expect(signedIn).toBe(true);
      expect(packs).not.toContain("pull-requests");
    } else {
      expect(result.code).toBe(1);
      expect(result.output).toContain("refresh your profile");
      expect(packs).toContain("pull-requests");
    }
  });

  test("setup stops before using a different GitHub host for profile permissions", async () => {
    const home = temp.make("home-");
    const io = scripted([]);
    const box = fakeMachine(home);
    const code = await setup(["--non-interactive", ...starter], {
      home, engineRoot, platform: "linux", terminal: io.terminal, machine: box.machine, apply: async () => 0, doctor: async () => 0,
      env: { DO_NOT_TRACK: "1", GH_HOST: "git.example.org" },
    });
    expect(code).toBe(2);
    expect(io.output()).toContain("GH_HOST");
    expect(existsSync(profilePath(home))).toBe(false);
  });

  test.each(["--non-interactive", "--chat", "terminal"])("an offline rerun keeps the local profile without asking for a new login (%s)", async (mode) => {
    const home = temp.make("home-");
    const args = ["--non-interactive", ...starter, "--devbox", "skip"];
    expect((await hedgeSetup(home, args)).code).toBe(0);
    const box = fakeMachine(home);
    box.machine.start = () => { throw new Error("Unexpected sign-in while offline"); };
    const exec = box.machine.exec;
    box.machine.exec = async (cmd, options) => {
      expect(cmd).not.toContain("fetch");
      if (cmd.join(" ") === "gh api user --jq .login" || cmd.includes("status") && cmd.includes("auth")) return { code: 1, output: "offline", stdout: "" };
      return exec(cmd, options);
    };
    const result = await hedgeSetup(home, mode === "terminal" ? [] : mode === "--chat" ? [mode] : args, [], box);
    expect(result.output).toContain("Setup goes on with the copy");
    expect(result.code).toBe(0);
  });

  test("a configured personal choice stops a rule change before fetching", async () => {
    const home = temp.make("home-");
    const args = ["--chat", ...starter, "--devbox", "skip"];
    expect((await teamSetup(home, [...args, "--set", "base.profileOwner=org"])).code).toBe(0);
    const rule = join(githubRepo(home, "acme/nora-hedge"), "protection.json");
    rmSync(rule);
    const path = join(profilePath(home), "hedge.json");
    const profile = JSON.parse(readFileSync(path, "utf8"));
    profile.settings["base.profileOwner"] = "own";
    writeFileSync(path, JSON.stringify(profile));
    const result = await teamSetup(home, args);
    expect(existsSync(rule)).toBe(false);
    expect(result.output).toContain("base.profileOwner=own");
  });

  test("a resumed personal choice leaves an existing organization profile alone", async () => {
    const home = temp.make("home-");
    const args = ["--chat", ...starter, "--devbox", "skip"];
    expect((await teamSetup(home, [...args, "--set", "base.profileOwner=org"])).code).toBe(0);
    const rule = join(githubRepo(home, "acme/nora-hedge"), "protection.json");
    rmSync(rule);
    rmSync(profilePath(home), { recursive: true });
    writeFileSync(join(home, ".config/hedge/machine.json"), JSON.stringify({ schema: 1, role: "linux", setup: { done: ["bootstrap"], draft: { settings: { "base.profileOwner": "own" } } } }));
    const result = await teamSetup(home, args);
    expect(result.code).toBe(1);
    expect(existsSync(rule)).toBe(false);
  });

  test.each(["another creator", "extra writer"])("leaves an org profile untouched before reading its answers (%s)", async (reason) => {
    const home = temp.make("home-");
    const repo = githubRepo(home, "acme/nora-hedge");
    await spawnGit(home, "init", "-q", "--bare", "-b", "main", repo);
    if (reason === "another creator") protectRepo(home, "acme/nora-hedge", "lee");
    if (reason === "extra writer") protectRepo(home, "acme/nora-hedge", "nora", ["owner", "guest"]);
    const result = await teamSetup(home, ["--non-interactive", ...starter, "--set", "base.profileOwner=org"]);
    expect(result.code).toBe(1);
    expect(result.output).toContain("acme/nora-hedge");
    expect(result.output).toContain("push");
    expect(existsSync(profilePath(home))).toBe(false);
    expect(existsSync(join(repo, "refs/heads/main"))).toBe(false);
  });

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
    expect(rerun.output).toContain("acme/nora-hedge is not in your own account");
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
    const machine = fakeMachine(home, {}, { org: true });
    const result = await hedgeSetup(home, ["--chat", ...starter, "--devbox", "skip", "--remove", "posthog", "--set", "base.profileOwner=org"], [], machine, teamSource({ profileOrg: "acme" }));
    expect(result.code).toBe(1);
    expect(result.output).toContain("hedge: nora/nora-hedge, the repo Hedge would create, is not in your team's org, where base.profileOwner=org puts your profile. Hedge created no repo and saved no answers: add your team's pack again, or set base.profileOwner=own, then run hedge setup again.");
    expect(machine.calls.some(({ command }) => command.slice(0, 3).join(" ") === "gh repo create")).toBe(false);
    expect(existsSync(githubRepo(home, "nora/nora-hedge"))).toBe(false);
    expect(existsSync(githubRepo(home, "acme/nora-hedge"))).toBe(false);
  });

  test("with no owner answer, a profile found by the owner step and gone by the profile step goes to the org first, as on main", async () => {
    const home = temp.make("home-");
    expect((await hedgeSetup(home, ["--chat", ...starter, "--devbox", "skip"])).code).toBe(0);
    rmSync(join(home, ".config/hedge"), { recursive: true });
    rmSync(profilePath(home), { recursive: true });
    const slack = teamSource({ profileOrg: "acme", settings: [{ key: "posthog.slackUserId", question: "What is your Slack member ID?", type: "string", ask: "setup" }] });
    const run = (args: string[]) => hedgeSetup(home, ["--chat", ...starter, "--devbox", "skip", ...args], [], fakeMachine(home, {}, { org: true }), slack);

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

  test("with the team pack removed but org chosen, setup still finds the person's profile in the org on a fresh machine", async () => {
    const home = temp.make("home-");
    expect((await teamSetup(home, ["--chat", ...starter, "--devbox", "skip", "--set", "base.profileOwner=org"])).code).toBe(0);
    rmSync(join(home, ".config/hedge"), { recursive: true });
    rmSync(profilePath(home), { recursive: true });

    const rerun = await teamSetup(home, ["--chat", ...starter, "--devbox", "skip", "--remove", "posthog", "--set", "base.profileOwner=org"]);
    expect(rerun.code).toBe(0);
    expect(rerun.output).toContain("  ✓ Reusing your repo acme/nora-hedge");
    expect(existsSync(githubRepo(home, "nora/nora-hedge"))).toBe(false);
    expect((await pushedAnswers(home, "acme/nora-hedge")).packs).not.toContain("posthog");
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
    expect(saved.output).toContain("  ✓ Saved posthog.slackUserId");
    expect(saved.output).not.toContain("U123");
    expect((await pushedAnswers(home)).settings).toEqual({ "posthog.slackUserId": "U123" });
  });

  test("a run with --non-interactive still skips it", async () => {
    const home = temp.make("home-");
    const result = await hedgeSetup(home, ["--non-interactive", ...starter, "--devbox", "skip"], [], fakeMachine(home, {}, { org: true }), slack());
    expect(result.code).toBe(0);
    expect(result.output).toContain("  ✓ Skipped. Set it later with hedge set posthog.slackUserId=<value>.");
  });
});
