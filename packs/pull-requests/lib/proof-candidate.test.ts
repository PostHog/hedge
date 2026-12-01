import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { checkout, cleanFixtures, reviewHead, settings, type Checkout } from "./proof-testing.ts";

afterEach(cleanFixtures);

const asRoot = process.getuid?.() === 0;

const decisions = (pr: Checkout) => join(pr.home, ".local/state/hedge/decisions.jsonl");
const gateResults = (pr: Checkout) => existsSync(decisions(pr))
  ? readFileSync(decisions(pr), "utf8").trim().split("\n").map((line) => JSON.parse(line)).filter((row) => row.type === "gate")
  : [];
const marksDirectory = (pr: Checkout) => join(pr.home, ".local/state/hedge/candidates/example/product/42");
const marks = (pr: Checkout) => existsSync(marksDirectory(pr)) ? readdirSync(marksDirectory(pr)).sort() : [];

async function onTrial() {
  const pr = await checkout();
  pr.env.HEDGE_SETTINGS = JSON.stringify({ ...settings, "pull-requests.gateOnCandidate": "on" });
  const head = await pr.commit("feature.txt", "new\n");
  await pr.hedge("require", "--none", "--reason", "docs only");
  return { pr, head };
}

test.each([["absent", undefined], ["off", "off"]])("with the setting %s, the gate runs on every head and nothing is marked", async (_, value) => {
  const pr = await checkout();
  pr.env.HEDGE_SETTINGS = JSON.stringify({ ...settings, "pull-requests.gateOnCandidate": value });
  await pr.commit("feature.txt", "new\n");
  await pr.hedge("require", "--none", "--reason", "docs only");
  await reviewHead(pr);
  await pr.hedge("candidate");
  expect((await pr.hedge("gate")).code).toBe(0);
  await pr.commit("feature.txt", "newer\n");
  const unmarked = await pr.hedge("gate");
  expect(unmarked.output).not.toContain("refused");
  expect(gateResults(pr).at(-1)).toMatchObject({ passed: false });
  expect((await pr.hedge("candidate")).output).toContain("pull-requests.gateOnCandidate is off");
  expect(existsSync(join(pr.home, ".local/state/hedge/candidates"))).toBe(false);
});

test("every gate on an unmarked head is refused with the mark command, the first one too, and shares no gate row", async () => {
  const { pr } = await onTrial();
  expect((await pr.hedge("gate")).output).toStartWith("gate: refused");
  await reviewHead(pr);
  expect((await pr.hedge("gate")).output).toStartWith("gate: refused");
  const refused = await pr.hedge("gate");
  expect(refused.code).toBe(1);
  expect(refused.output).toStartWith("gate: refused");
  expect(refused.output).toContain("hedge proof candidate");
  expect(JSON.parse((await pr.hedge("gate", "--json")).output)).toEqual({ code: 1, reason: expect.stringMatching(/^refused: .* is not a candidate\. .*hedge proof candidate/) });
  expect(gateResults(pr)).toEqual([]);
  expect(marks(pr)).toEqual([]);
});

test("a marked head gates, each gate shares its row in the decision ledger, and a later push needs its own mark", async () => {
  const { pr, head } = await onTrial();
  await reviewHead(pr);
  const mark = await pr.hedge("candidate");
  expect(mark.code).toBe(0);
  expect(mark.output).toContain(`candidate: ${head}`);
  expect((await pr.hedge("gate")).code).toBe(0);
  expect((await pr.hedge("gate")).code).toBe(0);
  expect(gateResults(pr).map(({ repository, pr: number, commit, passed, landed }) => ({ repository, pr: number, commit, passed, landed }))).toEqual([
    { repository: "example/product", pr: 42, commit: head, passed: true, landed: false },
    { repository: "example/product", pr: 42, commit: head, passed: true, landed: false },
  ]);
  pr.githubHead(head);
  const next = await pr.commit("feature.txt", "fixed\n");
  expect((await pr.hedge("gate")).output).toContain(`${next.slice(0, 7)} is not a candidate`);
  await expect(pr.hedge("candidate")).rejects.toThrow("Push it first");
  pr.githubHead(next);
  expect((await pr.hedge("candidate")).output).toContain(`candidate: ${next}`);
  expect((await pr.hedge("candidate")).code).toBe(0);
  expect(marks(pr)).toEqual([head, next].sort());
});

test("a mark refuses a commit given as an argument and names --commit, marking nothing", async () => {
  const { pr, head } = await onTrial();
  await expect(pr.hedge("candidate", head)).rejects.toThrow("--commit");
  expect(marks(pr)).toEqual([]);
});

test("a landed gate never reads the candidate setting, so a setting it cannot read does not stop it", async () => {
  const { pr } = await onTrial();
  await reviewHead(pr);
  pr.env.HEDGE_SETTINGS = JSON.stringify({ ...settings, "pull-requests.gateOnCandidate": true });
  pr.pullRequestState({ merged: true });
  const landed = await pr.hedge("gate", "--landed");
  expect(landed.output).not.toContain("gateOnCandidate");
  expect(landed.code).toBe(0);
});

test("a head that GitHub does not show as the PR's head cannot be a candidate", async () => {
  const { pr } = await onTrial();
  pr.githubHead("0".repeat(40));
  await expect(pr.hedge("candidate")).rejects.toThrow("Push it first");
  expect(marks(pr)).toEqual([]);
});

test("a landed gate is outside the trial: never refused on an open or merged PR, and its gate row says landed so the count can leave it out", async () => {
  const { pr, head } = await onTrial();
  await reviewHead(pr);
  expect((await pr.hedge("gate", "--landed")).output).not.toContain("refused");
  expect(marks(pr)).toEqual([]);
  await pr.hedge("candidate");
  await pr.hedge("gate");
  pr.pullRequestState({ merged: true });
  expect((await pr.hedge("gate", "--landed")).output).not.toContain("refused");
  expect(gateResults(pr).map(({ commit, landed }) => ({ commit, landed }))).toEqual([{ commit: head, landed: true }, { commit: head, landed: false }, { commit: head, landed: true }]);
});

test("a landed gate that waits for CI tags both of its gate rows as landed", async () => {
  const { pr, head } = await onTrial();
  await reviewHead(pr);
  pr.pullRequestState({ merged: true });
  pr.ci([{ name: "test", bucket: "pending" }]);
  pr.panel.onPause = async () => { pr.ci([{ name: "test", bucket: "pass" }]); };
  expect((await pr.hedge("gate", "--landed", "--wait", "10")).output).not.toContain("refused");
  expect(gateResults(pr).map(({ commit, passed, landed }) => ({ commit, passed, landed }))).toEqual([{ commit: head, passed: false, landed: true }, { commit: head, passed: expect.any(Boolean), landed: true }]);
});

test.skipIf(asRoot)("a mark that cannot be written leaves the head unmarked and no temporary file", async () => {
  const { pr } = await onTrial();
  await reviewHead(pr);
  mkdirSync(marksDirectory(pr), { recursive: true });
  chmodSync(marksDirectory(pr), 0o500);
  try { await expect(pr.hedge("candidate")).rejects.toThrow("EACCES"); } finally { chmodSync(marksDirectory(pr), 0o700); }
  expect(marks(pr)).toEqual([]);
  expect((await pr.hedge("gate")).output).toStartWith("gate: refused");
});

test("a mark that cannot be renamed into place leaves no temporary file, and a mark path that is not a file is no candidate", async () => {
  const { pr, head } = await onTrial();
  await reviewHead(pr);
  mkdirSync(join(marksDirectory(pr), head, "inside"), { recursive: true });
  await expect(pr.hedge("candidate")).rejects.toThrow();
  expect(marks(pr)).toEqual([head]);
  expect((await pr.hedge("gate")).output).toStartWith("gate: refused");
});

test("a mark path that links to another head's mark is no candidate", async () => {
  const { pr, head } = await onTrial();
  await reviewHead(pr);
  await pr.hedge("candidate");
  pr.githubHead(head);
  const next = await pr.commit("feature.txt", "fixed\n");
  symlinkSync(join(marksDirectory(pr), head), join(marksDirectory(pr), next));
  expect((await pr.hedge("gate")).output).toStartWith("gate: refused");
});

test.skipIf(asRoot)("an unreadable marks directory fails the gate on the trial and never touches a landed gate's proof fingerprint", async () => {
  const { pr } = await onTrial();
  await reviewHead(pr);
  await pr.hedge("candidate");
  expect((await pr.hedge("gate")).code).toBe(0);
  const shared = gateResults(pr);
  chmodSync(marksDirectory(pr), 0);
  try {
    const gate = await pr.hedge("gate");
    expect(gate.code).toBe(1);
    expect(gate.output).toContain("EACCES");
    expect(gateResults(pr)).toEqual(shared);
    pr.pullRequestState({ merged: true });
    expect((await pr.hedge("gate", "--landed")).code).toBe(0);
  } finally { chmodSync(marksDirectory(pr), 0o700); }
});

test.skipIf(asRoot)("marks and an unreadable marks directory leave a saved pass and its merge card current", async () => {
  const { pr } = await onTrial();
  await reviewHead(pr);
  pr.env.HEDGE_HANDLERS = undefined;
  await pr.hedge("candidate");
  expect((await pr.hedge("gate")).code).toBe(0);
  await pr.hedge("receipt");
  expect(pr.githubBody()).toContain("**Merge card:**");
  await pr.hedge("candidate");
  expect((await pr.hedge("receipt")).output.split("\n").at(-1)).toBe("receipt current");
  chmodSync(marksDirectory(pr), 0);
  try {
    expect((await pr.hedge("receipt")).output.split("\n").at(-1)).toBe("receipt current");
  } finally { chmodSync(marksDirectory(pr), 0o700); }
  expect(pr.githubBody()).toContain("**Merge card:**");
});

test("a gate under another spelling of the repository is admitted on the PR's mark and reaches its proof checks", async () => {
  const { pr, head } = await onTrial();
  await reviewHead(pr);
  await pr.hedge("candidate");
  const gate = await pr.hedge("gate", "--repo", "Example/Product", "--pr", "42");
  expect(gate.output).toContain(`head: ${head.slice(0, 7)} is the PR's head on GitHub`);
  expect(gate.output).not.toContain("refused");
});

test("a repository name that leaves the marks directory touches no trial state, and the mark refuses it", async () => {
  const { pr } = await onTrial();
  await expect(pr.hedge("candidate", "--repo", "../../escape", "--pr", "42")).rejects.toThrow("Invalid repository ../../escape");
  expect(existsSync(join(pr.home, ".local/state/hedge/candidates"))).toBe(false);
  const gate = await pr.hedge("gate", "--repo", "../../escape", "--pr", "42").catch((error: Error) => ({ code: 1, output: error.message }));
  expect(gate.output).toContain("Invalid repository ../../escape");
  expect(gate.output).not.toContain("refused");
  expect(existsSync(join(pr.home, ".local/state/hedge/escape"))).toBe(false);
  expect(existsSync(join(pr.home, ".local/state/escape"))).toBe(false);
});
