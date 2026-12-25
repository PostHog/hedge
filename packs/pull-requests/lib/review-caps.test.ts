import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkout, cleanFixtures, fakeModel, githubRepository, graded, inMode, lockHolder, verdict, type Checkout } from "./proof-testing.ts";
import { spawnAsync } from "../../../src/testing/spawn.ts";
import { roundRisk } from "../../guards/lib/round.ts";
import { readCaps } from "./review-level.ts";

afterEach(cleanFixtures);

const major = (anchor: string) => `FINDINGS:\n- feature.ts:1 | major | Correctness | the greeting drops the name | greet by name | anchor: ${anchor}\nCOVERED: feature.ts\n`;
const clean = "FINDINGS:\n(none)\nCOVERED: feature.ts\n";
const spent = (cap: number, level: string) => `The review budget of ${cap} reads at review level ${level} is spent`;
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

async function finalRead(pr: Checkout, reviewer: ReturnType<typeof fakeModel>, base: string, read: number, findings: string) {
  await pr.commit("feature.ts", `greet ${read}\n`);
  reviewer.answer(findings);
  expect((await pr.hedge("review", "--scope", "final", "--base", base)).code).toBe(0);
  await answer(pr, `final-${read}`);
  return pr.git("rev-parse", "HEAD");
}

async function spendTo(pr: Checkout, reviewer: ReturnType<typeof fakeModel>, reads: number) {
  let base = await panel(pr);
  for (let read = 1; read < reads; read++) base = await finalRead(pr, reviewer, base, read, read % 2 ? major(`greet ${read}`) : clean);
  await pr.commit("feature.ts", `greet past ${reads}\n`);
  return ["review", "--scope", "final", "--base", base];
}

const refusal = (run: Promise<unknown>) => run.then(() => "ran", (error: Error) => error.message);
const capCard = `Question: "Run one more review round? example/product#42:`;

test.each(["fixes", "final"])("a PR verifies the %s delta even when the caller repeats the opening lenses", async (scope) => {
  const { pr, reviewer } = await pullRequestAt("medium", scope === "fixes" ? "critical" : "non-critical");
  const base = await panel(pr);
  await pr.commit("feature.ts", "greet by name\n");
  reviewer.answer(clean);

  const read = await pr.hedge("review", "--scope", scope, "--base", base, "--lens", "correctness", "--lens", "risk");

  expect(read.output).toContain("VERIFY:\n- closed 1.1");
  expect(read.output).toContain("Verify read: --lens and --knowledge do not apply");
  const round = scope === "fixes" ? "2" : "final-1";
  expect(readFileSync(join(pr.pullRequest, "reviews", round, "findings.md"), "utf8")).toStartWith("VERIFY:");
});

test.each([["low", 2], ["medium", 3], ["high", 4]] as const)("level %s caps the PR at %d reads in total, round 1 included, and the refusal names no agent read", async (level, cap) => {
  const { pr, reviewer } = await pullRequestAt(level, "non-critical", "auto");
  expect((await pr.hedge("level")).output).toStartWith(`Review level: ${level} (`);
  const next = await spendTo(pr, reviewer, cap);
  const refused = await refusal(pr.hedge(...next));
  expect(refused).toContain(spent(cap, level));
  expect(refused).toContain("Triage each finding by this rule:\n- Fix only a blocker or major");
  expect(refused).toContain("revert");
  expect(refused).toContain(knownIssues);
  expect(refused).toContain(noRecreate);
  expect(refused).not.toContain("--agent");
  expect(refused).not.toContain("confirmation");

  const numbers = [...(await pr.hedge("show", "--round", "1")).output.matchAll(/^(\d+)\. /gm)].map(([, number]) => number);
  writeFileSync(join(pr.repository, "responses.md"), numbers.map((number) => `${number}. known: listed under Known issues\n`).join(""));
  expect((await pr.hedge("respond", "--round", "1", "responses.md")).code).toBe(0);
});

test("in mode full an agent opens no read past the cap, not even when the gate fails only because HEAD is not reviewed, and the user's --override runs one", async () => {
  const { pr, reviewer } = await pullRequestAt("medium", "non-critical", "full");
  pr.ci([{ name: "test", bucket: "pass" }]);
  const next = await spendTo(pr, reviewer, 3);
  const base = next.at(-1)!;
  expect((await pr.hedge("gate").then((run) => run.output, (error: Error) => error.message))).toContain("review: HEAD not reviewed");
  pr.githubHead(await pr.git("rev-parse", "HEAD"));

  const refused = await refusal(pr.hedge(...next));
  expect(refused).toContain(spent(3, "medium"));
  expect(refused).not.toContain(capCard);
  expect(refused).toContain("No agent read runs past the cap in mode full (hedge mode show). No closing read runs: final read 2 reported no blocker.");
  expect(refused).not.toContain("Stop here, or ask the user");
  expect(refused).not.toContain("--agent");
  expect(await refusal(pr.hedge(...next, "--agent", "the gate fails only on HEAD"))).toContain("--agent");
  expect(await refusal(pr.hedge(...next, "--standing", "the gate fails only on HEAD"))).toContain("--standing");
  expect(await refusal(pr.hedge("review-start", "--scope", "final", "--base", base))).toContain(spent(3, "medium"));
  expect(await refusal(pr.hedge("review", "--lens", "correctness", "--scope", "final", "--base", base))).toContain(spent(3, "medium"));
  expect(existsSync(join(pr.pullRequest, "reviews", "final-3"))).toBe(false);

  pr.choose("Run one more round");
  reviewer.answer(clean);
  expect((await pr.hedge(...next, "--override", override)).code).toBe(0);
  await pr.commit("feature.ts", "greet past the override\n");
  expect(await refusal(pr.hedge("review", "--scope", "final", "--base", await pr.git("rev-parse", "HEAD~1")))).toContain(spent(3, "medium"));
});

async function legacyConfirmation(name = "final-1", capturedBy: "author" | "hedge" = "hedge", model?: string, level = "low") {
  const { pr, reviewer } = await pullRequestAt(level, "non-critical", "full");
  const base = await panel(pr);
  const commit = await pr.commit("feature.ts", "greet again\n");
  const directory = join(pr.pullRequest, "reviews", name);
  mkdirSync(directory);
  writeFileSync(join(directory, "round.json"), JSON.stringify({
    repository: "example/product", pr: 42, commit, round: "final", read: 1, scope: "final", base, from: base,
    confirmation: true, pullHead: { repository: "example/product", branch: "feature" }, capturedBy, reviewer: capturedBy === "author" ? "author" : model,
  }));
  reviewer.answer(clean);
  return { pr, base, directory, reviewer };
}

test("an override cannot replace a retired confirmation decision", async () => {
  const { pr, base, reviewer } = await legacyConfirmation();
  const prompts = reviewer.prompts();
  pr.choose("Run one more round");
  expect(await refusal(pr.hedge("review", "--scope", "final", "--base", base, "--override", override))).toContain("confirmation");
  expect(reviewer.prompts()).toEqual(prompts);
});

test("a fresh final read replaces a crashed confirmation at the same head under the current cap", async () => {
  const { pr, base, directory } = await legacyConfirmation();
  const holder = await lockHolder(directory);
  const push = () => roundRisk("git push https://github.com/example/product.git feature", pr.repository, "Reviewer", pr.home);
  try {
    expect(push()).toContain("has no findings yet");
    await expect(pr.hedge("review", "--scope", "final", "--base", base)).rejects.toThrow("another hedge proof command");
  } finally { await holder.crash(); }
  const read = await pr.hedge("review", "--scope", "final", "--base", base);
  expect(read.output).toContain("final-2");
  expect(push()).toBeUndefined();
  expect((await pr.hedge("gate")).code).toBe(0);
  const next = await pr.git("rev-parse", "HEAD");
  await pr.commit("feature.ts", "another change\n");
  expect(await refusal(pr.hedge("review", "--scope", "final", "--base", next))).toContain(spent(2, "low"));
});

test("an interrupted confirmation still needs an answer when a fresh read covers HEAD", async () => {
  const { pr, base, directory } = await legacyConfirmation("final-1", "hedge", undefined, "medium");
  writeFileSync(join(directory, "findings.md"), "- blocker | feature.ts:1 | dropped a name | anchor: greet\n");
  await pr.hedge("review", "--scope", "final", "--base", base);
  const gate = await pr.hedge("gate");
  expect(gate.output).toContain("review: HEAD reviewed in final read 2");
  expect(gate.output).toContain("final read 1 has unanswered findings 1");
  writeFileSync(join(pr.repository, "responses.md"), "1. rejected: the name is present\n");
  await pr.hedge("respond", "--round", "final-1", "responses.md");
  const judge = fakeModel(pr, "JUDGE", verdict());
  expect((await pr.hedge("gate")).code).toBe(0);
  const prompt = judge.prompts().at(-1);
  expect(prompt).toContain("blocker | feature.ts:1 | dropped a name");
  expect(prompt).toContain("rejected: the name is present");
});

test("a confirmation interrupted before Hedge saved the reviewer cannot cover HEAD", async () => {
  const { pr, directory } = await legacyConfirmation();
  writeFileSync(join(directory, "findings.md"), "No findings.\n");
  expect((await pr.hedge("gate")).output).toContain("review: HEAD not reviewed");
});

test("a named review under confirm-1 is outside the review store", async () => {
  const { pr, directory } = await legacyConfirmation("confirm-1", "hedge", "reviewer");
  writeFileSync(join(directory, "findings.md"), "No findings.\n");
  expect((await pr.hedge("gate")).output).toContain("review: HEAD not reviewed");
});

test("a confirmation with an empty answer cannot cover HEAD even with a reviewer", async () => {
  const { pr, directory } = await legacyConfirmation("final-1", "hedge", "reviewer");
  writeFileSync(join(directory, "findings.md"), "  \n");
  expect((await pr.hedge("gate")).output).toContain("review: HEAD not reviewed");
});

test("an author cannot finish a legacy confirmation", async () => {
  const { pr } = await legacyConfirmation();
  writeFileSync(join(pr.repository, "findings.md"), "No findings.\n");
  await expect(pr.hedge("review-finish", "--round", "final-1", "--reviewer", "author", "findings.md")).rejects.toThrow("confirmation");
});

test.each(["final-1", "2"])("the gate gives no credit for an author's confirmation under %s", async (name) => {
  const { pr, directory } = await legacyConfirmation(name, "author");
  writeFileSync(join(directory, "findings.md"), "No findings.\n");
  expect((await pr.hedge("gate")).output).toContain("review: HEAD not reviewed");
});

test("a retry of the read that took the last slot reuses its reservation, and the read after it is refused", async () => {
  const { pr, reviewer } = await pullRequestAt("low", "non-critical", "full");
  const base = await panel(pr);
  await pr.commit("feature.ts", "greet 1\n");
  reviewer.answer("");
  expect(await refusal(pr.hedge("review", "--scope", "final", "--base", base))).toContain("gave no findings");
  reviewer.answer(clean);
  expect((await pr.hedge("review", "--scope", "final", "--base", base)).code).toBe(0);
  const read = await pr.git("rev-parse", "HEAD");
  await pr.commit("feature.ts", "greet 2\n");
  expect(await refusal(pr.hedge("review", "--scope", "final", "--base", read))).toContain(spent(2, "low"));
});

test("in mode supervised, at the cap the refusal asks the user's --override card, and --override runs the read", async () => {
  const { pr, reviewer } = await pullRequestAt("low", "non-critical", "supervised");
  const next = await spendTo(pr, reviewer, 2);
  const refused = await refusal(pr.hedge(...next));
  expect(refused).toContain(spent(2, "low"));
  expect(refused).toContain(capCard);
  expect(refused).toContain(noRecreate);
  expect(refused).toContain("Stop here, or ask the user for one --override read instead of closing and recreating the PR.");
  expect(refused).not.toContain("No agent read runs past the cap");

  pr.choose("Run one more round");
  reviewer.answer(clean);
  expect((await pr.hedge(...next, "--override", override)).code).toBe(0);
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
  const read = await pr.git("rev-parse", "HEAD");
  await pr.commit("feature.ts", "greet 2\n");
  await expect(pr.hedge("review-start", "--scope", "fixes", "--base", read)).rejects.toThrow(spent(2, "low"));
});

test("a level the user set on the level card uses that level's base cap and asks --override past it", async () => {
  const { pr, reviewer } = await pullRequestAt("low", "non-critical", "supervised");
  pr.choose("medium", levelCard);
  await pr.hedge("level", "set", "medium", "--message", "request-1:0");
  expect((await pr.hedge("level")).output).toContain("Review level: medium (set by 👤");
  const next = await spendTo(pr, reviewer, 3);
  const refused = await pr.hedge(...next).then(() => "ran", (error: Error) => error.message);
  expect(refused).toContain(spent(3, "medium"));
  expect(refused).toContain(`Question: "Run one more review round? example/product#42:`);
});

async function savedRead(pr: Checkout, round: string, ...scope: string[]) {
  expect((await pr.hedge("review-start", ...scope)).code).toBe(0);
  writeFileSync(join(pr.repository, "findings.md"), "- major | the greeting drops the name | anchor: greet\n");
  await pr.hedge("review-finish", "--round", round, "--reviewer", "gpt-6.1-sol", "findings.md");
  await answer(pr, round);
}

test("the PR's first panel at level low counts against the cap: once earlier reads spent it, the panel is refused under any spelling of the repository", async () => {
  const { pr } = await pullRequestAt("low");
  const base = await pr.git("rev-parse", "HEAD");
  await savedRead(pr, "1", "--scope", "full");
  await pr.commit("feature.ts", "greet 2\n");
  await savedRead(pr, "2", "--scope", "fixes", "--base", base);
  fakeModel(pr, "REVIEWER", clean);
  await expect(pr.hedge("review")).rejects.toThrow(spent(2, "low"));
  const respelled = ["--repo", "Example/Product", "--pr", "42"];
  await pr.hedge("require", "--none", "--reason", "fixture", ...respelled);
  await expect(pr.hedge("review", ...respelled)).rejects.toThrow(spent(2, "low"));
});

test("at the cap, test-only churn with no net change cannot reach a read by falling back to the panel diff", async () => {
  const { pr, reviewer } = await pullRequestAt("low", "non-critical", "full");
  const next = await spendTo(pr, reviewer, 2);
  const latest = next[next.indexOf("--base") + 1]!;
  await pr.git("reset", "-q", "--hard", latest);

  const churnCmd = `for i in $(seq 16); do
  echo "test(\\"churn $i\\", () => {});" > feature.test.ts; git add feature.test.ts; git commit -qm "Add test $i"
  git rm -q feature.test.ts; git commit -qm "Remove test $i"
done`;
  expect((await spawnAsync(["sh", "-ec", churnCmd], { cwd: pr.repository, env: pr.env })).exitCode).toBe(0);
  await expect(pr.hedge("review-start", "--scope", "final", "--base", latest)).rejects.toThrow(`the commits since ${latest.slice(0, 7)} change no file of the PR`);
});

test("at the cap, a read of 31 test-only commits past what the gate carries is refused like any other read", async () => {
  const { pr, reviewer } = await pullRequestAt("low", "non-critical", "auto");
  const next = await spendTo(pr, reviewer, 2);
  const latest = next[next.indexOf("--base") + 1]!;
  await pr.git("reset", "-q", "--hard", latest);
  const quiet = await spawnAsync(["sh", "-ec", `for i in $(seq 31); do echo "test(\\"greets $i\\", () => {});" > feature.test.ts; git add feature.test.ts; git commit -qm "Test $i"; done`], { cwd: pr.repository, env: pr.env });
  expect(quiet.exitCode).toBe(0);

  await expect(pr.hedge("review-start", "--scope", "final", "--base", latest)).rejects.toThrow(spent(2, "low"));
});

test("at the cap, a read of a base merge that resolved a conflict still runs and counts for nothing", async () => {
  const { pr, reviewer } = await pullRequestAt("low", "non-critical", "auto");
  const next = await spendTo(pr, reviewer, 2);
  const latest = next[next.indexOf("--base") + 1]!;
  await pr.git("reset", "-q", "--hard", latest);
  const merged = await spawnAsync(["sh", "-c", `git checkout -q main && echo "greet base" > feature.ts && git add feature.ts && git commit -qm "Base greeting" && git update-ref refs/remotes/origin/main HEAD && git checkout -q feature && ! git merge -q main && echo "greet 1 and the base" > feature.ts && git add feature.ts && git commit -q --no-edit`], { cwd: pr.repository, env: pr.env });
  expect(merged.exitCode).toBe(0);
  expect((await pr.hedge("review-start", "--scope", "final", "--base", latest)).output).toContain(`"id":"final-2"`);
  writeFileSync(join(pr.repository, "findings.md"), "No findings.\n");
  expect((await pr.hedge("review-finish", "--round", "final-2", "--reviewer", "gpt-6.1-sol", "findings.md")).code).toBe(0);
  const afterConflict = await pr.git("rev-parse", "HEAD");

  await pr.commit("feature.ts", "greet 2 and the base\n");
  await expect(pr.hedge("review-start", "--scope", "final", "--base", afterConflict)).rejects.toThrow(spent(2, "low"));
});

test("a medium-level PR with a clean verify read before its first full panel can still run its required full panel", async () => {
  const { pr } = await pullRequestAt("medium", "non-critical", "full");
  const first = await pr.git("rev-parse", "HEAD");
  await savedRead(pr, "1", "--scope", "full");
  await pr.commit("feature.ts", "greet 2\n");
  fakeModel(pr, "REVIEWER", clean);
  expect((await pr.hedge("review", "--lens", "correctness", "--scope", "final", "--base", first)).code).toBe(0);
  expect((await pr.hedge("gate")).output).toContain("no finished panel round on the PR");

  await pr.hedge("review");
  expect((await pr.hedge("review", "--wait", "--round", "2")).code).toBe(0);
  expect((await pr.hedge("gate")).output).not.toContain("no finished panel round on the PR");
});

test("past the budget at level medium the PR's first panel is refused without --override", async () => {
  const { pr } = await pullRequestAt("medium");
  let base = await pr.git("rev-parse", "HEAD");
  await savedRead(pr, "1", "--scope", "full");
  for (const read of [2, 3]) {
    await pr.commit("feature.ts", `greet ${read}\n`);
    await savedRead(pr, String(read), "--scope", "fixes", "--base", base);
    base = await pr.git("rev-parse", "HEAD");
  }
  fakeModel(pr, "REVIEWER", clean);
  await expect(pr.hedge("review")).rejects.toThrow(spent(3, "medium"));
});

test("--override stops with No mode when a lane has no own grant and incomplete T3 lineage", async () => {
  const { pr, reviewer } = await pullRequestAt("low", "non-critical", "full");
  const next = await spendTo(pr, reviewer, 2);
  const base = next.at(-1)!;
  pr.env.T3CODE_THREAD_ID = "lane-orphan";
  pr.t3.threads = async () => [{ id: "lane-orphan", title: "lane", projectId: "product", status: "idle", lineage: { parentThreadId: "missing-parent" } }];
  pr.choose("Run one more round");
  expect(await refusal(pr.hedge("review-start", "--scope", "final", "--base", base, "--override", override, "--thread", "thread-1"))).toContain("No mode: the T3 lineage of thread lane-orphan could not be read");
  expect((await pr.decide("list", "--class", "review")).output).not.toContain("👤");
});

test("the help of review and review-start names the cap of each level and no agent read past it", async () => {
  const pr = await checkout();
  for (const command of ["review", "review-start"]) {
    const help = (await pr.hedge(command, "--help")).output.replace(/\s+/g, " ");
    expect(help).toContain("sets its review cap: 2 reads at low, 3 at medium and 4 at high, round 1 included");
    expect(help).toContain("At the cap, first check whether the closing read applies.");
    expect(help).toContain("Auto and Full share one closing read per PR");
    if (command === "review") expect(help).toContain("A closing read keeps Codex read-only");
    expect(help).toContain("Only the user's --override runs another ordinary read past the cap");
    expect(help).not.toContain("--agent");
    expect(help).not.toContain("confirmation read");
    expect(help).toContain("The round keeps the decision. List decisions with hedge decision list.");
    expect(help).toContain("Never close and recreate a PR or split a small fix into a stack to reset a spent read budget.");
  }
  const review = (await pr.hedge("review", "--help")).output.replace(/\s+/g, " ");
  expect(review).toContain("Every full read by one reviewer gets the earlier findings with their answers");
  expect(review).toContain("hedge builds the prompt of a full read from the diff");
  expect(review).toContain("A final read, --scope final, is a verify read: it reads the delta from --base to HEAD and the findings answered fixed since");
  const start = (await pr.hedge("review-start", "--help")).output.replace(/\s+/g, " ");
  expect(start).toContain("across quiet commits is refused, unless the user's --override asks for it. A later round with the user's --override may be --scope full");
  const standing = (await pr.hedge("standing", "--help")).output.replace(/\s+/g, " ");
  expect(standing).toContain("Kinds review, judge and post-deploy-watch are retired: a review round past the cap needs the user's --override");
});

test("review and review-start refuse --agent", async () => {
  const { pr } = await pullRequestAt("medium", "non-critical", "full");
  for (const command of ["review", "review-start"]) {
    expect(await refusal(pr.hedge(command, "--scope", "full", "--agent", "one more read"))).toStartWith("Unknown option --agent");
  }
});

test("the pack's review ceiling question names the cap of each level", () => {
  const question = readFileSync(join(import.meta.dir, "../pack.json"), "utf8");
  expect(question).toContain(`Review reads have a cap for each review level: ${readCaps.low} at low, ${readCaps.medium} at medium, and ${readCaps.high} at high.`);
});

test("under the cap a later --scope full round without the user's --override is refused and names the fixes round to run", async () => {
  const { pr } = await pullRequestAt("medium", "non-critical", "full");
  const first = await panel(pr);
  await pr.commit("feature.ts", "greet by name\n");

  const refused = await refusal(pr.hedge("review-start", "--scope", "full"));

  expect(refused).toBe(`Round 2 needs --scope fixes --base ${first}, the commit of round 1. With the user's --override, --scope full reviews the whole PR diff again`);
  expect(existsSync(join(pr.pullRequest, "reviews", "2"))).toBe(false);
});

test("a round whose only introduced major is answered known buys no fixes round", async () => {
  const { pr } = await pullRequestAt("medium", "non-critical", "full");
  await pr.hedge("review");
  expect((await pr.hedge("review", "--wait")).code).toBe(0);
  const first = await pr.git("rev-parse", "HEAD");
  const numbers = [...(await pr.hedge("show", "--round", "1")).output.matchAll(/^(\d+)\. /gm)].map(([, number]) => number);
  writeFileSync(join(pr.repository, "responses.md"), numbers.map((number) => `${number}. known: listed under Known issues\n`).join(""));
  expect((await pr.hedge("respond", "--round", "1", "responses.md")).code).toBe(0);
  await pr.commit("feature.ts", "greet by name\n");

  expect(await refusal(pr.hedge("review-start", "--scope", "fixes", "--base", first))).toContain("found no bug in production code that the PR introduced");
  expect(existsSync(join(pr.pullRequest, "reviews", "2"))).toBe(false);
});

test("the last read of the budget waits for a base merge when the base changed files the PR changes, unless --allow-base-drift says to spend it", async () => {
  const { pr, reviewer } = await pullRequestAt("low", "non-critical", "full");
  const base = await panel(pr);
  await pr.commit("feature.ts", "greet 1\n");
  reviewer.answer(clean);
  await pr.advanceBase("notes.md", "the base moves on\n");
  await pr.advanceBase("feature.ts", "greet everyone\n");
  const refused = await refusal(pr.hedge("review", "--scope", "final", "--base", base));
  expect(refused).toContain("main has 1 commit since this PR's merge base that changes files this PR changes: feature.ts");
  expect(refused).toContain("Merge the base into the PR first");
  expect(refused).toContain("--allow-base-drift");
  expect((await pr.hedge("review", "--scope", "final", "--base", base, "--allow-base-drift")).code).toBe(0);
});

test("review-start also holds the last read for a base merge, unless --allow-base-drift says to spend it", async () => {
  const { pr, reviewer } = await pullRequestAt("low", "non-critical", "full");
  const base = await panel(pr);
  await pr.commit("feature.ts", "greet 1\n");
  reviewer.answer(clean);
  await pr.advanceBase("feature.ts", "greet everyone\n");
  expect(await refusal(pr.hedge("review-start", "--scope", "final", "--base", base))).toContain("--allow-base-drift");
  expect((await pr.hedge("review-start", "--scope", "final", "--base", base, "--allow-base-drift")).code).toBe(0);
});

test("the last read of the budget runs when the base changed only files the PR leaves alone", async () => {
  const { pr, reviewer } = await pullRequestAt("low", "non-critical", "full");
  const base = await panel(pr);
  await pr.commit("feature.ts", "greet 1\n");
  reviewer.answer(clean);
  await pr.advanceBase("notes.md", "the base moves on\n");
  expect((await pr.hedge("review", "--scope", "final", "--base", base)).code).toBe(0);
});

test("the last read sees base drift that a second remote fetched while the first remote of the repository is stale", async () => {
  const { pr, reviewer } = await pullRequestAt("low", "non-critical", "full");
  const base = await panel(pr);
  await pr.commit("feature.ts", "greet 1\n");
  reviewer.answer(clean);
  const stale = await pr.git("rev-parse", "refs/remotes/origin/main");
  await pr.advanceBase("feature.ts", "greet everyone\n");
  const { bare, url } = await githubRepository(pr, "upstream");
  await pr.git("push", "-q", bare, "main:refs/heads/main");
  await pr.git("remote", "add", "upstream", url);
  await pr.git("update-ref", "refs/remotes/origin/main", stale);
  expect(await refusal(pr.hedge("review", "--scope", "final", "--base", base))).toContain("main has 1 commit since this PR's merge base that changes files this PR changes: feature.ts");
});

test("a counted read that is not the last runs while the base changed files the PR changes", async () => {
  const { pr } = await pullRequestAt("low", "non-critical", "full");
  await pr.advanceBase("feature.ts", "greet everyone\n");
  expect((await pr.hedge("review")).code).toBe(0);
});

test("the last read runs when no fetch works and a stale first remote is behind a base the PR already merged", async () => {
  const { pr, reviewer } = await pullRequestAt("low", "non-critical", "full");
  const base = await panel(pr);
  await pr.commit("notes.md", "the PR's notes\n");
  const stale = await pr.git("rev-parse", "refs/remotes/origin/main");
  await pr.advanceBase("notes.md", "the base's notes\n");
  await pr.git("merge", "-q", "--no-edit", "-X", "ours", "main");
  await pr.commit("feature.ts", "greet 1\n");
  await pr.git("remote", "add", "upstream", "unreachable@github.com:example/product.git");
  await pr.git("update-ref", "refs/remotes/upstream/main", await pr.git("rev-parse", "main"));
  await pr.git("update-ref", "refs/remotes/origin/main", stale);
  reviewer.answer(clean);
  expect((await pr.hedge("review", "--scope", "final", "--base", base)).code).toBe(0);
});

test("the last read runs when no fetch works and the base changed only a file the PR took from a base merge that a stale first remote predates", async () => {
  const { pr, reviewer } = await pullRequestAt("low", "non-critical", "full");
  const base = await panel(pr);
  await pr.commit("feature.ts", "greet 1\n");
  const stale = await pr.git("rev-parse", "refs/remotes/origin/main");
  await pr.advanceBase("base-only.ts", "export const one = 1;\n");
  await pr.git("merge", "-q", "--no-edit", "main");
  await pr.advanceBase("base-only.ts", "export const one = 2;\n");
  await pr.git("remote", "add", "upstream", "unreachable@github.com:example/product.git");
  await pr.git("update-ref", "refs/remotes/upstream/main", await pr.git("rev-parse", "main"));
  await pr.git("update-ref", "refs/remotes/origin/main", stale);
  reviewer.answer(clean);
  expect((await pr.hedge("review", "--scope", "final", "--base", base)).code).toBe(0);
});

test("the last read waits when no fetch works, a second remote predates a base merge, and the base changes a file the PR set back to that remote's content", async () => {
  const { pr, reviewer } = await pullRequestAt("low", "non-critical", "full");
  const base = await panel(pr);
  await pr.advanceBase("shared.ts", "a\n");
  await pr.git("merge", "-q", "--no-edit", "main");
  const stale = await pr.git("rev-parse", "refs/remotes/origin/main");
  await pr.advanceBase("shared.ts", "b\n");
  await pr.git("merge", "-q", "--no-edit", "main");
  await pr.commit("shared.ts", "a\n");
  await pr.advanceBase("shared.ts", "c\n");
  await pr.git("remote", "add", "upstream", "unreachable@github.com:example/product.git");
  await pr.git("update-ref", "refs/remotes/upstream/main", stale);
  reviewer.answer(clean);
  expect(await refusal(pr.hedge("review", "--scope", "final", "--base", base))).toContain("changes files this PR changes: shared.ts");
});

test("the last read waits when one remote fetches a rewritten base that drops a commit the PR merged, and the other keeps that commit cached", async () => {
  const { pr, reviewer } = await pullRequestAt("low", "non-critical", "full");
  const base = await panel(pr);
  await pr.advanceBase("dropped.ts", "x\n");
  await pr.git("merge", "-q", "--no-edit", "main");
  const dropped = await pr.git("rev-parse", "refs/remotes/origin/main");
  await pr.git("branch", "-f", "main", "main~1");
  await pr.advanceBase("dropped.ts", "y\n");
  const { bare, url } = await githubRepository(pr, "upstream");
  await pr.git("push", "-q", bare, "main:refs/heads/main");
  await pr.git("remote", "add", "upstream", url);
  await pr.git("update-ref", "refs/remotes/origin/main", dropped);
  await pr.commit("feature.ts", "greet 1\n");
  reviewer.answer(clean);
  expect(await refusal(pr.hedge("review", "--scope", "final", "--base", base))).toContain("changes files this PR changes: dropped.ts");
});

test("the last read runs when a fetched base drops a commit the PR merged and a later one it did not, and a failed remote still caches both", async () => {
  const { pr, reviewer } = await pullRequestAt("low", "non-critical", "full");
  const base = await panel(pr);
  await pr.advanceBase("dropped.ts", "x\n");
  await pr.git("merge", "-q", "--no-edit", "main");
  await pr.advanceBase("dropped.ts", "z\n");
  const stale = await pr.git("rev-parse", "refs/remotes/origin/main");
  await pr.git("branch", "-f", "main", "main~2");
  const { bare, url } = await githubRepository(pr, "upstream");
  await pr.git("push", "-q", bare, "main:refs/heads/main");
  await pr.git("remote", "add", "upstream", url);
  await pr.git("update-ref", "refs/remotes/origin/main", stale);
  await pr.commit("feature.ts", "greet 1\n");
  reviewer.answer(clean);
  expect((await pr.hedge("review", "--scope", "final", "--base", base)).code).toBe(0);
});
