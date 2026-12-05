import { afterEach, expect, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startT3Stub } from "../../../../src/integrations/t3/testing.ts";
import { tempDirs } from "../../../../src/testing/git.ts";
import type { ShellSnapshot } from "../../../base/lib/t3/index.ts";
import { askModel } from "../../../pull-requests/lib/proof-models.ts";
import { costSessionHook } from "../../hooks/cost-session.ts";
import { modeOf } from "../run-testing.ts";
import { costCommand } from "./collect.ts";
import shellFixture from "./t3-shell.fixture.json";

const temp = tempDirs();
const noPeers = () => ({ aliases: [], ask: async () => ({ code: 1, stdout: "", stderr: "" }) });
afterEach(() => temp.cleanup());

const engine = join(import.meta.dir, "../../..");
const [conductor, lane, loner] = shellFixture.threads.map((thread) => thread.id) as [string, string, string];
const events = ["SessionStart", "UserPromptSubmit", "PostToolUse"];
const now = Date.parse("2026-12-04T12:00:00Z");
const quiet = { stdout: "", stderr: "", code: 0 };
type Row = { session: string };

function machine() {
  const home = temp.make("hedge-cost-home-");
  const hooks = join(home, ".config/hedge/hooks");
  mkdirSync(hooks, { recursive: true });
  for (const file of ["run.sh", "run.ts"]) symlinkSync(join(engine, "base/hooks", file), join(hooks, file));
  for (const event of events) {
    mkdirSync(join(hooks, event), { recursive: true });
    symlinkSync(join(engine, "hub/hooks/cost-session.ts"), join(hooks, event, "cost-session.ts"));
  }
  return home;
}

function checkout(...origins: string[]) {
  const dir = temp.make("hedge-cost-checkout-");
  Bun.spawnSync(["git", "-C", dir, "init", "-q", "-b", "cost-branch"]);
  for (const origin of origins) Bun.spawnSync(["git", "-C", dir, "config", "--add", "remote.origin.url", origin]);
  return dir;
}

async function hook(home: string, provider: string, payload: { hook_event_name: string } & Record<string, unknown>, env: Record<string, string> = {}) {
  const child = Bun.spawn(["sh", join(home, ".config/hedge/hooks/run.sh"), provider, payload.hook_event_name], {
    env: { PATH: process.env.PATH, HOME: home, ...env }, stdin: new Blob([JSON.stringify(payload)]), stdout: "pipe", stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { stdout, stderr, code };
}

const hookAt = (home: string, at: number, payload: object, env: Record<string, string> = {}) => costSessionHook(env, () => at)("claude", async () => JSON.stringify(payload), home);

async function sessions(home: string, since: string, at = Date.now()) {
  const out: string[] = [];
  const warnings: string[] = [];
  const code = await costCommand(["sessions", "--since", since], { home, peers: noPeers, env: {}, fetch, now: () => at, log: () => {}, print: (text) => out.push(text), warn: (line) => warnings.push(line) });
  return { code, answer: JSON.parse(out.join("")), warnings };
}

test("Claude's and Codex's hooks map each session to its thread, repo, branch and prompts, Claude's also to its skills, and hedge cost sessions prints them", async () => {
  const home = machine();
  const cwd = checkout("https://github.com/example/product.git");
  const since = new Date(Date.now() - 1000).toISOString();
  const claude = { session_id: "claude-session", cwd };
  const codex = { session_id: "codex-session", cwd };
  const read = (cmd: string) => ({ ...codex, hook_event_name: "PostToolUse", tool_name: "exec_command", tool_input: { cmd } });
  const runs = [
    await hook(home, "claude", { ...claude, hook_event_name: "SessionStart", source: "startup" }, { T3CODE_THREAD_ID: conductor }),
    await hook(home, "claude", { ...claude, hook_event_name: "PostToolUse", tool_name: "Skill", tool_input: { skill: "build" } }, { T3CODE_THREAD_ID: conductor }),
    await hook(home, "claude", { ...claude, hook_event_name: "PostToolUse", tool_name: "Read", tool_input: { file_path: `${home}/.agents/skills/other/SKILL.md` } }, { T3CODE_THREAD_ID: conductor }),
    await hook(home, "claude", { ...claude, hook_event_name: "UserPromptSubmit", prompt: "a private prompt" }, { T3CODE_THREAD_ID: conductor }),
    await hook(home, "codex", { ...codex, hook_event_name: "SessionStart", source: "startup" }, { T3CODE_THREAD_ID: loner, HEDGE_COST_THREAD_ID: lane }),
    await hook(home, "codex", read(`sed -n '1,200p' ${home}/.agents/skills/tdd/SKILL.md`), { HEDGE_COST_THREAD_ID: lane }),
    await hook(home, "codex", { ...codex, hook_event_name: "PostToolUse", tool_name: "Skill", tool_input: { skill: "build" } }, { HEDGE_COST_THREAD_ID: lane }),
  ];
  expect(runs).toEqual(runs.map(() => quiet));
  const { code, answer } = await sessions(home, since);
  expect(code).toBe(0);
  const place = { repo: "example/product", branch: "cost-branch" };
  expect(answer.sessions).toEqual([
    { at: expect.any(Number), provider: "claude", session: "claude-session", thread: conductor, ...place },
    { at: expect.any(Number), provider: "claude", session: "claude-session", thread: conductor, ...place, skill: "build" },
    { at: expect.any(Number), provider: "claude", session: "claude-session", thread: conductor, ...place, prompt: true },
    { at: expect.any(Number), provider: "codex", session: "codex-session", thread: lane, ...place },
  ]);
  expect(JSON.stringify(answer)).not.toContain("private prompt");
  expect(JSON.stringify(answer)).not.toContain(cwd);
  const dir = join(home, ".local/state/hedge/cost/sessions");
  expect([modeOf(statSync(dir)), ...readdirSync(dir).map((file) => modeOf(statSync(join(dir, file))))]).toEqual(["700", "600"]);
});

test("a session row names the repo only as owner/name of the origin Git fetches from, and leaves out a branch it cannot name", async () => {
  const home = machine();
  const since = new Date(Date.now() - 1000).toISOString();
  const detached = checkout("git@github.com:example/tool.git");
  writeFileSync(join(detached, ".git/HEAD"), `${"0".repeat(40)}\n`);
  const cases = [
    ["scp-origin", detached], ["path-origin", checkout("/srv/git/private-mirror.git")], ["mirror-added", checkout("https://github.com/example/product.git", "https://github.com/example/mirror.git")],
    ["empty-first", checkout("", "https://github.com/example/mirror.git")],
    ["no-checkout", temp.make("plain-")], ["no-cwd", undefined],
  ] as const;
  for (const [session, cwd] of cases) await hook(home, "claude", { session_id: session, cwd, hook_event_name: "SessionStart", source: "resume" });
  expect((await sessions(home, since)).answer.sessions).toEqual([
    { at: expect.any(Number), provider: "claude", session: "scp-origin", repo: "example/tool" },
    { at: expect.any(Number), provider: "claude", session: "path-origin", branch: "cost-branch" },
    { at: expect.any(Number), provider: "claude", session: "mirror-added", repo: "example/product", branch: "cost-branch" },
    { at: expect.any(Number), provider: "claude", session: "empty-first", branch: "cost-branch" },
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
    await hook(home, "codex", { session_id: "s", cwd, hook_event_name: "PostToolUse", tool_name: "apply_patch", tool_input: { input: `*** Update File: ${home}/.agents/skills/tdd/SKILL.md` } }),
  ];
  expect(blocked).toEqual(blocked.map(() => quiet));
  expect(await hookAt(home, now, { session_id: "s", cwd, hook_event_name: "Stop" })).toEqual(quiet);
  expect(existsSync(join(home, ".local/state/hedge/cost"))).toBe(false);
  const state = join(home, ".local/state/hedge/cost");
  mkdirSync(state, { recursive: true });
  chmodSync(state, 0o500);
  const unwritable = costSessionHook({}, () => 0);
  expect(await unwritable("codex", async () => JSON.stringify({ session_id: "s", hook_event_name: "SessionStart" }), home)).toEqual(quiet);
  expect(await unwritable("codex", async () => "not json", home)).toEqual(quiet);
  expect(await unwritable("gemini", async () => { throw new Error("never read"); }, home)).toEqual(quiet);
  expect(readdirSync(state)).toEqual([]);
});

test("an empty or relative XDG_STATE_HOME leaves the rows in the home's state folder, where hedge cost sessions reads them", async () => {
  const home = machine();
  for (const [session, state] of [["empty", ""], ["relative", "state"]] as const) {
    expect(await hookAt(home, now, { session_id: session, hook_event_name: "SessionStart" }, { XDG_STATE_HOME: state })).toEqual(quiet);
  }
  expect((await sessions(home, "2026-12-04", now)).answer.sessions.map((row: Row) => row.session)).toEqual(["empty", "relative"]);
});

test("session rows keep 14 days on disk and in what hedge cost sessions reads, and --since reads only the rows at or after it", async () => {
  const home = machine();
  const day = 86_400_000;
  const start = Date.parse("2026-12-01T12:00:00Z");
  for (const [offset, session] of [[0, "oldest"], [10 * day, "kept"], [15 * day, "late"], [15 * day + 1, "latest"]] as const) {
    await hookAt(home, start + offset, { session_id: session, hook_event_name: "SessionStart" });
  }
  expect(readdirSync(join(home, ".local/state/hedge/cost/sessions")).sort()).toEqual(["2026-12-11.jsonl", "2026-12-16.jsonl"]);
  expect((await sessions(home, "2026-12-01", start + 15 * day)).answer.sessions.map((row: Row) => row.session)).toEqual(["kept", "late", "latest"]);
  expect((await sessions(home, "2026-12-01", start + 25 * day)).answer.sessions.map((row: Row) => row.session)).toEqual(["late", "latest"]);
  expect((await sessions(home, new Date(start + 15 * day + 1).toISOString(), start + 15 * day)).answer.sessions.map((row: Row) => row.session)).toEqual(["latest"]);
  await hookAt(home, Date.parse("2026-12-29T00:01:00Z"), { session_id: "next", hook_event_name: "SessionStart" });
  expect(readdirSync(join(home, ".local/state/hedge/cost/sessions")).sort()).toEqual(["2026-12-16.jsonl", "2026-12-29.jsonl"]);
  expect((await sessions(home, "2026-12-01", Date.parse("2026-12-29T00:02:00Z"))).answer.sessions.map((row: Row) => row.session)).toEqual(["late", "latest", "next"]);
  for (const args of [["sessions"], ["sessions", "--since"], ["sessions", "--since", "yesterday"], ["sessions", "--from", "2026-12-01"]]) {
    await expect(costCommand(args, { home, peers: noPeers, env: {}, fetch, now: () => now, log: () => {}, print: () => {}, warn: () => {} })).rejects.toThrow("Usage: hedge cost sessions --since <time>");
  }
});

async function withT3(home: string, shell: ShellSnapshot) {
  const stub = await startT3Stub({ shell });
  mkdirSync(join(home, ".t3/userdata"), { recursive: true });
  copyFileSync(join(stub.home, ".t3/userdata/server-runtime.json"), join(home, ".t3/userdata/server-runtime.json"));
  return stub;
}

test("hedge cost sessions adds each named thread's parent and linked pull requests from local T3", async () => {
  const home = machine();
  for (const [session, thread] of [["a", conductor], ["b", lane], ["c", undefined], ["d", "thread-t3-does-not-know"]] as const) {
    await hookAt(home, now, { session_id: session, hook_event_name: "SessionStart" }, thread ? { T3CODE_THREAD_ID: thread } : {});
  }
  const shell = structuredClone(shellFixture) as unknown as ShellSnapshot;
  shell.threads[0]!.pullRequests![0]!.source = "stack-dismissed";
  shell.threads[1]!.pullRequests!.push({} as never, { url: 42, snapshot: { state: 7 } } as never);
  const stub = await withT3(home, shell);
  try {
    const { answer, warnings } = await sessions(home, "2026-12-04", now);
    expect(answer.sessions.map((row: Row) => row.session)).toEqual(["a", "b", "c", "d"]);
    expect(answer.threads).toEqual({
      [conductor]: { prs: shellFixture.threads[0]!.pullRequests!.slice(1).map((pr) => ({ url: pr.url, state: pr.snapshot.state })) },
      [lane]: { parent: conductor, prs: [{ url: "https://github.com/example/product/pull/110", state: "open" }] },
    });
    expect(warnings).toEqual([]);
  } finally { await stub.stop(); }
});

test("hedge cost sessions also names the parents of each named thread, so a lane without its own pull request finds its conductor's", async () => {
  const home = machine();
  await hookAt(home, now, { session_id: "b", hook_event_name: "SessionStart" }, { T3CODE_THREAD_ID: lane });
  const stub = await withT3(home, structuredClone(shellFixture) as unknown as ShellSnapshot);
  try {
    expect(Object.keys((await sessions(home, "2026-12-04", now)).answer.threads).sort()).toEqual([conductor, lane].sort());
  } finally { await stub.stop(); }
});

test("hedge cost sessions fails on a day file it cannot read, rather than leave the day out", async () => {
  const home = machine();
  await hookAt(home, now, { session_id: "a", hook_event_name: "SessionStart" });
  chmodSync(join(home, ".local/state/hedge/cost/sessions/2026-12-04.jsonl"), 0o200);
  await expect(sessions(home, "2026-12-04", now)).rejects.toThrow("EACCES");
});

test("hedge cost sessions still prints the rows when T3 does not answer or lists no threads", async () => {
  const home = machine();
  await hookAt(home, now, { session_id: "a", hook_event_name: "SessionStart" }, { T3CODE_THREAD_ID: lane });
  const row = { at: now, provider: "claude", session: "a", thread: lane };
  expect(await sessions(home, "2026-12-04", now)).toEqual({ code: 0, answer: { sessions: [row] }, warnings: ["hedge cost sessions: T3 did not answer, so the threads carry no parent or pull requests"] });
  for (const threads of [[null], {}]) {
    const stub = await withT3(home, { projects: [], threads } as unknown as ShellSnapshot);
    try {
      expect(await sessions(home, "2026-12-04", now)).toEqual({ code: 0, answer: { sessions: [row] }, warnings: ["hedge cost sessions: T3 did not answer, so the threads carry no parent or pull requests"] });
    } finally { await stub.stop(); }
  }
});

function fakeClis() {
  const bin = temp.make("hedge-cost-bin-");
  const argvLog = join(bin, "claude-argv");
  writeFileSync(join(bin, "claude"), `#!/bin/sh\nprintf '%s\\n' "$@" > "${argvLog}"\ncat >/dev/null\necho '{"type":"result","is_error":false,"result":"ok"}'\n`, { mode: 0o755 });
  writeFileSync(join(bin, "codex"), `#!/bin/sh
cat >/dev/null
printf '{"session_id":"codex-helper","cwd":"%s","hook_event_name":"SessionStart","source":"startup"}' "$PWD" | sh "$HOME/.config/hedge/hooks/run.sh" codex SessionStart
for arg in "$@"; do [ "$previous" = "-o" ] && printf ok > "$arg"; previous="$arg"; done
`, { mode: 0o755 });
  return { bin, claudeSession: () => { const argv = readFileSync(argvLog, "utf8").split("\n"); return argv[argv.indexOf("--session-id") + 1]; } };
}

test("Hedge's claude -p and codex helpers carry the lane's thread into the session map, and claude -p writes the session id it passes", async () => {
  const home = machine();
  const cwd = checkout("https://github.com/example/product.git");
  const { bin, claudeSession } = fakeClis();
  const env = { PATH: `${bin}:${process.env.PATH}`, HOME: home, T3CODE_THREAD_ID: lane };
  const since = new Date(Date.now() - 1000).toISOString();
  for (const provider of ["claude", "codex"] as const) {
    const answer = await askModel("reviewer", { role: "review", work: "review", provider, model: `${provider}-model`, effort: "low" }, { prompt: "Reply ok.", cwd }, env, 30_000);
    expect(answer).toMatchObject({ ok: true, text: "ok" });
  }
  const place = { thread: lane, repo: "example/product", branch: "cost-branch" };
  expect((await sessions(home, since)).answer.sessions).toEqual([
    { at: expect.any(Number), provider: "claude", session: claudeSession(), ...place },
    { at: expect.any(Number), provider: "codex", session: "codex-helper", ...place },
  ]);
  const unmapped = temp.make("hedge-cost-unmapped-");
  const answer = await askModel("reviewer", { role: "review", work: "review", provider: "claude", model: "claude-model", effort: "low" }, { prompt: "Reply ok.", cwd }, { ...env, HOME: unmapped }, 30_000);
  expect(answer).toMatchObject({ ok: true, text: "ok" });
  expect(claudeSession()).toMatch(/^[0-9a-f-]{36}$/);
  expect(existsSync(join(unmapped, ".local/state/hedge/cost"))).toBe(false);
});

function manySessions(count: number) {
  const home = temp.make("hedge-cost-home-");
  const dir = join(home, ".local/state/hedge/cost/sessions");
  mkdirSync(dir, { recursive: true });
  const at = Date.now() - 1000;
  const rows = Array.from({ length: count }, (_, index) => ({ at, provider: "claude", session: `session-${index}`, repo: "example/product" }));
  writeFileSync(join(dir, `${new Date(at).toISOString().slice(0, 10)}.jsonl`), rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
  return { cmd: ["bun", join(engine, "hub/commands/cost.ts"), "sessions", "--since", new Date(at - 1000).toISOString()], env: { PATH: process.env.PATH, HOME: home }, stdin: "ignore" as const, stderr: "pipe" as const };
}

test("hedge cost sessions writes its whole answer to a pipe before it exits", async () => {
  const child = Bun.spawn({ ...manySessions(20_000), stdout: "pipe" });
  const [stdout, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  expect(code).toBe(0);
  expect(stdout.length).toBeGreaterThan(65_536);
  expect((JSON.parse(stdout) as { sessions: Row[] }).sessions).toHaveLength(20_000);
});

test("hedge cost sessions exits 0 when its reader closes the pipe early", async () => {
  const child = Bun.spawn({ ...manySessions(20_000), stdout: "pipe" });
  const reader = child.stdout.getReader();
  expect((await reader.read()).done).toBe(false);
  await reader.cancel();
  const [stderr, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
  expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
});

test.skipIf(!existsSync("/dev/full"))("hedge cost sessions fails when stdout cannot take its answer", async () => {
  const child = Bun.spawn({ ...manySessions(20_000), stdout: Bun.file("/dev/full") });
  const [stderr, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
  expect(code).toBe(1);
  expect(stderr).toContain("hedge cost: ");
  expect(stderr).toContain("ENOSPC");
});
