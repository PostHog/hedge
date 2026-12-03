import { afterEach, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mergeGate } from "../../guards/hooks/merge-gate.ts";
import type { DecisionState } from "./decision-ledger.ts";
import { checkout, cleanFixtures, fakeModel, graded, hubAt, inMode, inRepoMode, ledgerDecisions, settings, type Checkout } from "./proof-testing.ts";
import { reviewLevel } from "./review-level.ts";

afterEach(cleanFixtures);

const major = (anchor: string) => `FINDINGS:\n- feature.ts:1 | major | Correctness | the greeting drops the name | greet by name | anchor: ${anchor}\nCOVERED: feature.ts\n`;
const clean = "FINDINGS:\n(none)\nCOVERED: feature.ts\n";
const jsonLine = (output: string) => JSON.parse(output.split("\n").find((line) => line.startsWith("{"))!);
const knownIssuesStep = `list it in a "## Known issues" section of the PR body`;
const override = `2026-10-25 "Run one more round"`;

async function pullRequestAt(body: string, ceiling = 3) {
  const pr = await checkout();
  inMode(pr, "auto");
  pr.env.HEDGE_SETTINGS = JSON.stringify({ ...settings, "pull-requests.reviewCeiling": ceiling });
  pr.pullRequestState({ body });
  await pr.commit("feature.ts", "greet\n");
  await pr.hedge("require", "--none", "--reason", "fixture");
  return { pr, reviewer: fakeModel(pr, "REVIEWER", major("greet")) };
}

async function answer(pr: Checkout, round: string) {
  const numbers = [...(await pr.hedge("show", "--round", round)).output.matchAll(/^(\d+)\. /gm)].map(([, number]) => number);
  writeFileSync(join(pr.repository, "responses.md"), numbers.map((number) => `${number}. fixed: the greeting names the member\n`).join(""));
  expect((await pr.hedge("respond", "--round", round, "responses.md")).code).toBe(0);
}

async function panel(pr: Checkout, answered = true) {
  const started = await pr.hedge("review");
  expect((await pr.hedge("review", "--wait")).code).toBe(0);
  if (answered) await answer(pr, "1");
  return { started, reviewed: await pr.git("rev-parse", "HEAD") };
}

async function fixThenRead(pr: Checkout, reviewer: ReturnType<typeof fakeModel>, base: string, read: number, findings: string, ...more: string[]) {
  await pr.commit("feature.ts", `greet ${read}\n`);
  reviewer.answer(findings);
  const result = await pr.hedge("review", "--scope", "final", "--base", base, ...more);
  if (findings !== clean) await answer(pr, `final-${read}`);
  return { result, reviewed: await pr.git("rev-parse", "HEAD") };
}

test("hedge proof level derives the level from the merge-risk grade and the Tier line, and names what an ungraded PR lacks", async () => {
  const pr = await checkout();
  const levelOf = async (body: string) => {
    pr.pullRequestState({ body });
    return pr.hedge("level");
  };
  expect((await levelOf(graded("non-critical", "low"))).output).toBe("Review level: low (derived: merge-risk grade low, Tier non-critical)");
  expect((await levelOf(graded("non-critical", "none"))).output).toBe("Review level: low (derived: merge-risk grade none, Tier non-critical)");
  expect((await levelOf(graded("non-critical", "medium"))).output).toBe("Review level: medium (derived: merge-risk grade medium, Tier non-critical)");
  expect((await levelOf(graded("critical (b)", "low"))).output).toBe("Review level: high (derived: merge-risk grade low, Tier critical)");
  expect((await levelOf(graded("non-critical", "high"))).output).toBe("Review level: high (derived: merge-risk grade high, Tier non-critical)");
  const ungraded = await levelOf("Greets new members. Merge risk: low.");
  expect(ungraded).toEqual({ code: 1, output: "Review level: ungraded: the PR body has no merge-risk callout" });
  expect((await levelOf(graded("non-critical", "low/medium"))).output).toBe("Review level: ungraded: the merge-risk callout has no grade");
  expect((await levelOf(graded("someday", "low"))).output).toBe("Review level: ungraded: the merge-risk callout has no Tier line");
  expect((await levelOf("Greets new members.\n\n<!-- merge-risk -->\n> **Merge risk: low / medium**\n<!-- /merge-risk -->\n")).output).toBe("Review level: ungraded: the merge-risk callout has no grade and no Tier line");
  expect((await levelOf("<!-- merge-risk -->\n> 🟡 **Merge risk: medium** · two-way door\n> - **Tier:** non-critical\n<!-- /merge-risk -->\n")).output).toBe("Review level: medium (derived: merge-risk grade medium, Tier non-critical)");
  expect((await levelOf("<!-- merge-risk -->\n**Alignment:** an earlier estimate said Merge risk: low.\n\n**Tier:** non-critical\n<!-- /merge-risk -->\n")).output).toBe("Review level: ungraded: the merge-risk callout has no grade");
  expect((await levelOf("<!-- merge-risk -->\n**Merge risk:**_low\n\n**Tier:** non-critical\n<!-- /merge-risk -->\n")).output).toBe("Review level: ungraded: the merge-risk callout has no grade");
  expect((await levelOf("<!-- merge-risk -->\n**Merge risk: low**\n\n**Merge risk: high**\n\n**Tier:** non-critical\n<!-- /merge-risk -->\n")).output).toBe("Review level: ungraded: the merge-risk callout has no grade");
});

test("a set level counts for the PR whatever case names its repository, and only an answer that is a level sets one", () => {
  const body = graded("non-critical", "medium");
  const set = (question: string, answer: string) => ({ id: "d-1", at: "2026-10-25T12:00:00Z", class: "review", mark: "🤖", question, answer, rejected: "Keep medium", reason: "seam check", scope: { prs: ["Example/Product#42"] }, where: { thread: "t", machine: "m" } }) as unknown as DecisionState;
  const ref = { repository: "example/product", pr: 42 };
  expect(reviewLevel(body, [set("Which review level does Example/Product#42 get?", "high")], ref)).toMatchObject({ level: "high" });
  expect(reviewLevel(body, [set("Which review level does example/product#42 get?", "not low")], ref)).toMatchObject({ level: "medium" });
});

async function mergeGuard(pr: Checkout) {
  const other = join(tmpdir(), `review-level-guard-${process.pid}-${Date.now()}`);
  mkdirSync(join(other, ".local/state/hedge"), { recursive: true });
  writeFileSync(join(other, ".local/state/hedge/settings.json"), "{}");
  writeFileSync(join(other, ".local/state/hedge/decisions.jsonl"), readFileSync(join(pr.home, ".local/state/hedge/decisions.jsonl"), "utf8"));
  inRepoMode(other, "auto");
  const head = await pr.git("rev-parse", "HEAD");
  const github = { pull: async () => ({ head, base: "main", defaultBranch: "main", open: true }), pullFor: async () => undefined };
  try {
    return (await mergeGate({ tool_name: "Bash", tool_input: { command: "gh pr comment 42 --repo example/product --body '/trunk merge'" }, cwd: "/" }, { home: other, env: { HEDGE_SETTINGS: "{}" }, github }))?.hookSpecificOutput.permissionDecisionReason;
  } finally { rmSync(other, { recursive: true, force: true }); }
}

const later = (pr: Checkout) => { pr.clock.now = new Date(pr.clock.now.getTime() + 60_000); };

test("a level set in mode auto records a 🤖 decision, wins over the derived level, voids the gate pass at the head before it records the level, and never grades an ungraded PR", async () => {
  const { pr } = await pullRequestAt(graded("non-critical", "medium"));
  fakeModel(pr, "REVIEWER", clean);
  await panel(pr, false);
  const gate = await pr.hedge("gate");
  expect(gate.code).toBe(0);
  expect(gate.output.split("\n")[0]).toBe("Review level: medium (derived: merge-risk grade medium, Tier non-critical)");
  expect(await mergeGuard(pr)).toBeUndefined();

  later(pr);
  expect((await pr.hedge("level", "set", "low", "--reason", "seam check")).code).toBe(0);
  expect((await pr.hedge("level")).output).toBe("Review level: low (set by 🤖 on 2026-10-25: seam check)");
  expect(ledgerDecisions(pr).at(-1)).toMatchObject({ class: "review", mark: "🤖", answer: "low", reason: "seam check", scope: { prs: ["example/product#42"] } });
  expect(readFileSync(join(pr.home, ".local/state/hedge/decisions.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line).type).slice(-3)).toEqual(["gate", "decide", "gate"]);
  expect(await mergeGuard(pr)).toContain("has not passed at the head of example/product#42");
  later(pr);
  const again = await pr.hedge("gate", "--json");
  expect(JSON.parse(again.output).reviewLevel).toBe("low");
  expect(await mergeGuard(pr)).toBeUndefined();

  later(pr);
  await expect(pr.hedge("level", "low", "high", "--reason", "typo")).rejects.toThrow("Pass set and one level");
  expect((await pr.hedge("level", "set", "high", "--reason", "touches the budget")).code).toBe(0);
  later(pr);
  const high = await pr.hedge("gate");
  expect(high.code).toBe(1);
  expect(high.output).toContain("review: the panel ran at review level medium, and the PR is at high now. Run hedge proof review, which runs the panel of level high over the whole PR");

  pr.pullRequestState({ body: "Greets new members." });
  expect((await pr.hedge("level")).output).toBe("Review level: ungraded: the PR body has no merge-risk callout");
  await expect(pr.hedge("review")).rejects.toThrow("Review level: ungraded: the PR body has no merge-risk callout");
  await expect(pr.hedge("review", "--wait")).rejects.toThrow("Review level: ungraded: the PR body has no merge-risk callout");
  pr.pullRequestState({ body: "<!-- merge-risk -->\n**Tier:** non-critical\n<!-- /merge-risk -->\n" });
  await expect(pr.hedge("level", "set", "low", "--reason", "too high")).rejects.toThrow("Reviews run once the PR is graded");
  expect(ledgerDecisions(pr).at(-1)).toMatchObject({ answer: "high" });
});

test("a level set voids the gate pass before it records the level, so a hub that drops the next write leaves no level beside an old pass", async () => {
  const { pr } = await pullRequestAt(graded("non-critical", "medium"));
  const hub = hubAt(pr);
  inMode(pr, "auto");
  hub.state.afterAppend = () => { hub.state.hub = "drops appends"; };
  await expect(pr.hedge("level", "set", "low", "--reason", "seam check")).rejects.toThrow("Not recorded");
  expect((await pr.hedge("level")).output).toBe("Review level: medium (derived: merge-risk grade medium, Tier non-critical)");
});

test("at review level low the first read is one combined lens, the second checks the fixes, and a third read is refused with the Known-issues step, --agent and --override alike", async () => {
  const { pr, reviewer } = await pullRequestAt(graded("non-critical", "low"));
  const { started, reviewed } = await panel(pr);
  expect(started.output.split("\n")[0]).toBe("Review level: low (derived: merge-risk grade low, Tier non-critical)");
  expect(jsonLine(started.output).lenses).toEqual([{ name: "combined", family: "gpt" }]);
  const second = await fixThenRead(pr, reviewer, reviewed, 1, major("greet 1"));
  expect(second.result.code).toBe(0);

  await pr.commit("feature.ts", "greet 2\n");
  const third = ["review", "--scope", "final", "--base", second.reviewed];
  await expect(pr.hedge(...third, "--agent", "one more read")).rejects.toThrow("The review budget of 2 reads at review level low is spent");
  await expect(pr.hedge(...third, "--agent", "one more read")).rejects.toThrow(knownIssuesStep);
  pr.choose("Run one more round");
  await expect(pr.hedge(...third, "--override", override)).rejects.toThrow("At review level low no further read runs, --agent and --override alike");
  writeFileSync(join(pr.repository, "responses.md"), "1. known: listed under Known issues\n");
  expect((await pr.hedge("respond", "--round", "final-1", "responses.md")).code).toBe(0);
});

test("at review level medium a clean read counts, and after the ceiling at most 3 --agent reads run before --agent is refused", async () => {
  const { pr, reviewer } = await pullRequestAt(graded("non-critical", "medium"));
  const { started, reviewed } = await panel(pr);
  expect(jsonLine(started.output).lenses.map(({ name }: { name: string }) => name)).toEqual(["correctness", "risk", "fresh-eyes"]);
  let base = (await fixThenRead(pr, reviewer, reviewed, 1, clean)).reviewed;
  base = (await fixThenRead(pr, reviewer, base, 2, major("greet 2"))).reviewed;
  await pr.commit("feature.ts", "greet three\n");
  await expect(pr.hedge("review", "--scope", "final", "--base", base)).rejects.toThrow("The review budget of 3 reads at review level medium is spent");
  for (const read of [3, 4, 5]) base = (await fixThenRead(pr, reviewer, base, read, read === 4 ? clean : major(`greet ${read}`), "--agent", `read ${read}`)).reviewed;

  await pr.commit("feature.ts", "greet 6\n");
  await expect(pr.hedge("review", "--scope", "final", "--base", base, "--agent", "read 6")).rejects.toThrow("3 reads past the budget ran on the agent's reasons, so no further --agent read runs. Cut the scope, split the PR, or");
});

test("at review level high the panel adds the security lens, no ceiling stops a read, and the PR is done at its first clean read", async () => {
  const { pr, reviewer } = await pullRequestAt(graded("critical (b)", "high"), 1);
  const { started, reviewed } = await panel(pr);
  expect(jsonLine(started.output).lenses.map(({ name }: { name: string }) => name)).toEqual(["fresh-eyes", "correctness", "risk", "design", "anti-overengineering", "security"]);
  const base = (await fixThenRead(pr, reviewer, reviewed, 1, major("greet 1"))).reviewed;
  const last = await fixThenRead(pr, reviewer, base, 2, clean);
  expect(last.result.code).toBe(0);
  expect((await pr.hedge("gate")).code).toBe(0);
  await expect(pr.hedge("review", "--scope", "fixes", "--base", last.reviewed)).rejects.toThrow("found no bug in production code that the PR introduced, so the review loop stops");
  writeFileSync(join(pr.repository, "responses.md"), "1. known: listed under Known issues\n");
  await expect(pr.hedge("respond", "--round", "final-1", "responses.md")).rejects.toThrow("At review level high no cap ends the reads");
});

test("raising the level to high asks for a panel of level high over the whole PR, which the panel then runs, and fails the gate on a known answer given at medium", async () => {
  const knownIssues = "\n## Known issues\n\n- major: feature.ts:1 the greeting drops the name\n";
  const { pr, reviewer } = await pullRequestAt(`${graded("non-critical", "medium")}${knownIssues}`, 1);
  await panel(pr, false);
  writeFileSync(join(pr.repository, "responses.md"), "1. known: listed under Known issues\n2. known: listed under Known issues\n3. known: listed under Known issues\n");
  expect((await pr.hedge("respond", "--round", "1", "responses.md")).code).toBe(0);
  expect((await pr.hedge("gate")).code).toBe(0);

  later(pr);
  expect((await pr.hedge("level", "set", "high", "--reason", "touches the budget")).code).toBe(0);
  later(pr);
  const missing = await pr.hedge("gate");
  expect(missing.code).toBe(1);
  expect(missing.output).toContain("review: the panel ran at review level medium, and the PR is at high now. Run hedge proof review, which runs the panel of level high over the whole PR");
  reviewer.answer(clean);
  const second = await pr.hedge("review");
  expect(jsonLine(second.output)).toMatchObject({ round: 2 });
  expect((await pr.hedge("review", "--wait")).code).toBe(0);
  later(pr);
  const known = await pr.hedge("gate");
  expect(known.code).toBe(1);
  expect(known.output.split("\n").at(-1)).toBe("gate: fail (exit 1): known issues: at review level high no finding takes a known answer, and 1 answers one known. Fix or reject each, and answer it again with hedge proof respond");
});

test("at review level high three failing final reads in a row hold the next read for a scope cut", async () => {
  const { pr, reviewer } = await pullRequestAt(graded("non-critical", "high"));
  let base = (await panel(pr)).reviewed;
  for (const read of [1, 2, 3]) base = (await fixThenRead(pr, reviewer, base, read, major(`greet ${read}`))).reviewed;
  await pr.commit("feature.ts", "greet 4\n");
  await expect(pr.hedge("review", "--scope", "final", "--base", base)).rejects.toThrow("Final reads final-1, final-2 and final-3 each found a blocker or major the PR introduced");
});

test("a merge of the base that resolves a conflict gets a read that leaves the cap's last read free, and a merge without a conflict spends one", async () => {
  const { pr, reviewer } = await pullRequestAt(graded("non-critical", "low"));
  const { reviewed } = await panel(pr);
  await pr.advanceBase("feature.ts", "hello\n");
  await pr.git("merge", "-q", "-m", "Merge main", "refs/remotes/origin/main").catch(() => undefined);
  writeFileSync(join(pr.repository, "feature.ts"), "greet and hello\n");
  await pr.git("add", "feature.ts");
  await pr.git("commit", "-q", "--no-edit");
  reviewer.answer(clean);
  expect((await pr.hedge("review", "--scope", "final", "--base", reviewed)).code).toBe(0);
  const merged = await pr.git("rev-parse", "HEAD");

  const fixed = await fixThenRead(pr, reviewer, merged, 2, clean);
  expect(fixed.result.code).toBe(0);
  await pr.commit("feature.ts", "greet 3\n");
  await expect(pr.hedge("review", "--scope", "final", "--base", fixed.reviewed)).rejects.toThrow("The review budget of 2 reads at review level low is spent");
});

test("at the cap a conflict merge followed by a clean merge of the base still gets its own read", async () => {
  const { pr, reviewer } = await pullRequestAt(graded("non-critical", "low"));
  const { reviewed } = await panel(pr);
  const fixed = await fixThenRead(pr, reviewer, reviewed, 1, clean);
  await pr.advanceBase("feature.ts", "hello\n");
  await pr.git("merge", "-q", "-m", "Merge main", "refs/remotes/origin/main").catch(() => undefined);
  writeFileSync(join(pr.repository, "feature.ts"), "greet and hello\n");
  await pr.git("add", "feature.ts");
  await pr.git("commit", "-q", "--no-edit");
  await pr.advanceBase("other.ts", "more\n");
  await pr.git("merge", "-q", "-m", "Merge main again", "refs/remotes/origin/main");
  reviewer.answer(clean);
  expect((await pr.hedge("review", "--scope", "final", "--base", fixed.reviewed)).code).toBe(0);
});

test("a merge of the base without a conflict, with an edit made before its commit, spends a read", async () => {
  const { pr, reviewer } = await pullRequestAt(graded("non-critical", "low"));
  const { reviewed } = await panel(pr);
  await pr.advanceBase("other.ts", "hello\n");
  await pr.git("merge", "-q", "--no-commit", "refs/remotes/origin/main");
  writeFileSync(join(pr.repository, "feature.ts"), "greet quietly\n");
  await pr.git("add", "feature.ts");
  await pr.git("commit", "-q", "--no-edit");
  reviewer.answer(clean);
  expect((await pr.hedge("review", "--scope", "final", "--base", reviewed)).code).toBe(0);
  await pr.commit("feature.ts", "greet 2\n");
  await expect(pr.hedge("review", "--scope", "final", "--base", await pr.git("rev-parse", "HEAD~1"))).rejects.toThrow("The review budget of 2 reads at review level low is spent");
});

test("a panel after the ceiling is spent needs --agent like any read", async () => {
  const { pr } = await pullRequestAt(graded("non-critical", "medium"), 1);
  fakeModel(pr, "REVIEWER", clean);
  expect((await pr.hedge("review-start", "--scope", "full")).code).toBe(0);
  writeFileSync(join(pr.repository, "findings.md"), clean);
  expect((await pr.hedge("review-finish", "--round", "1", "--reviewer", "gpt-6.1-sol", "findings.md")).code).toBe(0);
  await expect(pr.hedge("review")).rejects.toThrow("The review budget of 1 reads at review level medium is spent");
});

test("the merge card and the receipt carry the review level, the reads and the minutes since the PR opened", async () => {
  const { pr } = await pullRequestAt(graded("non-critical", "low"));
  fakeModel(pr, "REVIEWER", clean);
  pr.env.HEDGE_PROOF_REVIEWER_MODEL = "gpt-6.1-sol";
  await panel(pr, false);
  pr.timeline("2026-10-25T11:30:00Z");
  const gate = await pr.hedge("gate");
  expect(gate.output).toContain("Review level low · reads 1 · 30 min");
  pr.timeline("2026-10-25T11:30:00Z", ["2026-10-25T11:45:00Z"]);
  const receipt = await pr.hedge("receipt");
  expect(receipt.output).toContain("Review level low · reads 1 · 30 min");
  expect(pr.githubBody()).toContain("Review level low · reads 1 · 30 min");
});
