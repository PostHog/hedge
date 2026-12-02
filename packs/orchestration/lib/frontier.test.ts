import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runFrontier } from "./frontier.ts";
import { fakeGitHub, fixtureFetchers, hedgeMachine, issueNode, runHedge, runPackCommand, type GitHubFixture } from "./testing.ts";
import type { IssueNode } from "./wayfinder.ts";

const cleanups: string[] = [];
afterEach(async () => {
  for (const directory of cleanups.splice(0)) await rm(directory, { recursive: true, force: true });
});

async function temporaryHome(): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), "hedge-frontier-"));
  cleanups.push(home);
  return home;
}

function mapFixture(repository: string, number = 1): GitHubFixture {
  const epic = issueNode(repository, 6, { title: "Epic", children: [issueNode(repository, 7, { title: "Draft schema" })] });
  const children: IssueNode[] = [
    issueNode(repository, 2, { title: "Pick a store", labels: ["wayfinder:grilling"] }),
    issueNode(repository, 3, {
      title: "Build the store",
      blockedBy: [{ number: 2, state: "OPEN", repository }, { number: 7, state: "OPEN", repository: "globex/core" }, { number: 8, state: "CLOSED", repository }],
    }),
    issueNode(repository, 4, { title: "Wire the API", assignees: ["ada"] }),
    issueNode(repository, 5, { title: "Choose a name", assignees: ["ada"], labels: ["wayfinder:grilling", "wayfinder:awaiting-human"] }),
    { ...epic, children: [] },
    issueNode(repository, 8, { title: "Spike", state: "CLOSED" }),
  ];
  return { issues: [issueNode(repository, number, { title: "Ship the maps", labels: ["wayfinder:map"], children }), epic] };
}

const expected = (repository: string, number = 1) => [
  `Map ${repository}#${number}: Ship the maps (6 open, 1 closed)`,
  "",
  "Frontier, open, unblocked, and unclaimed, in map order:",
  "  #2 grilling: Pick a store",
  "  #6 task: Epic",
  "  #7 task: Draft schema (under #6)",
  "Claimed:",
  "  #4 task @ada: Wire the API",
  "Parked, awaiting the human:",
  "  #5 grilling @ada: Choose a name",
  "Blocked:",
  "  #3 task: Build the store (blocked by #2, globex/core#7)",
  "Closed: #8",
].join("\n");

const noTracker = () => "";

test("hedge frontier sorts a map's open tickets into frontier, claimed, parked, and blocked", async () => {
  const lines: string[] = [];

  const code = await runFrontier(["https://github.com/acme/maps/issues/1"], { ...fixtureFetchers(mapFixture("acme/maps")), tracker: noTracker, print: (line) => lines.push(line) });

  expect(lines.join("\n")).toBe(expected("acme/maps"));
  expect(code).toBe(0);
});

test("hedge frontier says none when the frontier is empty", async () => {
  const repository = "acme/maps";
  const fixture = { issues: [issueNode(repository, 1, { title: "Done map", children: [issueNode(repository, 2, { assignees: ["ada"] })] })] };
  const lines: string[] = [];

  await runFrontier(["acme/maps#1"], { ...fixtureFetchers(fixture), tracker: noTracker, print: (line) => lines.push(line) });

  expect(lines.join("\n")).toBe(["Map acme/maps#1: Done map (1 open, 0 closed)", "", "Frontier, open, unblocked, and unclaimed, in map order:", "  none", "Claimed:", "  #2 task @ada: Ticket 2"].join("\n"));
});

test("hedge frontier runs as a pack command and finds a bare map number on the tracker from the settings", async () => {
  for (const tracker of ["acme/maps", "globex/plans"]) {
    const home = await temporaryHome();
    const bin = await fakeGitHub(home, mapFixture(tracker));

    const result = await runPackCommand("frontier", ["#1"], { HOME: home, PATH: `${bin}:${Bun.env.PATH}`, HEDGE_SETTINGS: JSON.stringify({ "orchestration.tracker": tracker }) });

    expect(result).toEqual({ stdout: `${expected(tracker)}\n`, stderr: "", code: 0 });
    expect((await readFile(join(bin, "calls.log"), "utf8")).split("\n").filter(Boolean)).toEqual([`${tracker}#1`, `${tracker}#6`]);
  }
});

test("hedge frontier refuses a bad map, and a bare number when no tracker is set", async () => {
  const io = { ...fixtureFetchers({ issues: [] }), tracker: noTracker, print: () => {} };
  const usage = "Usage: hedge frontier <map URL | owner/repo#number | number>";
  await expect(runFrontier([], io)).rejects.toThrow(usage);
  await expect(runFrontier(["acme/maps#1", "extra"], io)).rejects.toThrow(usage);
  await expect(runFrontier(["not a map"], io)).rejects.toThrow(usage);
  await expect(runFrontier(["12"], io)).rejects.toThrow("Set orchestration.tracker to the owner/repo that holds your maps, or name the map as owner/repo#number.");
  await expect(runFrontier(["#12"], { ...io, tracker: () => "maps" })).rejects.toThrow("orchestration.tracker is maps, not an owner/repo.");

  const home = await temporaryHome();
  const result = await runPackCommand("frontier", ["#1"], { HOME: home, HEDGE_SETTINGS: JSON.stringify({ "orchestration.tracker": "" }) });
  expect(result).toEqual({ stdout: "", stderr: "hedge: Set orchestration.tracker to the owner/repo that holds your maps, or name the map as owner/repo#number.\n", code: 1 });
});

test("hedge frontier 12 runs through hedge with the tracker that the profile sets", async () => {
  const home = await temporaryHome();
  await hedgeMachine(home, { "orchestration.tracker": "acme/maps" });
  const bin = await fakeGitHub(home, mapFixture("acme/maps", 12));

  const result = await runHedge(["frontier", "12"], { HOME: home, PATH: `${bin}:${Bun.env.PATH}` });

  expect(result).toEqual({ stdout: `${expected("acme/maps", 12)}\n`, stderr: "", code: 0 });
  expect((await readFile(join(bin, "calls.log"), "utf8")).split("\n")[0]).toBe("acme/maps#12");
});

test("hedge frontier 12 finds the map on the profile repo's GitHub origin when no tracker is set", async () => {
  const home = await temporaryHome();
  await hedgeMachine(home, {}, "git@github.com:globex/hedge-profile.git");
  const bin = await fakeGitHub(home, mapFixture("globex/hedge-profile", 12));

  const result = await runHedge(["frontier", "12"], { HOME: home, PATH: `${bin}:${Bun.env.PATH}` });

  expect(result).toEqual({ stdout: `${expected("globex/hedge-profile", 12)}\n`, stderr: "", code: 0 });
});

test("hedge frontier 12 asks for the tracker when the profile repo has no GitHub origin", async () => {
  const home = await temporaryHome();
  await hedgeMachine(home, {}, "https://git.example.test/acme/hedge-profile.git");

  const result = await runHedge(["frontier", "12"], { HOME: home });

  expect(result).toEqual({ stdout: "", stderr: "hedge: Set orchestration.tracker to the owner/repo that holds your maps, or name the map as owner/repo#number.\n", code: 1 });
});

test("hedge frontier notes on each ready ticket that the default branch of the code repo is red, and which checks failed", async () => {
  const lines: string[] = [];
  const readMain = async () => ({ repository: "acme/app", branch: "main", sha: "abc1234def", failed: ["test", "lint"] });

  await runFrontier(["acme/maps#1"], { ...fixtureFetchers(mapFixture("acme/maps")), readMain, tracker: noTracker, print: (line) => lines.push(line) });

  expect(lines.join("\n")).toBe(expected("acme/maps")
    .replace("#2 grilling: Pick a store", "#2 grilling: Pick a store (main red at abc1234: test, lint)")
    .replace("#6 task: Epic", "#6 task: Epic (main red at abc1234: test, lint)")
    .replace("#7 task: Draft schema (under #6)", "#7 task: Draft schema (under #6, main red at abc1234: test, lint)"));
});

test("hedge frontier says when it cannot read the checks of the default branch, and still lists the map", async () => {
  const lines: string[] = [];
  const readMain = async () => ({ repository: "acme/app", unread: "gh api failed: HTTP 403: API rate limit exceeded" });

  await runFrontier(["acme/maps#1"], { ...fixtureFetchers(mapFixture("acme/maps")), readMain, tracker: noTracker, print: (line) => lines.push(line) });

  expect(lines.join("\n")).toBe(expected("acme/maps").replace("\n\n", "\nCould not read the checks of acme/app's default branch: gh api failed: HTTP 403: API rate limit exceeded\n\n"));
});

test("hedge frontier reads the code repo from the map's Code repo line, and its default branch's newest check runs over REST", async () => {
  const home = await temporaryHome();
  const run = (id: number, name: string, conclusion: string | null, status = "completed") => ({ id, name, status, conclusion, head_sha: "abc1234def" });
  const fixture: GitHubFixture = {
    ...mapFixture("acme/maps"),
    discussions: { "acme/maps#1": { body: "Goal.\n## Notes\n- Code repo: `acme/app`", comments: [] } },
    checks: { "acme/app": [run(1, "test", "failure"), run(2, "test", "success"), run(3, "lint", "timed_out"), run(4, "deploy", "skipped"), run(5, "slow", null, "in_progress"), run(6, "Analyze", "cancelled")] },
  };
  const bin = await fakeGitHub(home, fixture);

  const result = await runPackCommand("frontier", ["acme/maps#1"], { HOME: home, PATH: `${bin}:${Bun.env.PATH}` });

  expect(result.stdout).toContain("  #2 grilling: Pick a store (main red at abc1234: lint)\n");
  expect(result.stdout).toContain("  #4 task @ada: Wire the API\n");
  expect((await readFile(join(bin, "rest.log"), "utf8")).split("\n").filter(Boolean)).toEqual(["repos/acme/maps/issues/1", "repos/acme/app", "repos/acme/app/commits/main/check-runs?per_page=100"]);
});

test("hedge frontier checks the map's own repo when the map names no code repo, and adds nothing while it is green", async () => {
  const home = await temporaryHome();
  const bin = await fakeGitHub(home, { ...mapFixture("acme/maps"), checks: { "acme/maps": [{ id: 1, name: "test", status: "completed", conclusion: "success", head_sha: "abc1234def" }] } });

  const result = await runPackCommand("frontier", ["acme/maps#1"], { HOME: home, PATH: `${bin}:${Bun.env.PATH}` });

  expect(result).toEqual({ stdout: `${expected("acme/maps")}\n`, stderr: "", code: 0 });
  expect((await readFile(join(bin, "rest.log"), "utf8")).split("\n").filter(Boolean)).toEqual(["repos/acme/maps/issues/1", "repos/acme/maps", "repos/acme/maps/commits/main/check-runs?per_page=100"]);
});
