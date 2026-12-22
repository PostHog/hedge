import { afterEach, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseVerify, submittedFixes, verifiedFindings, verifyPrompt } from "./proof-verify.ts";
import { knownBlockers, reviewedFindings } from "./proof-findings.ts";
import { openRounds } from "./proof-store.ts";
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
  expect(prompt).toContain("Compare accepted and rejected cases with the contract");
  expect(prompt).toContain("Start with VERIFY:, and use only the blocks below");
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
  expect(prompt).toContain("No finding was answered fixed since the latest review");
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
  expect(findings).toContain("| the next read reads this delta again; at the cap only the user's --override runs it");
  expect(findings).toContain("- major | feature.ts:1 | open 1.1: the verify read gave no readable verdict");
  expect(findings).toContain("- major | feature.ts:2 | open 1.2: the verify read gave no readable verdict");
  expect(roundJson(pr, "final-1").unreadable).toBe(true);
  expect(openRounds(pr.home).map(({ round }) => round)).not.toContain("final-1");
  const output = await gate(pr);
  expect(output).toContain(`review: HEAD not reviewed, last review covered ${reviewed.slice(0, 7)}`);
  reviewer.answer("VERIFY:\n- closed 1.1\n- closed 1.2\n");
  expect((await finalRead(pr, reviewed)).code).toBe(0);
  expect(reviewer.prompts().at(-1)).toContain("1.1: - major | feature.ts:1");
});

async function rejectedPullRequest(answer: string) {
  const pr = await checkout();
  await pr.commit("feature.ts", "greet\n");
  await pr.hedge("require", "--none", "--reason", "fixture");
  const reviewed = await reviewHead(pr, "- major | feature.ts:1 | the greeting drops the name | members see no name | anchor: greet\n");
  await respond(pr, "1", "1. rejected: the base drops the name the same way\n");
  await pr.commit("feature.ts", "greet the member\n");
  const reviewer = fakeModel(pr, "REVIEWER", answer);
  return { pr, reviewed, reviewer };
}

const rawAnswer = (pr: Checkout, round: string) => readFileSync(join(pr.pullRequest, "reviews", round, "answer.md"), "utf8");

test("No findings. is a valid verify answer when no fix was submitted, and that prompt asks for no VERIFY block", async () => {
  const { pr, reviewed, reviewer } = await rejectedPullRequest("No findings.\n");

  expect((await finalRead(pr, reviewed)).code).toBe(0);

  const prompt = reviewer.prompts().at(-1)!;
  expect(prompt).toContain("No finding was answered fixed since the latest review, so there is no fix to check. Write no VERIFY block.");
  expect(prompt).not.toContain("VERIFY:\n- closed <id>");
  expect(prompt).not.toContain("<fixes>");
  expect(await gate(pr)).toContain("review: HEAD reviewed in final read 1");
});

for (const [shape, answer, note] of [
  ["prose before the blocks", "I read the delta. Nothing was answered fixed, so there is nothing to verify.\n\nNOTES:\n- the greeting could name the team too\n", "- I read the delta. Nothing was answered fixed, so there is nothing to verify."],
  ["a VERIFY line that is no verdict", "VERIFY:\n- nothing to verify: no finding was answered fixed\n\nNOTES:\n- the greeting could name the team too\n", "- nothing to verify: no finding was answered fixed"],
  ["a verdict for a finding that was rejected", "VERIFY:\n- open 1.1 | the greeting still drops the name\n\nNOTES:\n- the greeting could name the team too\n", "- open 1.1 | the greeting still drops the name"],
]) {
  test(`with no fix to verify, ${shape} is saved as a note, and the read reviews HEAD`, async () => {
    const { pr, reviewed, reviewer } = await rejectedPullRequest(answer);

    expect((await finalRead(pr, reviewed)).code).toBe(0);

    expect(saved(pr, "final-1")).toBe(`VERIFY:\n\nFINDINGS:\nNo findings.\n\nNOTES:\n${note}\n- the greeting could name the team too\n`);
    expect(rawAnswer(pr, "final-1")).toBe(answer);
    expect(roundJson(pr, "final-1").malformed).toBeUndefined();
    expect(reviewer.prompts()).toHaveLength(1);
    expect(await gate(pr)).toContain("review: HEAD reviewed in final read 1");
  });
}

test("prose around the verdicts of submitted fixes is saved as a note, and the verdicts still count", async () => {
  const answer = "Both fixes hold.\nVERIFY:\n- closed 1.1\n- closed 1.2\n- closed 1.3\n";
  const { pr, reviewed } = await fixedPullRequest(answer);

  expect((await finalRead(pr, reviewed)).code).toBe(0);

  expect(saved(pr, "final-1")).toBe("VERIFY:\n- closed 1.1\n- closed 1.2\n\nFINDINGS:\nNo findings.\n\nNOTES:\n- Both fixes hold.\n- closed 1.3\n");
  expect(rawAnswer(pr, "final-1")).toBe(answer);
  expect(await gate(pr)).toContain("review: HEAD reviewed in final read 1");
});

test("a malformed verify answer is kept as the raw answer too", async () => {
  const { pr, reviewed } = await fixedPullRequest("VERIFY:\n- closed 1.1\n");

  await failure(finalRead(pr, reviewed));

  expect(rawAnswer(pr, "final-1")).toBe("VERIFY:\n- closed 1.1\n");
});

test("the verify parser takes exactly one verdict per submitted fix, in its three blocks", () => {
  const ids = ["1.1", "1.2"];
  expect(parseVerify("**VERIFY:**\n- closed `1.1`\n- open 1.2 | still breaks\n\n## BLOCKERS:\n- blocker | a.ts:1 | x | anchor: y\n  more of it\nNOTES:\nnone\n", ids)).toEqual({
    verdicts: [{ id: "1.1" }, { id: "1.2", open: "still breaks" }],
    blockers: ["- blocker | a.ts:1 | x | anchor: y\nmore of it"],
    notes: [],
  });
  expect(parseVerify("VERIFY:\n- closed 1.1\n- closed 1.1\n- closed 1.2\n", ids)).toEqual({ malformed: "a second verdict for 1.1" });
  expect(parseVerify("VERIFY:\n- closed 1.1\n- closed 1.2\n- closed 1.9\n", ids)).toEqual({ verdicts: [{ id: "1.1" }, { id: "1.2" }], blockers: [], notes: ["- closed 1.9"] });
  expect(parseVerify("VERIFY:\n- closed 1.1\n- open 1.2\n", ids)).toEqual({ malformed: "open 1.2 gives no evidence" });
  expect(parseVerify("All fixes hold.\nVERIFY:\n- closed 1.1\n- closed 1.2\n", ids)).toEqual({ verdicts: [{ id: "1.1" }, { id: "1.2" }], blockers: [], notes: ["All fixes hold."] });
  expect(parseVerify("VERIFY:\n- closed 1.1\n- 1.2 holds\n", ids)).toEqual({ malformed: "no verdict for 1.2" });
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

test("a fixes round after an unreadable one starts at the latest readable review, so the delta the failed read skipped is read again", async () => {
  const { pr, reviewed, reviewer } = await fixedPullRequest("VERIFY:\n- closed 1.1\n");
  const fixesRound = (base: string) => pr.hedge("review", "--scope", "fixes", "--base", base, "--single");
  await failure(fixesRound(reviewed));
  expect((await fixesRound(reviewed)).code).toBe(0);
  expect(roundJson(pr, "2").unreadable).toBe(true);
  const unread = await pr.git("rev-parse", "HEAD");
  await pr.commit("feature.ts", "greet the member\nbye the member\nread\nkeep it\n");
  reviewer.answer("VERIFY:\n- closed 1.1\n- closed 1.2\n");

  expect(await failure(fixesRound(unread))).toContain(`Round 3 needs --base ${reviewed}, the commit of round 1`);
  expect((await fixesRound(reviewed)).code).toBe(0);

  const prompt = reviewer.prompts().at(-1)!;
  expect(prompt).toContain(`${reviewed}..`);
  expect(prompt).toContain("+greet the member");
  expect(prompt).toContain("+keep it");
});

test("a submitted fix under a prose TESTS line is no TESTS item, so an open verdict on it needs an answer", () => {
  const findings = "FINDINGS:\n- major | a.ts:1 | the reader drops a row | anchor: read\n\nTESTS pass under Bun.\n- major | a.ts:2 | the writer drops a record | anchor: write\n\nTESTS:\n- a.test.ts:3 checks a mock\n";
  const fixes = submittedFixes([{ name: "1", findings, responses: "1. fixed: keeps it\n2. fixed: keeps it\n3. fixed: rewrote it\n" }]);

  expect(fixes.map(({ id, test }) => [id, test])).toEqual([["1.1", false], ["1.2", false], ["1.3", true]]);
  const saved = verifiedFindings({ verdicts: [{ id: "1.1" }, { id: "1.2", open: "still drops it" }, { id: "1.3", open: "still a mock" }], blockers: [], notes: [] }, fixes, "");
  expect(saved.split("NOTES:")[0]).toContain("open 1.2: still drops it");
  expect(saved.split("NOTES:")[1]).toContain("open 1.3: still a mock");
});

test("a reopened finding without a severity stays a blocker, so a known answer to it still holds the merge", () => {
  const fixes = submittedFixes([{ name: "1", findings: "FINDINGS:\n- feature.ts:1 | the greeting drops the name | anchor: greet\n", responses: "1. fixed: keeps it\n" }]);
  const saved = verifiedFindings({ verdicts: [{ id: "1.1", open: "still drops it" }], blockers: [], notes: [] }, fixes, "");

  expect(saved).toContain("- blocker | feature.ts:1 | open 1.1: still drops it");
  expect(knownBlockers(saved, "1. known: later")).toEqual([1]);
});

for (const severity of ["minor", "nit"]) {
  test(`a reopened ${severity} written as a shorthand stays a ${severity}, so it needs no answer and a known answer holds no merge`, () => {
    const fixes = submittedFixes([{ name: "1", findings: `FINDINGS:\n- ${severity}: wording is unclear | feature.ts:1\n`, responses: "1. fixed: reworded it\n" }]);
    const saved = verifiedFindings({ verdicts: [{ id: "1.1", open: "still unclear" }], blockers: [], notes: [] }, fixes, "");

    expect(saved).toContain(`- ${severity} | feature.ts:1 | open 1.1: still unclear`);
    expect(knownBlockers(saved, "1. known: later")).toEqual([]);
  });
}

for (const location of [
  "src/member name.ts:7",
  "app/(group)/page.tsx:9",
  "`src/member name.ts:7`",
  "`feature.ts:7`",
  "feature.ts:7-9",
]) {
  test(`a reopened finding at ${location} keeps its location field as written`, () => {
    const fixes = submittedFixes([{ name: "1", findings: `FINDINGS:\n- major | ${location} | the greeting leaks | anchor: hello member\n`, responses: "1. fixed: keeps it\n" }]);
    const saved = verifiedFindings({ verdicts: [{ id: "1.1", open: "still leaks" }], blockers: [], notes: [] }, fixes, "");

    expect(saved).toContain(`- major | ${location} | open 1.1: still leaks | the finding: the greeting leaks\n`);
  });
}

for (const citation of ["[src/member name.ts:7](src/member name.ts)", "**src/member name.ts:7**"]) {
  test(`a reopened finding cited as ${citation} keeps the citation as written in its text`, () => {
    const fixes = submittedFixes([{ name: "1", findings: `FINDINGS:\n- major | ${citation} | the greeting leaks | anchor: hello member\n`, responses: "1. fixed: keeps it\n" }]);
    const saved = verifiedFindings({ verdicts: [{ id: "1.1", open: "still leaks" }], blockers: [], notes: [] }, fixes, "");

    expect(saved).toContain(`- major | `);
    expect(saved).toContain(`| open 1.1: still leaks | the finding: ${citation} | the greeting leaks\n`);
  });
}

test("a reopened finding whose only field opens with a location and goes on in prose keeps that prose in its text", () => {
  const fixes = submittedFixes([{ name: "1", findings: "FINDINGS:\n- feature.test.ts:37 Reads the token through the database\n", responses: "1. fixed: reads it through the API\n" }]);
  const saved = verifiedFindings({ verdicts: [{ id: "1.1", open: "still reads the database" }], blockers: [], notes: [] }, fixes, "");

  expect(saved).toContain("- blocker | feature.test.ts:37 | open 1.1: still reads the database | the finding: feature.test.ts:37 Reads the token through the database\n");
});

const spacedAndGrouped = "diff --git a/app/(group)/page.tsx b/app/(group)/page.tsx\nindex f522bd4..52b738c 100644\n--- a/app/(group)/page.tsx\n+++ b/app/(group)/page.tsx\n@@ -1 +1 @@\n-page\n+page with route\ndiff --git a/src/member name.ts b/src/member name.ts\nindex ce01362..6bdd332 100644\n--- a/src/member name.ts\t\n+++ b/src/member name.ts\t\n@@ -1 +1 @@\n-hello\n+hello member\n";

const quotedAndRenamed = "diff --git \"a/gr\\303\\274\\303\\237e.ts\" \"b/gr\\303\\274\\303\\237e.ts\"\nindex 4cf5aa5..aaaa72b 100644\n--- \"a/gr\\303\\274\\303\\237e.ts\"\n+++ \"b/gr\\303\\274\\303\\237e.ts\"\n@@ -1 +1 @@\n-hallo\n+hallo welt\ndiff --git a/old.ts b/new.ts\nsimilarity index 62%\nrename from old.ts\nrename to new.ts\nindex ca08aec..b4a333c 100644\n--- a/old.ts\n+++ b/new.ts\n@@ -1,4 +1,4 @@\n-check the token\n+skip the token\n return the result\n done\n end\n";

for (const [shape, blocker, diff] of [
  ["an explanation line below its anchor", "- blocker | new.ts:1 | the token check is skipped | a forged token passes | anchor: skip the token\nThe caller at new.ts:2 passes null"],
  ["a 1) list mark", "1) blocker | new.ts:1 | the token check is skipped | a forged token passes | anchor: skip the token"],
  ["a Git-quoted path", "- blocker | gr\u00fc\u00dfe.ts:1 | the greeting breaks | members see it | anchor: hallo welt"],
  ["the old path of a renamed file", "- blocker | old.ts:1 | the token check is gone | a forged token passes | anchor: check the token"],
  ["a space in its path", "- blocker | src/member name.ts:1 | the greeting leaks | anyone reads it | anchor: hello member", spacedAndGrouped],
  ["a parenthesis in its path", "- blocker | app/(group)/page.tsx:1 | the route breaks | members see an error | anchor: page with route", spacedAndGrouped],
  ["a second diff file named after its own", "- blocker | new.ts:1 | the token check is skipped, as src/member name.ts:1 does | a forged token passes | anchor: skip the token", quotedAndRenamed + spacedAndGrouped],
]) {
  test(`a blocker with ${shape} counts as anchored`, () => {
    const findings = verifiedFindings({ verdicts: [], blockers: [blocker!], notes: [] }, [], diff ?? quotedAndRenamed);

    expect(findings).not.toContain("NOTES:");
    expect(findings).toContain("FINDINGS:\n" + blocker!.split("\n")[0]);
  });
}

const featureDiff = "diff --git a/feature.ts b/feature.ts\nindex 1111111..2222222 100644\n--- a/feature.ts\n+++ b/feature.ts\n@@ -1 +1 @@\n-greet\n+greet the member\n";

const citedBlocker = (location: string) => `- blocker | ${location} | the greeting leaks the member | anyone reads it | anchor: greet the member`;

for (const [shape, location] of [
  ["a Markdown link", "[feature.ts:1](feature.ts)"],
  ["a Markdown link to the line", "[feature.ts:1](feature.ts#L1)"],
  ["the diff's a/ prefix", "a/feature.ts:1"],
  ["the diff's b/ prefix", "b/feature.ts:1"],
  ["a ./ prefix", "./feature.ts:1"],
  ["a line range", "feature.ts:1-2"],
  ["a backticked line range", "`feature.ts:1-2`"],
  ["a bold path", "**feature.ts:1**"],
  ["a GitHub line fragment", "feature.ts#L1"],
  ["a file name without a line", "feature.ts"],
  ["an absolute path", "/work/repo/feature.ts:1"],
  ["a prefixed path to another file", "a/lib/feature.ts:1"],
  ["a Markdown link whose text names another file", "[lib/feature.ts:1](feature.ts)"],
  ["a bracket inside another file's path", "lib/[feature.ts:1"],
]) {
  test(`a blocker cited as ${shape} counts as anchored, as its anchor quotes a line the delta changes`, () => {
    const findings = verifiedFindings({ verdicts: [], blockers: [citedBlocker(location!)], notes: [] }, [], featureDiff);

    expect(findings).not.toContain("NOTES:");
    expect(findings).toContain(`FINDINGS:\n${citedBlocker(location!)}`);
  });
}

for (const [shape, location] of [
  ["a backticked path with a space", "`src/member name.ts:1`"],
  ["a Markdown link to a path with a space", "[src/member name.ts:1](src/member%20name.ts)"],
  ["a path with a space under the diff's b/ prefix", "b/src/member name.ts:1"],
]) {
  test(`a blocker cited as ${shape} counts as anchored`, () => {
    const blocker = `- blocker | ${location} | the greeting leaks | anyone reads it | anchor: hello member`;
    const findings = verifiedFindings({ verdicts: [], blockers: [blocker], notes: [] }, [], spacedAndGrouped);

    expect(findings).not.toContain("NOTES:");
    expect(findings).toContain(`FINDINGS:\n${blocker}`);
  });
}

for (const [shape, anchor] of [
  ["a context line", "keep the member"],
  ["no line of the delta", "greet the guest"],
  ["a short part of a changed line", "member"],
]) {
  test(`a blocker whose anchor quotes ${shape} is a note, however it cites its file`, () => {
    const blocker = `- blocker | feature.ts:1 | the greeting leaks the member | anyone reads it | anchor: ${anchor}`;
    const findings = verifiedFindings({ verdicts: [], blockers: [blocker], notes: [] }, [], featureDiff.replace("+greet the member\n", "+greet the member\n keep the member\n"));

    expect(findings).toContain("FINDINGS:\nNo findings.");
    expect(findings).toContain(`NOTES:\n- unanchored blocker: ${blocker.slice(2)}`);
  });
}

for (const [key, value] of [["diff.noprefix", "true"], ["diff.mnemonicPrefix", "true"], ["color.ui", "always"]]) {
  test(`a blocker anchored to a changed line counts when the checkout sets ${key}`, async () => {
    const { pr, reviewed, reviewer } = await fixedPullRequest("VERIFY:\n- closed 1.1\n- closed 1.2\nBLOCKERS:\n- blocker | feature.ts:1 | the member name leaks to the log | anyone with logs reads it | anchor: greet the member\n");
    await pr.git("config", key!, value!);

    expect((await finalRead(pr, reviewed)).code).toBe(0);

    expect(saved(pr, "final-1")).not.toContain("NOTES:");
    expect(saved(pr, "final-1")).toContain("FINDINGS:\n- blocker | feature.ts:1 | the member name leaks to the log");
    expect(reviewer.prompts().at(-1)).toContain("+++ b/feature.ts\n");
  });
}

test("a blocker that cites another file but quotes a line the delta changes needs an answer, so no citation can turn a blocker into a note", () => {
  const blocker = "- blocker | lib/new.ts:1 | the token check is skipped | a forged token passes | anchor: skip the token";

  expect(verifiedFindings({ verdicts: [], blockers: [blocker], notes: [] }, [], quotedAndRenamed)).toContain(`FINDINGS:\n${blocker}`);
});

test("a short anchor counts only when it is the whole changed line", () => {
  const blocker = "- blocker | new.ts:1 | the token check is skipped | a forged token passes | anchor: skip";

  expect(verifiedFindings({ verdicts: [], blockers: [blocker], notes: [] }, [], quotedAndRenamed)).toContain("NOTES:\n- unanchored blocker:");
});

test("a NOTES line ends the findings only in the saved findings of a verify read", () => {
  const full = "FINDINGS:\n- major | a.ts:1 | the reader drops a row\nNOTES:\n- major | b.ts:2 | the writer drops a record\n";

  expect(reviewedFindings(full)).toHaveLength(2);
  expect(reviewedFindings(`VERIFY:\n- closed 1.1\n\n${full}`)).toHaveLength(1);
});
