import { afterEach, expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { checkout, cleanFixtures, hubAt, reviewHead, settings, verdict, type Checkout } from "./proof-testing.ts";

afterEach(cleanFixtures);

const pullRead = "api repos/example/product/pulls/42";
const lastLine = (output: string) => output.split("\n").at(-1);
const ciLine = (output: string) => output.split("\n").find((line) => line.startsWith("ci: "));
const githubOf = (pr: Checkout) => join(dirname(pr.home), "github");

async function reviewed() {
  const pr = await checkout();
  await pr.commit("feature.ts", "export const greet = (name: string) => `hi ${name}`;\n");
  await reviewHead(pr);
  await pr.hedge("require", "--none", "--reason", "docs only");
  return pr;
}

async function withTestCommits(pr: Checkout) {
  await pr.commit("feature.test.ts", "expect(greet(\"a\")).toBe(\"hi a\");\n");
  await pr.commit("feature.test.ts", "expect(greet(\"b\")).toBe(\"hi b\");\n");
  await pr.commit("feature.test.ts", "expect(greet(\"c\")).toBe(\"hi c\");\n");
}

async function withReverts(pr: Checkout, count: number) {
  for (let step = 0; step < count; step++) {
    await pr.commit("farewell.ts", `export const farewell = "bye ${step}";\n`);
    await pr.git("revert", "--no-edit", "HEAD");
  }
}

function onPullRead(pr: Checkout, read: number, change: string) {
  const github = githubOf(pr);
  const step = (at: number) => at === read ? change : `cp "${github}/step-${at + 1}" "${github}/while-reading"`;
  for (let at = 2; at <= read; at++) writeFileSync(join(github, `step-${at}`), step(at));
  pr.whileGithubReadsPull(step(1));
}

async function gateCalls(pr: Checkout, ...args: string[]) {
  const before = pr.githubCalls().length;
  const gate = await pr.hedge("gate", ...args);
  return { ...gate, calls: pr.githubCalls().slice(before) };
}

test("one gate reads the PR from GitHub once up front, once after CI, and once after the judge, however many commits it carries the review across", async () => {
  const pr = await reviewed();
  await withTestCommits(pr);

  const gate = await gateCalls(pr);

  expect(gate.code).toBe(0);
  expect(gate.output).toContain("review: final read carried from");
  expect(gate.calls.filter((call) => call === pullRead)).toHaveLength(3);
});

test("a gate reads the PR as often across three reverts of PR commits as across one", async () => {
  const pr = await reviewed();
  await withReverts(pr, 1);
  const one = await gateCalls(pr);
  await withReverts(pr, 2);
  const three = await gateCalls(pr);

  expect([one.code, three.code]).toEqual([0, 0]);
  expect(three.output).toContain("revert of a PR commit");
  expect([one, three].map((gate) => gate.calls.filter((call) => call === pullRead).length)).toEqual([3, 3]);
});

test("--wait reads the PR afresh after CI finishes, so a draft that turned ready waits on the checks a ready PR needs", async () => {
  const pr = await reviewed();
  pr.env.HEDGE_SETTINGS = JSON.stringify({ ...settings, "pull-requests.draftSkippedChecks": "example/product=Backend / Test results" });
  pr.pullRequestState({ draft: true });
  pr.required("main", [{ context: "Backend / Test results", integration_id: 7 }, { context: "Backend / Gate" }]);
  pr.ci([{ name: "Backend / Gate", bucket: "pending", app: 9 }]);
  pr.panel.onPause = async (ms = 0) => {
    pr.clock.now = new Date(pr.clock.now.getTime() + ms);
    pr.ci([{ name: "Backend / Gate", bucket: "pass", app: 9 }]);
    pr.pullRequestState({ draft: false });
  };

  const gate = await pr.hedge("gate", "--wait", "2");

  expect(gate.code).toBe(75);
  expect(ciLine(gate.output)).toBe("ci: pending, required not reported yet: Backend / Test results");
});

const drifts: [string, (github: string) => string, string][] = [
  ["a new base branch", (github) => `echo release > "${github}/base"`, "base branch"],
  ["a turn to draft", (github) => `touch "${github}/draft"`, "draft state"],
  ["the no-ci label", (github) => `mv "${github}/labels-next" "${github}/labels-42"`, "no-ci label"],
  ["a close", (github) => `touch "${github}/closed-42"`, "state"],
  ["a merge", (github) => `touch "${github}/merged-42"`, "state and merge time"],
  ["a new default branch", (github) => `echo trunk > "${github}/default-branch"`, "default branch"],
];

test.each(drifts)("%s on GitHub while the gate reads CI fails the gate at the same head and asks for a new run", async (_, change, fields) => {
  const pr = await reviewed();
  const github = githubOf(pr);
  writeFileSync(join(github, "labels-next"), JSON.stringify([{ id: 1, name: "No-CI", color: "ededed", default: false }]));
  onPullRead(pr, 2, change(github));

  const gate = await pr.hedge("gate");

  expect(gate.code).toBe(1);
  expect(lastLine(gate.output)).toBe(`gate: fail (exit 1): pr: the PR's ${fields} changed on GitHub while the gate read CI; run the gate again`);
});

function whileJudging(pr: Checkout, change: string) {
  pr.env.HEDGE_PROOF_JUDGE = `cat >/dev/null; ${change}; echo '${verdict()}'`;
}

test("a new base branch on GitHub while the judge runs fails the gate at the same head", async () => {
  const pr = await reviewed();
  whileJudging(pr, `echo release > "${githubOf(pr)}/base"`);

  const gate = await pr.hedge("gate", "--json");

  expect(gate.code).toBe(1);
  expect(JSON.parse(gate.output)).toMatchObject({
    reason: "pr: the PR's base branch changed on GitHub while the judge ran; run the gate again",
    head: { state: "pushed" },
  });
  expect(JSON.parse(gate.output).decisions).toBeUndefined();
});

test("a push while the judge runs fails the gate and marks the head as moved", async () => {
  const pr = await reviewed();
  whileJudging(pr, `echo ${"b".repeat(40)} > "${githubOf(pr)}/head"`);
  const line = "head: the PR head moved to bbbbbbb while the judge ran; run the gate again";

  const gate = await pr.hedge("gate", "--json");

  expect(gate.code).toBe(1);
  expect(JSON.parse(gate.output)).toMatchObject({ reason: line, head: { state: "missing", line } });
  expect(JSON.parse(gate.output).decisions).toBeUndefined();
});

test("a gate that cannot read the PR forgets an earlier pass at the same head", async () => {
  const pr = await reviewed();
  const report = async () => (await pr.decide("report", "--pr", "example/product#42")).output;
  expect((await pr.hedge("gate")).code).toBe(0);
  const passed = await report();
  pr.pullRequestState({ unreadable: "gh: Bad Gateway (HTTP 502)" });

  expect((await pr.hedge("gate")).code).toBe(1);
  rmSync(join(githubOf(pr), "pull-error-42"));

  expect(passed).not.toContain("the gate has not run at HEAD");
  expect(await report()).toContain("the gate has not run at HEAD");
});

test("a merge of the base at HEAD fails on its head when the gate's first read of the PR fails, though a later read would pass", async () => {
  const pr = await reviewed();
  await pr.advanceBase("base.txt", "base\n");
  await pr.git("merge", "-q", "--no-edit", "origin/main");
  pr.pullRequestState({ unreadable: "gh: Bad Gateway (HTTP 502)" });
  onPullRead(pr, 2, `rm -f "${githubOf(pr)}/pull-error-42"`);

  const gate = await pr.hedge("gate");

  expect(gate.code).toBe(1);
  expect(lastLine(gate.output)).toBe("gate: fail (exit 1): head: cannot read the PR head on GitHub (gh api repos/example/product/pulls/42 failed (gh: Bad Gateway (HTTP 502)))");
});

test("a PR the gate cannot read fails on its head, and the gate asks GitHub for it only once", async () => {
  const pr = await reviewed();
  await withTestCommits(pr);
  pr.pullRequestState({ unreadable: "gh: Bad Gateway (HTTP 502)" });

  const gate = await gateCalls(pr);

  expect(gate.code).toBe(1);
  expect(lastLine(gate.output)).toBe("gate: fail (exit 1): head: cannot read the PR head on GitHub (gh api repos/example/product/pulls/42 failed (gh: Bad Gateway (HTTP 502)))");
  expect(gate.calls.filter((call) => call === pullRead)).toHaveLength(1);
});

function pausedOnLedgerAfterPullRead(pr: Checkout) {
  hubAt(pr);
  const served = pr.hub.ssh!;
  const from = pr.githubCalls().length;
  let release = () => {};
  let reached = () => {};
  const resumed = new Promise<void>((resolve) => { release = resolve; });
  const waiting = new Promise<void>((resolve) => { reached = resolve; });
  let paused = false;
  pr.hub.ssh = async (host, command, stdin) => {
    if (!paused && stdin === undefined && pr.githubCalls().slice(from).includes(pullRead)) {
      paused = true;
      reached();
      await resumed;
    }
    return served(host, command, stdin);
  };
  return { waiting, release };
}

const later = (pr: Checkout) => { pr.clock.now = new Date(pr.clock.now.getTime() + 60_000); };
const reportOf = async (pr: Checkout) => (await pr.decide("report", "--pr", "example/product#42")).output;

test("an older gate that cannot read the PR leaves the pass of a newer gate at the same head", async () => {
  const pr = await reviewed();
  pr.pullRequestState({ unreadable: "gh: Bad Gateway (HTTP 502)" });
  const ledger = pausedOnLedgerAfterPullRead(pr);
  const older = pr.hedge("gate");
  await ledger.waiting;
  rmSync(join(githubOf(pr), "pull-error-42"));
  later(pr);
  const newer = await pr.hedge("gate");
  later(pr);
  ledger.release();

  expect([(await older).code, newer.code]).toEqual([1, 0]);
  expect(await reportOf(pr)).toContain("its proofs pass");
});

test("an older gate that passes leaves the failure of a newer gate at the same head", async () => {
  const pr = await reviewed();
  pr.ci([{ name: "test", bucket: "pass" }]);
  const ledger = pausedOnLedgerAfterPullRead(pr);
  const older = pr.hedge("gate");
  await ledger.waiting;
  pr.ci([{ name: "test", bucket: "fail" }]);
  later(pr);
  const newer = await pr.hedge("gate");
  pr.ci([{ name: "test", bucket: "pass" }]);
  later(pr);
  ledger.release();

  expect([(await older).code, newer.code]).toEqual([0, 1]);
  expect(await reportOf(pr)).toContain("its proofs are not shown to pass");
});

const spent = [
  ["403", "gh: API rate limit exceeded for user ID 1. If you reach out to GitHub Support for help, please include the request ID 0000:0000:0000000:0000000:00000000 and timestamp 2026-10-25 12:00:00 UTC. (HTTP 403)"],
  ["429", "gh: API rate limit exceeded for installation ID 1. (HTTP 429)"],
];

test.each(spent)("a spent REST quota (HTTP %s) fails the gate with exit 1 and names when the quota resets", async (_, error) => {
  const pr = await reviewed();
  pr.pullRequestState({ unreadable: error });
  pr.rateLimit({ reset: 1792933200 });

  const gate = await gateCalls(pr);

  expect(gate.code).toBe(1);
  expect(lastLine(gate.output)).toBe(`gate: fail (exit 1): head: cannot read the PR head on GitHub (gh api repos/example/product/pulls/42 failed (${error}; GitHub's REST rate limit resets at 2026-10-25T13:00:00.000Z))`);
  expect(gate.calls.filter((call) => call === "api rate_limit")).toHaveLength(1);
});

const quota = "gh: API rate limit exceeded for user ID 1. (HTTP 403)";
const resetNote = "GitHub's REST rate limit resets at 2026-10-25T13:00:00.000Z";

test.each(["check-runs", "statuses"] as const)("a spent REST quota on the %s of CI fails the gate with exit 1 and names when the quota resets", async (kind) => {
  const pr = await reviewed();
  pr.checksError(kind, quota);
  pr.rateLimit({ reset: 1792933200 });

  const gate = await pr.hedge("gate");

  expect(gate.code).toBe(1);
  expect(lastLine(gate.output)).toStartWith(`gate: fail (exit 1): ci: unknown, gh api ${kind} failed (${quota}; ${resetNote})`);
});

test("a spent REST quota on the base branch's rulesets fails the gate with exit 1 and names when the quota resets", async () => {
  const pr = await reviewed();
  pr.required("main", { error: quota });
  pr.rateLimit({ reset: 1792933200 });

  const gate = await pr.hedge("gate");

  expect(gate.code).toBe(1);
  expect(lastLine(gate.output)).toStartWith(`gate: fail (exit 1): ci: unknown, cannot read the rulesets of main over REST (${quota}; ${resetNote})`);
});

test("a spent REST quota whose window reset before the lookup says requests are available again", async () => {
  const pr = await reviewed();
  pr.pullRequestState({ unreadable: quota });
  pr.rateLimit({ reset: 1792933200, remaining: 4999 });

  const gate = await pr.hedge("gate");

  expect(gate.code).toBe(1);
  expect(lastLine(gate.output)).toBe(`gate: fail (exit 1): head: cannot read the PR head on GitHub (gh api repos/example/product/pulls/42 failed (${quota}; GitHub's REST rate limit has requests again))`);
});

test("a spent REST quota whose reset GitHub cannot name still fails the gate with exit 1", async () => {
  const pr = await reviewed();
  const error = "gh: API rate limit exceeded for user ID 1. (HTTP 403)";
  pr.pullRequestState({ unreadable: error });
  pr.rateLimit({ error: "gh: Bad Gateway (HTTP 502)" });

  const gate = await pr.hedge("gate");

  expect(gate.code).toBe(1);
  expect(lastLine(gate.output)).toBe(`gate: fail (exit 1): head: cannot read the PR head on GitHub (gh api repos/example/product/pulls/42 failed (${error}))`);
});

test("a 403 that is no rate limit asks GitHub for no quota", async () => {
  const pr = await reviewed();
  pr.pullRequestState({ unreadable: "gh: Resource not accessible by integration (HTTP 403)" });
  pr.rateLimit({ reset: 1792933200 });

  const gate = await gateCalls(pr);

  expect(gate.code).toBe(1);
  expect(lastLine(gate.output)).toBe("gate: fail (exit 1): head: cannot read the PR head on GitHub (gh api repos/example/product/pulls/42 failed (gh: Resource not accessible by integration (HTTP 403)))");
  expect(gate.calls).not.toContain("api rate_limit");
});
