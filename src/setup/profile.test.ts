import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadPacks } from "../pack/manifest.ts";
import type { FetchedSource, SourceRef } from "../pack/types.ts";
import { git, gitEnv, isolateGit, spawnGit, tempDirs } from "../testing/git.ts";
import { inSigningHome, signingEnv, type SignedGitHub } from "../testing/signed-github.ts";
import { defaultSources } from "./defaults.ts";
import { profileGuide, profilePath } from "./profile.ts";
import { fakeMachine, hedgeSetup, fakeGitHubHostKeys, githubRepo, machineFile, markRepo, ownedRepos, protectRepo, pushedAnswers, repoTopics } from "./testing.ts";

isolateGit();
const temp = tempDirs();
afterEach(() => temp.cleanup());

const starter = ["--preset", "starter", "--plan", "claude"];
const pushedFiles = async (home: string, repo = "nora/nora-hedge") => (await spawnGit(githubRepo(home, repo), "ls-tree", "--name-only", "main")).split("\n");

function teamSource(): (ref: SourceRef) => Promise<FetchedSource> {
  const dir = temp.make("team-");
  mkdirSync(join(dir, "packs/posthog"), { recursive: true });
  writeFileSync(join(dir, "packs/posthog/pack.json"), JSON.stringify({ schema: 1, name: "posthog", summary: "Team rules.", profileOrg: "acme" }));
  return async (ref) => ({ ref, dir, packs: await loadPacks(dir) });
}

const teamSetup = (home: string, args: string[], replies: string[], options: { createFails?: string; createFailsAfterMaking?: string; lookupFails?: string; publicRepos?: string[] } = {}) => hedgeSetup(home, args, replies, fakeMachine(home, {}, { org: true, ...options }), teamSource());

const signedSetup = (home: string, signed: SignedGitHub = {}, args = starter) => inSigningHome(home, () => hedgeSetup(home, args, ["", "", ""], fakeMachine(home, {}, { org: true, signed }), teamSource()));

describe("hedge setup in an org that requires signed commits", () => {
  test("signs the first profile commits with a key it registers on GitHub, so the org takes the push", async () => {
    const home = temp.make("home-");
    const result = await signedSetup(home);
    expect(result.code).toBe(0);
    expect(await pushedFiles(home, "acme/nora-hedge")).toEqual(["README.md", "about-me.md", "hedge.json", "install.sh"]);
    expect((await pushedAnswers(home, "acme/nora-hedge")).packs).toContain("posthog");
  });

  test("names the rule and the fix when GitHub still refuses the push, and the fix lets the next run push", async () => {
    const home = temp.make("home-");
    const refused = await signedSetup(home, { keysRefused: true });
    const dir = profilePath(home);
    expect(refused.code).not.toBe(0);
    expect(refused.output).toContain(`${dir}: could not push answers: GitHub's rules for refs/heads/main refused the push: Commits must have verified signatures. Run hedge apply --profile ${dir} and fix what it says about your Git identity. Then sign what is not pushed yet as one commit with git -C ${dir} reset -q --soft "$(git -C ${dir} commit-tree -S -m 'Sign my Hedge profile' HEAD^{tree})", and try again.`);
    expect(existsSync(join(githubRepo(home, "acme/nora-hedge"), "refs/heads/main"))).toBe(false);
    const refusedAgain = await signedSetup(home, { keysRefused: true });
    expect(refusedAgain.output).toContain(`commit-tree -S -m 'Sign my Hedge profile' HEAD^{tree})", and try again.`);
    writeFileSync(join(dir, "staged.txt"), "not for the profile\n");
    await spawnGit(dir, "add", "staged.txt");
    const signAgain = /sign what is not pushed yet as one commit with (git -C .*?), and try again/.exec(refusedAgain.output)![1]!;
    expect(Bun.spawnSync(["sh", "-c", signAgain], { env: signingEnv(home, gitEnv) }).exitCode).toBe(0);
    const fixed = await signedSetup(home);
    expect(fixed.code).toBe(0);
    expect((await pushedAnswers(home, "acme/nora-hedge")).packs).toContain("posthog");
    expect(await pushedFiles(home, "acme/nora-hedge")).toEqual(["README.md", "about-me.md", "hedge.json", "install.sh"]);
  });

  test("names the rule but gives no command when the refused commits sit on a pushed branch, which another machine may have moved", async () => {
    const home = temp.make("home-");
    expect((await signedSetup(home)).code).toBe(0);
    rmSync(join(home, "github-remotes", "signing-keys"));
    const dir = profilePath(home);

    const refused = await signedSetup(home, { keysRefused: true }, ["--preset", "starter", "--plan", "codex"]);

    expect(refused.code).not.toBe(0);
    expect(refused.output).toContain(`${dir}: could not push answers: GitHub's rules for refs/heads/main refused the push: Commits must have verified signatures. Run hedge apply --profile ${dir} and fix what it says about your Git identity. Then sign the commits that are not pushed yet, and try again.`);
  });
});

describe("hedge setup profile", () => {
  test("asks once, creates the private profile repo, and pushes the answers, the shim, about me, and the guide", async () => {
    const home = temp.make("home-");
    const result = await hedgeSetup(home, starter, ["", ""]);
    expect(result.code).toBe(0);
    expect(result.output).toContain("  Hedge creates the private repo nora/nora-hedge in your GitHub account and pushes your answers there.");
    expect(result.output).toContain("  ✓ Created the private repo nora/nora-hedge");
    expect(await pushedFiles(home)).toEqual(["README.md", "about-me.md", "hedge.json", "install.sh"]);
    expect(await pushedAnswers(home)).toEqual({
      schema: 1,
      engine: { repo: "PostHog/hedge", ref: "main", channel: "track" },
      sources: defaultSources,
      settings: {},
      workflows: { "shell-guards": true, "package-age": true },
      migrations: ["picks-turn-on"],
      catalog: 2,
      packs: ["pull-requests", "guards"],
      plan: "claude",
    });
    const guide = await spawnGit(githubRepo(home, "nora/nora-hedge"), "show", "main:README.md");
    expect(guide).toContain("### Quality gates");
    expect(guide).toContain("| `pull-requests.reviewCeiling` |");
  });

  test("with a team pack that names a profile org, creates the profile there and says where", async () => {
    const home = temp.make("home-");
    const result = await teamSetup(home, starter, ["", "", ""]);
    expect(result.code).toBe(0);
    expect(result.output).toContain("  Hedge creates the private repo acme/nora-hedge in the acme GitHub org, private to the org, and pushes your answers there.");
    expect(result.output).toContain("  ✓ Created the private repo acme/nora-hedge in the acme org");
    expect(result.output).toContain("  Profile         acme/nora-hedge, private.");
    expect(existsSync(githubRepo(home, "nora/nora-hedge"))).toBe(false);
    expect(await pushedFiles(home, "acme/nora-hedge")).toEqual(["README.md", "about-me.md", "hedge.json", "install.sh"]);
    expect((await pushedAnswers(home, "acme/nora-hedge")).packs).toContain("posthog");
    expect(await spawnGit(githubRepo(home, "acme/nora-hedge"), "show", "main:README.md")).toContain("This repo lives in the acme org, where teammates may read it, so keep secrets out of it.");

    rmSync(join(home, ".config/hedge"), { recursive: true });
    rmSync(profilePath(home), { recursive: true });
    const second = await teamSetup(home, starter, [""]);
    expect(second.code).toBe(0);
    expect(second.output).toContain("  ✓ Reusing your repo acme/nora-hedge");
  });

  test("reuses a profile repo with the name from before the rename", async () => {
    const home = temp.make("home-");
    expect((await hedgeSetup(home, starter, ["", ""])).code).toBe(0);
    renameSync(githubRepo(home, "nora/nora-hedge"), githubRepo(home, "nora/fleet-profile"));
    rmSync(join(home, ".config/hedge"), { recursive: true });
    rmSync(profilePath(home), { recursive: true });

    const rerun = await hedgeSetup(home, starter, ["", ""]);

    expect(rerun.code).toBe(0);
    expect(rerun.output).toContain("  ✓ Reusing your repo nora/fleet-profile");
    expect(existsSync(githubRepo(home, "nora/nora-hedge"))).toBe(false);
  });

  test("with a team pack, keeps an existing personal profile and says how to move it to the org", async () => {
    const home = temp.make("home-");
    expect((await hedgeSetup(home, starter, ["", ""])).code).toBe(0);
    rmSync(join(home, ".config/hedge"), { recursive: true });
    rmSync(profilePath(home), { recursive: true });

    const rerun = await teamSetup(home, starter, [""]);
    expect(rerun.code).toBe(0);
    expect(rerun.output).toContain("  ✓ Reusing your repo nora/nora-hedge");
    expect(rerun.output).toContain("  · Your team keeps profiles in the acme org. To move yours there, run:");
    expect(rerun.output).toContain("      gh api -X POST repos/nora/nora-hedge/transfer -f new_owner=acme -f new_name=nora-hedge");
    expect(rerun.output).toContain(`      git -C ${profilePath(home)} remote set-url origin https://github.com/acme/nora-hedge.git`);
    expect(rerun.output).not.toContain("hedge set context.repo=");
    expect(existsSync(githubRepo(home, "acme/nora-hedge"))).toBe(false);
    expect((await pushedAnswers(home)).packs).toContain("posthog");
  });

  test("with a team pack and a personal profile shared as context.repo, also prints hedge set context.repo in the move hint", async () => {
    const home = temp.make("home-");
    expect((await hedgeSetup(home, ["--non-interactive", "--preset", "starter", "--add", "memory", "--plan", "claude"])).code).toBe(0);
    rmSync(join(home, ".config/hedge"), { recursive: true });
    rmSync(profilePath(home), { recursive: true });

    const rerun = await teamSetup(home, ["--non-interactive", "--preset", "starter", "--add", "memory", "--plan", "claude"], []);
    expect(rerun.code).toBe(0);
    expect(rerun.output).toContain("      gh api -X POST repos/nora/nora-hedge/transfer -f new_owner=acme -f new_name=nora-hedge");
    expect(rerun.output).toContain(`      git -C ${profilePath(home)} remote set-url origin https://github.com/acme/nora-hedge.git`);
    expect(rerun.output).toContain("      hedge set context.repo=acme/nora-hedge");
  });

  test("with a team pack whose org refuses the repo the person chose, says why and creates nothing in the account", async () => {
    const home = temp.make("home-");
    const result = await teamSetup(home, starter, ["", "", ""], { createFails: "acme" });
    expect(result.code).toBe(1);
    expect(result.output).toContain("hedge: The acme org did not let you create acme/nora-hedge (you cannot create repos in acme). base.profileOwner=org keeps your profile out of your own account, so Hedge wrote nothing: ask an acme owner to create acme/nora-hedge, or set base.profileOwner=own, then run hedge setup again.");
    expect(existsSync(githubRepo(home, "acme/nora-hedge"))).toBe(false);
    expect(existsSync(githubRepo(home, "nora/nora-hedge"))).toBe(false);
  });

  test("with a team pack, refuses an org profile repo that someone made public, and pushes nothing", async () => {
    for (const repo of ["acme/nora-hedge", "acme/hedge-profile-nora"]) {
      const home = temp.make("home-");
      mkdirSync(githubRepo(home, repo), { recursive: true });
      await spawnGit(githubRepo(home, repo), "init", "-q", "--bare", "-b", "main");
      const result = await teamSetup(home, starter, [""], { publicRepos: [repo] });
      expect(result.code).toBe(1);
      expect(result.output).toContain(`hedge: ${repo} is not private. Make it private, then run hedge setup again.`);
      expect(existsSync(profilePath(home))).toBe(false);
    }
  });

  test("keeps the org profile this machine already uses after the team pack is removed", async () => {
    const home = temp.make("home-");
    expect((await teamSetup(home, starter, ["", "", ""])).code).toBe(0);
    const rerun = await teamSetup(home, ["--remove", "posthog"], [""]);
    expect(rerun.code).toBe(0);
    expect(rerun.output).toContain("  ✓ Reusing your repo acme/nora-hedge");
    expect(existsSync(githubRepo(home, "nora/nora-hedge"))).toBe(false);
    expect((await pushedAnswers(home, "acme/nora-hedge")).packs).not.toContain("posthog");
  });

  async function branchCheckout(home: string, origin = "https://github.com/nora/dotfiles.git") {
    expect((await hedgeSetup(home, starter, ["", ""])).code).toBe(0);
    const dotfiles = githubRepo(home, "nora/dotfiles");
    await spawnGit(home, "clone", "-q", "--bare", githubRepo(home, "nora/nora-hedge"), dotfiles);
    await spawnGit(dotfiles, "branch", "hub", "main");
    const checkout = join(home, ".config/coderv2/dotfiles");
    const remotes = `url.${join(home, "github-remotes")}/.insteadOf`;
    await spawnGit(home, "clone", "-q", "--config", `${remotes}=https://github.com/`, "--config", `${remotes}=git@github.com:`, "-b", "hub", "https://github.com/nora/dotfiles.git", checkout);
    await spawnGit(checkout, "remote", "set-url", "origin", origin);
    rmSync(profilePath(home), { recursive: true });
    writeFileSync(join(home, ".config/hedge/machine.json"), JSON.stringify({ schema: 1, role: "linux", profileDir: checkout }));
    return { dotfiles, checkout };
  }

  test("uses the profile checkout this machine applies and its branch, and leaves the profile's main alone", async () => {
    const home = temp.make("home-");
    const { dotfiles, checkout } = await branchCheckout(home);
    const mainBefore = await spawnGit(dotfiles, "rev-parse", "main");

    const rerun = await hedgeSetup(home, ["--non-interactive", "--plan", "codex"], []);

    expect(rerun.code).toBe(0);
    expect(rerun.output).toContain("  ✓ Reusing your repo nora/dotfiles");
    expect(JSON.parse(await spawnGit(dotfiles, "show", "hub:hedge.json")).plan).toBe("codex");
    expect(await spawnGit(dotfiles, "rev-parse", "main")).toBe(mainBefore);
    expect((await pushedAnswers(home)).plan).toBe("claude");
    expect(machineFile(home).profileDir).toBe(checkout);
    expect(existsSync(profilePath(home))).toBe(false);
  });

  test("with Memory on and a profile checkout on a branch other than main, creates hedge-memory instead of writing notes to main", async () => {
    const home = temp.make("home-");
    const { dotfiles } = await branchCheckout(home);
    const mainBefore = await spawnGit(dotfiles, "rev-parse", "main");

    const rerun = await hedgeSetup(home, ["--non-interactive", "--add", "memory", "--plan", "claude"], []);

    expect(rerun.code).toBe(0);
    expect(existsSync(githubRepo(home, "nora/hedge-memory"))).toBe(true);
    expect(JSON.parse(await spawnGit(dotfiles, "show", "hub:hedge.json")).settings).toEqual({ "memory.repo": "nora/hedge-memory" });
    expect(await spawnGit(dotfiles, "rev-parse", "main")).toBe(mainBefore);
  });

  test("stops before it saves when the checkout's branch tracks no remote branch, and never renames that branch or moves a local main", async () => {
    const home = temp.make("home-");
    const { dotfiles, checkout } = await branchCheckout(home);
    await spawnGit(checkout, "branch", "--unset-upstream");
    await spawnGit(checkout, "update-ref", "-d", "refs/remotes/origin/hub");
    await spawnGit(checkout, "checkout", "-q", "-b", "main");
    await spawnGit(checkout, "commit", "-q", "--allow-empty", "-m", "Only on this machine's main");
    await spawnGit(checkout, "checkout", "-q", "hub");
    const localMain = await spawnGit(checkout, "rev-parse", "main");
    const remoteMain = await spawnGit(dotfiles, "rev-parse", "main");
    const remoteHub = await spawnGit(dotfiles, "rev-parse", "hub");

    const rerun = await hedgeSetup(home, ["--non-interactive", "--plan", "codex"], []);

    expect(rerun.code).toBe(1);
    expect(rerun.output).toContain(`${checkout} is on the branch hub, which tracks no remote branch, so setup does not know where to save your answers.`);
    expect(await spawnGit(checkout, "symbolic-ref", "--short", "HEAD")).toBe("hub");
    expect(await spawnGit(checkout, "rev-parse", "main")).toBe(localMain);
    expect([await spawnGit(dotfiles, "rev-parse", "main"), await spawnGit(dotfiles, "rev-parse", "hub")]).toEqual([remoteMain, remoteHub]);
  });

  test("stops before it commits when the checkout's branch tracks a local branch, and moves neither branch", async () => {
    const home = temp.make("home-");
    const { dotfiles, checkout } = await branchCheckout(home);
    await spawnGit(checkout, "branch", "-q", "main", "origin/main");
    await spawnGit(checkout, "branch", "-q", "--set-upstream-to", "main");
    const before = [await spawnGit(checkout, "rev-parse", "hub"), await spawnGit(checkout, "rev-parse", "main"), await spawnGit(dotfiles, "rev-parse", "hub")];

    const rerun = await hedgeSetup(home, ["--non-interactive", "--plan", "codex"], []);

    expect(rerun.code).toBe(1);
    expect(rerun.output).toContain(`${checkout} is on the branch hub, which tracks the local branch main, not origin. Setup takes and saves your answers only on origin, the repo it checks. Run git -C ${checkout} branch --set-upstream-to origin/<branch>, then run hedge setup again.`);
    expect([await spawnGit(checkout, "rev-parse", "hub"), await spawnGit(checkout, "rev-parse", "main"), await spawnGit(dotfiles, "rev-parse", "hub")]).toEqual(before);
  });

  test("stops before it commits when the checkout's branch tracks a remote other than origin, and pushes nothing there", async () => {
    const home = temp.make("home-");
    const { dotfiles, checkout } = await branchCheckout(home);
    const mirror = githubRepo(home, "nora/public-mirror");
    await spawnGit(home, "clone", "-q", "--bare", dotfiles, mirror);
    await spawnGit(checkout, "remote", "add", "mirror", mirror);
    await spawnGit(checkout, "fetch", "-q", "mirror");
    await spawnGit(checkout, "branch", "-q", "--set-upstream-to", "mirror/hub");
    const ahead = join(temp.make("mirror-"), "clone");
    await spawnGit(home, "clone", "-q", "-b", "hub", mirror, ahead);
    await spawnGit(ahead, "commit", "-q", "--allow-empty", "-m", "Only on the mirror");
    await spawnGit(ahead, "push", "-q", "origin", "hub");
    const before = [await spawnGit(checkout, "rev-parse", "hub"), await spawnGit(mirror, "rev-parse", "hub"), await spawnGit(dotfiles, "rev-parse", "hub")];

    const rerun = await hedgeSetup(home, ["--non-interactive", "--plan", "codex"], []);

    expect(rerun.code).toBe(1);
    expect(rerun.output).toContain(`${checkout} is on the branch hub, which tracks mirror/hub, not origin.`);
    expect([await spawnGit(checkout, "rev-parse", "hub"), await spawnGit(mirror, "rev-parse", "hub"), await spawnGit(dotfiles, "rev-parse", "hub")]).toEqual(before);
  });

  test("takes the commits another machine pushed to the origin branch it tracks, and saves on top of them", async () => {
    const home = temp.make("home-");
    const { dotfiles } = await branchCheckout(home);
    const elsewhere = join(temp.make("elsewhere-"), "dotfiles");
    await spawnGit(home, "clone", "-q", "-b", "hub", dotfiles, elsewhere);
    writeFileSync(join(elsewhere, "about-me.md"), "# Changed on another machine\n");
    await spawnGit(elsewhere, "commit", "-q", "-am", "Change about me");
    await spawnGit(elsewhere, "push", "-q", "origin", "hub");

    const rerun = await hedgeSetup(home, ["--non-interactive", "--plan", "codex"], []);

    expect(rerun.code).toBe(0);
    expect(JSON.parse(await spawnGit(dotfiles, "show", "hub:hedge.json")).plan).toBe("codex");
    expect(await spawnGit(dotfiles, "show", "hub:about-me.md")).toBe("# Changed on another machine");
  });

  test("takes the commits another machine pushed when origin fetches into its own remote-tracking namespace", async () => {
    const home = temp.make("home-");
    const { dotfiles, checkout } = await branchCheckout(home);
    await spawnGit(checkout, "config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin-view/*");
    const elsewhere = join(temp.make("elsewhere-"), "dotfiles");
    await spawnGit(home, "clone", "-q", "-b", "hub", dotfiles, elsewhere);
    writeFileSync(join(elsewhere, "about-me.md"), "# Changed on another machine\n");
    await spawnGit(elsewhere, "commit", "-q", "-am", "Change about me");
    await spawnGit(elsewhere, "push", "-q", "origin", "hub");

    const rerun = await hedgeSetup(home, ["--non-interactive", "--plan", "codex"], []);

    expect(rerun.code).toBe(0);
    expect(JSON.parse(await spawnGit(dotfiles, "show", "hub:hedge.json")).plan).toBe("codex");
    expect(await spawnGit(dotfiles, "show", "hub:about-me.md")).toBe("# Changed on another machine");
  });

  test("stops before it applies when another machine deleted the branch the checkout tracks on origin, and names why", async () => {
    const home = temp.make("home-");
    const { dotfiles, checkout } = await branchCheckout(home);
    await spawnGit(dotfiles, "branch", "-D", "hub");
    const applied = join(home, "applied");

    const rerun = await hedgeSetup(home, ["--non-interactive"], [], undefined, undefined, 0, "linux", () => writeFileSync(applied, ""));

    expect(rerun.code).toBe(1);
    expect(rerun.output).toContain(`hedge: could not find refs/heads/hub of origin in ${checkout} after fetching origin: fatal: ambiguous argument '@{upstream}': unknown revision or path not in the working tree. Run git -C ${checkout} pull, then run hedge setup again.`);
    expect(existsSync(applied)).toBe(false);
  });

  test("stops when the branch the checkout tracks is gone from origin, also when origin fetches into its own remote-tracking namespace", async () => {
    const home = temp.make("home-");
    const { dotfiles, checkout } = await branchCheckout(home);
    await spawnGit(checkout, "config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin-view/*");
    await spawnGit(checkout, "remote", "set-head", "origin", "-d");
    for (const ref of (await spawnGit(checkout, "for-each-ref", "--format=%(refname)", "refs/remotes/origin/")).split("\n")) await spawnGit(checkout, "update-ref", "-d", ref);
    await spawnGit(checkout, "fetch", "-q", "origin");
    await spawnGit(dotfiles, "branch", "-D", "hub");

    const rerun = await hedgeSetup(home, ["--non-interactive"], []);

    expect(rerun.code).toBe(1);
    expect(rerun.output).toContain(`hedge: could not find refs/heads/hub of origin in ${checkout} after fetching origin`);
    expect(await spawnGit(dotfiles, "branch", "--list", "hub")).toBe("");
  });

  test("adds the host keys of github.com, not of the host gh uses by default, before it reaches a profile over SSH, and keeps the lines already there", async () => {
    const home = temp.make("home-");
    const { dotfiles } = await branchCheckout(home, "git@github.com:nora/dotfiles.git");
    mkdirSync(join(home, ".ssh"));
    writeFileSync(join(home, ".ssh/known_hosts"), "example.com ssh-ed25519 AAAAexample");

    const rerun = await hedgeSetup(home, ["--non-interactive", "--plan", "codex"], []);

    expect(rerun.code).toBe(0);
    expect(readFileSync(join(home, ".ssh/known_hosts"), "utf8")).toBe(["example.com ssh-ed25519 AAAAexample", ...fakeGitHubHostKeys.map((key) => `github.com ${key}`), ""].join("\n"));
    expect(JSON.parse(await spawnGit(dotfiles, "show", "hub:hedge.json")).plan).toBe("codex");
  });

  test("stops before checkout when a failed creation leaves an org repo with uncertain ownership", async () => {
    const home = temp.make("home-");
    const result = await teamSetup(home, starter, ["", "", ""], { createFailsAfterMaking: "acme" });
    expect(result.code).toBe(1);
    expect(result.output).toContain("gh repo create failed");
    expect(existsSync(githubRepo(home, "nora/nora-hedge"))).toBe(false);
    expect(existsSync(profilePath(home))).toBe(false);
  });

  test("stops when it cannot tell whether a failed org create made the repo, and creates no personal profile", async () => {
    const home = temp.make("home-");
    const result = await teamSetup(home, starter, ["", "", ""], { createFailsAfterMaking: "acme", lookupFails: "acme" });
    expect(result.code).toBe(1);
    expect(result.output).toContain("hedge: could not look up acme/nora-hedge: HTTP 502: Bad Gateway");
    expect(existsSync(githubRepo(home, "nora/nora-hedge"))).toBe(false);
  });

  test("treats a clone of the old personal profile as personal whatever the case of its owner, and keeps a public one", async () => {
    const home = temp.make("home-");
    await spawnGit(home, "init", "-q", "--bare", "-b", "main", githubRepo(home, "nora/hedge-profile"));
    expect((await hedgeSetup(home, starter, [""])).code).toBe(0);
    symlinkSync(githubRepo(home, "nora/hedge-profile").replace(/nora\/hedge-profile\.git$/, "nora"), join(home, "github-remotes", "NORA"));
    await spawnGit(profilePath(home), "remote", "set-url", "origin", "https://github.com/NORA/hedge-profile.git");
    const rerun = await teamSetup(home, ["--set", "pull-requests.reviewCeiling=2"], [""], { publicRepos: ["NORA/hedge-profile", "nora/hedge-profile"] });
    expect(rerun.code).toBe(0);
    expect(rerun.output).toContain("  ✓ Reusing your repo NORA/hedge-profile");
  });

  test("heads a pack's section in the profile guide with its title", () => {
    const guide = profileGuide([{ schema: 1, name: "team", title: "Team Tools", summary: "Team rules.", settings: [{ key: "team.region", question: "Which region?", type: "string" }] }]);
    expect(guide).toContain("### Team Tools");
  });

  test("with Memory on and no separate memory repo, saves context.repo to the profile repo and makes no second repo", async () => {
    const home = temp.make("home-");
    const result = await hedgeSetup(home, ["--preset", "starter", "--add", "memory", "--plan", "claude"], ["", ""]);
    expect(result.code).toBe(0);
    expect(result.output).toContain("  Hedge creates the private repo nora/nora-hedge in your GitHub account and pushes your answers, memory, and context there.");
    expect(result.output).toContain("  ✓ Using nora/nora-hedge for memory and context");
    expect(existsSync(githubRepo(home, "nora/hedge-memory"))).toBe(false);
    expect((await pushedAnswers(home)).settings).toEqual({ "context.repo": "nora/nora-hedge" });
  });

  test("with Memory on and a typed profile name, saves context.repo to that typed name", async () => {
    const home = temp.make("home-");
    const result = await hedgeSetup(home, ["--preset", "starter", "--add", "memory", "--plan", "claude"], ["", "my-setup", ""]);
    expect(result.code).toBe(0);
    expect(ownedRepos(home, "nora")).toEqual(["nora/my-setup"]);
    expect((await pushedAnswers(home, "nora/my-setup")).settings).toEqual({ "context.repo": "nora/my-setup" });
  });

  test("with Memory on and context.repo naming the new profile repo as owner/name or URL, creates it once and does not prompt twice", async () => {
    for (const value of ["nora/nora-hedge", "https://github.com/nora/nora-hedge.git"]) {
      const home = temp.make("home-");
      const result = await hedgeSetup(home, ["--preset", "starter", "--add", "memory", "--plan", "claude", "--set", `context.repo=${value}`], ["", ""]);
      expect(result.code).toBe(0);
      expect(result.output).toContain("  Hedge creates the private repo nora/nora-hedge in your GitHub account and pushes your answers, memory, and context there.");
      expect(ownedRepos(home, "nora")).toEqual(["nora/nora-hedge"]);
      expect((await pushedAnswers(home)).settings).toEqual({ "context.repo": value });
    }
  });

  test("with Memory on and a team pack, shares the org profile repo via context.repo, and makes nothing in the account when the org refuses it", async () => {
    const orgHome = temp.make("home-");
    const inOrg = await teamSetup(orgHome, ["--preset", "starter", "--add", "memory", "--plan", "claude"], ["", "", ""]);
    expect(inOrg.code).toBe(0);
    expect(inOrg.output).toContain("  Hedge creates the private repo acme/nora-hedge in the acme GitHub org, private to the org, and pushes your answers, memory, and context there.");
    expect(existsSync(githubRepo(orgHome, "nora/hedge-memory"))).toBe(false);
    expect((await pushedAnswers(orgHome, "acme/nora-hedge")).settings).toEqual({ "base.profileOwner": "org", "context.repo": "acme/nora-hedge" });

    const fallbackHome = temp.make("home-");
    const fallback = await teamSetup(fallbackHome, ["--preset", "starter", "--add", "memory", "--plan", "claude"], ["", "", ""], { createFails: "acme" });
    expect(fallback.code).toBe(1);
    expect(existsSync(githubRepo(fallbackHome, "nora/hedge-memory"))).toBe(false);
    expect(existsSync(githubRepo(fallbackHome, "nora/nora-hedge"))).toBe(false);
  });

  test("adding Memory to an existing org profile confirms before storing memory and context where teammates can read them", async () => {
    const home = temp.make("home-");
    expect((await teamSetup(home, starter, ["", "", ""])).code).toBe(0);

    const declined = await teamSetup(home, ["--add", "memory"], ["", "n"]);
    expect(declined.code).toBe(130);
    expect(declined.output).toContain("  Hedge stores your memory and context in acme/nora-hedge, where teammates in acme can read them.");
    expect(declined.output).toContain("  Nothing was changed.");
    expect((await pushedAnswers(home, "acme/nora-hedge")).settings).toEqual({ "base.profileOwner": "org" });

    const accepted = await teamSetup(home, ["--add", "memory"], ["", ""]);
    expect(accepted.code).toBe(0);
    expect(accepted.output).toContain("  Hedge stores your memory and context in acme/nora-hedge, where teammates in acme can read them.");
    expect((await pushedAnswers(home, "acme/nora-hedge")).settings).toEqual({ "base.profileOwner": "org", "context.repo": "acme/nora-hedge" });

    const rerun = await teamSetup(home, ["--plan", "claude"], []);
    expect(rerun.code).toBe(0);
    expect(rerun.prompts).toEqual([]);
  });

  test("with Memory on and an existing hedge-memory or fleet-memory repo, reuses it via memory.repo", async () => {
    for (const existing of ["nora/hedge-memory", "nora/fleet-memory"]) {
      const home = temp.make("home-");
      await spawnGit(home, "init", "-q", "--bare", githubRepo(home, existing));
      const result = await hedgeSetup(home, ["--non-interactive", "--preset", "starter", "--add", "memory", "--plan", "claude"]);
      expect(result.code).toBe(0);
      expect(result.output).toContain(`✓ Reusing your repo ${existing}`);
      expect((await pushedAnswers(home)).settings).toEqual({ "memory.repo": existing });
    }
  });

  test("with Memory on and an existing public personal hedge-profile repo, creates a private hedge-memory repo instead of sharing it", async () => {
    const home = temp.make("home-");
    await spawnGit(home, "init", "-q", "--bare", "-b", "main", githubRepo(home, "nora/hedge-profile"));
    const result = await hedgeSetup(home, ["--non-interactive", "--preset", "starter", "--add", "memory", "--plan", "claude"], [], fakeMachine(home, {}, { publicRepos: ["nora/hedge-profile"] }));
    expect(result.code).toBe(0);
    expect(existsSync(githubRepo(home, "nora/hedge-memory"))).toBe(true);
    expect((await pushedAnswers(home, "nora/hedge-profile")).settings).toEqual({ "memory.repo": "nora/hedge-memory" });
  });

  test("with Memory on and an existing private profile repo without a main branch, creates hedge-memory instead of sharing it", async () => {
    const home = temp.make("home-");
    const remote = githubRepo(home, "nora/nora-hedge");
    const seed = temp.make("seed-");
    await spawnGit(home, "init", "-q", "--bare", "-b", "master", remote);
    await spawnGit(seed, "init", "-q", "-b", "master");
    writeFileSync(join(seed, "README.md"), "# Profile\n");
    await spawnGit(seed, "add", "README.md");
    await spawnGit(seed, "commit", "-q", "-m", "Start");
    await spawnGit(seed, "push", "-q", remote, "master");
    const result = await hedgeSetup(home, ["--non-interactive", "--preset", "starter", "--add", "memory", "--plan", "claude"]);
    expect(result.code).toBe(0);
    expect(existsSync(githubRepo(home, "nora/hedge-memory"))).toBe(true);
    expect(JSON.parse(await spawnGit(remote, "show", "master:hedge.json")).settings).toEqual({ "memory.repo": "nora/hedge-memory" });
  });

  test("with Memory on it refuses a memory repo that is public, before it creates anything", async () => {
    const home = temp.make("home-");
    await spawnGit(home, "init", "-q", "--bare", githubRepo(home, "nora/hedge-memory"));
    const result = await hedgeSetup(home, ["--preset", "starter", "--add", "memory", "--plan", "claude"], [""], fakeMachine(home, {}, { publicRepos: ["nora/hedge-memory"] }));
    expect(result.code).toBe(1);
    expect(result.output).toContain("hedge: nora/hedge-memory is not private, and agents write notes about you there. Make it private, or name a private repo with --set memory.repo=<owner/name>.");
    expect(existsSync(githubRepo(home, "nora/nora-hedge"))).toBe(false);
  });

  test("with Memory on and a context repo it keeps memory in a private org context repo, and refuses a public one", async () => {
    const home = temp.make("home-");
    for (const repo of ["acme/context", "acme/open-context"]) await spawnGit(home, "init", "-q", "--bare", githubRepo(home, repo));
    const run = (repo: string) => hedgeSetup(home, ["--non-interactive", "--preset", "starter", "--add", "memory", "--plan", "claude", "--set", `context.repo=${repo}`], [], fakeMachine(home, {}, { publicRepos: ["acme/open-context"] }));
    const refused = await run("acme/open-context");
    expect({ code: refused.code, refused: refused.output.includes("hedge: acme/open-context is not private, and agents write notes about you there. Make it private, or name a private repo with --set context.repo=<owner/name>.") }).toEqual({ code: 1, refused: true });
    expect(existsSync(githubRepo(home, "nora/nora-hedge"))).toBe(false);
    const kept = await run("acme/context");
    expect(kept.code).toBe(0);
    expect(kept.output).toContain("✓ Reusing your repo acme/context");
    expect(existsSync(githubRepo(home, "nora/hedge-memory"))).toBe(false);
    expect((await pushedAnswers(home)).settings).toEqual({ "context.repo": "acme/context" });
  });

  test("with Memory on and a GitHub scp form without a user it saves the owner/name the memory sync can read", async () => {
    const home = temp.make("home-");
    expect((await hedgeSetup(home, ["--non-interactive", "--preset", "starter", "--add", "memory", "--plan", "claude", "--set", "memory.repo=github.com:nora/notes"])).code).toBe(0);
    expect(existsSync(githubRepo(home, "nora/notes"))).toBe(true);
    expect((await pushedAnswers(home)).settings).toEqual({ "memory.repo": "nora/notes" });
  });

  test("n creates nothing and keeps the draft for the next run", async () => {
    const home = temp.make("home-");
    const declined = await hedgeSetup(home, starter, ["", "n"]);
    expect(declined.code).toBe(130);
    expect(declined.output).toContain("  Nothing was created.");
    expect(declined.output).toEndWith("Stopped. Run hedge setup again to pick up at Make your profile.");
    expect(existsSync(join(home, "github-remotes"))).toBe(false);
    expect(machineFile(home).setup.draft).toMatchObject({ packs: ["pull-requests", "guards"], plan: "claude" });
  });

  test("a rerun on another machine reuses the repos without asking, and the new answers win", async () => {
    const home = temp.make("home-");
    expect((await hedgeSetup(home, ["--preset", "starter", "--add", "memory", "--plan", "claude"], ["", ""])).code).toBe(0);
    rmSync(join(home, ".config/hedge"), { recursive: true });
    rmSync(profilePath(home), { recursive: true });

    const rerun = await hedgeSetup(home, ["--preset", "everyday", "--plan", "both"], [""]);
    expect(rerun.code).toBe(0);
    expect(rerun.prompts).toEqual(["Press ↵ to keep them, or e to change them: "]);
    expect(rerun.output).toContain("  ✓ Reusing your repo nora/nora-hedge");
    expect(rerun.output).not.toContain("Created the private repo");
    expect(await pushedAnswers(home)).toMatchObject({ packs: ["pull-requests", "orchestration", "communication", "memory", "guards"], plan: "both", settings: { "context.repo": "nora/nora-hedge" } });
    expect(await spawnGit(githubRepo(home, "nora/nora-hedge"), "rev-list", "--count", "main")).toBe("3");
  });

  test("uses a memory repo named on the command, and a second machine keeps the one the profile names", async () => {
    const home = temp.make("home-");
    const custom = await hedgeSetup(home, ["--preset", "starter", "--add", "memory", "--plan", "claude", "--set", "memory.repo=nora/custom-notes"], ["", ""]);
    expect(custom.code).toBe(0);
    expect(custom.output).toContain("private repos nora/nora-hedge and nora/custom-notes");
    expect(existsSync(githubRepo(home, "nora/custom-notes"))).toBe(true);
    expect((await pushedAnswers(home)).settings).toEqual({ "memory.repo": "nora/custom-notes" });

    rmSync(join(home, ".config/hedge"), { recursive: true });
    rmSync(profilePath(home), { recursive: true });
    const second = await hedgeSetup(home, ["--preset", "starter", "--add", "memory", "--plan", "claude"], [""]);
    expect(second.code).toBe(0);
    expect(existsSync(githubRepo(home, "nora/hedge-memory"))).toBe(false);
    expect((await pushedAnswers(home)).settings).toEqual({ "memory.repo": "nora/custom-notes" });
  });

  test("pushes the start files a stopped run wrote but did not commit", async () => {
    const home = temp.make("home-");
    expect((await hedgeSetup(home, starter, ["", ""])).code).toBe(0);
    const dir = profilePath(home);
    await spawnGit(dir, "rm", "-q", "--cached", "README.md");
    await spawnGit(dir, "commit", "-q", "-m", "Lose the guide");
    await spawnGit(dir, "push", "-q");
    const rerun = await hedgeSetup(home, ["--set", "pull-requests.reviewCeiling=2"]);
    expect(rerun.code).toBe(0);
    expect(await pushedFiles(home)).toContain("README.md");
  });

  test("refuses a profile folder cloned from a repo with a longer name", async () => {
    const home = temp.make("home-");
    expect((await hedgeSetup(home, starter, ["", ""])).code).toBe(0);
    await spawnGit(profilePath(home), "remote", "set-url", "origin", "https://github.com/nora/nora-hedge-public.git");
    writeFileSync(join(home, ".config/hedge/machine.json"), JSON.stringify({ schema: 1, role: "linux" }));
    const rerun = await hedgeSetup(home, starter, ["", ""]);
    expect(rerun.code).toBe(1);
    expect(rerun.output).toContain(`hedge: ${profilePath(home)} is a clone of nora/nora-hedge-public, not nora/nora-hedge.`);
  });

  test.each([["plain text", ["pretend", "pass", "x"]], ["text with an apostrophe", ["pretend", "pa'ss", "x"]], ["text with a double quote", ["pretend", 'pa"ss', "x"]], ["text with an at sign", ["pretend", "pa@ss", "x"]]])("names a profile folder that pushes outside GitHub as another remote, with no part of that address, when its sign-in, query and fragment hold a password that is %s", async (_, parts) => {
    const home = temp.make("home-");
    expect((await hedgeSetup(home, starter, ["", ""])).code).toBe(0);
    const password = parts.join("-");
    await spawnGit(profilePath(home), "config", "remote.origin.pushurl", `HTTPS://nora:${password}@git.example/nora/my mirror.git?access_token=${password}#${password}.`);
    writeFileSync(join(home, ".config/hedge/machine.json"), JSON.stringify({ schema: 1, role: "linux" }));
    const rerun = await hedgeSetup(home, starter, ["", ""]);
    expect(rerun.code).toBe(1);
    expect(rerun.output).toContain(`hedge: ${profilePath(home)} is a clone of another remote, not nora/nora-hedge.`);
    expect(rerun.output).not.toContain("git.example");
    for (const part of password.split(/['"@]/)) expect(rerun.output).not.toContain(part);
  });

  test("refuses to take over a folder that is not the profile", async () => {
    const home = temp.make("home-");
    mkdirSync(profilePath(home), { recursive: true });
    const result = await hedgeSetup(home, starter, ["", ""]);
    expect(result.code).toBe(1);
    expect(result.output).toContain(`hedge: ${profilePath(home)} exists and is not your profile. Move it away, then run hedge setup again.`);
  });
});

describe("hedge setup finds the profile before it makes one", () => {
  const allRepos = (home: string) => ["acme", "nora"].flatMap((owner) => ownedRepos(home, owner));
  const lookups: Array<{ name: string; repos: string[]; marked?: Record<string, string>; inUse?: string; team?: boolean; uses: string }> = [
    { name: "nothing yet: makes <login>-hedge in the account", repos: [], uses: "nora/nora-hedge" },
    { name: "nothing yet with a team pack: makes <login>-hedge in the org", repos: [], team: true, uses: "acme/nora-hedge" },
    { name: "the old personal name", repos: ["nora/hedge-profile"], uses: "nora/hedge-profile" },
    { name: "the personal name from before the rename", repos: ["nora/fleet-profile"], uses: "nora/fleet-profile" },
    { name: "a team org with an old-form profile", repos: ["acme/hedge-profile-nora"], team: true, uses: "acme/hedge-profile-nora" },
    { name: "a team org with both new and old names: prefers the new name", repos: ["acme/hedge-profile-nora", "acme/nora-hedge"], team: true, uses: "acme/nora-hedge" },
    { name: "a team org with the form from before the rename", repos: ["acme/fleet-profile-nora"], team: true, uses: "acme/fleet-profile-nora" },
    { name: "an old personal profile with a team pack", repos: ["nora/hedge-profile"], team: true, uses: "nora/hedge-profile" },
    { name: "the new and an old name: the new name", repos: ["nora/hedge-profile", "nora/nora-hedge"], uses: "nora/nora-hedge" },
    { name: "the new and an old name, the old one in use here: the one in use", repos: ["nora/hedge-profile", "nora/nora-hedge"], inUse: "nora/hedge-profile", uses: "nora/hedge-profile" },
    { name: "the org profile before the new name in the account", repos: ["nora/nora-hedge", "acme/hedge-profile-nora"], team: true, uses: "acme/hedge-profile-nora" },
    { name: "the new name in the account with a team pack", repos: ["nora/nora-hedge"], team: true, uses: "nora/nora-hedge" },
    { name: "a typed name in the account with a team pack", repos: ["nora/my-setup"], marked: { "nora/my-setup": "nora" }, team: true, uses: "nora/my-setup" },
    { name: "a typed name in the account", repos: ["nora/my-setup"], marked: { "nora/my-setup": "nora" }, uses: "nora/my-setup" },
    { name: "an old name before a typed name", repos: ["nora/hedge-profile", "nora/my-setup"], marked: { "nora/my-setup": "nora" }, uses: "nora/hedge-profile" },
    { name: "not an org repo with the person's topic", repos: ["acme/tools"], marked: { "acme/tools": "nora" }, team: true, uses: "acme/nora-hedge" },
    { name: "not a repo with another person's topic", repos: ["nora/lena-tools"], marked: { "nora/lena-tools": "lena" }, uses: "nora/nora-hedge" },
    { name: "not an unmarked repo with another name", repos: ["nora/dotfiles"], uses: "nora/nora-hedge" },
  ];

  test.each(lookups)("$name", async ({ repos, marked = {}, inUse, team, uses }) => {
    const home = temp.make("home-");
    for (const repo of repos) await spawnGit(home, "init", "-q", "--bare", "-b", "main", githubRepo(home, repo));
    for (const repo of repos) if (repo.startsWith("acme/")) protectRepo(home, repo);
    for (const [repo, login] of Object.entries(marked)) markRepo(home, repo, `hedge-for-${login}`);
    if (inUse) {
      await spawnGit(home, "clone", "-q", githubRepo(home, inUse), profilePath(home));
      await spawnGit(profilePath(home), "remote", "set-url", "origin", `https://github.com/${inUse}.git`);
    }
    const args = ["--non-interactive", ...starter];
    const result = team ? await teamSetup(home, [...args, "--set", `base.profileOwner=${uses.startsWith("acme/") ? "org" : "own"}`], []) : await hedgeSetup(home, args);
    expect(result.code).toBe(0);
    const made = !repos.includes(uses);
    expect(result.output).toContain(made ? `✓ Created the private repo ${uses}` : `✓ Reusing your repo ${uses}`);
    expect(allRepos(home)).toEqual([...new Set([...repos, uses])].sort());
    expect((await pushedAnswers(home, uses)).plan).toBe("claude");
    if (made) expect(repoTopics(home, uses)).toEqual(uses.startsWith("nora/") ? ["hedge-for-nora"] : []);
  });

  test("takes a typed name, and a later setup on another machine finds it without asking for it and makes no second profile", async () => {
    const home = temp.make("home-");
    const first = await hedgeSetup(home, starter, ["", "my-setup", ""]);
    expect(first.code).toBe(0);
    expect(first.prompts.slice(-2)).toEqual(["  Go ahead? (Y/n, or type another name, or owner/name of a profile repo that exists) ", "  Go ahead? (Y/n, or type another name, or owner/name of a profile repo that exists) "]);
    expect(first.output).toContain("  Hedge creates the private repo nora/nora-hedge in your GitHub account and pushes your answers there.");
    expect(first.output).toContain("  Hedge creates the private repo nora/my-setup in your GitHub account and pushes your answers there.");
    expect(first.output).toContain("  ✓ Created the private repo nora/my-setup");
    expect(repoTopics(home, "nora/my-setup")).toEqual(["hedge-for-nora"]);

    rmSync(join(home, ".config/hedge"), { recursive: true });
    rmSync(profilePath(home), { recursive: true });
    const second = await hedgeSetup(home, ["--non-interactive", "--preset", "starter", "--plan", "both"]);
    expect(second.code).toBe(0);
    expect(second.output).toContain("  ✓ Reusing your repo nora/my-setup");
    expect(ownedRepos(home, "nora")).toEqual(["nora/my-setup"]);
    expect((await pushedAnswers(home, "nora/my-setup")).plan).toBe("both");

    await spawnGit(home, "init", "-q", "--bare", "-b", "main", githubRepo(home, "nora/nora-hedge"));
    const rerun = await hedgeSetup(home, ["--set", "pull-requests.reviewCeiling=2"]);
    expect(rerun.code).toBe(0);
    expect((await pushedAnswers(home, "nora/my-setup")).settings).toEqual({ "pull-requests.reviewCeiling": 2 });
  });

  test("with a team pack, says how to move an old or a typed personal profile to the org under <login>-hedge", async () => {
    for (const repo of ["nora/hedge-profile", "nora/my-setup"]) {
      const home = temp.make("home-");
      await spawnGit(home, "init", "-q", "--bare", "-b", "main", githubRepo(home, repo));
      markRepo(home, repo, "hedge-for-nora");
      const result = await teamSetup(home, ["--non-interactive", ...starter], []);
      expect(result.code).toBe(0);
      expect(result.output).toContain(`      gh api -X POST repos/${repo}/transfer -f new_owner=acme -f new_name=nora-hedge`);
      expect(result.output).toContain(`      git -C ${profilePath(home)} remote set-url origin https://github.com/acme/nora-hedge.git`);
    }
  });

  test("adding Memory to an existing profile shares it via context.repo without asking to create a repo, and asks only yes or no when a missing custom memory repo is named", async () => {
    const home = temp.make("home-");
    expect((await hedgeSetup(home, ["--non-interactive", ...starter])).code).toBe(0);
    const shared = await hedgeSetup(home, ["--add", "memory"], [""]);
    expect(shared.code).toBe(0);
    expect(shared.prompts).toEqual(["Press ↵ to keep them, or e to change them: "]);
    expect(ownedRepos(home, "nora")).toEqual(["nora/nora-hedge"]);
    expect((await pushedAnswers(home)).settings).toEqual({ "context.repo": "nora/nora-hedge" });

    const customHome = temp.make("home-");
    expect((await hedgeSetup(customHome, ["--non-interactive", ...starter])).code).toBe(0);
    const result = await hedgeSetup(customHome, ["--add", "memory", "--set", "memory.repo=nora/custom-notes"], ["", "n"]);
    expect(result.code).toBe(130);
    expect(result.output).toContain("  Hedge creates the private repo nora/custom-notes in your GitHub account and pushes your answers there.");
    expect(result.prompts.at(-1)).toBe("  Go ahead? (Y/n) ");
    expect(ownedRepos(customHome, "nora")).toEqual(["nora/nora-hedge"]);
  });

  test.each([
    { name: "the new name in the account", repo: "nora/nora-hedge", marked: false, team: false },
    { name: "a typed name in the account", repo: "nora/my-setup", marked: true, team: false },
  ])("refuses a public profile under $name, and makes no second one", async ({ repo, marked, team }) => {
    const home = temp.make("home-");
    await spawnGit(home, "init", "-q", "--bare", "-b", "main", githubRepo(home, repo));
    if (marked) markRepo(home, repo, "hedge-for-nora");
    const args = ["--non-interactive", ...starter];
    const result = team ? await teamSetup(home, args, [], { publicRepos: [repo] }) : await hedgeSetup(home, args, [], fakeMachine(home, {}, { publicRepos: [repo] }));
    expect(result.code).toBe(1);
    expect(result.output).toContain(`hedge: ${repo} is not private. Make it private, then run hedge setup again.`);
    expect(allRepos(home)).toEqual([repo]);
  });

  test("refuses a typed name that an explicit memory repo takes", async () => {
    const home = temp.make("home-");
    const result = await hedgeSetup(home, ["--preset", "starter", "--add", "memory", "--plan", "claude", "--set", "memory.repo=nora/custom-notes"], ["", "custom-notes", ""]);
    expect(result.code).toBe(0);
    expect(result.output).toContain("  nora/custom-notes is the memory repo. Type another name, or press ↵ for nora/nora-hedge.");
    expect(ownedRepos(home, "nora")).toEqual(["nora/custom-notes", "nora/nora-hedge"]);
  });

  test("when it cannot mark a new profile, says how, and a later setup finds the marked repo", async () => {
    const home = temp.make("home-");
    const failed = await hedgeSetup(home, starter, ["", "my-setup", ""], fakeMachine(home, {}, { topicFails: true }));
    expect(failed.code).toBe(1);
    expect(failed.output).toContain("hedge: Hedge made nora/my-setup but could not mark it as your profile (HTTP 403: Resource not accessible by integration). Run gh repo edit nora/my-setup --add-topic hedge-for-nora, then run hedge setup again.");
    markRepo(home, "nora/my-setup", "hedge-for-nora");
    const rerun = await hedgeSetup(home, ["--non-interactive", ...starter]);
    expect(rerun.code).toBe(0);
    expect(rerun.output).toContain("  ✓ Reusing your repo nora/my-setup");
    expect(ownedRepos(home, "nora")).toEqual(["nora/my-setup"]);
  });

  test("refuses a typed name that a repo already has, and takes another", async () => {
    const home = temp.make("home-");
    await spawnGit(home, "init", "-q", "--bare", "-b", "main", githubRepo(home, "nora/dotfiles"));
    const result = await hedgeSetup(home, starter, ["", "dotfiles", "mine", ""]);
    expect(result.code).toBe(0);
    expect(result.output).toContain("  nora/dotfiles exists already. Type another name, or press ↵ for nora/nora-hedge.");
    expect(result.output).toContain("  ✓ Created the private repo nora/mine");
    expect(ownedRepos(home, "nora")).toEqual(["nora/dotfiles", "nora/mine"]);
  });

  test("with a team pack, asks only yes or no for the org repo, and takes no typed name", async () => {
    const home = temp.make("home-");
    const result = await teamSetup(home, starter, ["", "", "tools", ""]);
    expect(result.prompts.filter((prompt) => prompt.startsWith("  Go ahead?"))).toEqual(["  Go ahead? (Y/n) ", "  Go ahead? (Y/n) "]);
    expect(result.code).toBe(0);
    expect(allRepos(home)).toEqual(["acme/nora-hedge"]);
    expect(repoTopics(home, "acme/nora-hedge")).toEqual([]);
  });

  test("with a team pack whose org refuses the repo, a run with --non-interactive makes nothing in the account", async () => {
    const home = temp.make("home-");
    const result = await teamSetup(home, ["--non-interactive", ...starter, "--set", "base.profileOwner=org"], [], { createFails: "acme" });
    expect(result.code).toBe(1);
    expect(existsSync(githubRepo(home, "nora/nora-hedge"))).toBe(false);
  });
});

describe("hedge setup with a profile repo typed as owner/name", () => {
  const goAhead = "  Go ahead? (Y/n, or type another name, or owner/name of a profile repo that exists) ";

  type Seed = { settings?: Record<string, unknown>; workflows?: Record<string, boolean>; packs?: string[]; sources?: SourceRef[]; answers?: string | null; branch?: string; also?: (clone: string) => void };

  async function seededRepo(home: string, repo: string, { settings = {}, workflows = {}, packs = ["pull-requests"], sources = defaultSources, answers = "hedge.json", branch = "main", also = () => {} }: Seed = {}) {
    await spawnGit(home, "init", "-q", "--bare", "-b", branch, githubRepo(home, repo));
    protectRepo(home, repo);
    const work = temp.make("seed-");
    await spawnGit(work, "clone", "-q", githubRepo(home, repo), "clone");
    await spawnGit(join(work, "clone"), "checkout", "-q", "-b", branch);
    if (answers) writeFileSync(join(work, "clone", answers), JSON.stringify({ schema: 1, engine: { repo: "PostHog/hedge", ref: "main", channel: "track" }, sources, plan: "both", packs, settings, workflows, migrations: ["picks-turn-on"] }, null, 2) + "\n");
    writeFileSync(join(work, "clone/about-me.md"), "# About me\n\nI keep my profile with my team.\n");
    also(join(work, "clone"));
    await spawnGit(join(work, "clone"), "add", "-A");
    await spawnGit(join(work, "clone"), "commit", "-q", "-m", "My profile");
    await spawnGit(join(work, "clone"), "push", "-q", "origin", branch);
  }

  async function pushedBySomeoneElse(home: string, repo: string, change: (clone: string) => void) {
    const work = temp.make("other-");
    await spawnGit(work, "clone", "-q", githubRepo(home, repo), "clone");
    change(join(work, "clone"));
    await spawnGit(join(work, "clone"), "add", "-A");
    await spawnGit(join(work, "clone"), "commit", "-q", "-m", "Change it elsewhere");
    await spawnGit(join(work, "clone"), "push", "-q", "origin", "main");
  }

  const answersOn = async (home: string, repo: string, branch: string) => JSON.parse(await spawnGit(githubRepo(home, repo), "show", `${branch}:hedge.json`));
  const remoteLog = (home: string, repo: string) => spawnGit(githubRepo(home, repo), "log", "--format=%s", "main");
  const outside = (home: string) => join(profilePath(home), "../../outside-the-profile");

  async function adopt(home: string, repo: string, run: (replies: string[]) => Promise<{ code: number; output: string; prompts: string[] }> = (replies) => hedgeSetup(home, starter, replies)) {
    const result = await run(["", repo, ""]);
    expect({ code: result.code, adopted: result.output.includes(`  ✓ Hedge uses ${repo} from now on, cloned to ${profilePath(home)}. The next run asks your questions again with its answers and sets this machine up from it.`) }).toEqual({ code: 130, adopted: true });
    expect(machineFile(home).profileDir).toBe(profilePath(home));
    return result;
  }

  test("on a new machine with no profile of its own, clones a team org profile that exists, saves it in machine.json, and the next run sets up from it", async () => {
    const home = temp.make("home-");
    await seededRepo(home, "team-org/hedge-profile", { settings: { "pull-requests.reviewCeiling": 3 }, workflows: { "quality-loop": true }, packs: ["pull-requests", "guards"] });

    const first = await adopt(home, "team-org/hedge-profile");

    expect(first.prompts.filter((prompt) => prompt.startsWith("  Go ahead?"))).toEqual([goAhead, goAhead]);
    expect(first.output).toContain("  Hedge uses team-org/hedge-profile, which exists already, with its own packs, workflows and settings. Setup clones it and stops, and the next run goes on from it.");
    expect(first.output).toContain("Stopped. Run hedge setup again to pick up at Pick your packs.");
    expect(git(profilePath(home), "config", "--get", "remote.origin.url")).toBe("https://github.com/team-org/hedge-profile.git");
    expect(await remoteLog(home, "team-org/hedge-profile")).toBe("My profile");

    const next = await hedgeSetup(home, ["--non-interactive"]);

    expect(next.code).toBe(0);
    expect(next.output).toContain("  ✓ Reusing your repo team-org/hedge-profile");
    expect(next.output).not.toContain("Created the private repo");
    expect(ownedRepos(home, "nora")).toEqual([]);
    expect(ownedRepos(home, "team-org")).toEqual(["team-org/hedge-profile"]);
    expect(repoTopics(home, "team-org/hedge-profile")).toEqual([]);
    const pushed = await pushedAnswers(home, "team-org/hedge-profile");
    expect({ plan: pushed.plan, packs: pushed.packs, settings: pushed.settings }).toEqual({ plan: "both", packs: ["pull-requests", "guards"], settings: { "pull-requests.reviewCeiling": 3 } });
    expect(pushed.workflows).toMatchObject({ "quality-loop": true });
    expect(await spawnGit(githubRepo(home, "team-org/hedge-profile"), "show", "main:about-me.md")).toContain("I keep my profile with my team.");
  });

  test("saves the typed profile as the machine's profile source in place of an old one", async () => {
    const home = temp.make("home-");
    mkdirSync(join(home, ".config/hedge"), { recursive: true });
    writeFileSync(join(home, ".config/hedge/machine.json"), JSON.stringify({ schema: 1, role: "linux", profileSource: { repoKey: "github:nora/old-hedge", destination: "github:nora/old-hedge", branch: "main" } }));
    await seededRepo(home, "team-org/hedge-profile", { packs: ["pull-requests"] });

    await adopt(home, "team-org/hedge-profile");

    expect(machineFile(home).profileSource).toEqual({ repoKey: "github:team-org/hedge-profile", destination: "github:team-org/hedge-profile", branch: "main" });
  });

  test("the next run asks a setting the typed profile's workflows need and saves it there", async () => {
    const home = temp.make("home-");
    await seededRepo(home, "team-org/hedge-profile", { workflows: { "pr-digest": true } });
    await adopt(home, "team-org/hedge-profile", (replies) => hedgeSetup(home, [...starter, "--devbox", "node-1"], replies, fakeMachine(home)));

    const next = await hedgeSetup(home, ["--devbox", "node-1"], ["", "", "~/code/app", "", ""], fakeMachine(home));

    expect(next.code).toBe(0);
    expect(next.output).toContain("? Which T3 project does the PR digest run in?");
    expect((await pushedAnswers(home, "team-org/hedge-profile")).settings).toEqual({ "orchestration.digestProject": "~/code/app" });
  });

  test("on a devbox, the next run asks again a setting the first run answered before it picked the profile", async () => {
    const home = temp.make("home-");
    mkdirSync(join(home, ".config/hedge"), { recursive: true });
    writeFileSync(join(home, ".config/hedge/machine.json"), JSON.stringify({ schema: 1, role: "devbox" }) + "\n");
    await seededRepo(home, "team-org/hedge-profile", { workflows: { "pr-digest": true } });
    const first = await hedgeSetup(home, ["--preset", "everyday", "--plan", "claude", "--workflows", "pr-digest=on"], ["", "~/code/first", "team-org/hedge-profile", ""]);
    expect(first.output).toContain("? Which T3 project does the PR digest run in?");
    expect(first.code).toBe(130);

    const waiting = await hedgeSetup(home, ["--non-interactive"]);
    expect(waiting.code).toBe(2);
    expect(waiting.output).toContain("--set orchestration.digestProject=<value>");

    const next = await hedgeSetup(home, [], ["", "", "~/code/app"]);

    expect(next.code).toBe(0);
    expect((await pushedAnswers(home, "team-org/hedge-profile")).settings).toEqual({ "orchestration.digestProject": "~/code/app" });
  });

  test("on a devbox, the next run asks again a setting an earlier run answered before a later run picked the profile", async () => {
    const home = temp.make("home-");
    mkdirSync(join(home, ".config/hedge"), { recursive: true });
    writeFileSync(join(home, ".config/hedge/machine.json"), JSON.stringify({ schema: 1, role: "devbox" }) + "\n");
    await seededRepo(home, "team-org/hedge-profile", { workflows: { "pr-digest": true } });
    const answered = await hedgeSetup(home, ["--preset", "everyday", "--plan", "claude", "--workflows", "pr-digest=on"], ["", "~/code/first"]);
    expect(answered.code).toBe(130);
    expect(answered.output).toContain("? Which T3 project does the PR digest run in?");

    const picked = await hedgeSetup(home, [], ["team-org/hedge-profile", ""]);
    expect(picked.code).toBe(130);
    expect(machineFile(home).profileDir).toBe(profilePath(home));

    const next = await hedgeSetup(home, [], ["", "", "~/code/app"]);

    expect(next.code).toBe(0);
    expect((await pushedAnswers(home, "team-org/hedge-profile")).settings).toEqual({ "orchestration.digestProject": "~/code/app" });
  });

  test("the next run takes the answers another machine pushed after the clone", async () => {
    const home = temp.make("home-");
    await seededRepo(home, "team-org/hedge-profile", { settings: { "pull-requests.reviewCeiling": 3 } });
    await adopt(home, "team-org/hedge-profile");
    await pushedBySomeoneElse(home, "team-org/hedge-profile", (clone) => {
      const answers = JSON.parse(readFileSync(join(clone, "hedge.json"), "utf8"));
      writeFileSync(join(clone, "hedge.json"), JSON.stringify({ ...answers, packs: ["pull-requests", "guards"], workflows: { "quality-loop": true }, settings: { "pull-requests.reviewCeiling": 5 } }, null, 2) + "\n");
    });

    const next = await hedgeSetup(home, ["--non-interactive"]);

    expect(next.code).toBe(0);
    const pushed = await pushedAnswers(home, "team-org/hedge-profile");
    expect({ packs: pushed.packs, settings: pushed.settings }).toEqual({ packs: ["pull-requests", "guards"], settings: { "pull-requests.reviewCeiling": 5 } });
    expect(pushed.workflows).toMatchObject({ "quality-loop": true });
  });

  test("refuses an owner/name that is not one, does not exist, is public, or is not a Hedge profile, and asks again", async () => {
    const home = temp.make("home-");
    await spawnGit(home, "init", "-q", "--bare", "-b", "main", githubRepo(home, "team-org/open"));
    await spawnGit(home, "init", "-q", "--bare", "-b", "main", githubRepo(home, "team-org/empty"));
    await seededRepo(home, "team-org/website", { answers: null });
    await seededRepo(home, "team-org/linked", { answers: null, also: (clone) => symlinkSync("../../outside-the-profile", join(clone, "hedge.json")) });
    await seededRepo(home, "team-org/folder", { answers: "fleet.json", also: (clone) => (mkdirSync(join(clone, "hedge.json")), writeFileSync(join(clone, "hedge.json/notes.md"), "notes\n")) });
    const malformed = ["../bad", "a/b/c", "-flag/repo", "owner/", "/repo", "team-org/..", "bad owner/x", "a--b/x", "a-/x", "https://github.com/team-org/open", `${"a".repeat(40)}/x`, `team-org/${"r".repeat(101)}`];

    const result = await hedgeSetup(home, starter, ["", ...malformed, "team-org/missing", "team-org/open", "team-org/empty", "team-org/website", "team-org/linked", "team-org/folder", ""], fakeMachine(home, {}, { publicRepos: ["team-org/open"] }));

    expect(result.code).toBe(0);
    const lines = result.output.split("\n");
    expect(lines.filter((line) => line === "  Type owner/name: a GitHub owner of letters, digits and single dashes, then a repo name of letters, digits, -, _ and dots.")).toHaveLength(malformed.length);
    expect(lines.filter((line) => line.includes("does not exist"))).toEqual(["  team-org/missing does not exist, or you cannot read it. Type the owner/name of a profile repo that exists, or a name for a new repo, or press ↵ for nora/nora-hedge."]);
    expect(result.output).toContain("  team-org/open is not private. Make it private, or type another name, or press ↵ for nora/nora-hedge.");
    expect(lines.filter((line) => line.includes("holds no hedge.json"))).toEqual(["team-org/empty", "team-org/website", "team-org/linked", "team-org/folder"].map((repo) => `  ${repo} holds no hedge.json, so it is not a Hedge profile. Type the owner/name of a profile repo, or a name for a new repo, or press ↵ for nora/nora-hedge.`));
    expect(await remoteLog(home, "team-org/website")).toBe("My profile");
    expect(result.output).toContain("  ✓ Created the private repo nora/nora-hedge");
    expect(ownedRepos(home, "nora")).toEqual(["nora/nora-hedge"]);
    expect(ownedRepos(home, "team-org")).toEqual(["team-org/empty", "team-org/folder", "team-org/linked", "team-org/open", "team-org/website"]);
    expect(git(profilePath(home), "config", "--get", "remote.origin.url")).toBe("https://github.com/nora/nora-hedge.git");
  });

  test("stops with GitHub's error when it cannot read a typed repo's files, and clones nothing", async () => {
    const home = temp.make("home-");
    await seededRepo(home, "team-org/hedge-profile");

    const result = await hedgeSetup(home, starter, ["", "team-org/hedge-profile"], fakeMachine(home, {}, { contentsFails: "team-org" }));

    expect(result.code).toBe(1);
    expect(result.output).toContain("hedge: could not look up team-org/hedge-profile: HTTP 502: Bad Gateway");
    expect(existsSync(profilePath(home))).toBe(false);
    expect(ownedRepos(home, "nora")).toEqual([]);
  });

  test("takes a profile that still keeps its answers in fleet.json", async () => {
    const home = temp.make("home-");
    await seededRepo(home, "team-org/old-profile", { settings: { "pull-requests.reviewCeiling": 3 }, answers: "fleet.json" });
    await adopt(home, "team-org/old-profile");

    const next = await hedgeSetup(home, ["--non-interactive"]);

    expect(next.code).toBe(0);
    expect(next.output).toContain("  ✓ Reusing your repo team-org/old-profile");
    expect(ownedRepos(home, "nora")).toEqual([]);
  });

  test("a bare name typed after an owner/name still makes a new repo in the account", async () => {
    const home = temp.make("home-");
    await seededRepo(home, "team-org/hedge-profile");

    const result = await hedgeSetup(home, starter, ["", "team-org/hedge-profile", "mine", ""]);

    expect(result.code).toBe(0);
    expect(result.output).toContain("  Hedge creates the private repo nora/mine in your GitHub account and pushes your answers there.");
    expect(result.output).toContain("  ✓ Created the private repo nora/mine");
    expect(repoTopics(home, "nora/mine")).toEqual(["hedge-for-nora"]);
    expect(ownedRepos(home, "nora")).toEqual(["nora/mine"]);
  });

  test.each([
    { name: "an org profile asks before it shares memory where teammates can read it", repo: "team-org/hedge-profile", args: [] as string[], kept: {}, replies: [""], says: "  Hedge stores your memory and context in team-org/hedge-profile, where teammates in team-org can read them.", settings: { "context.repo": "team-org/hedge-profile" }, repos: [] as string[] },
    { name: "a profile in the account shares memory without asking again", repo: "nora/old-profile", args: [], kept: {}, replies: [], says: "  ✓ Using nora/old-profile for memory and context", settings: { "context.repo": "nora/old-profile" }, repos: ["nora/old-profile"] as string[] },
    { name: "a named memory repo that is missing is created next to the org profile", repo: "team-org/hedge-profile", args: ["--set", "memory.repo=nora/custom-notes"], kept: {}, replies: [""], says: "  ✓ Created the private repo nora/custom-notes", settings: { "memory.repo": "nora/custom-notes" }, repos: ["nora/custom-notes"] as string[] },
    { name: "the context repo the profile names stays its memory", repo: "team-org/hedge-profile", args: [], kept: { "context.repo": "team-org/notes" }, replies: [], says: "  ✓ Reusing your repo team-org/notes", settings: { "context.repo": "team-org/notes" }, repos: [] as string[] },
    { name: "a profile without a main branch gets its own memory repo", repo: "team-org/hedge-profile", args: [], kept: {}, replies: [""], says: "  ✓ Created the private repo nora/hedge-memory", settings: { "memory.repo": "nora/hedge-memory" }, repos: ["nora/hedge-memory"] as string[], branch: "master" },
  ])("$name", async ({ repo, args, kept, replies, says, settings, repos, branch = "main" }) => {
    const home = temp.make("home-");
    await seededRepo(home, repo, { settings: kept, packs: ["pull-requests", "memory"], branch });
    await spawnGit(home, "init", "-q", "--bare", "-b", "main", githubRepo(home, "team-org/notes"));
    await adopt(home, repo);

    const next = await hedgeSetup(home, [...args], ["", "", ...replies]);

    expect(next.code).toBe(0);
    expect(next.output.split("\n")).toContain(says);
    expect((await answersOn(home, repo, branch)).settings).toEqual(settings);
    expect(ownedRepos(home, "nora")).toEqual(repos);
  });

  test("refuses a public memory repo that the typed profile names, and saves nothing there", async () => {
    const home = temp.make("home-");
    await seededRepo(home, "team-org/hedge-profile", { settings: { "memory.repo": "team-org/open-notes" }, packs: ["pull-requests", "memory"] });
    await spawnGit(home, "init", "-q", "--bare", "-b", "main", githubRepo(home, "team-org/open-notes"));
    const machine = fakeMachine(home, {}, { publicRepos: ["team-org/open-notes"] });
    await adopt(home, "team-org/hedge-profile", (replies) => hedgeSetup(home, starter, replies, machine));

    const next = await hedgeSetup(home, [], ["", "", ""], machine);

    expect(next.code).toBe(1);
    expect(next.output).toContain("hedge: team-org/open-notes is not private, and agents write notes about you there.");
    expect(await remoteLog(home, "team-org/hedge-profile")).toBe("My profile");
  });

  test("keeps the sources of a typed profile", async () => {
    const home = temp.make("home-");
    const extra = { name: "extra", repo: "extra-org/hedge-packs", ref: "main" };
    await seededRepo(home, "nora/old-profile", { sources: [...defaultSources, extra] });
    await adopt(home, "nora/old-profile");

    const next = await hedgeSetup(home, ["--non-interactive"]);

    expect(next.code).toBe(0);
    expect((await pushedAnswers(home, "nora/old-profile")).sources.map((source: SourceRef) => source.name)).toEqual([...defaultSources.map((source) => source.name), "extra"]);
  });

  test("the next run stops on a link that reaches the profile after the clone, before it writes through it", async () => {
    const home = temp.make("home-");
    await seededRepo(home, "team-org/hedge-profile");
    await adopt(home, "team-org/hedge-profile");
    await pushedBySomeoneElse(home, "team-org/hedge-profile", (clone) => symlinkSync("../../outside-the-profile", join(clone, "README.md")));

    const next = await hedgeSetup(home, ["--non-interactive"]);

    expect(next.code).toBe(1);
    expect(next.output).toContain(`hedge: Your profile in ${profilePath(home)} holds README.md as a link.`);
    expect(existsSync(outside(home))).toBe(false);
    expect(await remoteLog(home, "team-org/hedge-profile")).toBe("Change it elsewhere\nMy profile");
  });

  test("the next run stops on a hedge.json that turns into a link after the clone, before it reads through it", async () => {
    const home = temp.make("home-");
    await seededRepo(home, "team-org/hedge-profile");
    await adopt(home, "team-org/hedge-profile");
    await pushedBySomeoneElse(home, "team-org/hedge-profile", (clone) => (rmSync(join(clone, "hedge.json")), symlinkSync("../../outside-the-profile", join(clone, "hedge.json"))));
    mkdirSync(join(outside(home), ".."), { recursive: true });
    writeFileSync(outside(home), "not a profile\n");

    const next = await hedgeSetup(home, ["--non-interactive"]);

    expect(next.code).toBe(1);
    expect(next.output).toContain(`hedge: Your profile in ${profilePath(home)} holds hedge.json as a link.`);
    expect(readFileSync(outside(home), "utf8")).toBe("not a profile\n");
  });

  test("a next run that stops before it saves to the typed profile asks its questions again the run after", async () => {
    const home = temp.make("home-");
    mkdirSync(join(home, ".config/hedge"), { recursive: true });
    writeFileSync(join(home, ".config/hedge/machine.json"), JSON.stringify({ schema: 1, role: "devbox" }) + "\n");
    await seededRepo(home, "team-org/hedge-profile", { workflows: { "pr-digest": true } });
    await adopt(home, "team-org/hedge-profile");
    const stopped = await hedgeSetup(home, [], ["", ""]);
    expect(stopped.code).toBe(130);
    expect(stopped.output).toContain("Stopped. Run hedge setup again to pick up at Pick your packs.");
    const refusing = join(githubRepo(home, "team-org/hedge-profile"), "hooks/pre-receive");
    writeFileSync(refusing, "#!/bin/sh\nexit 1\n", { mode: 0o755 });

    const refused = await hedgeSetup(home, [], ["", "", "~/code/lost"]);
    expect(refused.code).toBe(1);
    rmSync(refusing);

    const next = await hedgeSetup(home, [], ["", "", "~/code/app"]);

    expect(next.code).toBe(0);
    expect(next.output).toContain("? Which T3 project does the PR digest run in?");
    expect((await pushedAnswers(home, "team-org/hedge-profile")).settings).toEqual({ "orchestration.digestProject": "~/code/app" });
  });

  test("refuses a profile repo it can read but not push to, or that is archived, and asks again", async () => {
    const home = temp.make("home-");
    await seededRepo(home, "team-org/read-only");
    await seededRepo(home, "team-org/archived");
    await seededRepo(home, "team-org/hedge-profile");

    const result = await hedgeSetup(home, starter, ["", "team-org/read-only", "team-org/archived", "team-org/hedge-profile", ""], fakeMachine(home, {}, { readOnlyRepos: ["team-org/read-only"], archivedRepos: ["team-org/archived"] }));

    expect(result.code).toBe(130);
    for (const refused of ["team-org/read-only", "team-org/archived"]) expect(result.output).toContain(`  You cannot push to ${refused}, because it is archived or you may only read it, and Hedge saves your answers there. Type another name, or press ↵ for nora/nora-hedge.`);
    expect(git(profilePath(home), "config", "--get", "remote.origin.url")).toBe("https://github.com/team-org/hedge-profile.git");
  });

  test.each([
    { name: "a start file", file: "README.md" },
    { name: "hedge.json", file: "hedge.json" },
  ])("stops on a linked $name in a profile it finds by its usual name, before it reads or writes through the link", async ({ file }) => {
    const home = temp.make("home-");
    await seededRepo(home, "acme/nora-hedge", { answers: file === "hedge.json" ? "answers.json" : "hedge.json", also: (clone) => (file === "hedge.json" && rmSync(join(clone, "hedge.json"), { force: true }), symlinkSync("../../outside-the-profile", join(clone, file))) });
    const rule = join(githubRepo(home, "acme/nora-hedge"), "protection.json");
    rmSync(rule, { force: true });
    mkdirSync(join(outside(home), ".."), { recursive: true });
    writeFileSync(outside(home), "not a profile\n");

    const result = await teamSetup(home, starter, ["", ""]);

    expect(result.code).toBe(1);
    expect(existsSync(rule)).toBe(false);
    expect(result.output).toContain(`hedge: acme/nora-hedge holds ${file} as a link.`);
    expect(readFileSync(outside(home), "utf8")).toBe("not a profile\n");
    expect(await remoteLog(home, "acme/nora-hedge")).toBe("My profile");
  });

  test.each([
    { name: "a hedge.json that GitHub reads as a file because it links to a file in the repo", seed: { answers: "answers.json", also: (clone: string) => symlinkSync("answers.json", join(clone, "hedge.json")) }, says: "hedge: team-org/hedge-profile holds hedge.json as a link." },
    { name: "a linked start file", seed: { also: (clone: string) => symlinkSync("../../outside-the-profile", join(clone, "README.md")) }, says: "hedge: team-org/hedge-profile holds README.md as a link. Hedge writes that file, so it takes no link there. Replace the link with a file, then run hedge setup again." },
    { name: "a linked fleet.json", seed: { also: (clone: string) => symlinkSync("../../outside-the-profile", join(clone, "fleet.json")) }, says: "hedge: team-org/hedge-profile holds fleet.json as a link." },
    { name: "a hedge.json that is not JSON", seed: { answers: null, also: (clone: string) => writeFileSync(join(clone, "hedge.json"), "not json\n") }, says: "hedge: JSON Parse error" },
  ])("stops on $name before it saves the profile, and says where the clone is", async ({ seed, says }) => {
    const home = temp.make("home-");
    await seededRepo(home, "team-org/hedge-profile", seed);

    const result = await hedgeSetup(home, starter, ["", "team-org/hedge-profile", ""]);

    expect(result.code).toBe(1);
    expect(result.output).toContain(says);
    expect(result.output).toContain(`Setup left the clone in ${profilePath(home)}. Move it away before you run hedge setup again.`);
    expect(machineFile(home).profileDir).toBeUndefined();
    expect(existsSync(outside(home))).toBe(false);
    expect(await remoteLog(home, "team-org/hedge-profile")).toBe("My profile");
    expect(ownedRepos(home, "nora")).toEqual([]);
  });

  test("stops on a hedge.json that turns into a link before the clone, and reads nothing through it", async () => {
    const home = temp.make("home-");
    await seededRepo(home, "team-org/hedge-profile");
    mkdirSync(join(outside(home), ".."), { recursive: true });
    writeFileSync(outside(home), "not a profile\n");
    const box = fakeMachine(home);
    const exec = box.machine.exec;
    let linked = false;
    box.machine.exec = async (command, run) => {
      if (!linked && command[0] === "git" && command[1] === "clone") {
        linked = true;
        await pushedBySomeoneElse(home, "team-org/hedge-profile", (clone) => (rmSync(join(clone, "hedge.json")), symlinkSync("../../outside-the-profile", join(clone, "hedge.json"))));
      }
      return exec(command, run);
    };

    const result = await hedgeSetup(home, starter, ["", "team-org/hedge-profile", ""], box);

    expect(result.code).toBe(1);
    expect(result.output).toContain("hedge: team-org/hedge-profile holds hedge.json as a link.");
    expect(machineFile(home).profileDir).toBeUndefined();
    expect(readFileSync(outside(home), "utf8")).toBe("not a profile\n");
  });

  test("stops with git's error when the clone fails, and leaves no folder behind", async () => {
    const home = temp.make("home-");
    await seededRepo(home, "team-org/hedge-profile");
    const box = fakeMachine(home);
    const exec = box.machine.exec;
    box.machine.exec = async (command, run) => {
      if (command[0] === "git" && command[1] === "clone") rmSync(githubRepo(home, "team-org/hedge-profile"), { recursive: true });
      return exec(command, run);
    };

    const result = await hedgeSetup(home, starter, ["", "team-org/hedge-profile", ""], box);

    expect(result.code).toBe(1);
    expect(result.output).toContain("hedge: could not clone team-org/hedge-profile:");
    expect(result.output).not.toContain("Setup left the clone");
    expect(existsSync(profilePath(home))).toBe(false);
    expect(machineFile(home).profileDir).toBeUndefined();
  });

  test("stops on a folder at the profile path that is not a profile, and leaves the folder as it was", async () => {
    const home = temp.make("home-");
    await seededRepo(home, "team-org/hedge-profile");
    mkdirSync(profilePath(home), { recursive: true });
    writeFileSync(join(profilePath(home), "notes.md"), "mine\n");

    const result = await hedgeSetup(home, starter, ["", "team-org/hedge-profile", ""]);

    expect(result.code).toBe(1);
    expect(result.output).toContain(`hedge: ${profilePath(home)} exists and is not your profile. Move it away, then run hedge setup again.`);
    expect(result.output).not.toContain("Setup left the clone");
    expect(readFileSync(join(profilePath(home), "notes.md"), "utf8")).toBe("mine\n");
  });

  test.each([
    { name: "an org repo", typed: "acme/shared", fails: undefined },
    { name: "an org repo GitHub cannot look up", typed: "acme/shared", fails: "acme" },
    { name: "a repo in the person's own account", typed: "nora/old-hedge", fails: undefined },
  ])("with base.profileOwner=own, refuses $name typed as owner/name and asks again", async ({ typed, fails }) => {
    const home = temp.make("home-");
    await seededRepo(home, typed);

    const result = await hedgeSetup(home, [...starter, "--set", "base.profileOwner=own"], ["", typed, ""], fakeMachine(home, {}, { org: true, ...(fails ? { lookupFails: fails } : {}) }), teamSource());

    expect(result.code).toBe(0);
    expect(result.output).toContain("  With base.profileOwner=own, Hedge makes your profile in your own account and takes no owner/name. Type a name for a new repo, or press ↵ for nora/nora-hedge.");
    expect(ownedRepos(home, "nora")).toEqual(typed.startsWith("nora/") ? ["nora/nora-hedge", typed] : ["nora/nora-hedge"]);
    expect(await remoteLog(home, typed)).toBe("My profile");
  });

  test("refuses a typed profile whose own settings keep it in its owner's own account, and saves no profile", async () => {
    const home = temp.make("home-");
    await seededRepo(home, "team-org/hedge-profile", { settings: { "base.profileOwner": "own" } });

    const result = await hedgeSetup(home, starter, ["", "team-org/hedge-profile", ""]);

    expect(result.code).toBe(1);
    expect(result.output).toContain("team-org/hedge-profile is not in your own account, where base.profileOwner=own puts your profile.");
    expect(result.output).toContain(`Setup left the clone in ${profilePath(home)}. Move it away before you run hedge setup again.`);
    expect(machineFile(home).profileDir).toBeUndefined();
    expect(await remoteLog(home, "team-org/hedge-profile")).toBe("My profile");
    expect(ownedRepos(home, "nora")).toEqual([]);
  });

  test("the next run asks weekly or on demand again against the typed profile", async () => {
    const home = temp.make("home-");
    mkdirSync(join(home, ".config/hedge"), { recursive: true });
    writeFileSync(join(home, ".config/hedge/machine.json"), JSON.stringify({ schema: 1, role: "devbox" }) + "\n");
    await seededRepo(home, "team-org/hedge-profile", { packs: ["pull-requests", "posthog-self-driving"], workflows: { "self-driving-weekly": true } });
    const first = await hedgeSetup(home, ["--add", "posthog-self-driving", "--plan", "claude"], ["", "", "team-org/hedge-profile", ""]);
    expect(first.prompts).toContain("Press ↵ for On demand, or type a number: ");
    expect(first.code).toBe(130);

    const next = await hedgeSetup(home, [], ["", "", "", "", "", ""]);

    expect(next.prompts).toContain("Press ↵ for Weekly, or type a number: ");
  });
});
