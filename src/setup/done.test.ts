import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isolateGit, tempDirs } from "../testing/git.ts";
import type { PackJob, PackManifest, Plan } from "../pack/types.ts";
import { doneScreen, githubRepo, here, repoName, runsByItself, standaloneProblems } from "./done.ts";
import { engineRoot, fakeMachine, hedgeSetup, onBox } from "./testing.ts";
import { loadPacks } from "../pack/manifest.ts";
import { loadMachine, loadProfile, thisMachine } from "../profile/profile.ts";
import { resolve } from "../reconciler/resolve.ts";
import { filesAdapter } from "../reconciler/apply.ts";
import { remoteLauncher } from "../hub/ssh.ts";

isolateGit();
const temp = tempDirs();
afterEach(() => temp.cleanup());

type SkillsSource = string | undefined;

const skillsSource = async (dir: string) => {
  const paths = (await loadPacks(engineRoot)).flatMap((pack) => pack.manifest.skills ?? []).filter((skill) => skill.startsWith("agent-skills:"));
  for (const path of paths) mkdirSync(join(dir, "skills", path.slice("agent-skills:".length)), { recursive: true }), writeFileSync(join(dir, "skills", path.slice("agent-skills:".length), "SKILL.md"), "# skill\n");
  return dir;
};

const applyFiles = (home: string, skills: SkillsSource) => async (profileDir: string) => {
  const profile = await loadProfile(profileDir);
  const engine = { ref: { name: "engine", repo: profile.engine.repo, ref: profile.engine.ref }, dir: engineRoot, packs: await loadPacks(engineRoot) };
  const sources = profile.sources.map((ref) => (ref.name === "agent-skills" && skills ? { ref, dir: skills, packs: [] } : { ref, error: "unreachable" }));
  const plan = resolve(profile, { ...thisMachine(await loadMachine(home), "linux", {}, "test"), profileDir }, [engine, ...sources]);
  const result = await filesAdapter.apply(plan, { home, dryRun: false, adopt: [], adoptFrom: [] });
  if (result.blocked) throw new Error(JSON.stringify(result.findings));
};

const summary = { role: "mac" as const, packs: ["Pull requests", "Memory"], devboxes: [], profileRepo: "nora/hedge-profile", runsByItself: ["Nightly updates, every day at 03:17", "Shared memory, every 5 minutes"], firstPrompt: "/build a first change" };

describe("the done screen", () => {
  test("sums up this Mac, the profile, and what runs by itself, then gives a first prompt", () => {
    expect(doneScreen(summary)).toEqual([
      "",
      "✓ Hedge is set up.",
      "",
      "  This Mac        Pull requests, Memory. hedge doctor passes.",
      "  Devbox          none. Add one with hedge machine add <ssh host>.",
      "  Profile         nora/hedge-profile, private. Change it with hedge packs and hedge set.",
      "  Runs by itself  Nightly updates, every day at 03:17",
      "                  Shared memory, every 5 minutes",
      "  Report          hedge triage sends a report of this setup to the Hedge maintainer.",
      "",
      "Start a new thread in T3 Code in a project of yours, and paste this:",
      "",
      "  /build a first change",
    ]);
  });

  test("shows each devbox", () => {
    expect(doneScreen({ ...summary, devboxes: ["box-1"], runsByItself: [] })).toContain("  Devbox          box-1: the same profile, signed in, linked with T3 Code here, and it makes signed commits.");
    expect(doneScreen({ ...summary, runsByItself: [] })).toContain("  Runs by itself  nothing yet");
  });

  test("lists jobs that run only on a devbox with its name, and hourly jobs at their minute", () => {
    const jobs = (...list: Array<Pick<PackJob, "id" | "schedule">>) => ({ jobs: list }) as unknown as Plan;
    const nightly = { id: "nightly-update", schedule: { every: "1d" as const, at: "03:17" } };
    const lines = runsByItself(jobs(nightly, { id: "sweep", schedule: { every: "1h", at: "03:17" } }), [], [{ host: "box-1", plan: jobs(nightly, { id: "quality-loop", schedule: { every: "1d" } }) }]);
    expect(lines).toEqual(["nightly-update, every day at 03:17", "sweep, every hour at :17", "quality-loop, every day at 03:17, on box-1"]);
  });

  test("lists a weekly job on its weekday", () => {
    const plan = { jobs: [{ id: "self-driving", schedule: { every: "1w", at: "06:30", weekday: "monday" } }] } as unknown as Plan;
    expect(runsByItself(plan, [])).toEqual(["self-driving, every Monday at 06:30"]);
  });

  test("lists a service as running all the time", () => {
    const plan = { jobs: [{ id: "slack-trigger", schedule: { every: "always" }, workflow: "slack-thread" }] } as unknown as Plan;
    expect(runsByItself(plan, [{ workflows: [{ id: "slack-thread", name: "Start a thread from Slack" }] } as unknown as PackManifest])).toEqual(["Start a thread from Slack, all the time"]);
  });

  const plainWork = "Start a new thread in T3 Code in a project of yours, and paste this:\n\n  Look around this repo and suggest three small improvements. When I pick one, make it on a branch and open a draft pull request for me to review.";
  const setUp = (home: string, preset: string, plan: string, skills: SkillsSource) => hedgeSetup(home, ["--non-interactive", "--preset", preset, "--plan", plan, "--devbox", "skip"], [], undefined, undefined, 0, "linux", applyFiles(home, skills));

  test("with Orchestration and the build skill installed by apply, gives a /build prompt to start", async () => {
    const home = temp.make("home-");
    const result = await setUp(home, "everyday", "claude", await skillsSource(temp.make("skills-")));
    expect(result.code).toBe(0);
    expect(readFileSync(join(home, ".claude/skills/build/SKILL.md"), "utf8")).toBe("# skill\n");
    expect(result.output).toEndWith("Start a new thread in T3 Code in a project of yours, and paste this:\n\n  /build Look around this repo and suggest three small improvements. When I pick one, make it on a branch and open a draft pull request for me to review.");
  });

  test("with Orchestration but its skills source unreachable at apply, gives the same work as a plain prompt", async () => {
    const home = temp.make("home-");
    const result = await setUp(home, "everyday", "claude", undefined);
    expect(result.code).toBe(0);
    expect(existsSync(join(home, ".claude/skills/build"))).toBe(false);
    expect(result.output).toEndWith(plainWork);
  });

  test("with a build skill whose SKILL.md is a folder, gives the same work as a plain prompt", async () => {
    const skills = await skillsSource(temp.make("skills-"));
    rmSync(join(skills, "skills/orchestration/build/SKILL.md"));
    mkdirSync(join(skills, "skills/orchestration/build/SKILL.md"));
    const home = temp.make("home-");
    const result = await setUp(home, "everyday", "claude", skills);
    expect(result.code).toBe(0);
    expect(result.output).toEndWith(plainWork);
  });

  test("on a Codex-only plan, which takes no /build, gives the same work as a plain prompt", async () => {
    const home = temp.make("home-");
    const result = await setUp(home, "everyday", "codex", await skillsSource(temp.make("skills-")));
    expect(result.code).toBe(0);
    expect(existsSync(join(home, ".agents/skills/build/SKILL.md"))).toBe(true);
    expect(result.output).toEndWith(plainWork);
  });

  test("without Orchestration, which brings /build, gives the same work as a plain prompt, also with a build skill installed", async () => {
    const home = temp.make("home-");
    mkdirSync(join(home, ".claude/skills/build"), { recursive: true });
    writeFileSync(join(home, ".claude/skills/build/SKILL.md"), "# build\n");
    const result = await setUp(home, "starter", "claude", await skillsSource(temp.make("skills-")));
    expect(result.code).toBe(0);
    expect(result.output).toEndWith(plainWork);
  });

  test("names the profile repo from its clone URL", () => {
    expect(repoName("https://github.com/nora/hedge-profile.git")).toBe("nora/hedge-profile");
    expect(repoName("git@github.com:nora/hedge-profile.git")).toBe("nora/hedge-profile");
  });
});

describe("the final check", () => {
  test("the standalone check finds a proxy for Claude or Codex, and files left from a hub", () => {
    const home = temp.make("home-");
    expect(standaloneProblems(here(home, {}))).toEqual([]);
    expect(standaloneProblems(here(home, { ANTHROPIC_BASE_URL: "http://127.0.0.1:8317", OPENAI_BASE_URL: "http://127.0.0.1:8317/v1" }))).toEqual([
      "Claude Code sends its requests to http://127.0.0.1:8317 (ANTHROPIC_BASE_URL in the environment).",
      "Codex sends its requests to http://127.0.0.1:8317/v1 (OPENAI_BASE_URL in the environment).",
    ]);
    mkdirSync(join(home, ".claude"), { recursive: true });
    mkdirSync(join(home, ".codex"), { recursive: true });
    mkdirSync(join(home, ".config/hedge"), { recursive: true });
    writeFileSync(join(home, ".claude/settings.json"), JSON.stringify({ env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:8317" } }));
    writeFileSync(join(home, ".codex/config.toml"), 'model_provider = "hub"\n[model_providers.hub]\nbase_url = "http://127.0.0.1:8317/v1"\n');
    writeFileSync(join(home, ".config/hedge/peers.json"), "[]");
    expect(standaloneProblems(here(home, {}))).toEqual([
      "Claude Code sends its requests to http://127.0.0.1:8317 (env.ANTHROPIC_BASE_URL in ~/.claude/settings.json).",
      "Codex sends its requests to http://127.0.0.1:8317/v1 (model_provider hub in ~/.codex/config.toml).",
      "~/.config/hedge/peers.json is left from a Hedge hub. Remove it if this machine no longer uses one.",
    ]);
  });

  test("runs hedge doctor here and on the devbox, and a signed commit there, before the done screen", async () => {
    const home = temp.make("home-");
    const box = fakeMachine(home);
    const result = await hedgeSetup(home, ["--non-interactive", "--preset", "starter", "--plan", "claude", "--devbox", "node-1"], [], box);
    expect(result.code).toBe(0);
    expect(result.doctored).toHaveLength(1);
    const ran = box.runs.map((run) => onBox(run.command));
    expect(ran).toContainEqual(expect.stringContaining(`${remoteLauncher} doctor`));
    expect(ran).toContainEqual(expect.stringContaining("git commit -q -S --allow-empty"));
    expect(result.output).toContain("✓ Hedge is set up.");
  });

  test("the standalone check reads each devbox too, and names it", async () => {
    const home = temp.make("home-");
    const box = fakeMachine(home, {}, { boxFiles: { ".config/hedge/peers.json": "[]", ".claude/settings.json": JSON.stringify({ env: { ANTHROPIC_BASE_URL: "http://10.0.0.9:8317" } }) } });
    const result = await hedgeSetup(home, ["--non-interactive", "--preset", "starter", "--plan", "claude", "--devbox", "node-1"], [], box);
    expect(result.code).toBe(0);
    expect(result.output).toContain("  ! Claude Code on node-1 sends its requests to http://10.0.0.9:8317 (env.ANTHROPIC_BASE_URL in ~/.claude/settings.json).");
    expect(result.output).toContain("  ! ~/.config/hedge/peers.json on node-1 is left from a Hedge hub. Remove it if this machine no longer uses one.");
  });

  test("a devbox added after setup is done makes the next setup check again", async () => {
    const home = temp.make("home-");
    const args = ["--non-interactive", "--preset", "starter", "--plan", "claude"];
    expect((await hedgeSetup(home, args, [], fakeMachine(home))).code).toBe(0);
    const path = join(home, ".config/hedge/machine.json");
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), devboxes: ["node-2"] }));
    const box = fakeMachine(home);
    const again = await hedgeSetup(home, args, [], box);
    expect(again.code).toBe(0);
    expect(again.output).toContain("  $ ssh node-2 hedge doctor");
    expect(again.output).toContain("  ✓ node-2 makes signed commits");
  });

  test("a failing doctor stops setup before the done screen, and a rerun checks again", async () => {
    const home = temp.make("home-");
    const args = ["--non-interactive", "--preset", "starter", "--plan", "claude"];
    const failed = await hedgeSetup(home, args, [], fakeMachine(home), undefined, 1);
    expect(failed.code).toBe(1);
    expect(failed.output).toContain("hedge: hedge doctor found something to fix on this machine. Fix what it says above, then run hedge setup again.");
    expect(failed.output).not.toContain("Hedge is set up");

    const passed = await hedgeSetup(home, args, [], fakeMachine(home));
    expect(passed.code).toBe(0);
    expect(passed.output).toContain("Welcome back. 8 of 9 done, picking up at Check everything.");
  });
});

describe("githubRepo", () => {
  test.each([
    ["https://github.com/nora/nora-hedge.git", "nora/nora-hedge"],
    ["https://x-access:token@github.com/nora/nora-hedge", "nora/nora-hedge"],
    ["ssh://git@github.com:22/nora/nora-hedge.git", "nora/nora-hedge"],
    ["git@github.com:nora/nora-hedge.git", "nora/nora-hedge"],
    ["https://evil.example?@github.com/nora/nora-hedge", undefined],
    ["https://evil.example#@github.com/nora/nora-hedge", undefined],
    ["ssh://evil.example?@github.com/nora/nora-hedge", undefined],
    ["https://github.com.evil.example/nora/nora-hedge", undefined],
    ["https://github.com/nora/nora-hedge?token=1", undefined],
    ["github.com/nora/nora-hedge", undefined],
    ["/srv/github.com/nora/nora-hedge.git", undefined],
  ])("reads %p as %p", (url, repo) => {
    expect(githubRepo(url)).toBe(repo);
  });
});
