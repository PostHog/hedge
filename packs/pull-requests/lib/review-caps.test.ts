import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkout, cleanFixtures, fakeModel, graded, inMode, type Checkout } from "./proof-testing.ts";

afterEach(cleanFixtures);

const major = (anchor: string) => `FINDINGS:\n- feature.ts:1 | major | Correctness | the greeting drops the name | greet by name | anchor: ${anchor}\nCOVERED: feature.ts\n`;
const clean = "FINDINGS:\n(none)\nCOVERED: feature.ts\n";
const spent = (cap: number, level: string) => `The review budget of ${cap} reads at review level ${level} is spent`;
const noFurther = "no further read runs, --agent and --override alike";
const knownIssues = `list it in a "## Known issues" section of the PR body`;
const levelCard = "Which review level does example/product#42 get?";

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
  await pr.commit("feature.ts", "greet past the cap\n");
  return ["review", "--scope", "final", "--base", base];
}

test.each([["low", 2, "non-critical"], ["medium", 3, "non-critical"], ["high", 4, "critical (b)"]] as const)("level %s stops after %d reads, whatever pull-requests.reviewCeiling says", async (level, cap, tier) => {
  const { pr, reviewer } = await pullRequestAt(level, tier);
  expect((await pr.hedge("level")).output).toStartWith(`Review level: ${level} (`);
  const next = await spendTo(pr, reviewer, cap);
  await expect(pr.hedge(...next)).rejects.toThrow(spent(cap, level));
  await expect(pr.hedge(...next)).rejects.toThrow(knownIssues);
});

test.each([["medium", "auto", "non-critical", 3], ["high", "full", "critical (b)", 4], ["medium", "supervised", "non-critical", 3]] as const)("past the cap of level %s in mode %s, --agent and --override are refused, and the refusal names the revert and Known issues", async (level, mode, tier, cap) => {
  const { pr, reviewer } = await pullRequestAt(level, tier, mode);
  const next = await spendTo(pr, reviewer, cap);
  const refusal = async (...more: string[]) => (await pr.hedge(...next, ...more).then(() => "ran", (error: Error) => error.message));
  if (mode !== "supervised") expect(await refusal("--agent", "one more read")).toContain(`${spent(cap, level)}, and no read checks the production changes since`);
  if (mode !== "full") pr.choose("Run one more round");
  const flags = mode === "supervised" ? ["--override", `2026-10-25 "Run one more round"`] : ["--agent", "another read"];
  const refused = await refusal(...flags);
  for (const part of [noFurther, knownIssues]) expect(refused).toContain(part);
  expect(refused).toMatch(/Revert each commit of the PR since [0-9a-f]{7} that changes production code/);
});

test("past the cap a round of the fixes is refused with the revert of the commits no read checked", async () => {
  const { pr, reviewer } = await pullRequestAt("medium");
  const next = await spendTo(pr, reviewer, 3);
  const base = next.at(-1)!;
  const refused = await pr.hedge("review", "--lens", "correctness", "--scope", "fixes", "--base", base).then(() => "ran", (error: Error) => error.message);
  expect(refused).toContain(`${spent(3, "medium")}, and no read checks the production changes since ${base.slice(0, 7)}`);
  expect(refused).toContain(`Revert each commit of the PR since ${base.slice(0, 7)} that changes production code`);
  expect(refused).toContain(knownIssues);
});

test("past the cap a round of the fixes on a new branch from an earlier read names the revert from that read, not from a read off HEAD's history", async () => {
  const { pr, reviewer } = await pullRequestAt("medium");
  await spendTo(pr, reviewer, 3);
  const earlier = await pr.git("rev-parse", "HEAD~2");
  await pr.git("reset", "--hard", earlier);
  await pr.commit("feature.ts", "greet on another branch\n");
  const refused = await pr.hedge("review", "--lens", "correctness", "--scope", "fixes", "--base", earlier).then(() => "ran", (error: Error) => error.message);
  expect(refused).toContain(`Revert each commit of the PR since ${earlier.slice(0, 7)} that changes production code`);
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

test("past the budget a full panel an older engine reserved without the panel flag still uses the first-panel pass", async () => {
  const { pr, reviewer } = await pullRequestAt("low");
  const base = await panel(pr);
  const reservation = join(pr.pullRequest, "reviews", "1", "round.json");
  const { panel: _, ...unflagged } = JSON.parse(readFileSync(reservation, "utf8"));
  writeFileSync(reservation, JSON.stringify(unflagged));
  await finalRead(pr, reviewer, base, 1, clean);
  await pr.commit("feature.ts", "greet past the cap\n");
  await expect(pr.hedge("review")).rejects.toThrow(spent(2, "low"));
});

test("a level the user set on the level card allows no read past its cap either", async () => {
  const { pr, reviewer } = await pullRequestAt("low", "non-critical", "supervised");
  pr.choose("medium", levelCard);
  await pr.hedge("level", "set", "medium", "--message", "request-1:0");
  expect((await pr.hedge("level")).output).toContain("Review level: medium (set by 👤");
  const next = await spendTo(pr, reviewer, 3);
  await expect(pr.hedge(...next)).rejects.toThrow(spent(3, "medium"));
  await expect(pr.hedge(...next)).rejects.toThrow(noFurther);
});

async function savedRead(pr: Checkout, round: string, ...scope: string[]) {
  expect((await pr.hedge("review-start", ...scope)).code).toBe(0);
  writeFileSync(join(pr.repository, "findings.md"), "- major | the greeting drops the name | anchor: greet\n");
  await pr.hedge("review-finish", "--round", round, "--reviewer", "gpt-6.1-sol", "findings.md");
  await answer(pr, round);
}

test("past the budget the PR's first full panel still runs once, under any spelling of the repository, and a panel of the fixes does not", async () => {
  const { pr } = await pullRequestAt("low");
  const first = await pr.git("rev-parse", "HEAD");
  await savedRead(pr, "1", "--scope", "full");
  await pr.commit("feature.ts", "greet 1\n");
  await savedRead(pr, "2", "--scope", "fixes", "--base", first);
  fakeModel(pr, "REVIEWER", clean);

  await expect(pr.hedge("review", "--lens", "correctness", "--scope", "fixes", "--base", first)).rejects.toThrow(spent(2, "low"));
  await pr.hedge("review");
  expect((await pr.hedge("review", "--wait")).code).toBe(0);
  const respelled = ["--repo", "Example/Product", "--pr", "42"];
  await pr.hedge("require", "--none", "--reason", "fixture", ...respelled);
  await expect(pr.hedge("review", ...respelled)).rejects.toThrow(spent(2, "low"));
});

test("past the budget a full panel that still runs under one spelling leaves no pass for a full panel under another", async () => {
  const { pr } = await pullRequestAt("low");
  const first = await pr.git("rev-parse", "HEAD");
  await savedRead(pr, "1", "--scope", "full");
  await pr.commit("feature.ts", "greet 1\n");
  await savedRead(pr, "2", "--scope", "fixes", "--base", first);
  const [started, held] = [join(pr.home, "lens-started"), join(pr.home, "lens-held")];
  execFileSync("mkfifo", [started, held]);
  pr.env.HEDGE_PROOF_REVIEWER = `cat > /dev/null; if mkdir "${pr.home}/lens-holds"; then echo started > "${started}"; cat "${held}"; else printf "%s" '${clean}'; fi`;
  const panel = pr.hedge("review");
  await Bun.spawn(["cat", started], { stdout: "ignore" }).exited;
  const respelled = ["--repo", "Example/Product", "--pr", "42"];
  await pr.hedge("require", "--none", "--reason", "fixture", ...respelled);
  const second = await pr.hedge("review", ...respelled).then(() => "ran", (error: Error) => error.message);
  await Bun.spawn(["sh", "-c", 'printf "%s" "$1" > "$2"', "release", clean, held]).exited;
  expect((await panel).code).toBe(0);
  expect(second).toContain("Wait for it to end, or run hedge proof review --wait");
});

test("past the budget a finished panel of the fixes leaves the PR's first full panel its pass", async () => {
  const { pr } = await pullRequestAt("low");
  const first = await pr.git("rev-parse", "HEAD");
  await savedRead(pr, "1", "--scope", "full");
  await pr.commit("feature.ts", "greet 1\n");
  fakeModel(pr, "REVIEWER", clean);
  expect((await pr.hedge("review", "--lens", "correctness", "--scope", "fixes", "--base", first)).code).toBe(0);
  expect((await pr.hedge("review", "--wait")).code).toBe(0);
  expect((await pr.hedge("review")).code).toBe(0);
});
