import { afterEach, expect, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startT3Stub } from "../../../../src/integrations/t3/testing.ts";
import { tempDirs } from "../../../../src/testing/git.ts";
import type { ShellSnapshot } from "../../../base/lib/t3/index.ts";
import { costSessionHook } from "../../hooks/cost-session.ts";
import { modeOf } from "../run-testing.ts";
import { costCommand } from "./collect.ts";
import shellFixture from "./t3-shell.fixture.json";

const temp = tempDirs();
afterEach(() => temp.cleanup());

const engine = join(import.meta.dir, "../../..");
const [conductor, lane, loner] = shellFixture.threads.map((thread) => thread.id) as [string, string, string];
const events = ["SessionStart", "UserPromptSubmit", "PostToolUse"];

function machine() {
  const home = temp.make("hedge-cost-home-");
  const hooks = join(home, ".config/hedge/hooks");
  for (const file of ["run.sh", "run.ts"]) {
    mkdirSync(hooks, { recursive: true });
    symlinkSync(join(engine, "base/hooks", file), join(hooks, file));
  }
  for (const event of events) {
    mkdirSync(join(hooks, event), { recursive: true });
    symlinkSync(join(engine, "hub/hooks/cost-session.ts"), join(hooks, event, "cost-session.ts"));
  }
  return home;
}

function checkout(origin: string, branch = "cost-branch") {
  const dir = temp.make("hedge-cost-checkout-");
  for (const args of [["init", "-q", "-b", branch], ["config", "remote.origin.url", origin]]) Bun.spawnSync(["git", "-C", dir, ...args]);
  return dir;
}

async function hook(home: string, provider: string, payload: object, env: Record<string, string> = {}) {
  const child = Bun.spawn(["sh", join(home, ".config/hedge/hooks/run.sh"), provider, String((payload as { hook_event_name: string }).hook_event_name)], {
    env: { PATH: process.env.PATH, HOME: home, ...env }, stdin: new Blob([JSON.stringify(payload)]), stdout: "pipe", stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { stdout, stderr, code };
}

async function sessions(home: string, since: string) {
  const out: string[] = [];
  const warnings: string[] = [];
  const code = await costCommand(["sessions", "--since", since], { home, env: {}, fetch, now: Date.now, log: () => {}, print: (text) => out.push(text), warn: (line) => warnings.push(line) });
  return { code, answer: JSON.parse(out.join("")), warnings };
}

test("Claude's and Codex's hooks map each session to its thread, repo, branch, prompts and skills, and hedge cost sessions prints them", async () => {
  const home = machine();
  const cwd = checkout("https://github.com/example/product.git");
  const since = new Date(Date.now() - 1000).toISOString();
  const claude = { session_id: "claude-session", cwd };
  const codex = { session_id: "codex-session", cwd };
  const runs = [
    await hook(home, "claude", { ...claude, hook_event_name: "SessionStart", source: "startup" }, { T3CODE_THREAD_ID: conductor }),
    await hook(home, "claude", { ...claude, hook_event_name: "PostToolUse", tool_name: "Skill", tool_input: { skill: "build" } }, { T3CODE_THREAD_ID: conductor }),
    await hook(home, "claude", { ...claude, hook_event_name: "PostToolUse", tool_name: "Read", tool_input: { file_path: `${cwd}/skills/other/SKILL.md` } }, { T3CODE_THREAD_ID: conductor }),
    await hook(home, "claude", { ...claude, hook_event_name: "UserPromptSubmit", prompt: "a private prompt" }, { T3CODE_THREAD_ID: conductor }),
    await hook(home, "codex", { ...codex, hook_event_name: "SessionStart", source: "startup" }, { T3CODE_THREAD_ID: loner, HEDGE_COST_THREAD_ID: lane }),
    await hook(home, "codex", { ...codex, hook_event_name: "PostToolUse", tool_name: "exec_command", tool_input: { cmd: "sed -n '1,200p' /home/someone/.agents/skills/tdd/SKILL.md" } }, { HEDGE_COST_THREAD_ID: lane }),
  ];
  expect(runs).toEqual(runs.map(() => ({ stdout: "", stderr: "", code: 0 })));
  const { code, answer } = await sessions(home, since);
  expect(code).toBe(0);
  const place = { repo: "example/product", branch: "cost-branch" };
  expect(answer.sessions).toEqual([
    { at: expect.any(Number), provider: "claude", session: "claude-session", thread: conductor, ...place },
    { at: expect.any(Number), provider: "claude", session: "claude-session", skill: "build" },
    { at: expect.any(Number), provider: "claude", session: "claude-session", thread: conductor, ...place, prompt: true },
    { at: expect.any(Number), provider: "codex", session: "codex-session", thread: lane, ...place },
    { at: expect.any(Number), provider: "codex", session: "codex-session", skill: "tdd" },
  ]);
  expect(JSON.stringify(answer)).not.toContain("private prompt");
  expect(JSON.stringify(answer)).not.toContain(cwd);
  const dir = join(home, ".local/state/hedge/cost/sessions");
  expect([modeOf(statSync(dir)), ...readdirSync(dir).map((file) => modeOf(statSync(join(dir, file))))]).toEqual(["700", "600"]);
});

test("a session row names the repo only as owner/name from a GitHub origin, and leaves out a branch it cannot name", async () => {
  const home = machine();
  const since = new Date(Date.now() - 1000).toISOString();
  const detached = checkout("git@github.com:example/tool.git");
  writeFileSync(join(detached, ".git/HEAD"), `${"0".repeat(40)}\n`);
  for (const [session, cwd] of [["scp-origin", detached], ["path-origin", checkout("/srv/git/private-mirror.git")], ["no-checkout", temp.make("plain-")], ["no-cwd", undefined]] as const) {
    await hook(home, "claude", { session_id: session, cwd, hook_event_name: "SessionStart", source: "resume" });
  }
  expect((await sessions(home, since)).answer.sessions).toEqual([
    { at: expect.any(Number), provider: "claude", session: "scp-origin", repo: "example/tool" },
    { at: expect.any(Number), provider: "claude", session: "path-origin", branch: "cost-branch" },
    { at: expect.any(Number), provider: "claude", session: "no-checkout" },
    { at: expect.any(Number), provider: "claude", session: "no-cwd" },
  ]);
});

test("a hook that cannot write, or reads a payload it does not know, writes nothing and never blocks the turn", async () => {
  const home = machine();
  const cwd = checkout("https://github.com/example/product.git");
  const blocked = [
    await hook(home, "claude", { session_id: "s", cwd, hook_event_name: "SessionStart" }, { XDG_STATE_HOME: join(home, ".config/hedge/hooks/run.sh") }),
    await hook(home, "claude", { cwd, hook_event_name: "SessionStart" }),
    await hook(home, "claude", { session_id: "s", cwd, hook_event_name: "PostToolUse", tool_name: "Skill", tool_input: { skill: "a skill with spaces" } }),
    await hook(home, "claude", { session_id: "s", cwd, hook_event_name: "Stop" }),
  ];
  expect(blocked).toEqual(blocked.map(() => ({ stdout: "", stderr: "", code: 0 })));
  expect(existsSync(join(home, ".local/state/hedge/cost"))).toBe(false);
  const state = join(home, ".local/state/hedge/cost");
  mkdirSync(state, { recursive: true });
  chmodSync(state, 0o500);
  const unwritable = costSessionHook({}, () => 0);
  expect(await unwritable("codex", async () => JSON.stringify({ session_id: "s", hook_event_name: "SessionStart" }), home)).toEqual({ code: 0, stdout: "", stderr: "" });
  expect(await unwritable("codex", async () => "not json", home)).toEqual({ code: 0, stdout: "", stderr: "" });
  expect(await unwritable("gemini", async () => { throw new Error("never read"); }, home)).toEqual({ code: 0, stdout: "", stderr: "" });
  expect(readdirSync(state)).toEqual([]);
});

test("session rows keep 14 days, and --since reads only the rows at or after it", async () => {
  const home = machine();
  const day = 86_400_000;
  const start = Date.parse("2026-12-01T12:00:00Z");
  for (const [offset, session] of [[0, "oldest"], [10 * day, "kept"], [15 * day, "late"], [15 * day + 1, "latest"]] as const) {
    await costSessionHook({}, () => start + offset)("codex", async () => JSON.stringify({ session_id: session, hook_event_name: "SessionStart" }), home);
  }
  expect(readdirSync(join(home, ".local/state/hedge/cost/sessions")).sort()).toEqual(["2026-12-11.jsonl", "2026-12-16.jsonl"]);
  expect((await sessions(home, "2026-12-01")).answer.sessions.map((row: { session: string }) => row.session)).toEqual(["kept", "late", "latest"]);
  expect((await sessions(home, new Date(start + 15 * day + 1).toISOString())).answer.sessions.map((row: { session: string }) => row.session)).toEqual(["latest"]);
  for (const args of [["sessions"], ["sessions", "--since"], ["sessions", "--since", "yesterday"], ["sessions", "--from", "2026-12-01"]]) {
    await expect(costCommand(args, { home, env: {}, fetch, now: Date.now, log: () => {}, print: () => {}, warn: () => {} })).rejects.toThrow("Usage: hedge cost sessions --since <time>");
  }
});

async function withT3(home: string, shell: ShellSnapshot | false) {
  const stub = await startT3Stub({ shell: shell as ShellSnapshot });
  mkdirSync(join(home, ".t3/userdata"), { recursive: true });
  copyFileSync(join(stub.home, ".t3/userdata/server-runtime.json"), join(home, ".t3/userdata/server-runtime.json"));
  return stub;
}

test("hedge cost sessions adds each named thread's parent and linked pull requests from local T3", async () => {
  const home = machine();
  for (const [session, thread] of [["a", conductor], ["b", lane], ["c", undefined], ["d", "thread-t3-does-not-know"]] as const) {
    await costSessionHook(thread ? { T3CODE_THREAD_ID: thread } : {}, () => Date.parse("2026-12-04T10:00:00Z"))("claude", async () => JSON.stringify({ session_id: session, hook_event_name: "SessionStart" }), home);
  }
  const shell = structuredClone(shellFixture) as unknown as ShellSnapshot;
  shell.threads[0]!.pullRequests![0]!.source = "stack-dismissed";
  const stub = await withT3(home, shell);
  try {
    const { answer, warnings } = await sessions(home, "2026-12-04");
    expect(answer.sessions.map((row: { session: string }) => row.session)).toEqual(["a", "b", "c", "d"]);
    expect(answer.threads).toEqual({
      [conductor]: { prs: shellFixture.threads[0]!.pullRequests!.slice(1).map((pr) => ({ url: pr.url, state: pr.snapshot.state })) },
      [lane]: { parent: conductor, prs: [{ url: "https://github.com/example/product/pull/110", state: "open" }] },
    });
    expect(warnings).toEqual([]);
  } finally { await stub.stop(); }
});

test("hedge cost sessions still prints the rows when T3 does not answer, and says the threads carry nothing", async () => {
  const home = machine();
  await costSessionHook({ T3CODE_THREAD_ID: lane }, () => Date.parse("2026-12-04T10:00:00Z"))("claude", async () => JSON.stringify({ session_id: "a", hook_event_name: "SessionStart" }), home);
  const { code, answer, warnings } = await sessions(home, "2026-12-04");
  expect(code).toBe(0);
  expect(answer).toEqual({ sessions: [{ at: Date.parse("2026-12-04T10:00:00Z"), provider: "claude", session: "a", thread: lane }] });
  expect(warnings).toEqual(["hedge cost sessions: T3 did not answer, so the threads carry no parent or pull requests"]);
});
