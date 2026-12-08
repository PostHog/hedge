import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkout, cleanFixtures, fakeModel, graded, hubAt, inMode, settings, type Checkout } from "./proof-testing.ts";
import { spawnAsync } from "../../../src/testing/spawn.ts";
import { guard } from "../../guards/hooks/guards.ts";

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

test.each([["low", 3, "non-critical"], ["medium", 4, "non-critical"], ["high", 5, "non-critical"]] as const)("level %s stops at base cap %d reads without --agent, offers 2 post-stage --scope final reads, and unlocks known answers at the base cap", async (level, cap, tier) => {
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

test.each([["low", "auto", "non-critical", 3], ["medium", "full", "non-critical", 4], ["high", "auto", "non-critical", 5]] as const)("at level %s in mode %s, --agent runs up to 2 narrow --scope final reads past base cap %d and stops at the hard ceiling", async (level, mode, tier, cap) => {
  const { pr, reviewer } = await pullRequestAt(level, tier, mode);
  const ceiling = cap + 2;
  const atCeiling = await spendTo(pr, reviewer, ceiling, cap);
  pr.ci([{ name: "test", bucket: "fail" }]);

  const refused = await pr.hedge(...atCeiling, "--agent", "one too many").then(() => "ran", (error: Error) => error.message);
  expect(refused).toContain(ceilingSpent(ceiling, cap, level));
  expect(refused).toContain(knownIssues);
  expect(refused).toContain(noRecreate);
  if (mode === "full") expect(refused).toContain("Mode full has 2 of 2 confirmation reads left");
  expect(refused).toContain("Do not ask the user for another round.");
  expect(refused).toContain("The user's --override runs one:");
  expect(refused).toContain(`Question: "Run one more review round? example/product#42:`);
  pr.choose("Run one more round");
  reviewer.answer(clean);
  expect((await pr.hedge(...atCeiling, "--override", override)).code).toBe(0);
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

const confirmationsLeft = (left: number) => `Mode full has ${left} of 2 confirmation reads left`;
const confirmationsSpent = "No further agent read runs in mode full: its 2 confirmation reads are spent.";
const afterConfirmations = "After them, revert or cut the unread commit, and list a finding a finished read left open under Known issues.";
const refusal = (run: Promise<unknown>) => run.then(() => "ran", (error: Error) => error.message);

async function atFullCeiling(mode: "auto" | "full" = "full") {
  const { pr, reviewer } = await pullRequestAt("low", "non-critical", mode);
  pr.ci([{ name: "test", bucket: "pass" }]);
  const next = await spendTo(pr, reviewer, 5, 3);
  reviewer.answer(clean);
  return { pr, reviewer, base: next.at(-1)! };
}

async function confirm(pr: Checkout, base: string, read: string) {
  const ran = await pr.hedge("review", "--scope", "final", "--base", base, "--agent", `confirm ${read}`);
  expect(ran.code).toBe(0);
  const head = await pr.git("rev-parse", "HEAD");
  await pr.commit("feature.ts", `greet ${read}\n`);
  return head;
}

test("in mode full at the ceiling, when the gate fails only because HEAD is not reviewed, 2 confirmation reads of the delta run and the 3rd is refused", async () => {
  const { pr, reviewer, base } = await atFullCeiling();
  const gate = await pr.hedge("gate").then((run) => run, (error: Error) => ({ code: 1, output: error.message }));
  expect(gate.output).toContain("review: HEAD not reviewed");
  pr.githubHead(base);
  expect(await refusal(pr.hedge("review", "--scope", "final", "--base", base, "--agent", "confirm unpushed"))).toContain(confirmationsLeft(2));
  pr.githubHead(undefined);

  const first = await confirm(pr, base, "confirmed 1");
  expect(reviewer.prompts().at(-1)).toContain("This is a post-budget narrow final read: the diff holds only the fixes since the latest reviewed commit.");
  expect(reviewer.prompts().at(-1)).toContain(`Review the change ${base}..${first}`);
  const second = await confirm(pr, first, "confirmed 2");

  const refused = await refusal(pr.hedge("review", "--scope", "final", "--base", second, "--agent", "confirm 3"));
  expect(refused).toContain(ceilingSpent(5, 3, "low"));
  expect(refused).toContain(confirmationsSpent);
  expect(refused).toContain(afterConfirmations);
});

async function strandedConfirmation(...phase: string[]) {
  const { pr, reviewer, base } = await atFullCeiling();
  const hub = hubAt(pr);
  inMode(pr, "full");
  hub.state.afterAppend = () => { hub.state.hub = "down"; };
  const ask = ["review", "--scope", "final", ...phase, "--base", base, "--agent", "confirm the fix"];
  expect(await refusal(pr.hedge(...ask))).toStartWith("Maybe recorded");
  hub.state.afterAppend = undefined;
  hub.state.hub = "up";
  return { pr, reviewer, ask, base };
}

const lapsed = "example/product#42: final-5 is a confirmation read with no findings, and HEAD no longer qualifies for one, so Hedge did not run its reviewer. The read still counts, and the push guard lets a new HEAD through. A confirmation read needs mode full and a hedge proof gate that fails only because HEAD is not reviewed; once HEAD qualifies again, run this command again";

const pushRefusal = (pr: Checkout) => guard({ tool_name: "Bash", tool_input: { command: "git push origin feature" }, cwd: pr.repository }, pr.home, pr.repository)?.hookSpecificOutput.permissionDecisionReason;

test.each([
  ["the thread left mode full", (pr: Checkout) => inMode(pr, "auto"), (pr: Checkout) => inMode(pr, "full")],
  ["CI turned red", (pr: Checkout) => pr.ci([{ name: "test", bucket: "fail" }]), (pr: Checkout) => pr.ci([{ name: "test", bucket: "pass" }])],
  ["HEAD still qualifies", () => undefined, undefined],
] as const)("a confirmation read whose decision the hub took but never confirmed is checked again before its reviewer runs, and stays charged when refused: %s", async (_, change, restore) => {
  const { pr, reviewer, ask, base } = await strandedConfirmation();
  const push = pushRefusal(pr);
  const head = await pr.git("rev-parse", "HEAD");
  expect(push).toContain(`review round final-5 of example/product#42 on ${head.slice(0, 12)} has no findings yet. Run a failed review again with \`hedge proof review --repo example/product --pr 42 --commit ${head} --scope final --base ${base}\`. `);
  expect(push).not.toContain("review-finish");
  const asked = reviewer.prompts().length;

  change(pr);
  if (restore) {
    expect(await refusal(pr.hedge(...ask))).toBe(lapsed);
    expect(reviewer.prompts().length).toBe(asked);
    expect(existsSync(join(pr.pullRequest, "reviews/final-5/round.json"))).toBe(true);
    expect(pushRefusal(pr)).toBeUndefined();
    restore(pr);
  }
  expect(await refusal(pr.hedge(...ask))).toBe("ran");
  expect(reviewer.prompts().length).toBe(asked + 1);
});

test("the push guard names the saved phase of an unfinished confirmation read in its retry command", async () => {
  const { pr, base } = await strandedConfirmation("--phase", "babysit");
  const head = await pr.git("rev-parse", "HEAD");
  expect(pushRefusal(pr)).toContain(`\`hedge proof review --repo example/product --pr 42 --commit ${head} --scope final --base ${base} --phase babysit\``);
});

test("a recorded confirmation read whose reviewer never started, because GitHub failed first, is checked again before its reviewer starts", async () => {
  const { pr, reviewer, base } = await atFullCeiling();
  const hub = hubAt(pr);
  inMode(pr, "full");
  const unreadable = join(pr.repository, "../github/pull-error-42");
  hub.state.afterAppend = () => writeFileSync(unreadable, "HTTP 502: Bad Gateway");
  const ask = ["review", "--scope", "final", "--base", base, "--agent", "confirm the fix"];
  expect(await refusal(pr.hedge(...ask))).toContain("HTTP 502");
  hub.state.afterAppend = undefined;
  rmSync(unreadable);
  const asked = reviewer.prompts().length;

  inMode(pr, "auto");
  expect(await refusal(pr.hedge(...ask))).toBe(lapsed);
  expect(reviewer.prompts().length).toBe(asked);
});

test("in mode full a confirmation read runs while CI at HEAD is still pending", async () => {
  const { pr, base } = await atFullCeiling();
  pr.ci([{ name: "test", bucket: "pending" }]);
  expect((await pr.hedge("review", "--scope", "final", "--base", base, "--agent", "confirm while CI runs")).code).toBe(0);
});

test("in mode full the three-failing-reads cut holds a confirmation read too", async () => {
  const { pr, reviewer } = await pullRequestAt("low", "non-critical", "full");
  pr.ci([{ name: "test", bucket: "pass" }]);
  let base = await panel(pr);
  for (const read of [1, 2, 3, 4]) base = await finalRead(pr, reviewer, base, read, read > 2 ? major(`greet ${read}`) : clean, ...read > 2 ? ["--agent", `post-stage fix ${read}`] : []);
  await pr.commit("feature.ts", "greet past 5\n");
  reviewer.answer(major("greet 5"));
  const first = await confirm(pr, base, "confirmed 1");
  await answer(pr, "final-5");

  const refused = await refusal(pr.hedge("review", "--scope", "final", "--base", first, "--agent", "confirm 2"));
  expect(refused).toContain("Final reads final-3, final-4 and final-5 each found a blocker or major the PR introduced");
});

test("in mode full a confirmation read whose reviewer failed is dropped on the next HEAD and still counts, so a new HEAD does not refill the allowance", async () => {
  const { pr, reviewer, base } = await atFullCeiling();
  const answering = pr.env.HEDGE_PROOF_REVIEWER;
  pr.env.HEDGE_PROOF_REVIEWER = "cat >/dev/null; echo 'the reviewer stopped' >&2; exit 1";
  expect(await refusal(pr.hedge("review", "--scope", "final", "--base", base, "--agent", "confirm 1"))).toContain("gave no findings");
  expect(pushRefusal(pr)).toBeUndefined();
  const record = join(pr.pullRequest, "reviews/final-5/round.json");
  const retrying = join(pr.home, "retrying.json");
  pr.env.HEDGE_PROOF_REVIEWER = `cat >/dev/null; cp "${record}" "${retrying}"; echo 'the reviewer stopped again' >&2; exit 1`;
  expect(await refusal(pr.hedge("review", "--scope", "final", "--base", base, "--agent", "confirm 1"))).toContain("gave no findings");
  expect(pushRefusal(pr)).toBeUndefined();
  renameSync(retrying, record);
  expect(pushRefusal(pr)).toContain("review round final-5 of example/product#42");
  pr.env.HEDGE_PROOF_REVIEWER = answering;
  const asked = reviewer.prompts().length;
  pr.ci([{ name: "test", bucket: "fail" }]);
  expect(await refusal(pr.hedge("review", "--scope", "final", "--base", base, "--agent", "confirm 1"))).toBe(lapsed);
  expect(reviewer.prompts().length).toBe(asked);
  expect(pushRefusal(pr)).toBeUndefined();
  pr.ci([{ name: "test", bucket: "pass" }]);
  reviewer.answer(clean);
  await pr.commit("feature.ts", "greet on a new head\n");
  const second = await confirm(pr, base, "confirmed 2");
  expect((await pr.hedge("show")).output).toContain("final read 5 on ");
  expect((await pr.hedge("gate").then((run) => run.output, (error: Error) => error.message))).toMatch(/review: final read 5 on [0-9a-f]{7} dropped at /);

  const refused = await refusal(pr.hedge("review", "--scope", "final", "--base", second, "--agent", "confirm 3"));
  expect(refused).toContain(confirmationsSpent);
});

test.each(["auto", "supervised"] as const)("in mode %s at the ceiling, a HEAD the gate holds only as unread still gets no read past the ceiling", async (mode) => {
  const { pr, base } = await atFullCeiling("auto");
  inMode(pr, mode);
  const refused = await refusal(pr.hedge("review", "--scope", "final", "--base", base, ...mode === "auto" ? ["--agent", "confirm"] : []));
  expect(refused).toContain(ceilingSpent(5, 3, "low"));
  expect(refused).toContain(`Question: "Run one more review round? example/product#42:`);
  expect(refused).not.toContain("confirmation read");
});

test.each([
  ["an open blocker under Known issues", (pr: Checkout) => pr.pullRequestState({ body: `${graded("non-critical", "low")}\n## Known issues\n\n- blocker: feature.ts:1 the greeting drops the name\n` })],
  ["an owed proof", (pr: Checkout) => pr.hedge("require", "--kinds", "live-run")],
  ["red CI", (pr: Checkout) => pr.ci([{ name: "test", bucket: "fail" }])],
] as const)("in mode full at the ceiling, a gate that also fails on %s gets no confirmation read", async (_, failToo) => {
  const { pr, base } = await atFullCeiling();
  await failToo(pr);
  const refused = await refusal(pr.hedge("review", "--scope", "final", "--base", base, "--agent", "confirm"));
  expect(refused).toContain(ceilingSpent(5, 3, "low"));
  expect(refused).toContain(confirmationsLeft(2));
  expect(refused).toContain(afterConfirmations);
});

test("in mode full at the ceiling, no --scope fixes or --scope full panel runs as a confirmation read", async () => {
  const { pr, base } = await atFullCeiling();
  for (const scope of [["--scope", "fixes", "--base", base], ["--scope", "full"]]) {
    const refused = await refusal(pr.hedge("review", "--lens", "correctness", ...scope, "--agent", "confirm"));
    expect(refused).toContain(ceilingSpent(5, 3, "low"));
    expect(refused).toContain(confirmationsLeft(2));
  }
});

test("in mode full at the ceiling, a HEAD that does not descend from the latest reviewed commit gets no confirmation read", async () => {
  const { pr, base } = await atFullCeiling();
  await pr.git("reset", "-q", "--hard", `${base}~1`);
  await pr.commit("feature.ts", "greet off the reviewed history\n");
  const refused = await refusal(pr.hedge("review", "--scope", "final", "--base", base, "--agent", "confirm"));
  expect(refused).toContain(ceilingSpent(5, 3, "low"));
  expect(refused).toContain(confirmationsLeft(2));
});

test("in mode full a confirmation read runs only as a read Hedge captures: review-start cannot reserve one, and review-finish cannot save an author's findings into one", async () => {
  const { pr, base } = await atFullCeiling();
  const started = await refusal(pr.hedge("review-start", "--scope", "final", "--base", base, "--agent", "confirm by hand"));
  expect(started).toContain(confirmationsLeft(2));

  const answering = pr.env.HEDGE_PROOF_REVIEWER;
  pr.env.HEDGE_PROOF_REVIEWER = "cat >/dev/null; echo 'the reviewer stopped' >&2; exit 1";
  expect(await refusal(pr.hedge("review", "--scope", "final", "--base", base, "--agent", "confirm 1"))).toContain("gave no findings");
  pr.env.HEDGE_PROOF_REVIEWER = answering;
  writeFileSync(join(pr.repository, "findings.md"), "No findings.\n");
  const finished = await refusal(pr.hedge("review-finish", "--round", "final-5", "--reviewer", "gpt-6.2-sol", "findings.md"));
  expect(finished).toContain("A confirmation read takes only the findings Hedge captures");

  const round = join(pr.pullRequest, "reviews", "final-5");
  writeFileSync(join(round, "findings.md"), "No findings.\n");
  writeFileSync(join(round, "round.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(round, "round.json"), "utf8")), reviewer: "an older engine", capturedBy: "author" }));
  expect(await pr.hedge("gate").then((run) => run.output, (error: Error) => error.message)).toContain("review: HEAD not reviewed");
});

test("in mode full a second spelling of the repository that points at the same records counts each confirmation read once", async () => {
  const { pr, base } = await atFullCeiling();
  const owner = join(pr.pullRequest, "../..");
  if (!existsSync(join(owner, "..", "Example"))) symlinkSync(owner, join(owner, "..", "Example"));
  await confirm(pr, base, "confirmed 1");
  const second = await pr.git("rev-parse", "HEAD~1");
  expect((await pr.hedge("review", "--scope", "final", "--base", second, "--agent", "confirm 2")).code).toBe(0);
});

test("in mode full with candidate gating on, a HEAD without its candidate mark gets no confirmation read", async () => {
  const { pr, base } = await atFullCeiling();
  pr.env.HEDGE_SETTINGS = JSON.stringify({ ...settings, "pull-requests.gateOnCandidate": "on" });
  expect(await refusal(pr.hedge("review", "--scope", "final", "--base", base, "--agent", "confirm"))).toContain(confirmationsLeft(2));
  expect((await pr.hedge("candidate")).code).toBe(0);
  expect((await pr.hedge("review", "--scope", "final", "--base", base, "--agent", "confirm")).code).toBe(0);
});

test("in mode full, the user's --override runs before and after both confirmation reads without consuming them or switching modes", async () => {
  const { pr, reviewer, base } = await atFullCeiling();
  pr.say("Run one more round");
  expect(await refusal(pr.hedge("review", "--scope", "final", "--base", base, "--override", override))).toContain("is a message the user typed");

  pr.choose("Run one more round");
  expect((await pr.hedge("review", "--scope", "final", "--base", base, "--override", override)).code).toBe(0);
  const afterOverride = await pr.git("rev-parse", "HEAD");
  await pr.commit("feature.ts", "greet after first override\n");

  const first = await confirm(pr, afterOverride, "confirmed 1");
  const second = await confirm(pr, first, "confirmed 2");

  const refused = await refusal(pr.hedge("review", "--scope", "final", "--base", second, "--agent", "confirm 3"));
  expect(refused).toContain(confirmationsSpent);
  expect(refused).toContain("Do not ask the user for another round.");
  expect(refused).toContain("The user's --override runs one:");
  expect(refused).toContain(`Question: "Run one more review round? example/product#42:`);

  pr.clock.now = new Date("2026-10-26T12:00:00Z");
  pr.choose("Run one more round (Recommended)");
  const asked = reviewer.prompts().length;
  expect((await pr.hedge("review", "--scope", "final", "--base", second, "--override", `2026-10-26 "Run one more round (Recommended)"`)).code).toBe(0);
  expect(reviewer.prompts().length).toBe(asked + 1);
  expect((await pr.decide("list", "--class", "review")).output).toContain(`👤 **Run one more review round? example/product#42:`);
});

test("in mode full, --override on an unrecorded confirmation read is refused without replacing its decision or consuming the user's answer", async () => {
  const { pr, ask, base } = await strandedConfirmation();
  pr.choose("Run one more round");
  const withOverride = ["review", "--scope", "final", "--base", base, "--override", override];
  expect(await refusal(pr.hedge(...withOverride))).toContain("is an unrecorded confirmation read; retry it without --override");
  expect(await refusal(pr.hedge(...ask))).toBe("ran");
  await pr.commit("feature.ts", "greet after confirmation retry\n");
  const head = await pr.git("rev-parse", "HEAD~1");
  expect((await pr.hedge("review", "--scope", "final", "--base", head, "--override", override)).code).toBe(0);
});

test("--override stops with No mode when a lane has no own grant and incomplete T3 lineage", async () => {
  const { pr, base } = await atFullCeiling();
  pr.env.T3CODE_THREAD_ID = "lane-orphan";
  pr.t3.threads = async () => [{ id: "lane-orphan", title: "lane", projectId: "product", status: "idle", lineage: { parentThreadId: "missing-parent" } }];
  pr.choose("Run one more round");
  expect(await refusal(pr.hedge("review-start", "--scope", "final", "--base", base, "--override", override, "--thread", "thread-1"))).toContain("No mode: the T3 lineage of thread lane-orphan could not be read");
  expect((await pr.decide("list", "--class", "review")).output).not.toContain("👤");
});
