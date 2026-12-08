import { afterEach, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseVerify, verifyPrompt } from "./proof-verify.ts";
import { historyCap } from "./proof-review.ts";
import { checkout, cleanFixtures, fakeModel, reviewHead, type Checkout } from "./proof-testing.ts";

afterEach(cleanFixtures);

const firstFindings = [
  "- major | feature.ts:1 | the greeting drops the name | members see no name | anchor: greet",
  "- major | feature.ts:2 | the farewell drops the name | members see no name | anchor: bye",
  "- major | feature.ts:3 | the reader trusts the header | a forged header passes | anchor: read",
].join("\n") + "\n";

async function respond(pr: Checkout, round: string, answers: string) {
  writeFileSync(join(pr.repository, "responses.md"), answers);
  expect((await pr.hedge("respond", "--round", round, "responses.md")).code).toBe(0);
}

async function fixedPullRequest(answer = "No findings.\n") {
  const pr = await checkout();
  await pr.commit("feature.ts", "greet\nbye\nread\nkeep\n");
  await pr.hedge("require", "--none", "--reason", "fixture");
  const reviewed = await reviewHead(pr, firstFindings);
  await respond(pr, "1", "1. fixed in 1a2b3c4: the greeting names the member\n2. fixed in 1a2b3c4: the farewell names the member\n3. rejected: the header is signed upstream\n");
  await pr.commit("feature.ts", "greet the member\nbye the member\nread\nkeep\n");
  const reviewer = fakeModel(pr, "REVIEWER", answer);
  return { pr, reviewed, reviewer };
}

const finalRead = (pr: Checkout, base: string, ...more: string[]) => pr.hedge("review", "--scope", "final", "--base", base, ...more);
const failure = (run: Promise<unknown>) => run.then(() => "", (error: Error) => error.message);
const saved = (pr: Checkout, round: string) => readFileSync(join(pr.pullRequest, "reviews", round, "findings.md"), "utf8");
const roundJson = (pr: Checkout, round: string) => JSON.parse(readFileSync(join(pr.pullRequest, "reviews", round, "round.json"), "utf8"));
const gate = async (pr: Checkout) => (await pr.hedge("gate")).output;

test("a final read after round 1 gets the verify prompt: the delta since the latest reviewed commit and the findings answered fixed, without rubric, lens, PR body or history", async () => {
  const { pr, reviewed, reviewer } = await fixedPullRequest("VERIFY:\n- closed 1.1\n- closed 1.2\n");
  const head = await pr.git("rev-parse", "HEAD");

  expect((await finalRead(pr, reviewed)).code).toBe(0);

  const prompt = reviewer.prompts().at(-1)!;
  expect(prompt).toContain(`${reviewed}..${head}`);
  expect(prompt).toContain("+greet the member");
  expect(prompt).toContain("1.1: - major | feature.ts:1 | the greeting drops the name | members see no name | anchor: greet\n  answer: 1. fixed in 1a2b3c4: the greeting names the member");
  expect(prompt).toContain("1.2: - major | feature.ts:2 | the farewell drops the name");
  expect(prompt).not.toContain("1.3:");
  expect(prompt).toContain("VERIFY:");
  expect(prompt).toContain("BLOCKERS:");
  expect(prompt).toContain("NOTES:");
  for (const left of ["<pr-description>", "Correctness lens", "<earlier-answers>", "The rubric is", "REVIEW.md"]) expect(prompt).not.toContain(left);
});

test("a verify read needs no coding standards, as its prompt holds no rubric", async () => {
  const { pr, reviewed } = await fixedPullRequest("VERIFY:\n- closed 1.1\n- closed 1.2\n");
  rmSync(join(pr.home, ".agents/guides/coding-standards.md"));

  expect((await finalRead(pr, reviewed)).code).toBe(0);
  expect(saved(pr, "final-1")).toStartWith("VERIFY:\n- closed 1.1\n- closed 1.2\n");
});

test("a fixes round and a babysit final read get the verify prompt too", async () => {
  const fixes = await fixedPullRequest("VERIFY:\n- closed 1.1\n- closed 1.2\n");
  expect((await fixes.pr.hedge("review", "--scope", "fixes", "--base", fixes.reviewed, "--single")).code).toBe(0);
  expect(fixes.reviewer.prompts().at(-1)).toContain("VERIFY:");
  expect(fixes.reviewer.prompts().at(-1)).not.toContain("The rubric is");

  const babysit = await fixedPullRequest("VERIFY:\n- closed 1.1\n- closed 1.2\n");
  expect((await finalRead(babysit.pr, babysit.reviewed, "--phase", "babysit")).code).toBe(0);
  expect(babysit.reviewer.prompts().at(-1)).toContain("VERIFY:");
  expect(babysit.reviewer.prompts().at(-1)).not.toContain("The rubric is");
});

test("each read after round 1 reads the delta from the latest reviewed commit, not every fix since the panel", async () => {
  const { pr, reviewed, reviewer } = await fixedPullRequest("VERIFY:\n- closed 1.1\n- closed 1.2\n");
  expect((await finalRead(pr, reviewed)).code).toBe(0);
  const first = await pr.git("rev-parse", "HEAD");
  await pr.commit("feature.ts", "greet the member\nbye the member\nread\nkeep it\n");
  reviewer.answer("No findings.\n");

  expect((await finalRead(pr, first)).code).toBe(0);

  const prompt = reviewer.prompts().at(-1)!;
  expect(prompt).toContain(`${first}..`);
  expect(prompt).toContain("+keep it");
  expect(prompt).not.toContain("+greet the member");
});

test("closed lines and notes need no answer, and a clean verify read reviews HEAD", async () => {
  const { pr, reviewed } = await fixedPullRequest("VERIFY:\n- closed 1.1\n- closed 1.2\n\nNOTES:\n- major | feature.ts:4 | the keep line could be shorter\n");

  expect((await finalRead(pr, reviewed)).code).toBe(0);

  const output = await gate(pr);
  expect(output).not.toContain("unanswered findings");
  expect(output).toContain("review: HEAD reviewed in final read 1");
});

test("an open line is saved with the original finding's severity and file:line, and needs an answer", async () => {
  const { pr, reviewed } = await fixedPullRequest("VERIFY:\n- closed 1.1\n- open 1.2 | the farewell still drops the name on the second line\n");

  expect((await finalRead(pr, reviewed)).code).toBe(0);

  expect(saved(pr, "final-1")).toContain("- major | feature.ts:2 | open 1.2: the farewell still drops the name on the second line | the finding: the farewell drops the name");
  expect(await gate(pr)).toContain("review: final read 1 has unanswered findings 1;");
});

test("a blocker anchored to an added or removed line needs an answer; one on a context line, outside the delta, or without an anchor is saved as a note", async () => {
  const blockers = [
    "- blocker | feature.ts:1 | the member name leaks to the log | anyone with logs reads it | anchor: greet the member",
    "- blocker | feature.ts:3 | the reader trusts the header | a forged header passes | anchor: read",
    "- blocker | other.ts:1 | the other file breaks | it crashes | anchor: other",
    "- blocker | feature.ts:2 | the farewell breaks | it crashes",
  ].join("\n");
  const { pr, reviewed } = await fixedPullRequest(`VERIFY:\n- closed 1.1\n- closed 1.2\nBLOCKERS:\n${blockers}\n`);

  expect((await finalRead(pr, reviewed)).code).toBe(0);

  const findings = saved(pr, "final-1");
  expect(findings.split("NOTES:")[0]).toContain("the member name leaks to the log");
  expect(findings.split("NOTES:")[1]).toContain("the reader trusts the header");
  expect(findings.split("NOTES:")[1]).toContain("the other file breaks");
  expect(findings.split("NOTES:")[1]).toContain("the farewell breaks");
  expect(await gate(pr)).toContain("review: final read 1 has unanswered findings 1;");
});

test("a blocker anchored to a removed line counts, as a removed guard is a real anchor", async () => {
  const { pr, reviewed } = await fixedPullRequest("VERIFY:\n- closed 1.1\n- closed 1.2\nBLOCKERS:\n- blocker | feature.ts:1 | the plain greeting is gone | callers break | anchor: greet\n");

  expect((await finalRead(pr, reviewed)).code).toBe(0);

  expect(saved(pr, "final-1").split("NOTES:")[0]).toContain("the plain greeting is gone");
});

test("a first malformed verify answer leaves the read unfinished, and the next run asks the reviewer again", async () => {
  const { pr, reviewed, reviewer } = await fixedPullRequest("VERIFY:\n- closed 1.1\n");

  const refused = await failure(finalRead(pr, reviewed));

  expect(refused).toContain("gave no readable verdict (no verdict for 1.2)");
  expect(refused).toContain("stays reserved");
  expect(existsSync(join(pr.pullRequest, "reviews", "final-1", "findings.md"))).toBe(false);
  reviewer.answer("VERIFY:\n- closed 1.1\n- closed 1.2\n");
  expect((await finalRead(pr, reviewed)).code).toBe(0);
  expect(reviewer.prompts()).toHaveLength(2);
  expect(await gate(pr)).toContain("review: HEAD reviewed in final read 1");
});

test("a second malformed answer is saved as an unreadable read: one blocker and an open line per fix, a spent read, and no reviewed HEAD", async () => {
  const { pr, reviewed, reviewer } = await fixedPullRequest("VERIFY:\n- closed 1.1\n");
  await failure(finalRead(pr, reviewed));

  expect((await finalRead(pr, reviewed)).code).toBe(0);

  const findings = saved(pr, "final-1");
  expect(findings).toContain("- blocker | verify | the verify read gave no readable verdict (no verdict for 1.2)");
  expect(findings).toContain("- major | feature.ts:1 | open 1.1: the verify read gave no readable verdict");
  expect(findings).toContain("- major | feature.ts:2 | open 1.2: the verify read gave no readable verdict");
  expect(roundJson(pr, "final-1").unreadable).toBe(true);
  const output = await gate(pr);
  expect(output).toContain(`review: HEAD not reviewed, last review covered ${reviewed.slice(0, 7)}`);
  reviewer.answer("VERIFY:\n- closed 1.1\n- closed 1.2\n");
  expect((await finalRead(pr, reviewed)).code).toBe(0);
  expect(reviewer.prompts().at(-1)).toContain("1.1: - major | feature.ts:1");
});

test("No findings. is a valid verify answer when no fix was submitted", async () => {
  const pr = await checkout();
  await pr.commit("feature.ts", "greet\n");
  await pr.hedge("require", "--none", "--reason", "fixture");
  const reviewed = await reviewHead(pr, "- major | feature.ts:1 | the greeting drops the name | members see no name | anchor: greet\n");
  await respond(pr, "1", "1. rejected: the base drops the name the same way\n");
  await pr.commit("feature.ts", "greet the member\n");
  const reviewer = fakeModel(pr, "REVIEWER", "No findings.\n");

  expect((await finalRead(pr, reviewed)).code).toBe(0);

  expect(reviewer.prompts().at(-1)).toContain("<fixes>\n(none)\n</fixes>");
  expect(await gate(pr)).toContain("review: HEAD reviewed in final read 1");
});

test("the verify parser takes exactly one verdict per submitted fix, in its three blocks", () => {
  const ids = ["1.1", "1.2"];
  expect(parseVerify("**VERIFY:**\n- closed `1.1`\n- open 1.2 | still breaks\n\n## BLOCKERS:\n- blocker | a.ts:1 | x | anchor: y\n  more of it\nNOTES:\nnone\n", ids)).toEqual({
    verdicts: [{ id: "1.1" }, { id: "1.2", open: "still breaks" }],
    blockers: ["- blocker | a.ts:1 | x | anchor: y\nmore of it"],
    notes: [],
  });
  expect(parseVerify("VERIFY:\n- closed 1.1\n- closed 1.1\n- closed 1.2\n", ids)).toEqual({ malformed: "a second verdict for 1.1" });
  expect(parseVerify("VERIFY:\n- closed 1.1\n- closed 1.2\n- closed 1.9\n", ids)).toEqual({ malformed: "a verdict for 1.9, which was not submitted" });
  expect(parseVerify("VERIFY:\n- closed 1.1\n- open 1.2\n", ids)).toEqual({ malformed: "open 1.2 gives no evidence" });
  expect(parseVerify("All fixes hold.\nVERIFY:\n- closed 1.1\n- closed 1.2\n", ids)).toEqual({ malformed: "text outside the VERIFY, BLOCKERS and NOTES blocks" });
  expect(parseVerify("VERIFY:\n- closed 1.1\n- closed 1.2\nBLOCKERS:\nthe reader breaks\n", ids)).toEqual({ malformed: "a BLOCKERS line that is no list item" });
  expect(parseVerify("VERIFY:\n- closed 1.1\nVERIFY:\n- closed 1.2\n", ids)).toEqual({ malformed: "a second VERIFY block" });
  expect(parseVerify("No findings.\n", ids)).toEqual({ malformed: "no verdict for 1.1, 1.2" });
  expect(parseVerify("No findings.\n", [])).toEqual({ verdicts: [], blockers: [], notes: [] });
});

test("every submitted fix keeps its id in the prompt, as each gets an even share of the cap when many long fixes would pass it", () => {
  const fixes = Array.from({ length: 80 }, (_, index) => ({ id: `1.${index + 1}`, finding: `- major | a.ts:${index + 1} | ${"the reader drops a row ".repeat(200)}`, answer: `fixed: ${"the reader keeps the row ".repeat(200)}`, test: false }));
  const prompt = verifyPrompt({ from: "a", commit: "b", diff: "", diffFile: "diff.patch", crossFamily: true, fixes });
  const list = prompt.slice(prompt.indexOf("<fixes>\n") + 8, prompt.indexOf("\n</fixes>"));

  for (const { id } of fixes) expect(list).toContain(`${id}: - major | a.ts:`);
  expect(list.length).toBeLessThanOrEqual(historyCap);
});
