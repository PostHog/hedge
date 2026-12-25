import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { mergeGate } from "../../guards/hooks/merge-gate.ts";
import { debugSettings, logsWhenDebugging } from "../../../src/testing/debug-gh.ts";
import { ledgerRoot } from "./proof-store.ts";
import { checkout, cleanFixtures, graded, hubAt, reviewHead, verdict } from "./proof-testing.ts";

afterEach(cleanFixtures);

async function reviewed() {
  const pr = await checkout();
  const head = await pr.commit("feature.txt", "new\n");
  await reviewHead(pr);
  await pr.hedge("require", "--none", "--reason", "docs only");
  return { pr, head };
}

const lastLine = (output: string) => output.split("\n").at(-1);

test("a gate that misses its review names the missing check on its last line", async () => {
  const pr = await checkout();
  await pr.commit("feature.txt", "new\n");
  await pr.hedge("require", "--none", "--reason", "docs only");
  const gate = await pr.hedge("gate");
  expect(gate.code).toBe(1);
  expect(lastLine(gate.output)).toStartWith("gate: fail (exit 1): review: no finished panel round on the PR. ");
});

test("a gate held only by a gap names the gap on its last line", async () => {
  const { pr } = await reviewed();
  pr.ci([{ name: "test", bucket: "fail" }]);
  await pr.hedge("gap", "--kind", "ci", "--reason", "Fork CI cannot create its token");
  const gate = await pr.hedge("gate");
  expect(gate.code).toBe(3);
  expect(lastLine(gate.output)).toStartWith("gate: fail (exit 3): ci: red, failing: test; ");
  expect(lastLine(gate.output)).toContain("Fork CI cannot create its token");
});

test("a failing judge names the question it failed on the gate's last line", async () => {
  const { pr } = await reviewed();
  pr.env.HEDGE_PROOF_JUDGE = `cat >/dev/null; echo '${verdict({ proof: { verdict: "fail", reason: "No evidence shows the greeting", citations: [] } })}'`;
  const gate = await pr.hedge("gate");
  expect(gate.code).toBe(1);
  expect(lastLine(gate.output)).toBe("gate: fail (exit 1): judge proof: fail: No evidence shows the greeting");
});

test("a judge reason with a line break still ends the gate in one verdict line", async () => {
  const { pr } = await reviewed();
  pr.env.HEDGE_PROOF_JUDGE = `cat >/dev/null; echo '${verdict({ proof: { verdict: "fail", reason: "No evidence shows the greeting\\nnor its reply", citations: [] } })}'`;
  const gate = await pr.hedge("gate");
  expect(gate.code).toBe(1);
  expect(lastLine(gate.output)).toBe("gate: fail (exit 1): judge proof: fail: No evidence shows the greeting nor its reply");
});

test("an unavailable judge names its cause on the gate's last line", async () => {
  const { pr } = await reviewed();
  pr.env.HEDGE_PROOF_JUDGE = "cat >/dev/null; echo 'not json'";
  const gate = await pr.hedge("gate");
  expect(gate.code).toBe(1);
  expect(lastLine(gate.output)).toBe("gate: fail (exit 1): judge: unavailable (unparseable answer: not json)");
});

test("a gate that throws prints the error as its last line on stdout and exits 1", async () => {
  const { pr } = await reviewed();
  rmSync(join(pr.home, ".agents/guides/coding-standards.md"));
  const gate = await pr.hedge("gate");
  expect(gate.code).toBe(1);
  expect(lastLine(gate.output)).toBe("gate: fail (exit 1): ~/.agents/guides/coding-standards.md is missing or empty; it holds the coding standards to review against");
});

test("a gate that cannot find its commit prints why on stdout and exits 1", async () => {
  const { pr } = await reviewed();
  const gate = await pr.hedge("gate", "--commit", "no-such-commit");
  expect(gate.code).toBe(1);
  expect(lastLine(gate.output)).toBe("gate: fail (exit 1): Cannot resolve commit no-such-commit here. Run in the PR checkout or pass the full SHA");
});

test("a gate with a bad option prints the usage error on stdout and exits 1", async () => {
  const { pr } = await reviewed();
  const gate = await pr.hedge("gate", "--wait", "soon");
  expect(gate.code).toBe(1);
  expect(lastLine(gate.output)).toStartWith("gate: fail (exit 1): ");
  expect(lastLine(gate.output)).toContain("--wait takes a number of minutes");
});

test("a usage error with a line break still ends in one verdict line", async () => {
  const { pr } = await reviewed();
  const gate = await pr.hedge("gate", "--wait", "1\n2");
  expect(gate.code).toBe(1);
  expect(gate.output.split("\n")).toEqual([expect.stringMatching(/^gate: fail \(exit 1\): --wait takes a number of minutes/)]);
});

test("--wait refuses a limit past two hours", async () => {
  const { pr } = await reviewed();
  const gate = await pr.hedge("gate", "--wait", "1e308");
  expect(gate.code).toBe(1);
  expect(lastLine(gate.output)).toStartWith("gate: fail (exit 1): --wait takes a number of minutes up to 120");
});

test("--json prints a usage error of the separator as JSON", async () => {
  const { pr } = await reviewed();
  const gate = await pr.hedge("gate", "--json", "--");
  expect(gate.code).toBe(1);
  expect(JSON.parse(gate.output)).toEqual({ code: 1, reason: "Unknown option --. Run hedge proof gate --help." });
});

test("--json carries the reason of a failure, and of a failure that throws", async () => {
  const { pr } = await reviewed();
  pr.ci([{ name: "test", bucket: "fail" }]);
  const red = await pr.hedge("gate", "--json");
  expect(red.code).toBe(1);
  expect(JSON.parse(red.output)).toMatchObject({ code: 1, reason: expect.stringMatching(/^ci: red, failing: test\. Fix it/) });

  pr.ci([{ name: "test", bucket: "pass" }]);
  rmSync(join(pr.home, ".agents/guides/coding-standards.md"));
  const thrown = await pr.hedge("gate", "--json");
  expect(thrown.code).toBe(1);
  expect(JSON.parse(thrown.output)).toEqual({ code: 1, reason: "~/.agents/guides/coding-standards.md is missing or empty; it holds the coding standards to review against" });
});

test("CI that is still running exits 75 and names the checks it waits on and how to wait", async () => {
  const { pr } = await reviewed();
  pr.required("main", [{ context: "test" }]);
  pr.ci([{ name: "test", bucket: "pending" }]);
  const gate = await pr.hedge("gate");
  expect(gate.code).toBe(75);
  expect(lastLine(gate.output)).toBe("gate: pending (exit 75): CI is still running: required waiting on: test. Run the gate again with --wait <minutes>, such as --wait 10, to wait for CI to finish");
});

test("CI still running beside a missing proof fails the gate on the missing proof", async () => {
  const pr = await checkout();
  await pr.commit("feature.txt", "new\n");
  await pr.hedge("require", "--none", "--reason", "docs only");
  pr.ci([{ name: "test", bucket: "pending" }]);
  const gate = await pr.hedge("gate");
  expect(gate.code).toBe(1);
  expect(lastLine(gate.output)).toStartWith("gate: fail (exit 1): review: no finished panel round on the PR. ");
});

test("--wait waits for running CI to finish, then gates on its outcome", async () => {
  const { pr } = await reviewed();
  pr.ci([{ name: "test", bucket: "pending" }]);
  let polls = 0;
  pr.panel.onPause = async () => {
    polls++;
    pr.clock.now = new Date(pr.clock.now.getTime() + 30_000);
    if (polls === 3) pr.ci([{ name: "test", bucket: "pass" }]);
  };
  const gate = await pr.hedge("gate", "--wait", "10");
  expect(gate.code).toBe(0);
  expect(lastLine(gate.output)).toStartWith("gate: pass (");
});

test("--wait stops at its limit, exits 75, and names only the checks that still run then", async () => {
  const { pr } = await reviewed();
  pr.ci([{ name: "build", bucket: "pending" }, { name: "test", bucket: "pending" }]);
  pr.panel.onPause = async () => {
    pr.clock.now = new Date(pr.clock.now.getTime() + 60_000);
    pr.ci([{ name: "build", bucket: "pass" }, { name: "test", bucket: "pending" }]);
  };
  const gate = await pr.hedge("gate", "--wait", "2");
  expect(gate.code).toBe(75);
  expect(lastLine(gate.output)).toBe("gate: pending (exit 75): CI is still running: waiting on: test. CI still ran after --wait 2. Open the checks it waits on: a required check that has not reported may never start, such as when a check it needs failed. Wait again only while they run");
  const json = await pr.hedge("gate", "--wait", "2", "--json");
  expect(JSON.parse(json.output)).toMatchObject({ code: 75, reason: "CI is still running: waiting on: test. CI still ran after --wait 2" });
});

test("--wait sleeps no longer than its limit", async () => {
  const { pr } = await reviewed();
  pr.ci([{ name: "test", bucket: "pending" }]);
  pr.panel.onPause = async (ms = 0) => { pr.clock.now = new Date(pr.clock.now.getTime() + ms); };
  const started = pr.clock.now.getTime();
  const gate = await pr.hedge("gate", "--wait", "0.1");
  expect(gate.code).toBe(75);
  expect(pr.clock.now.getTime() - started).toBe(6_000);
});

test("a wait that a failed read of GitHub ended early says so, though CI still runs", async () => {
  const { pr } = await reviewed();
  pr.ci([{ name: "test", bucket: "pending" }]);
  const github = join(dirname(pr.home), "github");
  pr.panel.onPause = async () => {
    pr.pullRequestState({ unreadable: "gh: Bad Gateway (HTTP 502)" });
    pr.whileGithubReadsPull(`echo 'rm -f "${github}/pull-error-42"' > "${github}/while-reading"`);
  };
  const gate = await pr.hedge("gate", "--wait", "10");
  expect(gate.code).toBe(75);
  expect(gate.output).toContain("ci: --wait stopped early at a failed read of GitHub: gh api repos/example/product/pulls/42 failed (gh: Bad Gateway (HTTP 502))");
  expect(lastLine(gate.output)).toStartWith("gate: pending (exit 75): ");
});

test("a wait that a failed read ended early says so also when CI turned red by the next read", async () => {
  const { pr } = await reviewed();
  pr.ci([{ name: "test", bucket: "pending" }]);
  const github = join(dirname(pr.home), "github");
  pr.panel.onPause = async () => {
    pr.pullRequestState({ unreadable: "gh: Bad Gateway (HTTP 502)" });
    pr.whileGithubReadsPull(`echo 'rm -f "${github}/pull-error-42"' > "${github}/while-reading"`);
    pr.ci([{ name: "test", bucket: "fail" }]);
  };
  const gate = await pr.hedge("gate", "--wait", "10");
  expect(gate.code).toBe(1);
  expect(gate.output).toContain("ci: --wait stopped early at a failed read of GitHub: gh api repos/example/product/pulls/42 failed (gh: Bad Gateway (HTTP 502))");
  expect(lastLine(gate.output)).toStartWith("gate: fail (exit 1): ci: red, failing: test. ");
});

test("a gate error after a wait that a failed read ended keeps that read's error", async () => {
  const { pr } = await reviewed();
  pr.ci([{ name: "test", bucket: "pending" }]);
  const github = join(dirname(pr.home), "github");
  pr.panel.onPause = async () => {
    pr.pullRequestState({ unreadable: "gh: Bad Gateway (HTTP 502)" });
    pr.whileGithubReadsPull(`echo 'rm -f "${github}/pull-error-42"' > "${github}/while-reading"`);
    pr.ci([{ name: "test", bucket: "pass" }]);
    rmSync(join(pr.home, ".agents/guides/coding-standards.md"));
  };
  const gate = await pr.hedge("gate", "--wait", "10");
  expect(gate.code).toBe(1);
  expect(lastLine(gate.output)).toBe("gate: fail (exit 1): ~/.agents/guides/coding-standards.md is missing or empty; it holds the coding standards to review against (--wait stopped early at a failed read of GitHub: gh api repos/example/product/pulls/42 failed (gh: Bad Gateway (HTTP 502)))");
});

test("a wait that ended on finished CI, which then ran again, asks for another wait and not for a look at the checks", async () => {
  const { pr } = await reviewed();
  pr.ci([{ name: "test", bucket: "pending" }]);
  const github = join(dirname(pr.home), "github");
  writeFileSync(join(github, "pending-runs"), readFileSync(join(github, "check-runs-any")));
  pr.panel.onPause = async () => {
    pr.ci([{ name: "test", bucket: "pass" }]);
    pr.whileGithubReadsPull(`echo 'cp "${github}/pending-runs" "${github}/check-runs-any"' > "${github}/while-reading"`);
  };
  const gate = await pr.hedge("gate", "--wait", "10");
  expect(gate.code).toBe(75);
  expect(lastLine(gate.output)).toBe("gate: pending (exit 75): CI is still running: waiting on: test. Run the gate again with --wait <minutes>, such as --wait 10, to wait for CI to finish");
});

test("a usage error with a carriage return still ends in one verdict line", async () => {
  const { pr } = await reviewed();
  const gate = await pr.hedge("gate", "--wait", "1\r2");
  expect(gate.code).toBe(1);
  expect(gate.output).not.toContain("\r");
  expect(lastLine(gate.output)).toStartWith("gate: fail (exit 1): --wait takes a number of minutes");
});

test("--wait does not wait when it cannot share the failure first, writes the ledger once, and fails naming why at once", async () => {
  const { pr } = await reviewed();
  pr.ci([{ name: "test", bucket: "pending" }]);
  const ledger = join(pr.home, ".local/state/hedge/decisions.jsonl");
  if (existsSync(ledger)) renameSync(ledger, `${ledger}.kept`);
  mkdirSync(ledger, { recursive: true });
  pr.panel.onPause = async (ms = 0) => {
    pr.clock.now = new Date(pr.clock.now.getTime() + ms);
    pr.ci([{ name: "test", bucket: "pass" }]);
  };
  const gate = await pr.hedge("gate", "--wait", "10");
  expect(gate.code).toBe(1);
  expect(gate.output.split("\n").filter((line) => line.startsWith("merge gate: "))).toEqual([expect.stringMatching(/^merge gate: the decision ledger may not have taken the failure \(/)]);
  expect(lastLine(gate.output)).toStartWith("gate: fail (exit 1): CI is still running: waiting on: test. --wait did not wait: the decision ledger may not have taken the failure (");
  expect(lastLine(gate.output)).toEndWith("). Fix the ledger's reach, such as the fetch of the profile repo, then run the gate again");
  const json = await pr.hedge("gate", "--wait", "10", "--json");
  expect(JSON.parse(json.output)).toMatchObject({ code: 1, ledger: expect.stringMatching(/^merge gate: the decision ledger may not have taken the failure \(/) });
});

test("--wait does not wait when GitHub does not take the failure on the shared branch, since a merge may still count the earlier pass", async () => {
  const { pr } = await reviewed();
  pr.pullRequestState({ body: graded("non-critical", "medium") });
  pr.ci([{ name: "test", bucket: "pass" }]);
  const hub = hubAt(pr);
  expect((await pr.hedge("gate")).code).toBe(0);
  hub.state.hub = "refuses pushes";
  pr.ci([{ name: "test", bucket: "pending" }]);
  let waited = false;
  pr.panel.onPause = async () => { waited = true; };

  const gate = await pr.hedge("gate", "--wait", "10");

  expect(waited).toBe(false);
  expect(gate.code).toBe(1);
  expect(lastLine(gate.output)).toStartWith("gate: fail (exit 1): CI is still running: waiting on: test. --wait did not wait: the decision ledger may not have taken the failure (GitHub refused the push: ERROR: Permission to example/profile.git denied to the-user.)");
});

test("a pass whose push GitHub took while the answer got lost passes the gate once", async () => {
  const { pr } = await reviewed();
  pr.pullRequestState({ body: graded("non-critical", "medium") });
  pr.ci([{ name: "test", bucket: "pass" }]);
  const hub = hubAt(pr);
  hub.state.afterAppend = () => { hub.state.afterAppend = undefined; return "lose"; };

  const gate = await pr.hedge("gate");

  expect(gate.code).toBe(0);
  expect(gate.output).toContain("merge gate: pass recorded in the decision ledger");
  expect(hub.lines().filter((line) => line.includes('"type":"gate"'))).toHaveLength(1);
});

test("a gate run that fails after a ledger pass at the head refuses the merge, even when this machine cannot write anything else first", async () => {
  const { pr, head } = await reviewed();
  pr.ci([{ name: "test", bucket: "pass" }]);
  expect((await pr.hedge("gate")).code).toBe(0);
  const github = { pull: async () => ({ head, base: "main", defaultBranch: "main", open: true }), pullFor: async () => undefined };
  const merge = () => mergeGate({ tool_name: "Bash", tool_input: { command: "gh pr comment 42 --repo example/product --body '/trunk merge'" }, cwd: "/" }, { home: pr.home, env: { HEDGE_SETTINGS: undefined }, github });
  expect(await merge()).toBeUndefined();
  pr.ci([{ name: "test", bucket: "fail" }]);
  const blocked = join(ledgerRoot(pr.home), "example/product/42/gate-record");
  rmSync(blocked, { recursive: true, force: true });
  writeFileSync(blocked, "not a directory\n");
  expect((await pr.hedge("gate")).code).toBe(1);
  expect((await merge())?.hookSpecificOutput.permissionDecisionReason).toContain("has not passed at the head");
});

test("a blank workspace name falls back to the host name, so a failure after a pass still reaches the ledger and refuses the merge", async () => {
  const { pr, head } = await reviewed();
  pr.ci([{ name: "test", bucket: "pass" }]);
  expect((await pr.hedge("gate")).code).toBe(0);
  const github = { pull: async () => ({ head, base: "main", defaultBranch: "main", open: true }), pullFor: async () => undefined };
  const merge = () => mergeGate({ tool_name: "Bash", tool_input: { command: "gh pr comment 42 --repo example/product --body '/trunk merge'" }, cwd: "/" }, { home: pr.home, env: { HEDGE_SETTINGS: undefined }, github });
  expect(await merge()).toBeUndefined();
  pr.ci([{ name: "test", bucket: "fail" }]);
  pr.env.CODER_WORKSPACE_NAME = " ";
  expect((await pr.hedge("gate")).code).toBe(1);
  expect((await merge())?.hookSpecificOutput.permissionDecisionReason).toContain("has not passed at the head");
});

test("a gate run that throws after a pass names the ledger error when the ledger does not take its failure", async () => {
  const { pr } = await reviewed();
  pr.ci([{ name: "test", bucket: "pass" }]);
  expect((await pr.hedge("gate")).code).toBe(0);
  const ledger = join(pr.home, ".local/state/hedge/decisions.jsonl");
  renameSync(ledger, `${ledger}.kept`);
  mkdirSync(ledger);
  rmSync(join(pr.home, ".agents/guides/coding-standards.md"));
  const gate = await pr.hedge("gate");
  expect(gate.code).toBe(1);
  expect(lastLine(gate.output)).toStartWith("gate: fail (exit 1): ~/.agents/guides/coding-standards.md is missing or empty; it holds the coding standards to review against. merge gate: the decision ledger may not have taken the failure (");
  expect(lastLine(gate.output)).toEndWith("); a merge may still count an earlier pass at this head");
});

test("a pass that GitHub refuses to take exits 1, since the merge gate counts only shared passes, and prints no merge card", async () => {
  const { pr } = await reviewed();
  pr.pullRequestState({ body: graded("non-critical", "medium") });
  pr.ci([{ name: "test", bucket: "pass" }]);
  const hub = hubAt(pr, "refuses pushes");
  const gate = await pr.hedge("gate");
  expect(gate.code).toBe(1);
  const refused = "GitHub refused the push: ERROR: Permission to example/profile.git denied to the-user.";
  expect(gate.output).toContain(`merge gate: the pass is not shared (${refused})`);
  expect(lastLine(gate.output)).toBe(`gate: fail (exit 1): the gate passed, but its pass is not shared (${refused}), and the merge gate counts only shared passes. Fix the ledger's reach, such as the fetch of the profile repo, then run the gate again`);
  expect(gate.output).not.toContain("merge card:");
  expect(hub.lines().filter((line) => line.includes('"type":"gate"'))).toEqual([]);
  const asJson = await pr.hedge("gate", "--json");
  expect(asJson.code).toBe(1);
  const json = JSON.parse(asJson.output);
  expect(json).toMatchObject({ code: 1, ledger: `merge gate: the pass is not shared (${refused})` });
  expect(json).not.toHaveProperty("mergeCard");
});

test("--wait stops at a failed read of GitHub and names it", async () => {
  const { pr } = await reviewed();
  pr.ci([{ name: "test", bucket: "pending" }]);
  pr.panel.onPause = async () => {
    pr.clock.now = new Date(pr.clock.now.getTime() + 30_000);
    pr.pullRequestState({ unreadable: "gh: Bad credentials (HTTP 401)" });
  };
  const started = pr.clock.now.getTime();
  const gate = await pr.hedge("gate", "--wait", "10");
  expect(gate.code).toBe(1);
  expect(pr.clock.now.getTime() - started).toBe(30_000);
  expect(lastLine(gate.output)).toBe("gate: fail (exit 1): head: cannot read the PR head on GitHub (gh api repos/example/product/pulls/42 failed (gh: Bad credentials (HTTP 401)))");
});

test("--wait ends on CI that turns red and fails the gate on it", async () => {
  const { pr } = await reviewed();
  pr.ci([{ name: "test", bucket: "pending" }]);
  pr.panel.onPause = async () => { pr.ci([{ name: "test", bucket: "fail" }]); };
  const gate = await pr.hedge("gate", "--wait", "10");
  expect(gate.code).toBe(1);
  expect(lastLine(gate.output)).toStartWith("gate: fail (exit 1): ci: red, failing: test. Fix it");
});

test.each(debugSettings)("the gate names GitHub's error, not gh's debug log, when the shell sets %o", async (debug) => {
  const { pr } = await reviewed();
  logsWhenDebugging(join(dirname(pr.repository), "bin/gh"));
  Object.assign(pr.env, debug);
  pr.pullRequestState({ unreadable: "gh: Bad credentials (HTTP 401)" });
  const gate = await pr.hedge("gate");
  expect(gate.code).toBe(1);
  expect(lastLine(gate.output)).toBe("gate: fail (exit 1): head: cannot read the PR head on GitHub (gh api repos/example/product/pulls/42 failed (gh: Bad credentials (HTTP 401)))");
});
