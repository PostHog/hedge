import { afterEach, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gitEnv, spawnGit, tempDirs } from "../../../../src/testing/git.ts";
import { spawnAsync } from "../../../../src/testing/spawn.ts";
import { dreamCommand } from "./command.ts";
import { recordRuns, scorecardText, weekOf } from "./scorecard.ts";
import { hubWithSubtree, quietIo, realGit } from "./testing.ts";

const temp = tempDirs();
afterEach(() => temp.cleanup());
const now = Date.parse("2026-11-05T04:10:00Z");
const index = { "MEMORY.md": "# Memory\n" };

async function gitRepo(checkout = temp.make("hedge-memory-")) {
  await spawnGit(checkout, "init", "--quiet", "-b", "main");
  const commit = async (message: string, date: string, files: Record<string, string>, change: { remove?: string[]; rename?: Record<string, string> } = {}) => {
    for (const [from, to] of Object.entries(change.rename ?? {})) {
      mkdirSync(join(checkout, to, ".."), { recursive: true });
      await spawnGit(checkout, "mv", from, to);
    }
    for (const path of change.remove ?? []) rmSync(join(checkout, path));
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(join(checkout, path, ".."), { recursive: true });
      writeFileSync(join(checkout, path), text);
    }
    await spawnAsync(["git", "add", "-A"], { cwd: checkout, env: gitEnv });
    await spawnAsync(["git", "commit", "--quiet", "-m", message], { cwd: checkout, env: { ...gitEnv, GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date } });
  };
  return { checkout, commit };
}

async function memoryRepo() {
  const { checkout, commit } = await gitRepo();
  await commit("Import the memory", "2026-10-01T00:00:00Z", index);
  await commit("Add: run-tests\n\nTopics: test-first", "2026-10-20T00:00:00Z", { "MEMORY.md": "# Memory\n- [Tests](tech/run-tests.md)\n", "tech/run-tests.md": "---\nname: run-tests\n---\nRun them.\n" });
  await commit("Report", "2026-10-20T01:00:00Z", { "dreams/2026-10-20.md": "report\n" });
  return checkout;
}

type Session = { id: string; startedAt: string; provider?: "claude" | "codex"; reads?: string[]; indexes?: string[]; mistakes: string[] };

function dreamState(sessions: Session[], state = temp.make("hedge-dream-state-")) {
  const run = join(state, "2026-11-04");
  mkdirSync(join(run, "digests"), { recursive: true });
  mkdirSync(join(run, "findings"), { recursive: true });
  for (const session of sessions) {
    const digest = { machine: "devbox-1", provider: session.provider ?? "claude", session: session.id, cwd: "/x", repo: "app", model: "m", startedAt: session.startedAt, endedAt: session.startedAt, toolCalls: 1, skills: [], memoryReads: session.reads ?? [], memoryWrites: [], indexesLoaded: session.indexes ?? ["MEMORY.md"], tokens: 5, entries: [] };
    const findings = session.mistakes.map((topic) => ({ kind: "repeated-failure", topic, scope: "app", reach: "general", claim: "c", evidence: "e", memory: "", importance: 2 }));
    writeFileSync(join(run, "digests", `${session.id}.json`), JSON.stringify(digest));
    writeFileSync(join(run, "findings", `${session.id}.json`), JSON.stringify({ taskType: "fix", findings }));
  }
  return state;
}

const reader = (checkout: string) => async (args: string[]) => (await spawnGit(checkout, ...args)) + "\n";
const card = (checkout: string, sessions: Session[], at = now) => scorecardText(dreamState(sessions), checkout, reader(checkout), at);

test("recordRuns copies each analyzed session into the ledger without its text, and the scorecard counts a repeat on a remembered topic", async () => {
  const checkout = await memoryRepo();
  const state = temp.make("hedge-dream-state-");
  const run = join(state, "2026-10-28");
  mkdirSync(join(run, "digests"), { recursive: true });
  mkdirSync(join(run, "findings"), { recursive: true });
  const digest = { machine: "devbox-1", provider: "claude", session: "s-1", cwd: "/x", repo: "app", model: "m", startedAt: "2026-10-27T10:00:00Z", endedAt: "2026-10-27T11:00:00Z", toolCalls: 1, skills: [], memoryReads: [], memoryWrites: [], tokens: 5, entries: [{ at: "", role: "user", text: "secret words" }] };
  writeFileSync(join(run, "digests", "a.json"), JSON.stringify(digest));
  writeFileSync(join(run, "findings", "a.json"), JSON.stringify({ taskType: "fix", findings: [{ kind: "repeated-failure", topic: "test-first", scope: "app", reach: "general", claim: "c", evidence: "e", memory: "", importance: 2 }] }));
  expect(recordRuns(state, now)).toBe(1);
  expect(readFileSync(join(state, "ledger.json"), "utf8")).not.toContain("secret words");
  const text = await scorecardText(state, checkout, reader(checkout), now);
  expect(text).toContain(`| Week of | ${weekOf("2026-10-27").slice(5)} |`);
  expect(text).toContain("| 1. Repeat mistakes on remembered topics, per 100 sessions | 100.0 |");
  expect(text).toEndWith("**Paid off least**\n1. `tech/run-tests.md`: recurs although its index line was loaded, never opened (1): sharpen its index line\n");
  expect(text).not.toContain("holdout");
});

test("a commit's topics count only for the memory they name, and its other topics only for the memory its subject names", async () => {
  const { checkout, commit } = await gitRepo();
  await commit("Import the memory", "2026-10-01T00:00:00Z", index);
  await commit("Update: beta\n\nTopics: alpha, flaky-ci", "2026-10-10T00:00:00Z", { "alpha.md": "Alpha.\n", "beta.md": "Beta.\n" });
  const text = await card(checkout, [
    { id: "s-1", startedAt: "2026-10-27T10:00:00Z", mistakes: ["flaky-ci"] },
    { id: "s-2", startedAt: "2026-10-28T10:00:00Z", mistakes: ["alpha"] },
  ]);
  expect(text).toContain("`alpha.md`: recurs in sessions that got no index line for it (1)");
  expect(text).toContain("`beta.md`: recurs in sessions that got no index line for it (1)");
});

test("a commit that deletes the memory its subject names gives its topics to no other memory", async () => {
  const { checkout, commit } = await gitRepo();
  await commit("Import the memory", "2026-10-01T00:00:00Z", index);
  await commit("Add: two memories", "2026-10-05T00:00:00Z", { "alpha.md": "Alpha.\n", "beta.md": "Beta, see alpha.\n" });
  await commit("Delete: alpha\n\nTopics: alpha, flaky-ci", "2026-10-10T00:00:00Z", { "beta.md": "Beta.\n" }, { remove: ["alpha.md"] });
  const text = await card(checkout, [{ id: "s-1", startedAt: "2026-10-27T10:00:00Z", mistakes: ["alpha", "flaky-ci"] }]);
  expect(text).toContain("`beta.md`: not read in 31 days: prune it");
});

test("a read of a memory under a path it had before a rename or a move counts as a read of it", async () => {
  const { checkout, commit } = await gitRepo();
  await commit("Import the memory", "2026-10-01T00:00:00Z", index);
  await commit("Add: two memories", "2026-10-05T00:00:00Z", { "fleet-proof-traps.md": "Proofs need full SHAs.\n", "projects/fleet/relogin.md": "Log in again\nwith the old steps\nthat no longer apply\n" });
  await commit("memory: migrate fleet memories to hedge", "2026-10-10T00:00:00Z", { "projects/hedge/relogin.md": "Sign in headless\nthrough the secret card\nand restart the proxy\n" }, { rename: { "fleet-proof-traps.md": "hedge-proof-traps.md" }, remove: ["projects/fleet/relogin.md"] });
  const text = await card(checkout, [{ id: "s-1", startedAt: "2026-10-27T10:00:00Z", reads: ["fleet-proof-traps.md", "projects/fleet/relogin.md"], mistakes: ["fleet-proof-traps", "relogin"] }]);
  expect(text).toContain("`hedge-proof-traps.md`: recurs although read (1)");
  expect(text).toContain("`projects/hedge/relogin.md`: recurs although read (1)");
});

test("a read under an old path counts for the memory that holds that path now", async () => {
  const { checkout, commit } = await gitRepo();
  await commit("Import the memory", "2026-10-01T00:00:00Z", index);
  await commit("Add: old", "2026-10-05T00:00:00Z", { "old.md": "First lesson.\n" });
  await commit("Move: moved", "2026-10-10T00:00:00Z", {}, { rename: { "old.md": "moved.md" } });
  await commit("Add: old", "2026-10-12T00:00:00Z", { "old.md": "Another lesson\nwith its own words\n" });
  const text = await card(checkout, [{ id: "s-1", startedAt: "2026-10-27T10:00:00Z", reads: ["old.md"], mistakes: ["moved"] }]);
  expect(text).toContain("`moved.md`: recurs in sessions that got no index line for it (1)");
});

test("a session that started before a memory's commit, written in another time zone, is no repeat on it", async () => {
  const checkout = await memoryRepo();
  const text = await card(checkout, [{ id: "s-1", startedAt: "2026-10-20T00:30:00+01:00", mistakes: ["test-first"] }]);
  expect(text).toContain("| 1. Repeat mistakes on remembered topics, per 100 sessions | 0.0 |");
});

test("a memory folder imported through a merge has its start at the merge, and its memories count from there", async () => {
  const { checkout: repo, commit } = await gitRepo();
  const at = (date: string) => ({ ...gitEnv, GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date });
  await commit("Describe the repository", "2026-10-01T00:00:00Z", { "README.md": "# Notes\n" });
  await spawnGit(repo, "checkout", "--quiet", "-b", "import");
  await commit("Add: imported", "2026-10-02T00:00:00Z", { "memory/MEMORY.md": "# Memory\n", "memory/imported.md": "An old lesson.\n" });
  await spawnGit(repo, "checkout", "--quiet", "main");
  await spawnAsync(["git", "merge", "--quiet", "--no-ff", "-m", "context: move memory here", "import"], { cwd: repo, env: at("2026-10-14T00:00:00Z") });
  const checkout = join(repo, "memory");
  const text = await card(checkout, [
    { id: "s-1", startedAt: "2026-10-08T10:00:00Z", mistakes: ["imported"] },
    { id: "s-2", startedAt: "2026-10-15T10:00:00Z", mistakes: ["imported"] },
  ]);
  expect(text).toContain("| 1. Repeat mistakes on remembered topics, per 100 sessions | 100.0 | 100.0 |");
  expect(text).toContain("No memory has sessions before and after its merge yet.");
});

test("a memory that came with the import has no known start: its mistakes count as repeats in every week, and it has no before and after", async () => {
  const { checkout, commit } = await gitRepo();
  await commit("context: move notes and memory here", "2026-10-14T00:00:00Z", { ...index, "imported.md": "An old lesson.\n" });
  const text = await card(checkout, [
    { id: "s-1", startedAt: "2026-10-08T10:00:00Z", mistakes: ["imported"] },
    { id: "s-2", startedAt: "2026-10-15T10:00:00Z", mistakes: ["imported"] },
  ]);
  expect(text).toContain("| 1. Repeat mistakes on remembered topics, per 100 sessions | 100.0 | 100.0 |");
  expect(text).toContain("No memory has sessions before and after its merge yet.");
});

test("scorecard on a checkout of the memory repository names each memory by its path in the memory.subtree folder, so the sessions' reads match it", async () => {
  const home = temp.make("hedge-dream-home-");
  hubWithSubtree(home);
  const repo = join(home, ".agents/memory-repo");
  const { commit } = await gitRepo(repo);
  await commit("Import the memory", "2026-10-01T00:00:00Z", { "memory/MEMORY.md": "# Memory\n" });
  await commit("Add: run-tests", "2026-10-20T00:00:00Z", { "memory/run-tests.md": "Run them.\n" });
  dreamState([{ id: "s-1", startedAt: "2026-10-27T10:00:00Z", reads: ["run-tests.md"], mistakes: ["run-tests"] }], join(home, ".local/state/hedge/dream"));
  const { io, printed } = quietIo(home, { git: realGit });
  expect(await dreamCommand(["scorecard", repo], io)).toBe(0);
  expect(printed.join("\n")).toContain("1. `run-tests.md`: recurs although read (1)");
});

test("reach counts the sessions that opened a memory, and a memory a trigger once showed no longer counts as read", async () => {
  const checkout = await memoryRepo();
  const state = dreamState([{ id: "s-1", startedAt: "2026-10-27T10:00:00Z", reads: ["MEMORY.md", "tech/run-tests.md"], mistakes: [] }]);
  const shownByTrigger = { machine: "devbox-1", provider: "claude", repo: "app", startedAt: "2026-10-28T10:00:00Z", endedAt: "2026-10-28T10:00:00Z", memoryReads: [], memoryShown: ["tech/run-tests.md"], parts: {} };
  writeFileSync(join(state, "ledger.json"), JSON.stringify({ "claude:s-old": shownByTrigger }));
  const text = await scorecardText(state, checkout, reader(checkout), now);
  expect(text).toContain("| 2. Reach: sessions that opened a memory | 50% |");
});

test("a repeat on a memory that an index the session loaded lists is a miss of its index line, and one that no loaded index lists is unlisted", async () => {
  const { checkout, commit } = await gitRepo();
  await commit("Import the memory", "2026-10-01T00:00:00Z", index);
  await commit("Add: two memories", "2026-10-05T00:00:00Z", {
    "MEMORY.md": "# Memory\n- [App](projects/app/INDEX.md)\n",
    "projects/app/INDEX.md": "# app\n- [Deploys](deploys.md)\n",
    "projects/app/deploys.md": "Deploy on Tuesdays.\n",
    "projects/web/caching.md": "Clear the cache.\n",
  });
  const text = await card(checkout, [
    { id: "s-1", startedAt: "2026-10-27T10:00:00Z", provider: "codex", indexes: ["MEMORY.md", "projects/app/INDEX.md"], mistakes: ["deploys"] },
    { id: "s-2", startedAt: "2026-10-28T10:00:00Z", provider: "codex", indexes: ["MEMORY.md", "projects/app/INDEX.md"], mistakes: ["caching"] },
    { id: "s-3", startedAt: "2026-10-29T10:00:00Z", provider: "codex", indexes: ["MEMORY.md"], mistakes: [] },
    { id: "s-4", startedAt: "2026-10-30T10:00:00Z", provider: "codex", indexes: ["MEMORY.md"], mistakes: [] },
  ]);
  expect(text).toContain("|    Misses: covered, its index line loaded, unopened, per 100 sessions | 25.0 |");
  expect(text).toContain("|    Unlisted: covered, no line for it in what the session loaded, per 100 sessions | 25.0 |");
  expect(text).toContain("`projects/app/deploys.md`: recurs although its index line was loaded, never opened (1): sharpen its index line");
  expect(text).toContain("`projects/web/caching.md`: recurs in sessions that got no index line for it (1): list it, or move its line up, in an index those sessions load");
});

test("a memory that recurs both past its loaded index line and where no loaded index lists it gets the advice for each", async () => {
  const checkout = await memoryRepo();
  const text = await card(checkout, [
    { id: "s-1", startedAt: "2026-10-27T10:00:00Z", provider: "codex", indexes: ["MEMORY.md"], mistakes: ["test-first"] },
    { id: "s-2", startedAt: "2026-10-28T10:00:00Z", provider: "codex", indexes: [], mistakes: ["test-first"] },
  ]);
  expect(text).toContain("`tech/run-tests.md`: recurs although its index line was loaded, never opened (1): sharpen its index line; recurs in sessions that got no index line for it (1): list it, or move its line up, in an index those sessions load\n");
});

test("a session from before the ledger named its indexes misses a line of the MEMORY.md that Claude loads, has unknown exposure to the indexes the hook loads, and no line in another index", async () => {
  const { checkout, commit } = await gitRepo();
  await commit("Import the memory", "2026-10-01T00:00:00Z", index);
  await commit("Add: three memories", "2026-10-05T00:00:00Z", {
    "MEMORY.md": "# Memory\n- [Rule](rule.md)\n",
    "rule.md": "A rule.\n",
    "projects/web/INDEX.md": "# web\n- [Caching](caching.md)\n",
    "projects/web/caching.md": "Clear the cache.\n",
    "tech/INDEX.md": "# tech\n- [Ports](ports.md)\n",
    "tech/ports.md": "Free the port.\n",
  });
  const state = temp.make("hedge-dream-state-");
  const repeats = (topic: string) => ({ "a.json": [{ kind: "repeated-failure", reach: "general", memory: "", importance: 2, topic }] });
  const before = { machine: "devbox-1", provider: "codex", repo: "app", startedAt: "2026-10-27T10:00:00Z", endedAt: "2026-10-27T10:00:00Z", memoryReads: [] };
  writeFileSync(join(state, "ledger.json"), JSON.stringify({ "claude:s-1": { ...before, provider: "claude", parts: repeats("rule") }, "codex:s-2": { ...before, parts: repeats("caching") }, "codex:s-3": { ...before, parts: repeats("ports") } }));
  const text = await scorecardText(state, checkout, reader(checkout), now);
  expect(text).toContain("`rule.md`: recurs although its index line was loaded, never opened (1)");
  expect(text).toContain("`projects/web/caching.md`: recurs and was never opened, in sessions with no record of their indexes (1): check its index line");
  expect(text).toContain("`tech/ports.md`: recurs in sessions that got no index line for it (1)");
  expect(text).toContain("|    Misses: covered, its index line loaded, unopened, per 100 sessions | 33.3 |");
  expect(text).toContain("|    Unlisted: covered, no line for it in what the session loaded, per 100 sessions | 33.3 |");
});

test("a link counts as a loaded line only within what the session got: the hook's clip of an index, and the first 200 lines of MEMORY.md for Claude", async () => {
  const { checkout, commit } = await gitRepo();
  const lines = (count: number, text: string) => `- ${text}\n`.repeat(count);
  const memoryIndex = `# Memory\n- [Early](early.md)\n${lines(100, "x".repeat(200))}- [Late](late.md)\n${lines(100, "a short line")}- [Later](later.md)\n- [Early again](early.md)\n`;
  await commit("Import the memory", "2026-10-01T00:00:00Z", index);
  await commit("Add: three memories", "2026-10-05T00:00:00Z", { "MEMORY.md": memoryIndex, "early.md": "Early.\n", "late.md": "Late.\n", "later.md": "Later.\n" });
  const text = await card(checkout, [
    { id: "s-1", startedAt: "2026-10-27T10:00:00Z", provider: "codex", indexes: ["MEMORY.md"], mistakes: ["late"] },
    { id: "s-2", startedAt: "2026-10-28T10:00:00Z", provider: "claude", indexes: ["MEMORY.md"], mistakes: ["late"] },
    { id: "s-3", startedAt: "2026-10-29T10:00:00Z", provider: "claude", indexes: ["MEMORY.md"], mistakes: ["later"] },
    { id: "s-4", startedAt: "2026-10-30T10:00:00Z", provider: "codex", indexes: ["MEMORY.md"], mistakes: ["early"] },
  ]);
  expect(text).toContain("|    Misses: covered, its index line loaded, unopened, per 100 sessions | 50.0 |");
  expect(text).toContain("|    Unlisted: covered, no line for it in what the session loaded, per 100 sessions | 50.0 |");
  expect(text).toContain("`later.md`: recurs in sessions that got no index line for it (1)");
  expect(text).toContain("`early.md`: recurs although its index line was loaded, never opened (1)");
});

test("Claude gets the lines of MEMORY.md that end within its first 25,000 characters, and no line cut in two", async () => {
  const { checkout, commit } = await gitRepo();
  const memoryIndex = `# Memory\n${`- ${"é".repeat(242)}\n`.repeat(100)}- [Whole](whole.md)\n- [Cut](cut.md) ${"z".repeat(800)}\n`;
  await commit("Import the memory", "2026-10-01T00:00:00Z", index);
  await commit("Add: two memories", "2026-10-05T00:00:00Z", { "MEMORY.md": memoryIndex, "whole.md": "Whole.\n", "cut.md": "Cut.\n" });
  const text = await card(checkout, [
    { id: "s-1", startedAt: "2026-10-27T10:00:00Z", provider: "claude", indexes: ["MEMORY.md"], mistakes: ["whole"] },
    { id: "s-2", startedAt: "2026-10-28T10:00:00Z", provider: "claude", indexes: ["MEMORY.md"], mistakes: ["cut"] },
  ]);
  expect(text).toContain("`whole.md`: recurs although its index line was loaded, never opened (1)");
  expect(text).toContain("`cut.md`: recurs in sessions that got no index line for it (1)");
});

test("the week that trigger recall ended in splits at 11-27, and the scorecard says the columns on each side are separate series", async () => {
  const checkout = await memoryRepo();
  const text = await card(checkout, [
    { id: "s-1", startedAt: "2026-11-17T10:00:00Z", reads: ["tech/run-tests.md"], mistakes: [] },
    { id: "s-2", startedAt: "2026-11-24T10:00:00Z", reads: ["tech/run-tests.md"], mistakes: [] },
    { id: "s-3", startedAt: "2026-11-28T10:00:00Z", mistakes: [] },
  ], Date.parse("2026-12-01T04:00:00Z"));
  expect(text).toContain("| Week of | 11-27 | 11-23 | 11-16 |");
  expect(text).toContain("| 2. Reach: sessions that opened a memory | 0% | 100% | 100% |");
  expect(text).toContain("Trigger recall ended on 2026-11-27 (PostHog/hedge#367). The columns from 11-27 on are a new series: compare them only with each other.");
});

test("a scorecard with no column before 11-27 says nothing about trigger recall", async () => {
  const checkout = await memoryRepo();
  const text = await card(checkout, [{ id: "s-1", startedAt: "2026-12-01T10:00:00Z", mistakes: [] }], Date.parse("2026-12-08T04:00:00Z"));
  expect(text).toContain("| Week of | 11-30 |");
  expect(text).not.toContain("Trigger recall");
});
