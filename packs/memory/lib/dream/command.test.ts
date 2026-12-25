import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git, tempDirs } from "../../../../src/testing/git.ts";
import { writeHome } from "../../../hub/lib/testing.ts";
import type { Result } from "../../../hub/lib/process.ts";
import { digestLines, inboxDir, type Digest } from "./digest.ts";
import { logShown, repoIndexPath } from "../notes.ts";
import type { ModelRow } from "../../../base/lib/models.ts";
import { quote } from "../../../hub/lib/machine.ts";
import { AnalystFailure, analystCommand, analystPrompt, analystTimeoutMs, failureOf, modelAnalyst, modelAsk, reasonOf, render, type Analyst, type Spawn } from "./analyze.ts";
import { dreamCommand, dreamPeers, type DreamIo } from "./command.ts";
import { realGit } from "./testing.ts";
import { remoteLauncher } from "../../../../src/hub/ssh.ts";

const temp = tempDirs();
afterEach(() => temp.cleanup());
const now = Date.parse("2026-11-05T04:10:00Z");
const ok = (stdout = ""): Result => ({ code: 0, stdout, stderr: "" });
const settings = { "hub.alias": "my-hub", "hub.dreamSessions": 150, "memory.repo": "me/notes" };

function digest(fields: Partial<Digest> = {}): Digest {
  return {
    machine: "devbox-1", provider: "claude", session: "s-1", cwd: "/home/me/dev/app", repo: "app", model: "m", startedAt: "2026-11-04T10:00:00Z",
    endedAt: "2026-11-04T11:00:00Z", toolCalls: 1, skills: [], memoryReads: [], memoryWrites: [], tokens: 10,
    entries: [{ at: "2026-11-04T10:00:00Z", role: "user", text: "Fix it" }, { at: "2026-11-04T11:00:00Z", role: "assistant", text: "Fixed." }],
    ...fields,
  };
}
const line = (item: Digest) => `${JSON.stringify(item)}\n`;

function hubHome() {
  const home = temp.make("hedge-dream-");
  writeHome(home, { ".config/hedge/machine.json": JSON.stringify({ schema: 1, role: "hub" }), ".agents/memory/MEMORY.md": "# Memory index\n" });
  return home;
}

function io(home: string, fields: Partial<DreamIo> = {}) {
  const printed: string[] = [];
  const said: string[] = [];
  const peerCalls: string[] = [];
  const launched: Array<{ title: string; prompt: string }> = [];
  const analyzed: string[] = [];
  const analyst: Analyst = async (item) => (analyzed.push(item.session), { taskType: "fix", findings: [{ kind: "correction", topic: "run-tests-first", scope: "app", reach: "general", claim: "Run the tests first.", evidence: "run the tests", memory: "", importance: 3 }] });
  const value: DreamIo = {
    home,
    env: { HEDGE_SETTINGS: JSON.stringify(settings) },
    self: "hub-host",
    now: () => now,
    print: (text) => printed.push(text),
    say: (text) => said.push(text),
    peers: () => ["devbox-1", "devbox-2"],
    onPeer: async (alias, command) => (peerCalls.push(`${alias}: ${command}`), alias === "devbox-1" ? ok(line(digest())) : { code: 255, stdout: "", stderr: "ssh: connect timed out" }),
    boxes: () => undefined,
    cwd: home,
    git: async () => ok(),
    analyst: () => analyst,
    checker: () => async () => ({ verdict: "confirmed", reason: "", evidence: "", correction: "" }),
    factReader: () => async () => ({ facts: [] }),
    factFinder: () => async () => ({ places: [] }),
    quizModels: () => { throw new Error("no quiz here"); },
    launch: async (title, prompt) => (launched.push({ title, prompt }), "thread-1"),
    ...fields,
  };
  return { io: value, printed, said, peerCalls, launched, analyzed };
}

test("the peers are the hub alias and the devboxes, without duplicates, without this machine, and without the hub itself on the hub", () => {
  expect(dreamPeers("my-hub", ["devbox-1", "devbox-2", "devbox-1", "my-hub", "hub-host"], "hub-host")).toEqual(["devbox-1", "devbox-2"]);
});

test("every subcommand but digest refuses with one line when the Memory pack's memory.repo is not in the settings", async () => {
  for (const command of ["collect", "analyze", "prepare", "budget", "scorecard", "run"]) {
    const { io: dream, printed, said } = io(hubHome(), { env: { HEDGE_SETTINGS: JSON.stringify({ "hub.alias": "my-hub" }) } });
    expect([command, await dreamCommand([command], dream)]).toEqual([command, 1]);
    expect([...printed, ...said]).toEqual(["Dream needs the Memory pack: turn it on, then run hedge apply"]);
  }
  const { io: dream } = io(hubHome(), { env: { HEDGE_SETTINGS: JSON.stringify({}) } });
  expect(await dreamCommand(["digest", "--since", "1d"], dream)).toBe(0);
});

test("collect runs only on the hub", async () => {
  const home = temp.make("hedge-dream-");
  writeHome(home, { ".config/hedge/machine.json": JSON.stringify({ schema: 1, role: "devbox" }) });
  await expect(dreamCommand(["collect"], io(home).io)).rejects.toThrow("runs only on the hub");
});

test("collect attributes sessions to the peer, keeps only supported fields and skips invalid records", async () => {
  const home = hubHome();
  const good = { ...digest({ machine: "other-host" }), extra: "unrecognized" };
  const malformed = digest({ session: "s-2", memoryReads: ["not a memory file"] });
  const { io: dream, printed } = io(home, { peers: () => ["devbox-1"], onPeer: async () => ok(line(good) + line(malformed)) });
  expect(await dreamCommand(["collect"], dream)).toBe(0);
  const dir = join(printed[0]!, "digests");
  const files = readdirSync(dir);
  expect(files).toHaveLength(1);
  expect(JSON.parse(readFileSync(join(dir, files[0]!), "utf8"))).toEqual(digest());
  expect(readFileSync(join(printed[0]!, "collect.md"), "utf8")).toContain("Not reached: none.");
});

test.each(["café", "my project"])("collect preserves the index for %s and normalizes memory reads", async (repo) => {
  const peer = temp.make("dream-peer-");
  const base = { sessionId: "s-1", timestamp: "2026-11-05T03:00:00Z", cwd: join(peer, "dev", repo) };
  const read = { type: "tool_use", id: "read", name: "Read", input: { file_path: "~/.agents/memory/./MEMORY.md" } };
  writeHome(peer, { ".claude/projects/-app/s-1.jsonl": [
    JSON.stringify({ type: "assistant", message: { content: "No timestamp yet" } }),
    JSON.stringify({ ...base, type: "user", message: { content: "Read the index" } }),
    JSON.stringify({ ...base, type: "assistant", message: { content: [read] } }),
  ].join("\n") });
  logShown(peer, { session: "s-1", via: "index", note: repoIndexPath(repo) });
  const text = digestLines(peer, "peer", now - 86_400_000, now, {});
  expect(JSON.parse(text).memoryReads).toEqual(["./MEMORY.md"]);
  const { io: dream, printed } = io(hubHome(), { peers: () => ["peer"], onPeer: async () => ok(text) });
  expect(await dreamCommand(["collect"], dream)).toBe(0);
  const dir = join(printed[0]!, "digests");
  expect(readdirSync(dir)).toHaveLength(1);
  const saved = JSON.parse(readFileSync(join(dir, readdirSync(dir)[0]!), "utf8"));
  expect(saved.memoryReads).toEqual(["MEMORY.md"]);
  expect(saved.indexesLoaded).toEqual([repoIndexPath(repo)]);
  expect(await dreamCommand(["analyze", printed[0]!], dream)).toBe(0);
  expect(readFileSync(join(printed[0]!, "findings.md"), "utf8")).toContain(`Session: peer claude s-1 (${repo})`);
});

test("analysis renders repository names as text without links, mentions or formatting controls", async () => {
  const item = digest({ repo: "app [demo](url) https://example.org @name \u202etest" });
  const { io: dream, printed } = io(hubHome(), { peers: () => ["peer"], onPeer: async () => ok(line(item)) });
  expect(await dreamCommand(["collect"], dream)).toBe(0);
  expect(await dreamCommand(["analyze", printed[0]!], dream)).toBe(0);
  const report = readFileSync(join(printed[0]!, "findings.md"), "utf8");
  expect(report).toContain("Session: peer claude s-1 (app ");
  expect(report).not.toContain("https://");
  expect(report).not.toContain("@name");
  expect(report).not.toContain("[demo](url)");
  expect(report).not.toContain("\u202e");
  expect(Bun.markdown.html(report)).toContain("Session: peer claude s-1 (app [demo](url) https://example.org @name �test)");
});

test("collect refuses paths outside memory and invalid index names", async () => {
  const records = ["/root.md", "tech/../../outside.md", "bad\nname.md", "bad//name.md", "..\\outside.md"];
  const text = records.map((path) => line(digest({ indexesLoaded: [path] }))).join("");
  const { io: dream, printed } = io(hubHome(), { peers: () => ["peer"], onPeer: async () => ok(text) });
  expect(await dreamCommand(["collect"], dream)).toBe(0);
  expect(readdirSync(join(printed[0]!, "digests"))).toEqual([]);
});

test("collect skips partially malformed digests and keeps unrelated sessions", async () => {
  const broken = { ...digest({ session: "bad" }), entries: [digest().entries[0], { role: "assistant", text: "missing time" }] };
  const text = [broken, digest({ session: "missing-start", startedAt: undefined }), digest()].map((item) => JSON.stringify(item)).join("\n");
  const { io: dream, printed } = io(hubHome(), { peers: () => ["peer"], onPeer: async () => ok(text) });
  expect(await dreamCommand(["collect"], dream)).toBe(0);
  expect(readdirSync(join(printed[0]!, "digests"))).toEqual(["peer-claude-s-1-20261104110000.json"]);
});

test("collect accepts older digests without optional arrays and attributes saved boxes to their inbox file", async () => {
  const home = hubHome();
  const older = { ...digest(), skills: undefined, memoryWrites: undefined };
  const { io: dream, printed } = io(home, { peers: () => ["devbox-1"], onPeer: async () => ok(JSON.stringify(older)) });
  const inbox = inboxDir(home, dream.env);
  mkdirSync(inbox, { recursive: true });
  writeFileSync(join(inbox, "box-a-123.jsonl"), line(digest({ session: "saved" })));
  expect(await dreamCommand(["collect"], dream)).toBe(0);
  const dir = join(printed[0]!, "digests");
  const items = readdirSync(dir).map((name) => JSON.parse(readFileSync(join(dir, name), "utf8")));
  expect(items).toContainEqual(digest());
  expect(items).toContainEqual(digest({ session: "saved", machine: "box-a" }));
});

test("collect reads the hub, every peer over SSH with the engine launcher, and the running boxes, keeps the longest copy of a session, and names what it could not reach", async () => {
  const home = hubHome();
  writeHome(home, { ".claude/projects/-app/h-1.jsonl": JSON.stringify({ type: "user", sessionId: "h-1", cwd: join(home, "dev/app"), timestamp: "2026-11-05T03:00:00Z", message: { role: "user", content: "On the hub" } }) });
  const boxCalls: string[] = [];
  const longer = digest({ endedAt: "2026-11-04T12:00:00Z", machine: "box-a", entries: [...digest().entries, { at: "2026-11-04T12:00:00Z", role: "user", text: "More" }] });
  const { io: dream, printed, said, peerCalls } = io(home, {
    boxes: () => ({ running: async () => ["box-a", "box-b"], ssh: async (box, command) => (boxCalls.push(`${box}: ${command}`), box === "box-a" ? ok(line(longer)) : { code: 1, stdout: "", stderr: "" }) }),
  });
  expect(await dreamCommand(["collect", "--since", "3d"], dream)).toBe(0);
  const remote = `sh ${remoteLauncher} dream digest --since '2026-11-02T04:10:00.000Z'`;
  expect(peerCalls).toEqual([`devbox-1: ${remote}`, `devbox-2: ${remote}`]);
  expect(boxCalls).toEqual([`box-a: bash -lc ${quote(remote)}`, `box-b: bash -lc ${quote(remote)}`]);
  const run = join(home, ".local/state/hedge/dream/2026-11-05");
  expect(printed).toEqual([run]);
  const files = readdirSync(join(run, "digests")).sort();
  expect(files).toEqual(["box-a-claude-s-1-20261104120000.json", "hub-host-claude-h-1-20261105030000.json"]);
  expect(JSON.parse(readFileSync(join(run, "digests", files[0]!), "utf8")).entries.map((entry: { text: string }) => entry.text)).toEqual(["Fix it", "Fixed.", "More"]);
  expect(said.join("\n")).toContain("Not reached: devbox-2 (exit 255: ssh: connect timed out); box-b (exit 1)");
});

test("collect accepts SSH user names and continues past a bad source", async () => {
  const { io: dream, printed } = io(hubHome(), { peers: () => ["bad/name", "me@devbox"], onPeer: async () => ok(line(digest())) });
  expect(await dreamCommand(["collect"], dream)).toBe(0);
  expect(readdirSync(join(printed[0]!, "digests"))).toEqual(["me@devbox-claude-s-1-20261104110000.json"]);
  expect(readFileSync(join(printed[0]!, "collect.md"), "utf8")).toContain("invalid source");
});

test("a newer copy with no usable user message cannot displace a valid session", async () => {
  const damaged = digest({ endedAt: "2026-11-04T12:00:00Z", entries: [{ role: "user", text: "hi", at: "" }, digest().entries[1]!] });
  const { io: dream, printed } = io(hubHome(), { peers: () => ["devbox-1"], onPeer: async () => ok(line(digest()) + line(damaged)) });
  expect(await dreamCommand(["collect"], dream)).toBe(0);
  expect(readdirSync(join(printed[0]!, "digests"))).toEqual(["devbox-1-claude-s-1-20261104110000.json"]);
});

test("collect skips the boxes when the Boxes workflow is off", async () => {
  const { io: dream, said } = io(hubHome());
  expect(await dreamCommand(["collect"], dream)).toBe(0);
  expect(said.join("\n")).not.toContain("boxes");
});

test("collect leaves out what an earlier analysis already read, and drops runs older than 14 days", async () => {
  const home = hubHome();
  const state = join(home, ".local/state/hedge/dream");
  mkdirSync(join(state, "2026-10-01"), { recursive: true });
  writeFileSync(join(state, "seen.json"), JSON.stringify({ "claude:s-1": "2026-11-04T11:00:00Z" }));
  const { io: dream } = io(home);
  await dreamCommand(["collect"], dream);
  expect(readdirSync(join(state, "2026-11-05/digests"))).toEqual([]);
  expect(existsSync(join(state, "2026-10-01"))).toBe(false);
});

test("analyze asks one analyst per session, the busiest first up to hub.dreamSessions, records the analyzed ones as seen, and writes findings.md", async () => {
  const home = hubHome();
  const run = join(home, ".local/state/hedge/dream/2026-11-05");
  mkdirSync(join(run, "digests"), { recursive: true });
  const quiet = digest({ session: "quiet-1" });
  const busy = digest({ session: "busy-1", entries: [...digest().entries, { at: "2026-11-04T10:30:00Z", role: "user", text: "Again" }, { at: "2026-11-04T10:31:00Z", role: "error", text: "boom" }] });
  writeFileSync(join(run, "digests", "a.json"), JSON.stringify(quiet));
  writeFileSync(join(run, "digests", "b.json"), JSON.stringify(busy));
  const { io: dream, printed, analyzed } = io(home, { env: { HEDGE_SETTINGS: JSON.stringify({ ...settings, "hub.dreamSessions": 1 }) } });
  expect(await dreamCommand(["analyze", run], dream)).toBe(0);
  expect(printed).toEqual([run]);
  expect(analyzed).toEqual(["busy-1"]);
  expect(JSON.parse(readFileSync(join(home, ".local/state/hedge/dream/seen.json"), "utf8"))).toEqual({ "claude:busy-1": "2026-11-04T11:00:00Z" });
  const report = readFileSync(join(run, "findings.md"), "utf8");
  expect(report).toContain("1 sessions analyzed from 1 machines (devbox-1).");
  expect(report).toContain("1 sessions with the fewest messages were left out by --limit.");
  expect(report).toContain("## correction (1)\n\n- (3) [app] {run-tests-first} Run the tests first.");
});

test("analyze takes a memory-misled finding from the model and lists it first in findings.md", async () => {
  const home = hubHome();
  const run = join(home, ".local/state/hedge/dream/2026-11-05");
  mkdirSync(join(run, "digests"), { recursive: true });
  writeFileSync(join(run, "digests", "a.json"), JSON.stringify(digest()));
  const misled = { kind: "memory-misled", topic: "demo-video-flow", scope: "global", reach: "general", claim: "Use a still frame, not zooms.", evidence: "It goes in, out, in, out.", memory: "demo-video-flow.md", importance: 3 };
  const correction = { ...misled, kind: "correction", topic: "run-tests-first", claim: "Run the tests first.", memory: "" };
  const claudeWithSchema: Spawn = async (argv) => {
    const schema = JSON.parse(argv[argv.indexOf("--json-schema") + 1]!);
    const kinds: string[] = schema.properties.findings.items.properties.kind.enum;
    const findings = [correction, misled];
    return { code: 0, stdout: JSON.stringify(findings.every((finding) => kinds.includes(finding.kind)) ? { structured_output: { taskType: "fix", findings } } : { is_error: true }) };
  };
  const { io: dream } = io(home, { analyst: () => modelAnalyst(lookup("claude"), home, {}, claudeWithSchema) });
  expect(await dreamCommand(["analyze", run], dream)).toBe(0);
  const report = readFileSync(join(run, "findings.md"), "utf8");
  expect(report).toContain("## memory-misled (1)\n\n- (3) [global] {demo-video-flow} Use a still frame, not zooms. Memory: `demo-video-flow.md`.");
  expect(report.indexOf("## memory-misled")).toBeLessThan(report.indexOf("## correction"));
});

test("analyze lists an analyst that failed and does not mark its session as seen", async () => {
  const home = hubHome();
  const run = join(home, ".local/state/hedge/dream/2026-11-05");
  mkdirSync(join(run, "digests"), { recursive: true });
  writeFileSync(join(run, "digests", "a.json"), JSON.stringify(digest()));
  const { io: dream } = io(home, { analyst: () => async () => { throw new AnalystFailure("exit 1"); } });
  expect(await dreamCommand(["analyze", run], dream)).toBe(1);
  expect(readFileSync(join(run, "findings.md"), "utf8")).toContain("Analysts failed on:\n- a.json: exit 1");
  expect(JSON.parse(readFileSync(join(home, ".local/state/hedge/dream/seen.json"), "utf8"))).toEqual({});
});

test("run prepares, then starts one T3 thread that follows the dream skill with the run directory and the worktree, and exits 0", async () => {
  const home = hubHome();
  const { io: dream, launched, printed } = io(home);
  expect(await dreamCommand(["run"], dream)).toBe(0);
  const run = join(home, ".local/state/hedge/dream/2026-11-05");
  expect(launched).toEqual([{ title: "Dream 2026-11-05", prompt: `Follow the dream skill with the run directory ${run} and the worktree ${join(home, "dev/dream/2026-11-05")}.` }]);
  expect(printed.at(-1)).toBe(`Started the dream thread thread-1 for ${run}`);
});

test("run exits 1 when prepare fails, and starts no thread", async () => {
  const home = temp.make("hedge-dream-");
  writeHome(home, { ".config/hedge/machine.json": JSON.stringify({ schema: 1, role: "devbox" }) });
  const { io: dream, launched, said } = io(home);
  expect(await dreamCommand(["run"], dream)).toBe(1);
  expect(launched).toEqual([]);
  expect(said.at(-1)).toContain("runs only on the hub");
});

test("run exits 1 when the thread does not start", async () => {
  const { io: dream, said } = io(hubHome(), { launch: async () => { throw new Error("T3 Code is not running"); } });
  expect(await dreamCommand(["run"], dream)).toBe(1);
  expect(said.at(-1)).toBe("Hedge dream: cannot start the dream thread: T3 Code is not running");
});

const monday = Date.parse("2026-11-09T04:10:00Z");
const deepSettings = { HEDGE_SETTINGS: JSON.stringify({ ...settings, "hub.deepDreamFixes": 5 }) };
const deepThread = (home: string) => ({ title: "Deep dream 2026-11-09", prompt: `Follow the deep-dream skill with the worktree ${join(home, "dev/dream/deep-2026-11-09")}.` });

test("on Mondays run starts the deep dream after the nightly one, only while Deep dream is on, and on no other day", async () => {
  const titles = async (fields: Partial<DreamIo>) => {
    const { io: dream, launched } = io(hubHome(), fields);
    expect(await dreamCommand(["run"], dream)).toBe(0);
    return launched.map(({ title }) => title);
  };
  expect(await titles({ env: deepSettings, now: () => monday })).toEqual(["Dream 2026-11-09", "Deep dream 2026-11-09"]);
  expect(await titles({ now: () => monday })).toEqual(["Dream 2026-11-09"]);
  for (const days of [1, 2, 3, 4, 5, 6]) expect(await titles({ env: deepSettings, now: () => monday + days * 86_400_000 })).toHaveLength(1);
});

test("on Mondays run starts the deep dream though the nightly part failed, and exits 1 when either failed", async () => {
  const home = hubHome();
  const failing = io(home, { env: deepSettings, now: () => monday, onPeer: async () => ok(line(digest())), analyst: () => async () => { throw new AnalystFailure("exit 2"); } });
  expect(await dreamCommand(["run"], failing.io)).toBe(1);
  expect(failing.launched).toEqual([deepThread(home)]);
  const started: string[] = [];
  const { io: dream, said } = io(hubHome(), { env: deepSettings, now: () => monday, launch: async (title) => { if (title.startsWith("Deep")) throw new Error("T3 Code is not running"); return started.push(title), "thread-1"; } });
  expect(await dreamCommand(["run"], dream)).toBe(1);
  expect(started).toEqual(["Dream 2026-11-09"]);
  expect(said.at(-1)).toBe("Hedge dream: cannot start the deep dream: T3 Code is not running");
});

test("deep adds a worktree on its own branch beside the nightly one and starts one thread there, on any day", async () => {
  const home = temp.make("hedge-dream-");
  writeHome(home, { ".config/hedge/machine.json": JSON.stringify({ schema: 1, role: "hub" }), "seed/MEMORY.md": "# Memory index\n" });
  git(home, "init", "-q", "-b", "main", "seed");
  git(join(home, "seed"), "add", "-A");
  git(join(home, "seed"), "commit", "-q", "-m", "memory");
  git(home, "clone", "-q", "seed", ".agents/memory");
  const { io: dream, launched, printed } = io(home, { env: deepSettings, now: () => monday, git: realGit });
  expect(await dreamCommand(["deep"], dream)).toBe(0);
  const worktree = join(home, "dev/dream/deep-2026-11-09");
  expect(git(worktree, "branch", "--show-current")).toBe("deep/2026-11-09");
  expect(launched).toEqual([deepThread(home)]);
  expect(printed).toEqual([`Started the deep dream thread thread-1 for ${worktree}`]);
});

test("deep refuses while Deep dream is off, and on a machine that is not the hub", async () => {
  const off = io(hubHome());
  expect(await dreamCommand(["deep"], off.io)).toBe(1);
  expect(off.said).toEqual(["Deep dream is off: turn it on with hedge packs --workflows dream=on,deep-dream=on, then run hedge apply"]);
  const home = temp.make("hedge-dream-");
  writeHome(home, { ".config/hedge/machine.json": JSON.stringify({ schema: 1, role: "devbox" }) });
  const elsewhere = io(home, { env: deepSettings });
  expect(await dreamCommand(["deep"], elsewhere.io)).toBe(1);
  expect(elsewhere.said.at(-1)).toContain("hedge dream deep runs only on the hub");
  expect([...off.launched, ...elsewhere.launched]).toEqual([]);
});

test("render shortens a long session from the middle and keeps the opening and the end", () => {
  const entries = Array.from({ length: 80 }, (_, index) => ({ at: "", role: "assistant" as const, text: `${index} ${"x".repeat(790)}` }));
  const text = render(digest({ entries }));
  expect(text.length).toBeLessThanOrEqual(40_000);
  expect(text).toContain("[assistant] 0 ");
  expect(text).toContain("[assistant] 79 ");
  expect(text).toMatch(/\[… \d+ entries left out …\]/);
});

test("render tells the analyst which memories the session opened and which indexes the hook loaded", () => {
  const text = render(digest({ memoryReads: ["tech/proof-traps.md"], indexesLoaded: ["MEMORY.md", "projects/app/INDEX.md"] }));
  expect(text).toContain("Memory opened: tech/proof-traps.md\nMemory indexes the hook loaded: MEMORY.md, projects/app/INDEX.md\n");
  expect(render(digest({}))).toContain("Memory indexes the hook loaded: none recorded\n");
  expect(render(digest({ provider: "codex" }))).toContain("Memory indexes the hook loaded: none recorded\n");
});

test("the analyst comes from the model table's lookup row, for Claude and for Codex, and its prompt names no one", () => {
  expect(analystPrompt).toContain("for the person who runs");
  expect(analystPrompt).not.toMatch(/\b(he|his|him)\b/);
  const claude = analystCommand({ role: "lookup", work: "", provider: "claude", model: "claude-small", effort: "medium" }, "/tmp/out");
  expect(claude.slice(0, 6)).toEqual(["claude", "-p", "--model", "claude-small", "--effort", "medium"]);
  expect(claude).toContain("--json-schema");
  const codex = analystCommand({ role: "lookup", work: "", provider: "codex", model: "gpt-small", effort: "low" }, "/tmp/out");
  expect(codex.slice(0, 7)).toEqual(["codex", "exec", "--ignore-user-config", "-m", "gpt-small", "-c", 'model_reasoning_effort="low"']);
  expect(codex).toContain("--output-schema");
});

test("budget prints the memory problems and exits 1, and exits 0 once memory is within budget", async () => {
  const home = hubHome();
  const { io: dream, printed } = io(home);
  writeHome(home, { ".agents/memory/stray.md": "no frontmatter\n" });
  expect(await dreamCommand(["budget"], dream)).toBe(1);
  expect(printed.join("\n")).toContain("stray.md: no index links it");
  writeHome(home, { ".agents/memory/MEMORY.md": "# Memory\n- [Stray](stray.md) — a note\n", ".agents/memory/stray.md": "---\nname: stray\ndescription: a note\nmetadata:\n  type: user\n---\nA fact.\n" });
  printed.length = 0;
  expect(await dreamCommand(["budget"], dream)).toBe(0);
  expect(printed).toEqual(["Memory is within budget."]);
});

test("collect refuses a --since value that is not a time, and asks no machine", async () => {
  const { io: dream, peerCalls } = io(hubHome());
  await expect(dreamCommand(["collect", "--since", "2026-11-01 $(printf dream-injected)"], dream)).rejects.toThrow("Cannot read --since");
  expect(peerCalls).toEqual([]);
});

test("collect sends an ISO --since to the peers as one quoted canonical time", async () => {
  const { io: dream, peerCalls } = io(hubHome());
  expect(await dreamCommand(["collect", "--since", "2026-11-01"], dream)).toBe(0);
  expect(peerCalls[0]).toBe(`devbox-1: sh ${remoteLauncher} dream digest --since '2026-11-01T00:00:00.000Z'`);
});

test("with Dream off, analyze, prepare, and run refuse with one line and build no analyst", async () => {
  for (const command of ["analyze", "prepare", "run"]) {
    let built = 0;
    const { io: dream, printed, said, launched } = io(hubHome(), {
      env: { HEDGE_SETTINGS: JSON.stringify({ "hub.alias": "my-hub", "memory.repo": "me/notes" }) },
      analyst: () => (built++, async () => ({ findings: [] })),
    });
    expect([command, await dreamCommand([command], dream)]).toEqual([command, 1]);
    expect([...printed, ...said]).toEqual(["Dream is off: turn it on with hedge packs --workflows dream=on, then run hedge apply"]);
    expect([command, built, launched.length]).toEqual([command, 0, 0]);
  }
});

function twoDigests(home: string) {
  const run = join(home, ".local/state/hedge/dream/2026-11-05");
  writeHome(home, { ".local/state/hedge/dream/2026-11-05/digests/a.json": JSON.stringify(digest({ session: "s-a" })), ".local/state/hedge/dream/2026-11-05/digests/b.json": JSON.stringify(digest({ session: "s-b" })) });
  return run;
}

test("analyze lists failed analysts in file order and names the first file, though a later file failed first", async () => {
  const home = hubHome();
  const run = twoDigests(home);
  const { io: dream, said } = io(home, { analyst: () => async (item) => {
    if (item.session === "s-a") await new Promise((resolve) => setImmediate(resolve));
    throw new AnalystFailure(item.session === "s-a" ? "timed out" : "exit 1");
  } });
  expect(await dreamCommand(["analyze", run], dream)).toBe(1);
  expect(readFileSync(join(run, "findings.md"), "utf8")).toContain("Analysts failed on:\n- a.json: timed out\n- b.json: exit 1");
  expect(said.at(-1)).toContain("every analyst failed, the first on a.json: timed out.");
});

test("prepare and run exit 1 and start no thread when every analyst fails", async () => {
  for (const command of ["prepare", "run"]) {
    const home = hubHome();
    const { io: dream, said, launched, printed } = io(home, { onPeer: async () => ok(line(digest())), analyst: () => async () => { throw new AnalystFailure("exit 2"); } });
    expect([command, await dreamCommand([command], dream)]).toEqual([command, 1]);
    expect(launched).toEqual([]);
    expect(printed).toEqual([]);
    expect(said.at(-1)).toContain("every analyst failed");
    expect(said.at(-1)).toContain(": exit 2. Findings:");
  }
});

test("run still starts the thread when some analysts fail, and names the failures", async () => {
  const home = hubHome();
  const run = twoDigests(home);
  const { io: dream, said, launched } = io(home, { onPeer: async () => ok(), analyst: () => async (item) => { if (item.session === "s-a") throw new AnalystFailure("exit 1"); return { findings: [] }; } });
  expect(await dreamCommand(["run"], dream)).toBe(0);
  expect(launched.length).toBe(1);
  expect(said.join("\n")).toContain("analyzed 1 of 2 sessions, 1 failed: a.json: exit 1");
  expect(readFileSync(join(run, "findings.md"), "utf8")).toContain("- a.json: exit 1");
});

const lookup = (provider: "claude" | "codex"): ModelRow => ({ role: "lookup", work: "", provider, model: `${provider}-small`, effort: "low" });

test("the Claude analyst runs with no tools, no MCP servers, no skills, and no user settings", () => {
  const argv = analystCommand(lookup("claude"), "/tmp/out");
  expect(argv.slice(0, -1)).toEqual(["claude", "-p", "--model", "claude-small", "--effort", "low", "--setting-sources", "", "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}',
    "--disable-slash-commands", "--no-session-persistence", "--tools", "", "--system-prompt", analystPrompt, "--output-format", "json", "--json-schema"]);
});

test("a Claude analyst gets the key helper of the user's settings in front of its command", async () => {
  const home = hubHome();
  writeHome(home, { ".claude/settings.json": JSON.stringify({ apiKeyHelper: "fake-proxy-key-helper" }) });
  const seen: string[][] = [];
  const spawn: Spawn = async (argv) => (seen.push(argv), { code: 0, stdout: JSON.stringify({ structured_output: { done: true } }) });
  expect(await modelAsk(lookup("claude"), home, {}, spawn, analystPrompt, {})("input", home)).toEqual({ done: true });
  const [argv] = seen as [string[]];
  expect(seen).toHaveLength(1);
  expect(JSON.parse(argv[argv.indexOf("--settings") + 1]!)).toEqual({ apiKeyHelper: "fake-proxy-key-helper" });
});

const failedTail = `${"warming up\n".repeat(100)}auth ghp_${"c3".repeat(18)}\nAPI Error: 529 overloaded\n`;

async function failureFrom(provider: "claude" | "codex", answer: Awaited<ReturnType<Spawn>>) {
  const failure = await modelAsk(lookup(provider), hubHome(), {}, async () => answer, analystPrompt, {})("input", "/tmp").catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(AnalystFailure);
  return failure as AnalystFailure;
}

test("a failed Claude check keeps the redacted tail of its JSON error result, over a warning on stderr", async () => {
  const { reason, detail } = await failureFrom("claude", { code: 1, stdout: JSON.stringify({ type: "result", is_error: true, result: failedTail }), stderr: "Warning: the key helper took 2 s\n" });
  expect(reason).toBe("exit 1");
  expect(detail).toEndWith("API Error: 529 overloaded");
  expect(detail).not.toContain("ghp_");
  expect(detail.length).toBeLessThanOrEqual(400);
});

test("a failed Codex check keeps the redacted tail of its error output", async () => {
  const { reason, detail } = await failureFrom("codex", { code: 1, stdout: "partial answer from the note", stderr: failedTail });
  expect(reason).toBe("exit 1");
  expect(detail).toEndWith("API Error: 529 overloaded");
  expect(detail).not.toContain("ghp_");
  expect(detail.length).toBeLessThanOrEqual(400);
});

test("a failed check never keeps the model's answer from stdout", async () => {
  expect((await failureFrom("codex", { code: 1, stdout: "partial answer from the note", stderr: "" })).detail).toBe("");
  expect((await failureFrom("codex", { code: 1, stdout: JSON.stringify({ is_error: true, result: "the model's answer" }), stderr: "" })).detail).toBe("");
  expect((await failureFrom("claude", { code: 1, stdout: JSON.stringify({ is_error: false, result: "the model's answer" }), stderr: "" })).detail).toBe("");
});

test("a failed Claude check with an empty error result falls back to stderr", async () => {
  expect((await failureFrom("claude", { code: 1, stdout: JSON.stringify({ is_error: true, result: "" }), stderr: "Error: not signed in\n" })).detail).toBe("Error: not signed in");
});

test("a Claude error result that exits 0 is a bad answer with its message", async () => {
  const { reason, detail } = await failureFrom("claude", { code: 0, stdout: JSON.stringify({ is_error: true, result: "API Error: 400 prompt is too long" }) });
  expect([reason, detail]).toEqual(["bad answer", "API Error: 400 prompt is too long"]);
});

test("a failed Claude check keeps no text of the errors list in its envelope, which redaction can miss, and names a known subtype only as its cause", async () => {
  const errors = [`auth ghp_${"d4".repeat(18)}`, "API Error: 529 overloaded"];
  const listed = await failureFrom("claude", { code: 1, stdout: JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, errors }), stderr: "" });
  expect([reasonOf(listed), listed.detail, failureOf(listed)]).toEqual(["exit 1", "", "exit 1"]);
  const turns = await failureFrom("claude", { code: 1, stdout: JSON.stringify({ type: "result", subtype: "error_max_turns", errors }), stderr: "Warning: the key helper took 2 s\n" });
  expect([reasonOf(turns), turns.detail, failureOf(turns)]).toEqual(["exit 1 (error_max_turns)", "Warning: the key helper took 2 s", "exit 1 (error_max_turns): Warning: the key helper took 2 s"]);
});

test("a failed Claude check never keeps text it printed outside its envelope, which can hold the model's answer", async () => {
  for (const stdout of ["Credit balance is too low\n", 'starting\n{"type":"result","structured_output":{"verdict":"partial answer from the note']) {
    expect(await failureFrom("claude", { code: 1, stdout, stderr: "Warning: the key helper took 2 s\n" }).then(({ detail }) => detail)).toBe("Warning: the key helper took 2 s");
    expect(await failureFrom("claude", { code: 1, stdout, stderr: "" }).then(({ detail }) => detail)).toBe("");
  }
});

test("a failed Claude check keeps the result of an envelope only when it is an error, as the result can be the model's answer", async () => {
  const { reason, detail } = await failureFrom("claude", { code: 1, stdout: JSON.stringify({ type: "result", subtype: "error_max_turns", is_error: false, result: "partial answer from the note" }), stderr: "" });
  expect([reason, detail]).toEqual(["exit 1", ""]);
});

test("a failed Claude check whose envelope names only the generic error subtype keeps its stderr", async () => {
  const { detail } = await failureFrom("claude", { code: 1, stdout: JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, result: "" }), stderr: "[claude-code:unrecognized_model]\n" });
  expect(detail).toBe("[claude-code:unrecognized_model]");
});

test("a timed-out or cut-off Claude check keeps no printed text, which can hold the model's answer", async () => {
  const timedOut = await failureFrom("claude", { code: 137, timedOut: true, stdout: "partial answer from the note", stderr: "" });
  expect([timedOut.reason, timedOut.detail]).toEqual(["timed out", ""]);
  const cut = await failureFrom("claude", { code: 1, stdout: '{"type":"result","structured_output":{"verdict":"partial answer from the note', stderr: "" });
  expect([cut.reason, cut.detail]).toEqual(["exit 1", ""]);
});

test("a Claude error envelope that exits 0 with an empty result keeps its stderr", async () => {
  const { reason, detail } = await failureFrom("claude", { code: 0, stdout: JSON.stringify({ is_error: true, result: "" }), stderr: "Error: not signed in\n" });
  expect([reason, detail]).toEqual(["bad answer", "Error: not signed in"]);
});

test("the Codex analyst skips the user's config, so no MCP server of theirs loads, keeps writes refused by pinning the approvals reviewer to the user, and turns off every tool that reads files, the network, or images", () => {
  const off = ["shell_tool", "unified_exec", "apps", "plugins", "remote_plugin", "multi_agent", "browser_use", "browser_use_external", "browser_use_full_cdp_access",
    "in_app_browser", "computer_use", "image_generation", "view_image", "code_mode_host", "hooks", "shell_snapshot", "skill_mcp_dependency_install", "tool_suggest",
    "sleep_tool", "goals", "workspace_dependencies"];
  const argv = analystCommand(lookup("codex"), "/tmp/out");
  expect(argv).toEqual(["codex", "exec", "--ignore-user-config", "-m", "codex-small", "-c", 'model_reasoning_effort="low"', "-c", 'web_search="disabled"',
    "-c", 'approvals_reviewer="user"', ...off.flatMap((feature) => ["--disable", feature]),
    "-s", "read-only", "--ephemeral", "--skip-git-repo-check", "--json", "-C", "/tmp/out", "--output-schema", "/tmp/out/schema.json", "-o", "/tmp/out/answer.json", "-"]);
  expect(argv).not.toContain("mcp_servers={}");
});

test("every analyst runs with a ten minute limit, and one that hits it fails its session", async () => {
  expect(analystTimeoutMs).toBe(600_000);
  for (const provider of ["claude", "codex"] as const) {
    const limits: number[] = [];
    const spawn: Spawn = async (_argv, options) => (limits.push(options.timeoutMs), { code: 137, stdout: "", timedOut: true });
    const analyst = modelAnalyst(lookup(provider), hubHome(), {}, spawn);
    await expect(analyst(digest(), "# index", temp.make("hedge-dream-run-"))).rejects.toThrow("timed out");
    expect(limits).toEqual([600_000]);
  }
});

test("final finding 4: collect saves the machines it could not reach in the run, and findings.md names them in its first lines without their error text", async () => {
  const home = hubHome();
  const run = join(home, ".local/state/hedge/dream/2026-11-05");
  const errorText = ["ssh: Permission denied for ", "fake", "Secret42"].join("");
  const { io: dream } = io(home, {
    onPeer: async (alias) => alias === "devbox-1" ? ok(line(digest())) : { code: 255, stdout: "", stderr: errorText },
    boxes: () => ({ running: async () => ["box-b"], ssh: async () => ({ code: 1, stdout: "", stderr: errorText }) }),
  });
  expect(await dreamCommand(["prepare"], dream)).toBe(0);
  expect(JSON.parse(readFileSync(join(run, "unreached.json"), "utf8"))).toEqual([{ machine: "devbox-2", reason: "exit 255" }, { machine: "box-b", reason: "exit 1" }]);
  const report = readFileSync(join(run, "findings.md"), "utf8");
  expect(report.split("\n").slice(0, 5)).toEqual(["# Dream findings 2026-11-05", "", "1 sessions analyzed from 1 machines (devbox-1).", "Reached: hub-host (0 sessions), devbox-1 (1 sessions).", "Not reached: devbox-2 (exit 255), box-b (exit 1)."]);
  expect(existsSync(join(run, "collected"))).toBe(false);
  expect(["findings.md", "unreached.json", "collect.md"].filter((file) => readFileSync(join(run, file), "utf8").includes("Secret42"))).toEqual([]);
  const { io: again } = io(home, { onPeer: async () => ok(line(digest())), boxes: () => ({ running: async () => { throw new Error(errorText); }, ssh: async () => ok() }) });
  expect(await dreamCommand(["prepare"], again)).toBe(0);
  expect(JSON.parse(readFileSync(join(run, "unreached.json"), "utf8"))).toEqual([{ machine: "boxes", reason: "could not list them" }]);
  expect(readFileSync(join(run, "findings.md"), "utf8")).toContain("Not reached: boxes (could not list them).");
  const { io: clean } = io(home, { onPeer: async () => ok(line(digest())) });
  expect(await dreamCommand(["prepare"], clean)).toBe(0);
  expect(readFileSync(join(run, "findings.md"), "utf8")).not.toContain("Not reached");
});

const filesIn = (root: string): string[] => readdirSync(root, { withFileTypes: true }).flatMap((entry) => entry.isDirectory() ? filesIn(join(root, entry.name)) : [join(root, entry.name)]);

test("findings.md and the run name a failed Claude analyst's cause only from the structured fields of its envelope, never its error text, and no cause for Codex", async () => {
  const secret = ["PASSWORD=", "fake", "AnalystError", "88993"].join("");
  const envelope = (fields: object) => JSON.stringify({ type: "result", ...fields });
  const answers: Array<[string, Awaited<ReturnType<Spawn>>, ("claude" | "codex")?]> = [
    ["exit 1", { code: 1, stdout: envelope({ subtype: "success", is_error: true, stop_reason: "refusal", result: `Not logged in · Please run /login ${secret}` }), stderr: "" }],
    ["exit 1 (API error 400, invalid_request_error)", { code: 1, stdout: envelope({ subtype: "success", is_error: true, api_error_status: 400, api_error_type: "invalid_request_error", result: `API Error: 400 unknown provider for model claude-authentication_error ${secret}` }), stderr: "" }],
    ["exit 1 (API error 401, authentication_error)", { code: 1, stdout: envelope({ subtype: "success", is_error: true, api_error_status: 401, api_error_type: "authentication_error", result: `Your apiKeyHelper script is failing ${secret}` }), stderr: "" }],
    ["exit 1 (API error 429, rate_limit_error)", { code: 1, stdout: envelope({ is_error: true, api_error_status: 429, api_error_type: "rate_limit_error", result: `You've hit your weekly limit ${secret}` }), stderr: "" }],
    ["exit 1 (API error 504, timeout_error)", { code: 1, stdout: envelope({ is_error: true, api_error_status: 504, api_error_type: "timeout_error", result: `Request timed out ${secret}` }), stderr: "" }],
    ["exit 1 (API error 503)", { code: 1, stdout: envelope({ is_error: true, api_error_status: 503, api_error_type: `${secret}_error` }), stderr: "key helper: Invalid API key, used the fallback\n" }],
    ["exit 1", { code: 1, stdout: envelope({ is_error: true, api_error_status: 999, result: "API Error: 999" }), stderr: "API Error: Request rejected (429)\n" }],
    ["exit 1 (error_max_turns)", { code: 1, stdout: envelope({ subtype: "error_max_turns", is_error: true, errors: [`the session hit a rate limit ${secret}`] }), stderr: "" }],
    ["exit 1", { code: 1, stdout: envelope({ subtype: "error_private_fixture_marker" }), stderr: "" }],
    ["exit 1", { code: 1, stdout: JSON.stringify({ type: "assistant", subtype: "error_max_turns", is_error: true, api_error_status: 429, api_error_type: "rate_limit_error", errors: [secret] }), stderr: "" }],
    ["exit 1", { code: 1, stdout: envelope({ subtype: `error ${secret}` }), stderr: "" }],
    ["exit 1", { code: 1, stdout: envelope({ subtype: "error_during_execution", is_error: true, errors: [secret, "API Error: 529 overloaded"] }), stderr: "" }],
    ["exit 1", { code: 1, stdout: envelope({ is_error: true, result: `API Error: 500 overloaded_error, not logged in ${secret}` }), stderr: "[claude-code:unrecognized_model]\n" }],
    ["exit 1", { code: 1, stdout: `${secret}\nNot logged in · Please run /login\n`, stderr: "" }],
    ["exit 1", { code: 1, stdout: envelope({ subtype: "error_during_execution", is_error: true, errors: [`Not logged in to the upstream proxy ${secret}`] }), stderr: "" }],
    ["exit 1", { code: 1, stdout: envelope({ is_error: true, result: `Not logged in to the upstream proxy ${secret}` }), stderr: "" }],
    ["bad answer (API error 401, authentication_error)", { code: 0, stdout: envelope({ is_error: true, api_error_status: 401, api_error_type: "authentication_error", result: `Invalid API key ${secret}` }) }],
    ["timed out", { code: 137, timedOut: true, stdout: `{"type":"result","is_error":true,"api_error_status":429,"result":"${secret}`, stderr: "" }],
    ["exit 1", { code: 1, stdout: "", stderr: `user: why did the rate limit hit? API Error: 500 ${secret}\n` }, "codex"],
  ];
  for (const [reason, answer, provider = "claude"] of answers) {
    const home = hubHome();
    const run = twoDigests(home);
    const { io: dream, said } = io(home, { onPeer: async () => ok(), analyst: () => modelAnalyst(lookup(provider), home, {}, async () => answer) });
    expect([reason, await dreamCommand(["run"], dream)]).toEqual([reason, 1]);
    expect([reason, readFileSync(join(run, "findings.md"), "utf8")]).toEqual([reason, expect.stringContaining(`Analysts failed on:\n- a.json: ${reason}\n- b.json: ${reason}`)]);
    expect([reason, ["a.json", "b.json"].some((file) => said.at(-1)?.includes(`every analyst failed, the first on ${file}: ${reason}. Findings`))]).toEqual([reason, true]);
    const leaked = [...filesIn(join(home, ".local/state/hedge/dream")).filter((path) => readFileSync(path, "utf8").includes("AnalystError")), ...said.filter((text) => text.includes("AnalystError"))];
    expect([reason, leaked]).toEqual([reason, []]);
  }
});

test("recheck finding 4: findings.md and the run name only a fixed failure category for an analyst, never its error text", async () => {
  const secret = ["PASSWORD=", "fake", "AnalystError", "88993"].join("");
  const answers: Array<[string, Spawn]> = [
    ["bad answer", async () => ({ code: 0, stdout: JSON.stringify({ is_error: true, result: secret }) })],
    ["bad answer", async () => ({ code: 0, stdout: `not json ${secret}` })],
    ["exit 3", async () => ({ code: 3, stdout: secret })],
    ["timed out", async () => ({ code: 137, stdout: secret, timedOut: true })],
    ["not started", async () => { throw new Error(`spawn failed: ${secret}`); }],
  ];
  for (const [reason, spawn] of answers) {
    const home = hubHome();
    const run = twoDigests(home);
    const { io: dream, said } = io(home, { onPeer: async () => ok(), analyst: () => modelAnalyst(lookup("claude"), home, {}, spawn) });
    expect([reason, await dreamCommand(["run"], dream)]).toEqual([reason, 1]);
    expect(readFileSync(join(run, "findings.md"), "utf8")).toContain(`Analysts failed on:\n- a.json: ${reason}\n- b.json: ${reason}`);
    const leaked = [...filesIn(join(home, ".local/state/hedge/dream")).filter((path) => readFileSync(path, "utf8").includes("AnalystError")), ...said.filter((text) => text.includes("AnalystError"))];
    expect([reason, leaked]).toEqual([reason, []]);
  }
  const home = hubHome();
  const run = twoDigests(home);
  const { io: dream } = io(home, { onPeer: async () => ok(), analyst: () => async () => { throw new Error(secret); } });
  expect(await dreamCommand(["analyze", run], dream)).toBe(1);
  expect(readFileSync(join(run, "findings.md"), "utf8")).toContain("- a.json: not started");
  expect(readFileSync(join(run, "findings.md"), "utf8")).not.toContain("AnalystError");
});

test("an analyst row of a T3 provider that has no CLI here is refused with a sentence that names the row", () => {
  const row: ModelRow = { ...lookup("claude"), provider: "antigravity", model: "gemini-4-neon" };
  expect(() => modelAnalyst(row, hubHome(), {}, async () => ({ code: 0, stdout: "" }))).toThrow("hedge dream runs its models with the claude or codex CLI, and the lookup row names provider antigravity. Give that row a Claude or Codex model.");
});

test("recheck finding 4: a Codex analyst with no answer file fails as a bad answer", async () => {
  const analyst = modelAnalyst(lookup("codex"), hubHome(), {}, async () => ({ code: 0, stdout: "" }));
  await expect(analyst(digest(), "# index", temp.make("hedge-dream-run-"))).rejects.toThrow("bad answer");
});

test("a collect killed part way asks only the machines it has not read yet in this run, and collect.md names every machine it reached", async () => {
  const home = hubHome();
  const run = join(home, ".local/state/hedge/dream/2026-11-05");
  writeHome(home, { [".local/state/hedge/dream/2026-11-05/collected/devbox-1.jsonl"]: line(digest()) });
  const { io: dream, peerCalls } = io(home, { onPeer: async (alias, command) => (peerCalls.push(`${alias}: ${command}`), ok(line(digest({ machine: alias, session: `s-${alias}` })))) });
  expect(await dreamCommand(["collect"], dream)).toBe(0);
  expect(peerCalls.map((call) => call.split(":")[0])).toEqual(["devbox-2"]);
  expect(readdirSync(join(run, "digests")).sort()).toEqual(["devbox-1-claude-s-1-20261104110000.json", "devbox-2-claude-s-devbox-20261104110000.json"]);
  expect(readFileSync(join(run, "collect.md"), "utf8")).toBe("# Dream collect 2026-11-05\n\nReached: hub-host (0 sessions), devbox-1 (1 sessions), devbox-2 (1 sessions).\nNot reached: none.\n");
  expect(readdirSync(join(run, "collected")).sort()).toEqual(["devbox-1.jsonl", "devbox-2.jsonl"]);
});

test("collect names a machine whose answer ends in a cut line as not reached, keeps its whole sessions, names it again when a resumed collect reads the saved answer, and still counts a machine with a broken line before its last as reached", async () => {
  const home = hubHome();
  const run = join(home, ".local/state/hedge/dream/2026-11-05");
  const cut = readFileSync(join(import.meta.dir, "cut-answer.fixture.jsonl"), "utf8");
  const byMachineAndSession = (items: Digest[]) => items.sort((a, b) => `${a.machine} ${a.session}`.localeCompare(`${b.machine} ${b.session}`));
  const whole = byMachineAndSession([digest(), ...cut.split("\n").slice(0, -1).map((text) => JSON.parse(text) as Digest)]);
  const staged = () => byMachineAndSession(readdirSync(join(run, "digests")).map((name) => JSON.parse(readFileSync(join(run, "digests", name), "utf8"))));
  const collect = async () => {
    const { io: dream, said, peerCalls } = io(home, { onPeer: async (alias, command) => (peerCalls.push(`${alias}: ${command}`), ok(alias === "devbox-1" ? `not json\n${line(digest())}` : cut)) });
    expect(await dreamCommand(["collect"], dream)).toBe(0);
    return { said, asked: peerCalls.map((call) => call.split(":")[0]) };
  };
  expect(whole).toHaveLength(4);
  for (const asked of [["devbox-1", "devbox-2"], []]) {
    rmSync(join(run, "digests"), { recursive: true, force: true });
    const collected = await collect();
    expect(collected.asked).toEqual(asked);
    expect(JSON.parse(readFileSync(join(run, "unreached.json"), "utf8"))).toEqual([{ machine: "devbox-2", reason: "cut answer" }]);
    expect(readFileSync(join(run, "collect.md"), "utf8")).toBe("# Dream collect 2026-11-05\n\nReached: hub-host (0 sessions), devbox-1 (1 sessions).\nNot reached: devbox-2 (cut answer).\n");
    expect(collected.said.at(-1)).toContain("Not reached: devbox-2 (cut answer).");
    expect(staged()).toEqual(whole);
  }
});
