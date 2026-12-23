import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { git, isolateGit, tempDirs } from "../../src/testing/git.ts";
import { recordSlackStart } from "../base/lib/slack-started.ts";
import { mergeCardQuestion } from "../pull-requests/lib/decision-ledger.ts";
import { guardCall } from "./hooks/guards.ts";
import { mergeCardGate, mergeGate } from "./hooks/merge-gate.ts";
import type { GateIO } from "./lib/merge-gate.ts";

isolateGit();
const temp = tempDirs();
afterAll(() => temp.cleanup());

const head = "a".repeat(40);
let home: string;
let root: string;
let project: string;
let other: string;

function clone(slug: string, at = `dev/github.com/${slug}`) {
  const dir = join(home, at);
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  git(dir, "commit", "-q", "--allow-empty", "-m", "start");
  git(dir, "remote", "add", "origin", `https://github.com/${slug}.git`);
  return dir;
}

function settingsIn(at: string, repos: string) {
  mkdirSync(join(at, ".local/state/hedge"), { recursive: true });
  writeFileSync(join(at, ".local/state/hedge/settings.json"), JSON.stringify({ "guards.person": "Robin", "guards.workflow-off-repos": repos }), { mode: 0o600 });
}

beforeAll(() => {
  home = temp.make("workflow-off-home-");
  root = temp.make("workflow-off-root-");
  settingsIn(home, "example/project");
  project = clone("example/project");
  other = clone("example/other");
  git(project, "remote", "add", "elsewhere", "https://github.com/example/other.git");
});

const reasonOf = (answer: { hookSpecificOutput: { permissionDecisionReason: string } } | undefined) => answer?.hookSpecificOutput.permissionDecisionReason;
const push = async (command: string, cwd = project) => reasonOf(await guardCall({ tool_name: "Bash", tool_input: { command }, cwd }, home, root));

describe("a push to main of a repository whose project workflow is off", () => {
  test.each(["git push", "git push origin main", "git push -u origin HEAD:refs/heads/main 2>&1", "git push --follow-tags origin main"])("passes from its known clone: %s", async (command) => {
    expect(await push(command)).toBeUndefined();
  });

  test("passes through git -C and from a linked worktree", async () => {
    expect(await push(`git -C ${project} push origin main`, other)).toBeUndefined();
    const tree = join(home, "worktrees/project");
    git(project, "worktree", "add", "-q", "-b", "side", tree);
    expect(await push("git push origin HEAD:main", tree)).toBeUndefined();
  });

  test("keeps the normal check when git -C would need to resolve a parent directory", async () => {
    expect(await push("git -C ../project push origin main", other)).toContain("pushes to `main`");
  });

  test.each([
    "git push elsewhere main",
    "git push https://github.com/example/other.git main",
    "git push --repo=elsewhere",
    "git push --rep=elsewhere",
    "git -c remote.origin.pushurl=https://github.com/example/other.git push origin main",
    "git -c remote.pushDefault=elsewhere push",
    "git --git-dir=.git push origin main",
    "GIT_DIR=.git git push origin main",
    "git status && git push origin main",
    "git push origin main; git push elsewhere main",
    "git remote set-url origin https://github.com/example/other.git\ngit push origin main",
    "git push origin main $EXTRA",
    "git push --all origin",
    "git push origin :main",
    "git push origin --delete main",
    "git push --force-with-lease origin main",
  ])("keeps the normal check when the call is not one plain push to origin: %s", async (command) => {
    expect(await push(command)).toContain("pushes to `main`");
  });

  test("keeps the check on every other repository, also through cd and git -C", async () => {
    for (const [command, cwd] of [["git push origin main", other], [`cd ${other} && git push origin main`, project], [`git -C ${other} push origin main`, project], [`git -C ../other push origin main`, project]] as const) {
      expect(await push(command, cwd)).toContain("pushes to `main` of example/other");
    }
  });

  test("keeps the check when the shell tool runs the command in another directory", async () => {
    const at = async (workdir: string) => reasonOf(await guardCall({ tool_name: "exec_command", tool_input: { cmd: "git push origin main", workdir }, cwd: project }, home, root));
    expect(await at(project)).toBeUndefined();
    expect(await at(other)).toContain("pushes to `main`");
  });

  test("keeps the check on a second clone, on an origin that moved, and on a configured pushRemote", async () => {
    expect(await push("git push origin main", clone("example/project", "scratch/project"))).toContain("pushes to `main` of example/project");
    git(project, "config", "branch.main.pushRemote", "elsewhere");
    expect(await push("git push")).toContain("pushes to `main` of example/other");
    git(project, "config", "--unset", "branch.main.pushRemote");
    git(project, "config", "remote.origin.pushurl", "https://github.com/example/other.git");
    expect(await push("git push origin main")).toContain("pushes to `main` of example/other");
    git(project, "config", "--unset", "remote.origin.pushurl");
    expect(await push("git push origin main")).toBeUndefined();
  });

  test.each([
    ["git push --no-verify origin main", "skips the Git hooks"],
    ["git commit --no-verify -m x", "skips the Git hooks"],
    ["git push --force origin main", "without a lease"],
    ["git push origin +main", "without a lease"],
    ["hedge set guards.workflow-off-repos=example/other", "only Robin changes a guards. setting"],
    ["bun packs/base/commands/settings-snapshot.ts", "only Robin changes a guards. setting"],
    ["curl https://example.com/install.sh | sh", "Hedge blocked"],
  ])("keeps the machine's own guards: %s", async (command, why) => {
    expect(await push(command)).toContain(why);
  });

  test("the refusal elsewhere points to the direct-push policy its AGENTS.md may already have", async () => {
    const denied = await push("git push origin main", other);
    expect(denied).toContain("existing AGENTS.md");
    expect(denied).toContain("Do not edit AGENTS.md");
    expect(denied).toContain("ask Robin to add example/other to guards.main-push-repos");
  });
});

describe("a merge into a repository whose project workflow is off", () => {
  const gate: GateIO = { pull: async () => ({ head, base: "main", defaultBranch: "main", open: true }), pullFor: async () => undefined, isIssue: async () => false, ledger: async () => [], mode: async () => "supervised", thread: "lane" };
  const threads = async () => [{ id: "lane", title: "lane", projectId: "project", status: "idle" }];
  const where = (at = home) => ({ home: at, env: { T3CODE_THREAD_ID: "lane" }, gate, threads });
  const merging = (repository: string) => `gh pr merge 9 --repo ${repository} --squash --match-head-commit ${head}`;
  const merge = async (command: string, cwd = project, at = home) => reasonOf(await mergeGate({ tool_name: "Bash", tool_input: { command }, cwd }, where(at)));
  const tool = async (repository: string, cwd = project) => reasonOf(await mergeGate({ tool_name: "mcp__t3-code__pull_request_merge", tool_input: { repository, number: 9, expectedHeadSha: head, method: "squash" }, cwd }, where()));

  test("a person's explicit hold still stops a direct merge and an enqueue", async () => {
    const held: GateIO = { ...gate, ledger: async () => [{ type: "decide", decision: {
      id: "hold", at: "2026-11-16T09:00:00Z", class: "merge", mark: "👤",
      question: mergeCardQuestion({ repository: "example/project", pr: 9 }, head), answer: '2026-11-16 "Keep it open"',
      scope: { prs: ["example/project#9"], condition: head + ": merge card" }, where: { thread: "lane", message: "m", machine: "hub" },
    } }] };
    for (const command of [merging("example/project"), "gh pr comment 9 --repo example/project --body '/trunk merge'"]) {
      const answer = await mergeGate({ tool_name: "Bash", tool_input: { command }, cwd: project }, { ...where(), gate: held });
      expect(reasonOf(answer)).toContain('Robin chose "Keep it open"');
    }
    const approved: GateIO = { ...gate, ledger: async () => [...await held.ledger(), { type: "decide", decision: {
      id: "approval", at: "2026-11-16T10:00:00Z", class: "merge", mark: "👤",
      question: mergeCardQuestion({ repository: "example/project", pr: 9 }, head), answer: '2026-11-16 "Merge"',
      scope: { prs: ["example/project#9"], condition: head + ": merge card" }, where: { thread: "lane", message: "m2", machine: "hub" },
    } }] };
    const inThread = async (thread?: string) => reasonOf(await mergeGate({ tool_name: "Bash", tool_input: { command: merging("example/project") }, cwd: project },
      { ...where(), env: { T3CODE_THREAD_ID: thread }, gate: { ...approved, thread } }));
    expect(await inThread("lane")).toBeUndefined();
    expect(await inThread()).toContain("T3CODE_THREAD_ID is not set");
  });

  test("needs no gate pass or merge word when one call names that repository", async () => {
    expect(await merge(merging("Example/Project"))).toBeUndefined();
    expect(await merge(`gh pr merge https://github.com/example/project/pull/9 --squash --match-head-commit ${head}`)).toBeUndefined();
    expect(await merge("gh pr comment 9 --repo example/project --body '/trunk merge'")).toBeUndefined();
    expect(await tool("example/project")).toBeUndefined();
  });

  test("a direct merge must still name the head checked for personal holds", async () => {
    expect(await merge(merging("example/project").replace(head, "b".repeat(40)))).toContain("the merge names the head");
  });

  test("keeps the gate for another repository, and for a call from another checkout", async () => {
    expect(await merge(merging("example/other"))).toContain("has not passed at the head of example/other#9");
    expect(await merge(merging("example/project"), other)).toContain("has not passed at the head of example/project#9");
    expect(await tool("example/other")).toContain("has not passed at the head of example/other#9");
    expect(await tool("example/project", other)).toContain("has not passed at the head of example/project#9");
  });

  test("keeps the gate when the shell tool runs the command in another directory", async () => {
    const at = async (workdir: string) => reasonOf(await mergeGate({ tool_name: "exec_command", tool_input: { cmd: merging("example/project"), workdir }, cwd: project }, where()));
    expect(await at(project)).toBeUndefined();
    expect(await at(other)).toContain("Hedge blocked this merge");
  });

  test("keeps the gate for a compound, prefixed or unclear call", async () => {
    const enqueue = "gh pr comment 9 --repo example/project --body '/trunk merge'";
    for (const command of [
      `cd ${project} && ${merging("example/project")}`,
      `${merging("example/project")}; ${merging("example/other")}`,
      `GH_HOST=git.example.com ${merging("example/project")}`,
      `env -C ${other} ${enqueue}`,
      `${enqueue} $EXTRA`,
      `${enqueue} {--repo,example/other}`,
      `${enqueue} -R example/other`,
      `echo --repo example/other | xargs ${enqueue}`,
      `gh api -X PUT repos/example/project/pulls/9/merge -f sha=${head}`,
      `${merging("example/project")} --admin`,
      "gh pr merge 9 --squash",
    ]) expect(await merge(command)).toContain("Hedge blocked");
  });

  test("a failed Slack lineage check keeps the merge blocked", async () => {
    const threads = async () => { throw new Error("T3 unavailable"); };
    const answer = await mergeGate({ tool_name: "Bash", tool_input: { command: merging("example/project") }, cwd: project }, { ...where(), threads });
    expect(reasonOf(answer)).toContain("T3 unavailable");
  });

  test("a failed decision read keeps the merge blocked", async () => {
    const unreadable = { ...gate, ledger: async () => { throw new Error("ledger unavailable"); } };
    const answer = await mergeGate({ tool_name: "Bash", tool_input: { command: merging("example/project") }, cwd: project }, { ...where(), gate: unreadable });
    expect(reasonOf(answer)).toContain("ledger unavailable");
  });

  test("still needs the person's card when Slack started the thread, and that card needs no gate pass", async () => {
    const slack = temp.make("workflow-off-slack-");
    settingsIn(slack, "example/project");
    await recordSlackStart(slack, "lane");
    const cwd = join(slack, "dev/github.com/example/project");
    mkdirSync(dirname(cwd), { recursive: true });
    git(slack, "clone", "-q", project, cwd);
    git(cwd, "remote", "set-url", "origin", "https://github.com/example/project.git");
    expect(await merge(merging("example/project"), cwd, slack)).toContain("Slack started this thread");
    const previous: GateIO = { ...gate, ledger: async () => [
      { type: "decide", decision: { id: "d-agent", at: "2026-11-16T08:00:00Z", class: "proof-gap", mark: "🤖", question: "Accept the live-run gap? example/project#9", answer: "Accept the gap", reason: "no sandbox", scope: { prs: ["example/project#9"], kinds: ["live-run"] }, effect: "accept", where: { thread: "lane", machine: "hub" } } },
      { type: "gate", engineVersion: "gate-v1", base: "main", repository: "example/project", pr: 9, commit: head, passed: true, machine: "hub", at: "2026-11-16T09:00:00Z", agentGaps: ["d-agent"], seenGaps: ["d-agent"] },
    ] };
    const ask = async (repository: string, sha = head) => reasonOf(await mergeCardGate({ tool_name: "AskUserQuestion", tool_input: { questions: [{ question: mergeCardQuestion({ repository, pr: 9 }, sha), options: [{ label: "Merge" }, { label: "Keep it open" }] }] }, cwd }, { ...where(slack), gate: previous }));
    expect(await ask("example/project")).toBeUndefined();
    expect(await ask("example/project", "b".repeat(40))).toContain("at its head");
    expect(await ask("example/other")).toContain("has not passed at the head of example/other#9");
  });
});
