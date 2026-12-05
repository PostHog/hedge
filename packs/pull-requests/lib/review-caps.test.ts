import { afterEach, expect, test } from "bun:test";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkout, cleanFixtures, fakeModel, graded, inMode, type Checkout } from "./proof-testing.ts";
import { spawnAsync } from "../../../src/testing/spawn.ts";

afterEach(cleanFixtures);

const major = (anchor: string) => `FINDINGS:\n- feature.ts:1 | major | Correctness | the greeting drops the name | greet by name | anchor: ${anchor}\nCOVERED: feature.ts\n`;
const clean = "FINDINGS:\n(none)\nCOVERED: feature.ts\n";
const spent = (cap: number, level: string) => `The review budget of ${cap} reads at review level ${level} is spent`;
const ceilingSpent = (ceiling: number, cap: number, level: string) => `The review ceiling of ${ceiling} reads (${cap} base + 2 post-stage final reads) at review level ${level} is spent`;
const knownIssues = `list it in a "## Known issues" section of the PR body`;
const noRecreate = "Never close and recreate the PR or split a small fix into a stack to reset a spent read budget.";
const levelCard = "Which review level does example/product#42 get?";
const override = `2026-10-25 "Run one more round"`;

async function pullRequestAt(grade: string, tier = "non-critical", mode: "auto" | "supervised" | "full" = "auto") {
  const pr = await checkout();
  inMode(pr, mode);
  pr.pullRequestState({ body: graded(tier, grade) });
  await pr.commit("feature.ts", "greet\n");
  await pr.hedge("require", "--none", "--reason", "fixture");
  return { pr, reviewer: fakeModel(pr, "REVIEWER", major("greet")) };
}

async function answer(pr: Checkout, round: string) {
  const numbers = [...(await pr.hedge("show", "--round", round)).output.matchAll(/^(\d+)\. /gm)].map(([, number]) => number);
  if (!numbers.length) return;
  writeFileSync(join(pr.repository, "responses.md"), numbers.map((number) => `${number}. fixed: the greeting names the member\n`).join(""));
  expect((await pr.hedge("respond", "--round", round, "responses.md")).code).toBe(0);
}

async function panel(pr: Checkout) {
  await pr.hedge("review");
  expect((await pr.hedge("review", "--wait")).code).toBe(0);
  await answer(pr, "1");
  return pr.git("rev-parse", "HEAD");
}

async function finalRead(pr: Checkout, reviewer: ReturnType<typeof fakeModel>, base: string, read: number, findings: string, ...more: string[]) {
  await pr.commit("feature.ts", `greet ${read}\n`);
  reviewer.answer(findings);
  expect((await pr.hedge("review", "--scope", "final", "--base", base, ...more)).code).toBe(0);
  await answer(pr, `final-${read}`);
  return pr.git("rev-parse", "HEAD");
}

async function spendTo(pr: Checkout, reviewer: ReturnType<typeof fakeModel>, reads: number, agentAfter?: number) {
  let base = await panel(pr);
  for (let read = 1; read < reads; read++) {
    const extra = agentAfter !== undefined && read >= agentAfter ? ["--agent", `post-stage fix ${read}`] : [];
    base = await finalRead(pr, reviewer, base, read, read % 2 ? major(`greet ${read}`) : clean, ...extra);
  }
  await pr.commit("feature.ts", `greet past ${reads}\n`);
  return ["review", "--scope", "final", "--base", base];
}

test.each([["low", 3, "non-critical"], ["medium", 4, "non-critical"], ["high", 5, "critical (b)"]] as const)("level %s stops at base cap %d reads without --agent, offers 2 post-stage --scope final reads, and unlocks known answers at the base cap", async (level, cap, tier) => {
  const { pr, reviewer } = await pullRequestAt(level, tier, "auto");
  expect((await pr.hedge("level")).output).toStartWith(`Review level: ${level} (`);
  const next = await spendTo(pr, reviewer, cap);
  const refused = await pr.hedge(...next).then(() => "ran", (error: Error) => error.message);
  expect(refused).toContain(spent(cap, level));
  expect(refused).toContain("Up to 2 narrow --scope final reads remain with --agent");
  expect(refused).toContain(knownIssues);
  expect(refused).toContain(noRecreate);
  expect(refused).not.toContain("reverted, never listed");

  const numbers = [...(await pr.hedge("show", "--round", "1")).output.matchAll(/^(\d+)\. /gm)].map(([, number]) => number);
  writeFileSync(join(pr.repository, "responses.md"), numbers.map((number) => `${number}. known: listed under Known issues\n`).join(""));
  expect((await pr.hedge("respond", "--round", "1", "responses.md")).code).toBe(0);
});

test.each([["low", "auto", "non-critical", 3], ["medium", "full", "non-critical", 4], ["high", "auto", "critical (b)", 5]] as const)("at level %s in mode %s, --agent runs up to 2 narrow --scope final reads past base cap %d and stops at the hard ceiling", async (level, mode, tier, cap) => {
  const { pr, reviewer } = await pullRequestAt(level, tier, mode);
  const ceiling = cap + 2;
  const atCeiling = await spendTo(pr, reviewer, ceiling, cap);

  const refused = await pr.hedge(...atCeiling, "--agent", "one too many").then(() => "ran", (error: Error) => error.message);
  expect(refused).toContain(ceilingSpent(ceiling, cap, level));
  expect(refused).toContain(knownIssues);
  expect(refused).toContain(noRecreate);
  if (mode === "full") {
    expect(refused).toContain("No further read runs in mode full.");
    await expect(pr.hedge(...atCeiling, "--override", override)).rejects.toThrow("In mode full the user is not asked about review rounds");
  } else {
    expect(refused).toContain("Do not ask the user for another round.");
    expect(refused).toContain(`Question: "Run one more review round? example/product#42:`);
    pr.choose("Run one more round");
    reviewer.answer(clean);
    expect((await pr.hedge(...atCeiling, "--override", override)).code).toBe(0);
  }
});

test("in mode supervised, past the base cap the refusal asks the user's --override card, and --override runs the read", async () => {
  const { pr, reviewer } = await pullRequestAt("low", "non-critical", "supervised");
  const next = await spendTo(pr, reviewer, 3);
  const refused = await pr.hedge(...next).then(() => "ran", (error: Error) => error.message);
  expect(refused).toContain(spent(3, "low"));
  expect(refused).toContain(`Question: "Run one more review round? example/product#42:`);
  expect(refused).toContain(noRecreate);

  pr.choose("Run one more round");
  reviewer.answer(clean);
  expect((await pr.hedge(...next, "--override", override)).code).toBe(0);
});

test("past the base cap, --agent cannot run a --scope fixes or --scope full panel and is directed to --scope final, while human --override still works", async () => {
  const { pr, reviewer } = await pullRequestAt("medium", "non-critical", "auto");
  const panelHead = await panel(pr);
  let base = panelHead;
  for (const read of [1, 2, 3]) base = await finalRead(pr, reviewer, base, read, read % 2 ? major(`greet ${read}`) : clean);
  await pr.commit("feature.ts", "greet past 4\n");
  const refused = await pr.hedge("review", "--lens", "correctness", "--scope", "fixes", "--base", panelHead, "--agent", "another panel").then(() => "ran", (error: Error) => error.message);
  expect(refused).toContain(spent(4, "medium"));
  expect(refused).toContain("only narrow --scope final reads (2 remaining), never another full or fixes panel");
  expect(refused).toContain(noRecreate);
  expect(refused).not.toContain(panelHead.slice(0, 7));

  pr.choose("Run one more round");
  reviewer.answer(clean);
  expect((await pr.hedge("review", "--lens", "correctness", "--scope", "fixes", "--base", panelHead, "--override", override)).code).toBe(0);
});

test("a PR whose records an older engine kept under two spellings of the repository counts the reads of both in one budget", async () => {
  const { pr } = await pullRequestAt("low");
  await savedRead(pr, "1", "--scope", "full");
  const root = join(pr.pullRequest, "../../..");
  mkdirSync(join(root, "Example", "Product"), { recursive: true });
  renameSync(pr.pullRequest, join(root, "Example", "Product", "42"));
  mkdirSync(pr.pullRequest, { recursive: true });
  await pr.hedge("require", "--none", "--reason", "fixture");
  await pr.commit("feature.ts", "greet 1\n");
  await savedRead(pr, "1", "--scope", "full");
  let read = await pr.git("rev-parse", "HEAD");
  await pr.commit("feature.ts", "greet 2\n");
  await savedRead(pr, "2", "--scope", "fixes", "--base", read);
  read = await pr.git("rev-parse", "HEAD");
  await pr.commit("feature.ts", "greet 3\n");
  await expect(pr.hedge("review-start", "--scope", "fixes", "--base", read)).rejects.toThrow(spent(3, "low"));
});

test("a level the user set on the level card uses that level's base cap and asks --override past it", async () => {
  const { pr, reviewer } = await pullRequestAt("low", "non-critical", "supervised");
  pr.choose("medium", levelCard);
  await pr.hedge("level", "set", "medium", "--message", "request-1:0");
  expect((await pr.hedge("level")).output).toContain("Review level: medium (set by 👤");
  const next = await spendTo(pr, reviewer, 4);
  const refused = await pr.hedge(...next).then(() => "ran", (error: Error) => error.message);
  expect(refused).toContain(spent(4, "medium"));
  expect(refused).toContain(`Question: "Run one more review round? example/product#42:`);
});

async function savedRead(pr: Checkout, round: string, ...scope: string[]) {
  expect((await pr.hedge("review-start", ...scope)).code).toBe(0);
  writeFileSync(join(pr.repository, "findings.md"), "- major | the greeting drops the name | anchor: greet\n");
  await pr.hedge("review-finish", "--round", round, "--reviewer", "gpt-6.1-sol", "findings.md");
  await answer(pr, round);
}

test("past the budget at level low the PR's first panel still runs once, under any spelling of the repository", async () => {
  const { pr } = await pullRequestAt("low");
  let base = await pr.git("rev-parse", "HEAD");
  await savedRead(pr, "1", "--scope", "full");
  for (const round of ["2", "3"]) {
    await pr.commit("feature.ts", `greet ${round}\n`);
    await savedRead(pr, round, "--scope", "fixes", "--base", base);
    base = await pr.git("rev-parse", "HEAD");
  }
  fakeModel(pr, "REVIEWER", clean);
  await pr.hedge("review");
  expect((await pr.hedge("review", "--wait")).code).toBe(0);
  const respelled = ["--repo", "Example/Product", "--pr", "42"];
  await pr.hedge("require", "--none", "--reason", "fixture", ...respelled);
  await expect(pr.hedge("review", ...respelled)).rejects.toThrow(spent(3, "low"));
});

test("post-budget --scope final reads diff only from the validated --base even when HEAD matches the panel tree, including on resume, and refuse carried --agent reads and delta panels", async () => {
  const { pr, reviewer } = await pullRequestAt("low", "non-critical", "auto");
  const next = await spendTo(pr, reviewer, 3);
  const latest = next[next.indexOf("--base") + 1]!;

  await pr.git("reset", "-q", "--hard", latest);
  await pr.commit("feature.test.ts", 'test("greets", () => {});\n');
  await expect(pr.hedge("review", "--scope", "final", "--base", latest, "--agent", "Read the test-only delta")).rejects.toThrow("Past the base budget of 3 reads at review level low, --agent runs only on unread production changes.");
  await pr.git("reset", "-q", "--hard", latest);

  await pr.commit("feature.ts", "greet\n");
  const head = await pr.git("rev-parse", "HEAD");
  await expect(pr.hedge("review", "--lens", "correctness", "--scope", "final", "--base", latest, "--agent", "Run delta panel")).rejects.toThrow("--agent runs only narrow --scope final reads");

  reviewer.answer("");
  await expect(pr.hedge("review", "--scope", "final", "--base", latest, "--agent", "Post-stage fix restores original greeting")).rejects.toThrow("gave no findings");
  reviewer.answer("No findings.\n");
  expect((await pr.hedge("review", "--scope", "final", "--base", latest)).code).toBe(0);
  const prompt = reviewer.prompts().at(-1)!;
  expect(prompt).toContain(`Review the change ${latest}..${head}`);
  expect(prompt).toContain("This is a post-budget narrow final read: the diff holds only the fixes since the latest reviewed commit.");
  expect(prompt).toContain("-greet 2\n+greet");
  expect(prompt).not.toContain("+greet 1");
});

test("when ordinary post-budget commits restore the latest reviewed tree, the gate carries the review even when the panel tree matches or in babysit phase", async () => {
  const { pr, reviewer } = await pullRequestAt("low", "non-critical", "full");
  const next = await spendTo(pr, reviewer, 3);
  const latest = next[next.indexOf("--base") + 1]!;

  await pr.git("reset", "-q", "--hard", latest);
  await pr.commit("feature.ts", "greet\n");
  reviewer.answer("No findings.\n");
  expect((await pr.hedge("review", "--scope", "final", "--base", latest, "--agent", "Restore original greeting")).code).toBe(0);
  const matchingPanel = await pr.git("rev-parse", "HEAD");

  await pr.commit("feature.ts", "greet 3\n");
  await pr.commit("feature.ts", "greet\n");
  expect((await pr.hedge("gate")).output).toContain(`review: final read carried from ${matchingPanel.slice(0, 7)}: unchanged tree`);
  await expect(pr.hedge("review", "--scope", "final", "--base", matchingPanel, "--agent", "Re-read restored tree")).rejects.toThrow(`final read carried from ${matchingPanel.slice(0, 7)}: unchanged tree`);
  await expect(pr.hedge("review", "--scope", "final", "--phase", "babysit", "--base", matchingPanel, "--agent", "Babysit restored tree")).rejects.toThrow(`final read carried from ${matchingPanel.slice(0, 7)}: unchanged tree`);

  await pr.git("reset", "-q", "--hard", matchingPanel);
  await pr.commit("feature.test.ts", 'test("temp", () => {});\n');
  await pr.commit("feature.ts", "greet 4\n");
  await pr.commit("feature.ts", "greet\n");
  await pr.git("rm", "-q", "feature.test.ts");
  await pr.git("commit", "-q", "-m", "Remove temp test");
  expect((await pr.hedge("gate")).output).toContain(`review: final read carried from ${matchingPanel.slice(0, 7)}: unchanged tree`);
});

test("more than 30 test-only commits with no net change cannot bypass the budget or hard review ceiling by falling back to the panel diff", async () => {
  const { pr, reviewer } = await pullRequestAt("low", "non-critical", "full");
  const next = await spendTo(pr, reviewer, 3);
  let latest = next[next.indexOf("--base") + 1]!;
  await pr.git("reset", "-q", "--hard", latest);

  const churnCmd = `for i in $(seq 16); do
  echo "test(\\"churn $i\\", () => {});" > feature.test.ts; git add feature.test.ts; git commit -qm "Add test $i"
  git rm -q feature.test.ts; git commit -qm "Remove test $i"
done`;
  expect((await spawnAsync(["sh", "-ec", churnCmd], { cwd: pr.repository, env: pr.env })).exitCode).toBe(0);
  await expect(pr.hedge("review-start", "--scope", "final", "--base", latest, "--agent", "Read empty churn")).rejects.toThrow(`the commits since ${latest.slice(0, 7)} change no file of the PR`);

  await pr.git("reset", "-q", "--hard", latest);
  for (const read of [4, 5]) {
    await pr.commit("feature.ts", `greet ${read}\n`);
    reviewer.answer("No findings.\n");
    expect((await pr.hedge("review", "--scope", "final", "--base", latest, "--agent", `Post-stage fix ${read}`)).code).toBe(0);
    latest = await pr.git("rev-parse", "HEAD");
  }

  expect((await spawnAsync(["sh", "-ec", churnCmd], { cwd: pr.repository, env: pr.env })).exitCode).toBe(0);
  await expect(pr.hedge("review-start", "--scope", "final", "--base", latest)).rejects.toThrow("The review ceiling of 5 reads (3 base + 2 post-stage final reads) at review level low is spent.");
});

test("a medium-level PR without a full-scope panel cannot use a post-budget --lens final read as its required panel", async () => {
  const { pr } = await pullRequestAt("medium", "non-critical", "auto");
  let base = await pr.git("rev-parse", "HEAD");
  await savedRead(pr, "1", "--scope", "full");
  for (const round of ["2", "3", "4"]) {
    await pr.commit("feature.ts", `greet ${round}\n`);
    await savedRead(pr, round, "--scope", "fixes", "--base", base);
    base = await pr.git("rev-parse", "HEAD");
  }
  await pr.commit("feature.ts", "greet 5\n");
  fakeModel(pr, "REVIEWER", clean);
  await expect(pr.hedge("review", "--lens", "correctness", "--scope", "final", "--base", base, "--agent", "Try delta panel")).rejects.toThrow("--agent runs only narrow --scope final reads");
});

test("a medium-level PR with a clean --scope final --lens read before its first full panel can still run its required full panel", async () => {
  const { pr } = await pullRequestAt("medium", "non-critical", "full");
  const first = await pr.git("rev-parse", "HEAD");
  await savedRead(pr, "1", "--scope", "full");
  await pr.commit("feature.ts", "greet 2\n");
  fakeModel(pr, "REVIEWER", clean);
  expect((await pr.hedge("review", "--lens", "correctness", "--scope", "final", "--base", first)).code).toBe(0);
  expect((await pr.hedge("review", "--wait")).code).toBe(0);
  expect((await pr.hedge("gate")).output).toContain("no finished panel round on the PR");

  await pr.hedge("review");
  expect((await pr.hedge("review", "--wait")).code).toBe(0);
  expect((await pr.hedge("gate")).output).not.toContain("no finished panel round on the PR");
});

test("past the budget at level medium the PR's first panel is refused without --override", async () => {
  const { pr } = await pullRequestAt("medium");
  let base = await pr.git("rev-parse", "HEAD");
  await savedRead(pr, "1", "--scope", "full");
  for (const read of [2, 3, 4]) {
    await pr.commit("feature.ts", `greet ${read}\n`);
    await savedRead(pr, String(read), "--scope", "fixes", "--base", base);
    base = await pr.git("rev-parse", "HEAD");
  }
  fakeModel(pr, "REVIEWER", clean);
  await expect(pr.hedge("review")).rejects.toThrow(spent(4, "medium"));
});
