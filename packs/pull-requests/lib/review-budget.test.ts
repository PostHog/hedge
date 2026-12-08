import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { spawnAsync } from "../../../src/testing/spawn.ts";
import { showsDecisions, startReview } from "./proof.ts";
import { answeredFindings, reviewedFindings } from "./proof-findings.ts";
import { answerFixed, checkout, cleanFixtures, fakeModel, lockHolder, finishRound, fixture, githubRepository, graded, noDecisions, inMode, ledgerDecisions, markPanel, models, recordingModel, stuckRoundLock, type Checkout, reviewJson } from "./proof-testing.ts";

afterEach(cleanFixtures);

async function panelReview(pr: Checkout, findings = "(none)") {
  const changed = (await pr.git("diff", "--name-only", "refs/remotes/origin/main...HEAD")).split("\n").filter(Boolean);
  fakeModel(pr, "REVIEWER", `FINDINGS:\n${findings}\nCOVERED: ${changed.join(", ")}\n`);
  await pr.hedge("review", "--lens", "correctness");
  expect((await pr.hedge("review", "--wait")).code).toBe(0);
  return pr.git("rev-parse", "HEAD");
}


async function savedPanel(pr: Checkout, findings: string) {
  await pr.hedge("review-start", "--scope", "full");
  writeFileSync(join(pr.repository, "findings.md"), findings);
  await pr.hedge("review-finish", "--round", "1", "--reviewer", "gpt-6.1-sol", "findings.md");
  markPanel(pr, "1");
}

const lensNames = (output: string) => reviewJson(output).lenses.map(({ name }: { name: string }) => name);

test("minor and nit findings need no answer, while a blocker, a major, a finding without severity, or a TESTS item does", async () => {
  const pr = await checkout();
  pr.pullRequestState({ body: graded("non-critical", "medium") });
  const panel = await pr.commit("feature.txt", "new\n");
  await pr.hedge("require", "--none", "--reason", "docs only");
  await savedPanel(pr, [
    "FINDINGS:",
    "- feature.txt:1 | major | Correctness | the greeting drops the name -> members see no name | greet by name | anchor: new",
    "- feature.txt:1 | minor | Design | a helper could go -> one more name | inline it | anchor: new",
    "- nit | feature.txt:1 | the word reads oddly | anchor: new",
    "- feature.txt:1 the greeting has no severity | anchor: new",
    "COVERED: feature.txt",
    "### **TESTS:**",
    "- feature.test.ts:3 asserts the call count of greet",
    "",
  ].join("\n"));

  const gate = await pr.hedge("gate");
  expect(gate.code).toBe(1);
  expect(gate.output).toContain("review: round 1 has unanswered findings 1, 4, 5;");
  writeFileSync(join(pr.repository, "responses.md"), "1. fixed in 1a2b3c4: the greeting names the member.\n");
  await expect(pr.hedge("respond", "--round", "1", "responses.md")).rejects.toThrow("Answer findings 4, 5 too");
  const testsFixed = "5. fixed in 2b3c4d5: the test asserts the greeting.\n";
  writeFileSync(join(pr.repository, "responses.md"), "1. fixed in 1a2b3c4: the greeting names the member.\n4. known: listed under Known issues.\n" + testsFixed);
  await expect(pr.hedge("respond", "--round", "1", "responses.md")).rejects.toThrow("Answer a finding \"known\" only once the review budget of 4 reads at review level medium is spent; 1 ran");
  writeFileSync(join(pr.repository, "responses.md"), "1. fixed in 1a2b3c4: the greeting names the member.\n4. rejected: the greeting is the fixture's.\n" + testsFixed);
  expect((await pr.hedge("respond", "--round", "1", "responses.md")).code).toBe(0);
  expect((await pr.hedge("gate")).code).toBe(0);

  const fixes = await pr.commit("feature.txt", "new member\n");
  await pr.hedge("review-start", "--scope", "fixes", "--base", panel);
  await finishRound(pr, "2");
  await pr.commit("feature.txt", "new members\n");
  expect((await pr.hedge("review-start", "--scope", "final", "--base", fixes)).code).toBe(0);
});

test("the Anchor check an author saves with the findings repeats them, so its notes need no answer", async () => {
  const pr = await checkout();
  pr.pullRequestState({ body: graded("non-critical", "medium") });
  await pr.commit("feature.txt", "greet\n");
  await pr.hedge("require", "--none", "--reason", "fixture");
  const panel = await cannedPanel(pr, { design: minor, others: lensAnswer("(none)") });
  await pr.commit("feature.txt", "greet the member\n");
  expect((await pr.hedge("review-start", "--scope", "final", "--base", panel)).output).toContain(`"id":"final-1"`);
  const answer = "- minor | feature.txt:1 | the word reads oddly | anchor: greet the guest";
  await finishWith(pr, "final-1", [
    answer,
    "",
    "## Anchor check",
    "",
    "hedge compared each finding's anchor with the diff and with earlier reviews of this PR.",
    "",
    `- Not in the diff, so check it before triage: ${answer}`,
    "",
  ].join("\n"));
  await pr.commit("feature.txt", "greet every member\n");

  expect((await pr.hedge("gate")).output).not.toContain("unanswered findings");
  await expect(answerKnown(pr, "final-1", 1)).rejects.toThrow(spentOf(4, 2));
});

test("a reviewer who quotes the Anchor check heading keeps every finding after it, so the gate asks for each blocker", async () => {
  const pr = await checkout();
  pr.pullRequestState({ body: graded("non-critical", "medium") });
  await pr.commit("feature.txt", "greet\n");
  await pr.hedge("require", "--none", "--reason", "fixture");
  await cannedPanel(pr, {
    others: lensAnswer([
      "- feature.txt:1 | minor | Correctness | the reply copies a heading from old output: | drop it | anchor: greet",
      "## Anchor check",
      "- feature.txt:1 | blocker | Correctness | the greeting drops the name | greet by name | anchor: greet",
    ].join("\n")),
    design: lensAnswer([
      "## Anchor check",
      "",
      "hedge compared each finding's anchor with the diff and with earlier reviews of this PR.",
      "",
      "- feature.txt:1 | blocker | Design | the greeting has no owner | name one | anchor: greet",
    ].join("\n")),
  });

  expect((await pr.hedge("gate")).output).toContain("review: round 1 has unanswered findings 2, 3, 5, 7;");
});

test("a TESTS item keeps its number when a stored review ends with an Anchor check, so a saved answer still answers it", async () => {
  const pr = await checkout();
  pr.pullRequestState({ body: graded("non-critical", "medium") });
  await pr.commit("feature.txt", "new\n");
  await pr.hedge("require", "--none", "--reason", "fixture");
  await pr.hedge("review-start", "--scope", "full");
  await finishWith(pr, "1", [
    "- minor | feature.txt:1 | the word reads oddly | anchor: old",
    "TESTS:",
    "- feature.test.ts:3 asserts the call count of greet",
    "",
    "## Anchor check",
    "",
    "fleet compared each finding's anchor with the diff and with earlier reviews of this PR.",
    "",
    "- Not in the diff, so check it before triage: - minor | feature.txt:1 | the word reads oddly | anchor: old",
    "- 1 finding quotes no anchor.",
    "",
  ].join("\n"));
  writeFileSync(join(pr.repository, "responses.md"), "1. rejected: the word is the fixture's.\n");
  await expect(pr.hedge("respond", "--round", "1", "responses.md")).rejects.toThrow("Answer findings 4 too");
  writeFileSync(join(pr.repository, "responses.md"), "4. fixed in 1a2b3c4: the test asserts the greeting.\n");

  expect((await pr.hedge("respond", "--round", "1", "responses.md")).code).toBe(0);
});

const anchorCheck = (notes: string[]) => ["", "## Anchor check", "", "hedge compared each finding's anchor with the diff and with earlier reviews of this PR.", "", ...notes, ""];
const proseBesideTests = ["The greeting drops the name.", "TESTS:", "- feature.test.ts:3 asserts the call count of greet", ...anchorCheck(["- 1 finding quotes no anchor."])];
const proseBaseItems = ["- 1 finding quotes no anchor.", "- feature.test.ts:3 asserts the call count of greet"];
const storedShapes = [
  { shape: "prose, TESTS items, and an Anchor check", findings: proseBesideTests.join("\n"), baseItems: proseBaseItems, baseAnswered: [1, 2], recovered: "The greeting drops the name." },
  { shape: "findings and an Anchor check", findings: ["- major | feature.txt:1 | the greeting drops the name | anchor: greet", "- minor | feature.txt:1 | the word reads oddly | anchor: old", "TESTS:", "- feature.test.ts:3 asserts the call count of greet", ...anchorCheck(["- Not in the diff, so check it before triage: - minor | feature.txt:1 | the word reads oddly | anchor: old", "- 1 finding quotes no anchor."])].join("\n"), baseItems: ["- major | feature.txt:1 | the greeting drops the name | anchor: greet", "- minor | feature.txt:1 | the word reads oddly | anchor: old", "- Not in the diff, so check it before triage: - minor | feature.txt:1 | the word reads oddly | anchor: old", "- 1 finding quotes no anchor.", "- feature.test.ts:3 asserts the call count of greet"], baseAnswered: [1, 3, 4, 5], recovered: undefined },
  { shape: "CRLF line endings, prose, TESTS items, and an Anchor check", findings: proseBesideTests.join("\r\n"), baseItems: proseBaseItems, baseAnswered: [1, 2], recovered: "The greeting drops the name." },
];

for (const { shape, findings, baseItems, baseAnswered, recovered } of storedShapes) test(`a response the base CLI accepted for a stored review with ${shape} answers the same items, and only a newly recovered prose finding needs an answer`, async () => {
  const pr = await checkout();
  pr.pullRequestState({ body: graded("non-critical", "medium") });
  await pr.commit("feature.txt", "new\n");
  await pr.hedge("require", "--none", "--reason", "fixture");
  await pr.hedge("review-start", "--scope", "full");
  await finishWith(pr, "1", findings);
  const answer = (number: number) => `${number}. rejected: the answer the base CLI took for item ${number}.`;
  const saved = baseAnswered.map(answer).join("\n") + "\n";
  writeFileSync(join(pr.pullRequest, "reviews/1/responses.md"), saved);

  const read = answeredFindings(findings, saved).findings;
  expect(read.slice(0, baseItems.length).map(({ text, answer }) => [text, answer?.text])).toEqual(baseItems.map((text, index) => [text, baseAnswered.includes(index + 1) ? answer(index + 1) : undefined]));
  expect(read.slice(baseItems.length).map(({ text, answer }) => [text, answer])).toEqual(recovered ? [[recovered, undefined]] : []);
  const recoveredNumber = baseItems.length + 1;
  const gate = (await pr.hedge("gate")).output;
  if (!recovered) { expect(gate).not.toContain("unanswered findings"); return; }
  expect(gate).toContain(`review: round 1 has unanswered findings ${recoveredNumber};`);
  writeFileSync(join(pr.repository, "responses.md"), saved);
  await expect(pr.hedge("respond", "--round", "1", "responses.md")).rejects.toThrow(`Answer findings ${recoveredNumber} too`);
  writeFileSync(join(pr.repository, "responses.md"), saved + `${recoveredNumber}. fixed in 1a2b3c4: the greeting names the member.\n`);
  expect((await pr.hedge("respond", "--round", "1", "responses.md")).code).toBe(0);
  expect((await pr.hedge("gate")).output).not.toContain("unanswered findings");
});

test("a review with only TESTS items and an Anchor check has no prose finding, so the gate asks only for the TESTS item", async () => {
  const pr = await checkout();
  pr.pullRequestState({ body: graded("non-critical", "medium") });
  await pr.commit("feature.txt", "new\n");
  await pr.hedge("require", "--none", "--reason", "fixture");
  await pr.hedge("review-start", "--scope", "full");
  await finishWith(pr, "1", [
    "TESTS:",
    "",
    "- feature.test.ts:3 asserts the call count of greet | anchor: greet(",
    "",
    "## Anchor check",
    "",
    "fleet compared each finding's anchor with the diff and with earlier reviews of this PR.",
    "",
    "- Seen before in final read 2: feature.test.ts: `greet(`",
    "",
  ].join("\n"));

  expect((await pr.hedge("gate")).output).toContain("review: round 1 has unanswered findings 2;");
});

test("a saved review with CRLF line endings reads its Anchor check notes as notes, so only the TESTS item needs an answer", async () => {
  const pr = await checkout();
  pr.pullRequestState({ body: graded("non-critical", "medium") });
  await pr.commit("feature.txt", "new\n");
  await pr.hedge("require", "--none", "--reason", "fixture");
  await pr.hedge("review-start", "--scope", "full");
  await finishWith(pr, "1", [
    "- minor | feature.txt:1 | the word reads oddly | anchor: old",
    "TESTS:",
    "- feature.test.ts:3 asserts the call count of greet",
    "",
    "## Anchor check",
    "",
    "hedge compared each finding's anchor with the diff and with earlier reviews of this PR.",
    "",
    "- 1 finding quotes no anchor.",
    "- Not in the diff, so check it before triage: - minor | feature.txt:1 | the word reads oddly | anchor: old",
    "",
  ].join("\r\n"));

  expect((await pr.hedge("gate")).output).toContain("review: round 1 has unanswered findings 4;");
  writeFileSync(join(pr.repository, "responses.md"), "4. fixed in 1a2b3c4: the test asserts the greeting.\n");
  expect((await pr.hedge("respond", "--round", "1", "responses.md")).code).toBe(0);
  expect((await pr.hedge("gate")).output).not.toContain("unanswered findings");
});

test("TESTS items number after every finding, so a TESTS block between lenses moves no finding's number", async () => {
  const pr = await checkout();
  pr.pullRequestState({ body: graded("non-critical", "medium") });
  await pr.commit("feature.txt", "new\n");
  await pr.hedge("require", "--none", "--reason", "fixture");
  fakeModel(pr, "REVIEWER", "FINDINGS:\n- feature.txt:1 | minor | the greeting reads plain | anchor: new\nCOVERED: feature.txt\nTESTS:\n- feature.test.ts:3 asserts the call count of greet\n");
  await pr.hedge("review", "--lens", "correctness", "--lens", "design");
  await pr.hedge("review", "--wait");
  writeFileSync(join(pr.repository, "responses.md"), "1. rejected: noted.\n");
  await expect(pr.hedge("respond", "--round", "1", "responses.md")).rejects.toThrow("Answer findings 5, 6, 7, 8 too");
});

test("a blocker in the Known issues section of the PR body holds the merge, and a major there does not", async () => {
  const pr = await checkout();
  await pr.commit("feature.txt", "new\n");
  await pr.hedge("require", "--none", "--reason", "docs only");
  await panelReview(pr);

  pr.pullRequestState({ body: `Greets new members.\n${noDecisions}\n## Known issues\n\n- major: feature.txt:1 the greeting is plain\n` });
  expect((await pr.hedge("gate")).code).toBe(0);

  pr.pullRequestState({ body: "Greets new members.\n\n## Known issues (2)\n\n- major: feature.txt:1 the greeting is plain\n- blocker: feature.txt:1 the greeting drops the name\n\n## Tests\n\n- blocker: not a known issue\n" });
  const held = await pr.hedge("gate");
  expect(held.code).toBe(1);
  expect(held.output).toContain("known issues: an open blocker holds the merge: - blocker: feature.txt:1 the greeting drops the name");
  expect(JSON.parse((await pr.hedge("gate", "--json")).output)).toMatchObject({ held: "known issues: an open blocker holds the merge: - blocker: feature.txt:1 the greeting drops the name" });
  pr.pullRequestState({ body: "Greets new members.\n\n```md\n## Known issues\n\n- major: feature.txt:1 an example\n```\n\n## Known issues\n\n- blocker: feature.txt:1 the greeting drops the name\n" });
  expect((await pr.hedge("gate")).output).toContain("known issues: an open blocker holds the merge: - blocker: feature.txt:1 the greeting drops the name");
});

test("a PR body without a Decisions table or the no-decisions line holds the merge, and names the commands that fill it", async () => {
  const pr = await checkout();
  await pr.commit("feature.txt", "new\n");
  await pr.hedge("require", "--none", "--reason", "docs only");
  await panelReview(pr);
  const table = "| Question | Answer | Who | Where |\n| --- | --- | --- | --- |\n| Which greeting? | A short one | 👤 Human | [comment](https://github.com/example/product/pull/42#issuecomment-1) |\n";

  pr.pullRequestState({ body: `Greets new members.\n\n<details><summary>More context for AI agents</summary>\n\n${table}\nInvolvement: 1 human decision, 1 👤.\n\n</details>\n` });
  expect((await pr.hedge("gate")).code).toBe(0);
  for (const body of [
    "Greets new members.\n\nNo load-bearing decisions.\n",
    "Greets new members.\n\nNo load-bearing decisions.\nInvolvement: no human decisions.\n",
    "Greets new members.\n\nNo load-bearing decisions.  \nInvolvement: no human decisions.\n",
    "Greets new members.\n\n| **Question** | *Answer* | Who | Where |\n| --- | --- | --- | --- |\n| Which greeting? | A short one | 🤖 Agent | none |\n",
    `Greets new members.\r\n\r\n${table.replaceAll("\n", "\r\n")}`,
    "Greets new members.\n\n|Question|Answer|Who|Where|\n|-|-|-|-|\n|Which greeting?|A short one|👍 Accepted default|[comment](https://github.com/example/product/pull/42#issuecomment-1)|\n",
    `Greets new members.\n\n<!-- an example:\n\`\`\`\n-->\n\n${table}`,
    `Greets new members. An HTML comment opens with \`<!--\`.\n\n${table}`,
    `Greets new members.\n\n\`\`\`git status\`\`\` runs first.\n\n${table}`,
    `Greets new members.\n\n- A step with an example:\n\n  \`\`\`sh\n  git status\n\n${table}`,
    `Greets new members. <span title="<!--">An example</span>\n\n${table}`,
    `Greets new members.\n\n> A note from the issue.\n\n${table}`,
    "Greets new members.\n\n| [Question](https://example.com) | Answer | Who | Where |\n| --- | --- | --- | --- |\n| Which greeting? | A short one | 🤖 Agent | none |\n",
    "Greets new members.\n\nNo load-bearing decisions. <!-- explanation -->\n",
    "Greets new members with `hello`.\n\nNo load-bearing decisions.\n",
    "Greets new members.\n\nNo load-bearing decisions.<br>Involvement: no human decisions.\n",
    "Greets new members.\n\n<p>No load-bearing decisions.\n\nInvolvement: no human decisions.\n",
    "Greets new members.\n\n<p>No load-bearing decisions.\n",
    "Greets new members.\n\nInvolvement: no human decisions.  \nNo load-bearing decisions.\n",
    "Greets new members.\n\n<table><tr><th>Question</th><th>Answer</th><th>Who</th><th>Where</th></tr><tr><td>Which greeting?</td><td>A short one</td><td>🤖 Agent</td><td>none</td></tr></table>\n",
    `Greets new members.\n\n${table}\n| File | Change |\n| --- | --- |\n| greeting.ts | Adds the greeting |\n`,
  ]) expect([body, showsDecisions(body)]).toEqual([body, true]);

  for (const body of [
    "Greets new members.\n\n- **Decisions:** 8 lines in [the decisions comment](https://github.com/example/product/pull/42#issuecomment-1)\n",
    "Greets new members.\n\nDecisions: we chose a short greeting.\n",
    `Greets new members.\n\n\`\`\`md\n${table}\`\`\`\n`,
    `Greets new members.\n\n<!--\n${table}\nNo load-bearing decisions.\n-->\n`,
    "Greets new members.\n\n| Question | Answer | Who | Where |\n\nNo table follows.\n",
    "Greets new members.\n\n`No load-bearing decisions.`\n",
    "Greets new members.\n\n    No load-bearing decisions.\n",
    `Greets new members.\n\n\`\`\`md\nAn example the author never closed.\n\n${table}`,
    "Greets new members.\n\nQuestion | Answer | Who | Where\n    - | - | - | -\n",
    "Greets new members.\n\n    Question | Answer | Who | Where\n- | - | - | -\n",
    `Greets new members.\n\n<!-- a comment the author never closed\n\n${table}`,
    `Greets new members.\n\n\`\`\`\`md\n\`\`\`\n${table}\`\`\`\`\n`,
    "Greets new members.\n\n| Question | Answer | Who | Where |\n<!-- note -->\n| --- | --- | --- | --- |\n",
    "Greets new members.\n\nAn example <!--\nNo load-bearing decisions.\n-->\n",
    "Greets new members.\n\nNo load-bearing decisions. We chose a short greeting.\n",
    "Greets new members.\n\n<!-- <p>No load-bearing decisions.</p> -->\n",
    "Greets new members.\n\n<!-- <table><thead><tr><th>Question</th><th>Answer</th><th>Who</th><th>Where</th></tr></thead></table>\n",
    "Greets new members.\n\n| Question | Answer | Who | Link |\n| --- | --- | --- | --- |\n| Which greeting? | A short one | 🤖 Agent | none |\n",
    `Greets new members.\n\n\`\`\`html\n<!-- an example\n\`\`\`\n\n<!-- a note -->\n\n\`\`\`md\n${table}\`\`\`\n`,
    "<div data-example='<p>No load-bearing decisions.</p>'>Greets new members.</div>\n",
    "Greets new members.\n\n> No load-bearing decisions.\n",
    "Greets new members.\n\n~~No load-bearing decisions.~~\n",
    "Greets new members.\n\n~~Previous draft:\nNo load-bearing decisions.\nThis is no longer true.~~\n",
    "<div data-example='<table><thead><tr><th>Question</th><th>Answer</th><th>Who</th><th>Where</th></tr></thead></table>'>Greets new members.</div>\n",
    "Greets new members.\n\n`code` No load-bearing decisions.\n",
    "Greets new members.\n\n<pre><code><p>No load-bearing decisions.</p></code></pre>\n",
    "Greets new members.\n\n| Question\\|Answer\\|Who\\|Where |\n| --- |\n| Which greeting? |\n",
    "Greets new members.\n\n<table><thead><tr><th>Question</th><th>Answer</th></tr><tr><th>Who</th><th>Where</th></tr></thead></table>\n",
    "Greets new members.\n\n<thead><tr><th>Question</th><th>Answer</th><th>Who</th><th>Where</th></tr></thead>\n",
    "Greets new members.\n\n> Some context.\n| Question | Answer | Who | Where |\n> | --- | --- | --- | --- |\n> | Which greeting? | A short one | 🤖 Agent | none |\n",
    "Greets new members.\n\n> | Question | Answer | Who | Where |\n> | --- | --- | --- | --- |\n> | Which greeting? | A short one | 🤖 Agent | none |\n",
    "Greets new members.\n\n| Step | Result | By | Link |\n| --- | --- | --- | --- |\n| Question | Answer | Who | Where |\n",
  ]) expect([body, showsDecisions(body)]).toEqual([body, false]);

  pr.pullRequestState({ body: "Greets new members.\n\n- **Decisions:** 8 lines in [the decisions comment](https://github.com/example/product/pull/42#issuecomment-1)\n" });
  const held = await pr.hedge("gate");
  expect(held.code).toBe(1);
  expect(held.output).toContain("decisions: the PR body has no Decisions table and no \"No load-bearing decisions.\" line; run hedge decision list --pr example/product#42 and write the table with the pr-description skill");
  expect(JSON.parse((await pr.hedge("gate", "--json")).output).decisions).toContain("decisions: the PR body has no Decisions table");
});

test("the gate checks the Decisions table under --landed, on each read of the body, after the judge, and on a Bun without Markdown", async () => {
  const pr = await checkout();
  await pr.commit("feature.txt", "new\n");
  await pr.hedge("require", "--none", "--reason", "docs only");
  await panelReview(pr);
  const table = "| Question | Answer | Who | Where |\n| --- | --- | --- | --- |\n| Which greeting? | A short one | 👤 Human | [comment](https://github.com/example/product/pull/42#issuecomment-1) |\n";
  pr.pullRequestState({ body: "Greets new members.\n" });
  const landed = await pr.hedge("gate", "--landed");
  expect(landed.code).toBe(1);
  expect(landed.output).toContain("decisions: the PR body has no Decisions table");

  pr.pullRequestState({ body: `Greets new members.\n\n${table}` });
  const github = join(dirname(pr.home), "github");
  writeFileSync(join(github, "edited-body"), JSON.stringify("Greets new members.\n"));
  pr.whileGithubReadsPull(`echo 'cp "${github}/edited-body" "${github}/body"' > "${github}/while-reading"`);
  const edited = await pr.hedge("gate");
  expect(edited.code).toBe(1);
  expect(edited.output).toContain("decisions: the PR body has no Decisions table");

  const whileJudging = async (command: string, ...args: string[]) => {
    const fresh = await checkout();
    await fresh.commit("feature.txt", "new\n");
    await fresh.hedge("require", "--none", "--reason", "docs only");
    await panelReview(fresh);
    fresh.pullRequestState({ body: `Greets new members.\n\n${table}` });
    const github = join(dirname(fresh.home), "github");
    writeFileSync(join(github, "edited-body"), JSON.stringify("Greets new members.\n"));
    fresh.env.HEDGE_PROOF_JUDGE = `${command.replaceAll("<github>", github)}; ${fresh.env.HEDGE_PROOF_JUDGE}`;
    return fresh.hedge("gate", ...args);
  };
  const judging = await whileJudging(`cp "<github>/edited-body" "<github>/body"`, "--json");
  expect(judging.code).toBe(1);
  expect(JSON.parse(judging.output).decisions).toStartWith("decisions: the PR body has no Decisions table");

  const unread = await whileJudging(`printf 'gh: Bad Gateway (HTTP 502)' > "<github>/pull-error-42"; printf '%s\\n' 'rm -f "<github>/pull-error-42"' > "<github>/while-reading.next"; printf 'mv "<github>/while-reading.next" "<github>/while-reading"\\n' > "<github>/while-reading"`);
  expect(unread.code).toBe(1);
  expect(unread.output).toContain("gate: fail (exit 1): decisions: cannot read the PR body again after the judge (gh api repos/example/product/pulls/42 failed (gh: Bad Gateway (HTTP 502)))");

  pr.pullRequestState({ body: `Greets new members.\n\n${table}` });
  const markdown = Bun.markdown;
  Object.assign(Bun, { markdown: undefined });
  try {
    const held = await pr.hedge("gate");
    expect(held.code).toBe(1);
    expect(held.output).toContain(`decisions: Bun ${Bun.version} cannot render the PR body as Markdown to find its Decisions table; run bun upgrade to Bun 1.3.8 or newer`);
  } finally {
    Object.assign(Bun, { markdown });
  }
});

test("a prose finding stays a finding when the review also lists TESTS items", () => {
  const items = reviewedFindings("FINDINGS:\nThe greeting drops the name.\nCOVERED: a.ts\nTESTS:\n- a.test.ts:1 asserts a mock\n");
  expect(items).toEqual(["The greeting drops the name.", "- a.test.ts:1 asserts a mock"]);
});

test("at review level low the panel is one combined Correctness and Risk lens on the other family, show names the level, and a fixes round after its final read is refused", async () => {
  const pr = await checkout();
  pr.pullRequestState({ body: graded("non-critical", "low") });
  await pr.commit("feature.test.ts", Array.from({ length: 80 }, (_, line) => `test("greets ${line}", () => {});`).join("\n") + "\n");
  await pr.hedge("require", "--none", "--reason", "fixture");
  const reviewer = fakeModel(pr, "REVIEWER", "FINDINGS:\n- feature.test.ts:1 | major | Correctness | the test greets no one | greet a member | anchor: greets\nCOVERED: feature.test.ts\n");
  const line = "Review level: low (derived: merge-risk grade low, Tier non-critical)";

  const started = await pr.hedge("review");
  expect(reviewJson(started.output)).toMatchObject({ level: "low", lenses: [{ name: "combined", family: "gpt" }] });
  expect(started.output.split("\n")[0]).toBe(line);
  expect((await pr.hedge("review", "--wait")).code).toBe(0);
  const [brief, ...others] = reviewer.prompts();
  expect(others).toEqual([]);
  expect(brief).toContain("Does the code do what the goal asks, for every input it will meet?");
  expect(brief).toContain("Is the change safe against a hostile caller, and does it hold up at real scale");
  expect((await pr.hedge("show")).output).toContain(line);
  const reviewed = await pr.git("rev-parse", "HEAD");

  await pr.commit("helper.ts", "export const name = \"member\";\n");
  expect((await pr.hedge("gate")).code).toBe(1);
  reviewer.answer("FINDINGS:\n- helper.ts:1 | major | Correctness | the name drops the member | name the member | anchor: member\nCOVERED: helper.ts\n");
  expect((await pr.hedge("review", "--scope", "final", "--base", reviewed)).code).toBe(0);
  const second = await pr.git("rev-parse", "HEAD");
  await pr.commit("helper.ts", "export const name = \"new member\";\n");
  reviewer.answer("FINDINGS:\n- helper.ts:1 | major | Correctness | the name still drops the member | name the member | anchor: new member\nCOVERED: helper.ts\n");
  expect((await pr.hedge("review", "--scope", "final", "--base", second)).code).toBe(0);
  await pr.commit("helper.ts", "export const name = \"every member\";\n");
  await expect(pr.hedge("review", "--scope", "fixes", "--base", reviewed)).rejects.toThrow("The review budget of 3 reads at review level low is spent.");
});

test("at review level high --lens adds to the level's lenses and never repeats one", async () => {
  const pr = await checkout();
  pr.pullRequestState({ body: graded("critical (b)", "high") });
  await pr.commit("feature.ts", "export const greet = (name: string) => name;\n");
  await pr.hedge("require", "--none", "--reason", "fixture");
  fakeModel(pr, "REVIEWER", "FINDINGS:\n(none)\nCOVERED: feature.ts\n");

  const started = await pr.hedge("review", "--lens", "security");
  expect(lensNames(started.output)).toEqual(["security", "fresh-eyes", "correctness", "risk", "design", "anti-overengineering"]);
  expect(started.output).toContain("Review level: high (derived: merge-risk grade high, Tier critical)");
});

test("at review level high the anti-overengineering lens stays out when its setting is off", async () => {
  const pr = await checkout();
  pr.pullRequestState({ body: graded("critical (b)", "high") });
  pr.env.HEDGE_SETTINGS = JSON.stringify({ ...JSON.parse(pr.env.HEDGE_SETTINGS!), "pull-requests.antiOverengineering": "off" });
  await pr.commit("feature.ts", "export const greet = (name: string) => name;\n");
  await pr.hedge("require", "--none", "--reason", "fixture");
  fakeModel(pr, "REVIEWER", "FINDINGS:\n(none)\nCOVERED: feature.ts\n");

  const started = await pr.hedge("review");
  expect(lensNames(started.output)).toEqual(["fresh-eyes", "correctness", "risk", "design", "security"]);
});

test("each reviewer runs without the user's harness, and its token use lands in lenses/<lens>.json and round.json", async () => {
  const pr = await checkout();
  await pr.commit("feature.txt", "greet\n");
  await pr.hedge("require", "--none", "--reason", "fixture");
  const bin = pr.env.PATH!.split(":")[0]!;
  const calls = join(pr.home, "model-calls");
  const answer = "FINDINGS:\\n(none)\\nCOVERED: feature.txt\\n";
  const argvDir = join(pr.home, "claude-argv");
  mkdirSync(argvDir);
  writeFileSync(join(bin, "claude"), `#!/bin/sh\necho "$*" >> "${calls}"\nprintf '%s\\0' "$@" > "$(mktemp "${argvDir}/call-XXXXXX")"\ncat >/dev/null\nprintf '%s\\n' '{"type":"result","is_error":false,"result":"${answer}","usage":{"input_tokens":12,"cache_read_input_tokens":3,"cache_creation_input_tokens":40,"output_tokens":7},"total_cost_usd":0.25}'\n`, { mode: 0o755 });
  writeFileSync(join(bin, "codex"), `#!/bin/sh\necho "$*" >> "${calls}"\ncat >/dev/null\nfor arg in "$@"; do [ "$previous" = "-o" ] && printf '${answer}' > "$arg"; previous="$arg"; done\necho '{"type":"thread.started"}'\necho '{"type":"turn.completed","usage":{"input_tokens":30,"cached_input_tokens":20,"output_tokens":5}}'\n`, { mode: 0o755 });

  await pr.hedge("review");
  expect((await pr.hedge("review", "--wait")).code).toBe(0);
  const lens = (name: string) => JSON.parse(readFileSync(join(pr.pullRequest, "reviews/1/lenses", `${name}.json`), "utf8"));
  expect(lens("fresh-eyes").usage).toEqual({ input: 12, cacheRead: 3, cacheWrite: 40, output: 7, costUsd: 0.25 });
  expect(lens("correctness").usage).toEqual({ input: 30, cacheRead: 20, output: 5 });
  const claudeArgv = readdirSync(argvDir).map((file) => readFileSync(join(argvDir, file), "utf8").split("\0").slice(0, -1));
  expect(claudeArgv).toHaveLength(1);
  const [argv] = claudeArgv as [string[]];
  expect(argv[argv.indexOf("--setting-sources") + 1]).toBe("");
  expect(argv[argv.indexOf("--output-format") + 1]).toBe("json");
  expect(argv).toEqual(expect.arrayContaining(["-p", "--strict-mcp-config", "--no-session-persistence"]));

  const reviewed = await pr.git("rev-parse", "HEAD");
  await pr.commit("feature.txt", "greet the member\n");
  expect((await pr.hedge("review", "--scope", "final", "--base", reviewed)).code).toBe(0);
  expect(JSON.parse(readFileSync(join(pr.pullRequest, "reviews/final-1/round.json"), "utf8")).usage).toEqual({ input: 30, cacheRead: 20, output: 5 });
});

test("at the budget a known answer settles a major the PR body lists by file:line, and a known blocker holds the merge", async () => {
  const pr = await checkout();
  pr.pullRequestState({ body: `Greets new members.\n\n${graded("non-critical", "low")}` });
  await pr.commit("README.md", "Greet new members.\n");
  await pr.hedge("require", "--none", "--reason", "docs only");
  await savedPanel(pr, "FINDINGS:\n- README.md:1 | blocker | Correctness | the page names no member -> members see nothing | name them | anchor: Greet new members.\n- README.md:1 | major | Correctness | the page is terse -> members skim it | expand it | anchor: Greet new members.\nCOVERED: README.md\n");
  const panel = await pr.git("rev-parse", "HEAD");
  await pr.commit("README.md", "Greet new members.\n\nWelcome.\n");
  await pr.hedge("review-start", "--scope", "final", "--base", panel);
  await finishWith(pr, "final-1", "No findings.\n");
  const second = await pr.git("rev-parse", "HEAD");
  await pr.commit("README.md", "Greet new members.\n\nWelcome again.\n");
  await pr.hedge("review-start", "--scope", "final", "--base", second);
  await finishWith(pr, "final-2", "No findings.\n");

  writeFileSync(join(pr.repository, "responses.md"), "1. rejected: the fixture names nobody.\n2. known: listed under Known issues.\n");
  await pr.hedge("respond", "--round", "1", "responses.md");
  const unlisted = await pr.hedge("gate");
  expect(unlisted.code).toBe(1);
  expect(unlisted.output).toContain("known issues: round 1 answers findings 2 known, but the \"## Known issues\" section of the PR body does not list their file:line");
  for (const item of ["feature.txt:1 another finding", "README.md:12 a later line", "docs/README.md:1 another file", "the page is terse"]) {
    pr.pullRequestState({ body: `Greets new members.\n\n${graded("non-critical", "low")}\n## Known issues\n\n- major: ${item}\n` });
    const held = await pr.hedge("gate");
    expect(held.code).toBe(1);
    expect(held.output).toContain("known issues: round 1 answers findings 2 known, but the \"## Known issues\" section of the PR body does not list their file:line");
  }
  pr.pullRequestState({ body: `Greets new members.\n\n${graded("non-critical", "low")}\n## Known issues\n\n- major: README.md:1 the page is terse\n` });
  expect((await pr.hedge("gate")).code).toBe(0);

  writeFileSync(join(pr.repository, "responses.md"), "1. known: listed under Known issues.\n2. known: listed under Known issues.\n");
  await pr.hedge("respond", "--round", "1", "responses.md");
  const held = await pr.hedge("gate");
  expect(held.code).toBe(1);
  expect(held.output).toContain("known issues: round 1 answers findings 1 known, and an open blocker holds the merge");
});

test("at review level low the combined lens reads with the Security lane's model when a Security lens is asked", async () => {
  const pr = await checkout();
  pr.pullRequestState({ body: `Greets new members.\n\n${graded("non-critical", "low")}` });
  await pr.commit("README.md", "Greet new members.\n");
  await pr.hedge("require", "--none", "--reason", "docs only");
  pr.env.HEDGE_MODELS = JSON.stringify([...models, { role: "security", work: "Deep security review", provider: "codex", model: "security-model", effort: "xhigh" }]);
  pr.env.HEDGE_PROOF_REVIEWER_MODEL = "candidate-model";
  const codex = recordingModel(pr, "codex", "FINDINGS:\n(none)\nCOVERED: README.md\n");

  await pr.hedge("review", "--lens", "correctness", "--lens", "security");
  expect((await pr.hedge("review", "--wait")).code).toBe(0);
  expect(codex.calls().map((call) => call.split(" -s ")[0])).toEqual(['exec --json -m security-model -c model_reasoning_effort="xhigh"']);
});

test("a PR at review level low gets the combined lens in a checkout that has not fetched its base branch yet", async () => {
  const pr = await checkout();
  pr.pullRequestState({ body: `Greets new members.\n\n${graded("non-critical", "low")}` });
  await pr.commit("README.md", "Greet new members.\n");
  await pr.hedge("require", "--none", "--reason", "docs only");
  const { bare, url } = await githubRepository(pr);
  await pr.git("push", "-q", bare, "refs/remotes/origin/main:refs/heads/main");
  await pr.git("remote", "set-url", "origin", url);
  await pr.git("update-ref", "-d", "refs/remotes/origin/main");
  fakeModel(pr, "REVIEWER", "FINDINGS:\n(none)\nCOVERED: README.md\n");

  expect(lensNames((await pr.hedge("review")).output)).toEqual(["combined"]);
});

test("a PR at review level low keeps its panel read after a single read the author saved", async () => {
  const pr = await checkout();
  pr.pullRequestState({ body: `Greets new members.\n\n${graded("non-critical", "low")}` });
  const read = await pr.commit("README.md", "Greet new members.\n");
  await pr.hedge("require", "--none", "--reason", "docs only");
  expect((await pr.hedge("review-start", "--scope", "full")).code).toBe(0);
  writeFileSync(join(pr.repository, "findings.md"), "- major | the page names no member | anchor: Greet new members.\n");
  await pr.hedge("review-finish", "--round", "1", "--reviewer", "gpt-6.1-sol", "findings.md");
  await answerFixed(pr, "1");
  await pr.commit("README.md", "Greet every new member.\n");
  expect((await pr.hedge("gate")).code).toBe(1);

  fakeModel(pr, "REVIEWER", "FINDINGS:\n(none)\nCOVERED: README.md\n");
  await pr.hedge("review", "--lens", "correctness", "--scope", "fixes", "--base", read);
  expect((await pr.hedge("review", "--wait")).code).toBe(0);
  expect((await pr.hedge("gate")).code).toBe(0);
});

test("an unfinished panel reruns with its own lenses after the merge risk changes", async () => {
  const pr = await checkout();
  pr.pullRequestState({ body: graded("non-critical", "low") });
  await pr.commit("feature.ts", "export const greet = (name: string) => `hi ${name}`;\n");
  await pr.hedge("require", "--none", "--reason", "fixture");
  const reviewer = fakeModel(pr, "REVIEWER", "Looks fine to me.");
  await pr.hedge("review");
  expect((await pr.hedge("review", "--wait")).code).toBe(1);

  pr.pullRequestState({ body: graded("non-critical", "high") });
  reviewer.answer("FINDINGS:\n(none)\nCOVERED: feature.ts\n");
  const rerun = await pr.hedge("review");
  expect(lensNames(rerun.output)).toEqual(["combined"]);
  expect(reviewJson(rerun.output).level).toBe("low");
  expect((await pr.hedge("review", "--wait")).code).toBe(0);
});

test("the last read reads every fix since the panel commit with the Correctness lens", async () => {
  const pr = await checkout();
  pr.pullRequestState({ body: graded("non-critical", "medium") });
  const panel = await pr.commit("feature.txt", "greet\n");
  await pr.hedge("require", "--none", "--reason", "fixture");
  await panelReview(pr, "- feature.txt:1 | major | Correctness | the greeting names no member | name the member | anchor: greet");
  await answerFixed(pr, "1", 3);
  const fixes = await pr.commit("feature.txt", "greet the member\n");
  await pr.hedge("review-start", "--scope", "fixes", "--base", panel);
  await finishRound(pr, "2");
  const head = await pr.commit("feature.txt", "greet the new member\n");
  const reviewer = fakeModel(pr, "REVIEWER", "No findings.");

  expect((await pr.hedge("review", "--scope", "final", "--base", fixes)).code).toBe(0);
  const prompt = reviewer.prompts().at(-1)!;
  expect(prompt).toContain(`Review the change ${panel}..${head}`);
  expect(prompt).toContain("This is the last read: the diff holds every fix since the panel. Read it with the Correctness lens:\n\nDoes the code do what the goal asks, for every input it will meet?");
  expect(prompt).toContain("-greet\n+greet the new member");
});

test("a first final read from the panel commit reads with the Correctness lens too", async () => {
  const pr = await checkout();
  pr.pullRequestState({ body: graded("non-critical", "medium") });
  const panel = await pr.commit("feature.txt", "greet\n");
  await pr.hedge("require", "--none", "--reason", "fixture");
  const reviewer = fakeModel(pr, "REVIEWER", "FINDINGS:\n(none)\nCOVERED: feature.txt\n");
  await pr.hedge("review", "--lens", "correctness", "--lens", "design");
  expect((await pr.hedge("review", "--wait")).code).toBe(0);
  await pr.commit("feature.txt", "greet the member\n");
  reviewer.answer("No findings.");

  expect((await pr.hedge("review", "--scope", "final", "--base", panel)).code).toBe(0);
  expect(reviewer.prompts().at(-1)!).toContain("This is the last read: the diff holds every fix since the panel. Read it with the Correctness lens");
});

test("a revert of a PR commit, or a commit that only deletes test files, keeps the review, and a revert of a base commit does not", async () => {
  const pr = await checkout();
  pr.pullRequestState({ body: graded("non-critical", "medium") });
  await pr.commit("feature.txt", "greet\n");
  await pr.commit("feature.test.ts", "test(\"greets\", () => {});\n");
  await pr.hedge("require", "--none", "--reason", "fixture");
  await panelReview(pr);

  const fix = await pr.commit("feature.txt", "greet the member\n");
  expect((await pr.hedge("gate")).code).toBe(1);
  await pr.git("revert", "--no-edit", fix);
  const reverted = await pr.hedge("gate");
  expect(reverted.code).toBe(0);
  expect(reverted.output).toContain("revert of a PR commit");

  await pr.git("rm", "-q", "feature.test.ts");
  await pr.git("commit", "-q", "-m", "drop the test");
  const deleted = await pr.hedge("gate");
  expect(deleted.code).toBe(0);
  expect(deleted.output).toContain("test-only delta");

  const fixed = await pr.commit("feature.txt", "greet every member\n");
  await pr.commit("feature.test.ts", "test(\"greets every member\", () => {});\n");
  await pr.git("revert", "--no-edit", fixed);
  const apart = await pr.hedge("gate");
  expect(apart.code).toBe(0);
  expect(apart.output).toContain("revert of a PR commit and test-only delta");

  const branch = await pr.git("rev-parse", "--abbrev-ref", "HEAD");
  const before = await pr.git("rev-parse", "HEAD");
  await pr.git("checkout", "-q", "-b", "elsewhere", `${before}~1`);
  const elsewhere = await pr.commit("feature.txt", "greet\n");
  await pr.git("checkout", "-q", branch);
  await pr.git("revert", "--no-edit", elsewhere);
  expect((await pr.hedge("gate")).code).toBe(1);
  await pr.git("reset", "-q", "--hard", before);

  const again = await pr.commit("feature.txt", "greet the new member\n");
  await pr.git("update-ref", "refs/remotes/origin/main", again);
  await pr.git("revert", "--no-edit", again);
  expect((await pr.hedge("gate")).code).toBe(1);
});

test("deleting a test file that code imports needs a new review", async () => {
  const pr = await checkout();
  pr.pullRequestState({ body: graded("non-critical", "medium") });
  await pr.commit("policy.test.ts", "export const policy = 1;\n");
  await pr.commit("app.ts", "import { policy } from \"./policy.test.ts\";\nexport const app = policy;\n");
  await pr.hedge("require", "--none", "--reason", "fixture");
  await panelReview(pr);
  await pr.git("rm", "-q", "policy.test.ts");
  await pr.git("commit", "-q", "-m", "drop the policy");
  expect((await pr.hedge("gate")).code).toBe(1);
});

test("a read of the babysit phase counts against the same budget as the reads before it", async () => {
  const pr = await checkout();
  pr.pullRequestState({ body: graded("non-critical", "low") });
  await pr.commit("feature.txt", "greet\n");
  await pr.hedge("require", "--none", "--reason", "fixture");
  const panel = await panelReview(pr);
  const first = await pr.commit("feature.txt", "greet the member\n");
  await pr.hedge("review-start", "--scope", "final", "--base", panel);
  await finishWith(pr, "final-1", "No findings.\n");
  const read = await pr.commit("feature.txt", "greet the next member\n");
  await pr.hedge("review-start", "--scope", "final", "--base", first);
  await finishWith(pr, "final-2", "No findings.\n");
  await pr.commit("feature.txt", "greet the new member\n");

  await expect(pr.hedge("review-start", "--scope", "final", "--phase", "babysit", "--base", read)).rejects.toThrow("The review budget of 3 reads at review level low is spent");
});

test("a clean panel counts, so a known answer is taken once the reads reach the budget", async () => {
  const pr = await checkout();
  pr.pullRequestState({ body: graded("non-critical", "low") });
  await pr.commit("feature.txt", "greet\n");
  await pr.hedge("require", "--none", "--reason", "fixture");
  const panel = await cannedPanel(pr, { design: minor, others: lensAnswer("(none)") });
  const first = await pr.commit("feature.txt", "greet the member\n");
  expect((await pr.hedge("review-start", "--scope", "final", "--base", panel)).output).toContain(`"id":"final-1"`);
  await finishWith(pr, "final-1", "No findings.\n");
  await pr.commit("feature.txt", "greet every member\n");
  expect((await pr.hedge("review-start", "--scope", "final", "--base", first)).output).toContain(`"id":"final-2"`);
  await finishWith(pr, "final-2", major("the member goes unnamed"));

  expect((await answerKnown(pr, "final-2", 1)).code).toBe(0);
});

test("a revert carries only from a reviewed commit before the reverted one", async () => {
  const pr = await checkout();
  pr.pullRequestState({ body: graded("non-critical", "medium") });
  await pr.commit("feature.txt", "greet\n");
  await pr.hedge("require", "--none", "--reason", "fixture");
  const panel = await panelReview(pr);
  const first = await pr.commit("feature.txt", "greet the member\n");
  const second = await pr.commit("feature.txt", "greet the new member\n");
  await pr.hedge("review-start", "--scope", "final", "--base", panel);
  writeFileSync(join(pr.repository, "findings.md"), "No findings.\n");
  await pr.hedge("review-finish", "--round", "final-1", "--reviewer", "gpt-6.1-sol", "findings.md");

  await pr.git("revert", "--no-edit", second);
  expect((await pr.hedge("gate")).code).toBe(1);
  await pr.git("revert", "--no-edit", first);
  const back = await pr.hedge("gate");
  expect(back.code).toBe(0);
  expect(back.output).toContain(`final read carried from ${panel.slice(0, 7)}: revert of a PR commit`);

  const fix = await pr.commit("helper.txt", "names\n");
  const later = await pr.commit("other.txt", "uses the names\n");
  await pr.hedge("review-start", "--scope", "final", "--base", second);
  writeFileSync(join(pr.repository, "findings.md"), "No findings.\n");
  await pr.hedge("review-finish", "--round", "final-2", "--reviewer", "gpt-6.1-sol", "findings.md");
  expect(await pr.git("rev-parse", "HEAD")).toBe(later);
  await pr.git("revert", "--no-edit", fix);
  expect((await pr.hedge("gate")).code).toBe(1);
});

async function fixesRoundDue(pr: Checkout, level = "medium") {
  pr.pullRequestState({ body: graded("non-critical", level) });
  await pr.commit("feature.txt", "greet\n");
  await pr.hedge("require", "--none", "--reason", "fixture");
  const panel = await panelReview(pr, "- feature.txt:1 | major | Correctness | the greeting drops the name | greet by name | anchor: greet");
  await pr.commit("feature.txt", "greet the member\n");
  return { panel, reviews: join(pr.pullRequest, "reviews"), lock: join(pr.pullRequest, "reviews", "round.lock") };
}

test("a review takes over the budget lock of a hedge proof command that crashed, and leaves the lock free for the next review", async () => {
  const pr = await checkout();
  const { panel, reviews } = await fixesRoundDue(pr);
  await (await lockHolder(reviews)).crash();

  expect((await pr.hedge("review-start", "--scope", "fixes", "--base", panel)).output).toContain(`"round":2`);
  await finishRound(pr, "2");
  const fixes = await pr.git("rev-parse", "HEAD");
  await pr.commit("feature.txt", "greet the new member\n");
  expect((await pr.hedge("review-start", "--scope", "fixes", "--base", fixes)).output).toContain(`"round":3`);
});

test.each(["hedge-proof-checkout-", "hedge-proof-o'brien-"])("a budget lock whose holder crashed and whose takeovers all crashed midway names the command that clears it, and the next review runs once that command ran, in a home named %s", async (prefix) => {
  const pr = await checkout(prefix);
  const { panel, reviews, lock } = await fixesRoundDue(pr);
  const listing = () => readdirSync(reviews).sort();
  const before = listing();
  await stuckRoundLock(reviews, 10);
  const stuckStart = () => pr.hedge("review-start", "--scope", "fixes", "--base", panel).then(() => "", (error: Error) => error.message);
  const stuck = await stuckStart();
  const clear = stuck.match(/then run (rm -f .*) and run this command again/)?.[1] ?? "";

  expect(stuck).toContain(`The lock ${lock} is stuck: its holder is gone, and 10 takeovers of it stopped before they ended. Check that no hedge proof command runs on this PR, then run rm -f `);
  expect(await stuckStart()).toContain(`The lock ${lock} is stuck`);
  expect((await spawnAsync(["sh", "-c", clear])).exitCode).toBe(0);
  expect(listing()).toEqual(before);
  expect((await pr.hedge("review-start", "--scope", "fixes", "--base", panel)).output).toContain(`"round":2`);
});

async function weighWhile(pr: Checkout, request: { scope: string; base?: string }, atHold: number, another: () => Promise<unknown>) {
  let holds = 0;
  const identity = { repository: "example/product", pr: 42, commit: await pr.git("rev-parse", "HEAD") };
  const outcome = await startReview(pr.home, identity, {
    ...request, limits: { level: "high" }, capturedBy: "hedge", now: () => new Date(), opening: async () => true,
    lockBudget: async (_, step) => { if (++holds === atHold) await another(); return step(); },
  }).then((reserved) => reserved.id, (error: Error) => error.message);
  return { outcome, reviews: readdirSync(join(pr.pullRequest, "reviews")).filter((name) => !name.endsWith(".lock")).sort() };
}

test("a round that another command opened before this one weighs is the round this one weighs", async () => {
  const pr = await checkout();
  pr.pullRequestState({ body: graded("non-critical", "medium") });
  await pr.commit("feature.txt", "greet\n");

  const weighed = await weighWhile(pr, { scope: "full" }, 1, async () => {
    await pr.hedge("review-start", "--scope", "full");
    await finishRound(pr, "1");
  });

  expect(weighed).toEqual({ outcome: "2", reviews: ["1", "2"] });
});

test("a review that another command starts and finishes between the weigh and the reserve makes this one stop and weigh again", async () => {
  const pr = await checkout();
  pr.pullRequestState({ body: graded("non-critical", "medium") });
  const first = await pr.commit("feature.txt", "greet\n");
  await pr.hedge("review-start", "--scope", "full");
  await finishRound(pr, "1");
  await pr.commit("feature.txt", "greet the member\n");

  const weighed = await weighWhile(pr, { scope: "final", base: first }, 2, async () => {
    await pr.hedge("review-start", "--scope", "final", "--base", first);
    await finishRound(pr, "final-1");
  });

  expect(weighed).toEqual({ outcome: "The reviews changed while this one weighed the budget. Run this command again to weigh it anew", reviews: ["1", "final-1"] });
});

test("a final read that another command drops and reserves again under the same name between the weigh and the reserve makes a fixes round stop and weigh again", async () => {
  const pr = await checkout();
  pr.pullRequestState({ body: graded("non-critical", "medium") });
  const first = await pr.commit("feature.txt", "greet\n");
  await pr.hedge("review-start", "--scope", "full");
  await finishRound(pr, "1");
  await pr.commit("feature.txt", "greet the member\n");
  const babysit = () => pr.hedge("review-start", "--scope", "final", "--phase", "babysit", "--base", first);
  await babysit();

  const weighed = await weighWhile(pr, { scope: "fixes", base: first }, 2, async () => {
    rmSync(join(pr.pullRequest, "reviews", "final-1"), { recursive: true, force: true });
    await babysit();
  });

  expect(weighed).toEqual({ outcome: "The reviews changed while this one weighed the budget. Run this command again to weigh it anew", reviews: ["1", "final-1"] });
});

test("a review while another command holds the budget lock stops before it reserves, and reserves once that command is done", async () => {
  const pr = await checkout();
  const { panel, reviews, lock } = await fixesRoundDue(pr);

  const holder = await lockHolder(reviews);
  try {
    await expect(pr.hedge("review-start", "--scope", "fixes", "--base", panel)).rejects.toThrow(`Process ${holder.pid}, another hedge proof command, works on ${reviews} and holds its lock ${lock}. Wait for it to end, then run this command again`);
    await expect(pr.hedge("show", "--round", "2")).rejects.toThrow("has no reservation");
  } finally { expect(await holder.release()).toBe(0); }
  expect((await pr.hedge("review-start", "--scope", "fixes", "--base", panel)).output).toContain(`"round":2`);
});

test("a review that cannot read an earlier reservation reserves nothing, so a retry is not blocked as unfinished", async () => {
  const pr = await checkout();
  pr.pullRequestState({ body: graded("non-critical", "medium") });
  await pr.commit("feature.txt", "greet\n");
  await pr.hedge("require", "--none", "--reason", "fixture");
  const panel = await panelReview(pr, "- feature.txt:1 | major | Correctness | the greeting drops the name | greet by name | anchor: greet");
  await pr.commit("feature.txt", "greet the member\n");
  await pr.hedge("review-start", "--scope", "fixes", "--base", panel);
  await finishRound(pr, "2");
  const fixes = await pr.git("rev-parse", "HEAD");
  await pr.commit("feature.txt", "greet the new member\n");
  const earlier = join(pr.pullRequest, "reviews", "2", "round.json");
  const saved = readFileSync(earlier, "utf8");
  rmSync(earlier);
  mkdirSync(earlier);

  await expect(pr.hedge("review-start", "--scope", "fixes", "--base", fixes)).rejects.toThrow("EISDIR");
  rmSync(earlier, { recursive: true });
  writeFileSync(earlier, saved);
  expect((await pr.hedge("review-start", "--scope", "fixes", "--base", fixes)).output).toContain(`"round":3`);
});

test("respond surfaces a reservation it cannot read instead of counting that review as unspent, and takes the known answer once the reservation reads again", async () => {
  const pr = await checkout();
  pr.pullRequestState({ body: graded("non-critical", "low") });
  await pr.commit("feature.txt", "greet\n");
  await pr.hedge("require", "--none", "--reason", "fixture");
  const panel = await panelReview(pr, "- feature.txt:1 | major | Correctness | the greeting drops the name | greet by name | anchor: greet");
  const first = await pr.commit("feature.txt", "greet the member\n");
  await pr.hedge("review-start", "--scope", "final", "--base", panel);
  writeFileSync(join(pr.repository, "findings.md"), "- major | feature.txt:1 | the member goes unnamed | anchor: greet the member\n");
  await pr.hedge("review-finish", "--round", "final-1", "--reviewer", "gpt-6.1-sol", "findings.md");
  await pr.commit("feature.txt", "greet every member\n");
  await pr.hedge("review-start", "--scope", "final", "--base", first);
  await pr.hedge("review-finish", "--round", "final-2", "--reviewer", "gpt-6.1-sol", "findings.md");
  const reservation = join(pr.pullRequest, "reviews", "final-2", "round.json");
  const saved = readFileSync(reservation, "utf8");
  rmSync(reservation);
  mkdirSync(reservation);
  writeFileSync(join(pr.repository, "responses.md"), "1. known: listed under Known issues.\n");

  await expect(pr.hedge("respond", "--round", "1", "responses.md")).rejects.toThrow("EISDIR");
  rmSync(reservation, { recursive: true });
  writeFileSync(reservation, saved);
  expect((await pr.hedge("respond", "--round", "1", "responses.md")).code).toBe(0);
});

test("an unfinished read counts, so respond takes a known answer once the reserved reads reach the budget", async () => {
  const pr = await checkout();
  const { panel } = await fixesRoundDue(pr, "low");
  await expect(answerKnown(pr, "1", 1)).rejects.toThrow(spentOf(3, 1, "low"));
  await pr.hedge("review-start", "--scope", "fixes", "--base", panel);
  await finishRound(pr, "2");
  const fixes = await pr.git("rev-parse", "HEAD");
  await pr.commit("feature.txt", "greet every member\n");
  await pr.hedge("review-start", "--scope", "final", "--base", fixes);

  expect((await answerKnown(pr, "1", 1)).code).toBe(0);
});

const lensAnswer = (findings: string) => `FINDINGS:\n${findings}\nCOVERED: feature.txt\n`;
const major = (finding: string) => lensAnswer(`- feature.txt:1 | major | Correctness | ${finding} | fix it | anchor: greet`);
const minor = lensAnswer("- feature.txt:1 | minor | Design | a name reads plain | rename it | anchor: greet");

async function cannedPanel(pr: Checkout, answers: { design: string; others: string }) {
  for (const [lens, answer] of Object.entries(answers)) writeFileSync(join(pr.home, `${lens}-answer`), answer);
  pr.env.HEDGE_PROOF_REVIEWER = `prompt=$(cat); case "$prompt" in *"Lens: Design"*) cat "${pr.home}/design-answer";; *) cat "${pr.home}/others-answer";; esac`;
  await pr.hedge("review", "--lens", "correctness", "--lens", "design");
  expect((await pr.hedge("review", "--wait")).code).toBe(0);
  return pr.git("rev-parse", "HEAD");
}

async function finishWith(pr: Checkout, round: string, findings: string) {
  writeFileSync(join(pr.repository, "findings.md"), findings);
  await pr.hedge("review-finish", "--round", round, "--reviewer", "gpt-6.1-sol", "findings.md");
}

async function answerKnown(pr: Checkout, round: string, ...findings: number[]) {
  writeFileSync(join(pr.repository, "responses.md"), findings.map((finding) => `${finding}. known: listed under Known issues.\n`).join(""));
  return pr.hedge("respond", "--round", round, "responses.md");
}

const spentOf = (budget: number, ran: number, level = "medium") => `Answer a finding "known" only once the review budget of ${budget} reads at review level ${level} is spent; ${ran} ran`;

async function atBudget(pr: Checkout) {
  pr.pullRequestState({ body: graded("non-critical", "low") });
  await pr.commit("feature.txt", "greet\n");
  await pr.hedge("require", "--none", "--reason", "fixture");
  const panel = await cannedPanel(pr, { design: minor, others: major("the greeting drops the name") });
  const first = await pr.commit("feature.txt", "greet the member\n");
  await pr.hedge("review-start", "--scope", "fixes", "--base", panel);
  await finishWith(pr, "2", major("the member goes unnamed"));
  const fix = await pr.commit("feature.txt", "greet the next member\n");
  await pr.hedge("review-start", "--scope", "fixes", "--base", first);
  await finishWith(pr, "3", major("the next member goes unnamed"));
  return { panel, first, fix };
}

test("every read counts against the budget, a clean one and one with only a minor included", async () => {
  const pr = await checkout();
  pr.pullRequestState({ body: graded("non-critical", "medium") });
  await pr.commit("feature.txt", "greet\n");
  await pr.hedge("require", "--none", "--reason", "fixture");
  const panel = await cannedPanel(pr, { design: minor, others: lensAnswer("(none)") });
  const second = await pr.commit("feature.txt", "greet the member\n");
  await pr.hedge("review-start", "--scope", "final", "--base", panel);
  await finishWith(pr, "final-1", "No findings.\n");
  const third = await pr.commit("feature.txt", "greet the new member\n");

  await expect(answerKnown(pr, "1", 1)).rejects.toThrow(spentOf(4, 2));
  expect((await pr.hedge("review-start", "--scope", "final", "--base", second)).output).toContain(`"id":"final-2"`);
  await finishWith(pr, "final-2", "No findings.\n");
  await pr.commit("feature.txt", "greet every member\n");
  await expect(answerKnown(pr, "1", 1)).rejects.toThrow(spentOf(4, 3));
  expect((await pr.hedge("review-start", "--scope", "final", "--base", third)).output).toContain(`"id":"final-3"`);
  await finishWith(pr, "final-3", major("the greeting drops the name"));
  expect((await answerKnown(pr, "final-3", 1)).code).toBe(0);
});

test("every TESTS item of round 1 needs an answer whatever words it starts with, while a nit finding above TESTS needs none", async () => {
  const pr = await checkout();
  pr.pullRequestState({ body: graded("non-critical", "low") });
  await pr.commit("feature.txt", "greet\n");
  await pr.hedge("require", "--none", "--reason", "fixture");
  const testsItems = [
    "Nit: feature.test.ts:3 asserts the call count of greet",
    "minor, feature.test.ts:4 asserts the hardcoded output",
    "Severity | minor | open | feature.test.ts:5 mocks the greeting it checks",
    "feature.test.ts:6 reads a private field of the greeter",
  ];
  await cannedPanel(pr, { design: lensAnswer("(none)"), others: `${lensAnswer("- feature.txt:1 | nit | Correctness | the greeting could be warmer | warm it | anchor: greet")}TESTS:\n\n${testsItems.map((item) => `- ${item}\n`).join("")}` });

  expect((await pr.hedge("gate")).output).toContain("review: round 1 has unanswered findings 2, 3, 4, 5;");
});

async function fixesRoundWith(findings: string) {
  const pr = await checkout();
  pr.pullRequestState({ body: graded("non-critical", "low") });
  await pr.commit("feature.txt", "greet\n");
  await pr.hedge("require", "--none", "--reason", "fixture");
  const panel = await cannedPanel(pr, { design: minor, others: lensAnswer("(none)") });
  const first = await pr.commit("feature.txt", "greet the member\n");
  expect((await pr.hedge("review-start", "--scope", "final", "--base", panel)).output).toContain(`"id":"final-1"`);
  await finishWith(pr, "final-1", findings);
  await pr.commit("feature.txt", "greet every member\n");
  expect((await pr.hedge("review-start", "--scope", "final", "--base", first)).output).toContain(`"id":"final-2"`);
  await finishWith(pr, "final-2", "No findings.\n");
  return pr;
}

test("a line that starts with TESTS opens a TESTS block as it did before, so a nit below a prose TESTS line of round 1 needs an answer", async () => {
  const pr = await checkout();
  pr.pullRequestState({ body: graded("non-critical", "low") });
  await pr.commit("feature.txt", "greet\n");
  await pr.hedge("require", "--none", "--reason", "fixture");
  await cannedPanel(pr, { design: lensAnswer("(none)"), others: `${lensAnswer("(none)")}TESTS pass under Bun.\n\n- nit: feature.txt:1 the greeting could be warmer\n` });

  expect((await pr.hedge("gate")).output).toContain("review: round 1 has unanswered findings 1;");
});

test("a review with a prose TESTS line and then No findings. needs no answer", async () => {
  const pr = await fixesRoundWith("TESTS pass under Bun.\n\nNo findings.\n");

  expect((await pr.hedge("gate")).output).not.toContain("has unanswered findings");
});

test("every item below a prose TESTS line of a later read still needs an answer, as only a TESTS heading makes a block of TESTS items", async () => {
  const pr = await fixesRoundWith("TESTS pass under Bun.\n\n- major | feature.txt:1 | the greeting drops the name | anchor: greet\n- feature.txt:1 | blocker | the greeting leaks the token | anchor: greet\n- the farewell test checks a mock\n");

  expect((await pr.hedge("gate")).output).toContain("review: final read 1 has unanswered findings 1, 2, 3;");
});

const blockerBelowProseTests = "TESTS:\n- feature.test.ts:3 checks a mock\n\nTESTS pass under Bun.\n  feature.txt:1 | blocker | drops a saved record\n";

test("an indented line below a prose TESTS line that joins an item of a TESTS heading makes that item need an answer in a later read", async () => {
  const pr = await fixesRoundWith(blockerBelowProseTests);

  expect((await pr.hedge("gate")).output).toContain("review: final read 1 has unanswered findings 1;");
});

test("an item of a TESTS heading joined by a blocker below a prose TESTS line and answered known holds the merge as a known blocker", async () => {
  const pr = await fixesRoundWith(blockerBelowProseTests);
  pr.pullRequestState({ body: `${graded("non-critical", "low")}\n## Known issues\n\n- feature.test.ts:3 checks a mock, and feature.txt:1 drops a saved record\n` });
  expect((await answerKnown(pr, "final-1", 1)).code).toBe(0);

  expect((await pr.hedge("gate")).output).toContain("known issues: final read 1 answers findings 1 known, and an open blocker holds the merge");
});

test("a saved answer to a major below a prose TESTS line stays on the major when the review ends with an Anchor check note", async () => {
  const pr = await checkout();
  pr.pullRequestState({ body: graded("non-critical", "medium") });
  await pr.commit("feature.txt", "new\n");
  await pr.hedge("require", "--none", "--reason", "fixture");
  await pr.hedge("review-start", "--scope", "full");
  const majorFinding = "- major | feature.txt:1 | the greeting drops the name | anchor: greet";
  const findings = ["TESTS pass under Bun.", majorFinding, ...anchorCheck(["- 1 finding quotes no anchor."])].join("\n");
  await finishWith(pr, "1", findings);
  const saved = "2. fixed in 1a2b3c4: the greeting names the member.\n";
  writeFileSync(join(pr.pullRequest, "reviews/1/responses.md"), saved);

  expect(answeredFindings(findings, saved).findings.map(({ text, answer }) => [text, answer?.text])).toEqual([["- 1 finding quotes no anchor.", undefined], [majorFinding, saved.trim()]]);
  expect((await pr.hedge("gate")).output).not.toContain("unanswered findings");
});

test("a panel lens's TESTS item after its COVERED list needs an answer though it starts with nit, while the lens's nit finding needs none", async () => {
  const pr = await checkout();
  pr.pullRequestState({ body: graded("non-critical", "medium") });
  await pr.commit("feature.txt", "greet\n");
  await pr.hedge("require", "--none", "--reason", "fixture");
  await cannedPanel(pr, { design: `${lensAnswer("- feature.txt:1 | nit | Design | a name reads plain | rename it | anchor: greet")}TESTS:\n- nit: feature.test.ts:3 asserts the call count of greet | rewrite\n`, others: lensAnswer("(none)") });

  expect((await pr.hedge("gate")).output).toContain("review: round 1 has unanswered findings 2;");
});

test("a panel lens's TESTS items under a ## TESTS: ## heading need an answer and spend review budget", async () => {
  const pr = await checkout();
  pr.pullRequestState({ body: graded("non-critical", "medium") });
  await pr.commit("feature.txt", "greet\n");
  await pr.hedge("require", "--none", "--reason", "fixture");
  const panel = await cannedPanel(pr, { design: `${lensAnswer("- feature.txt:1 | nit | Design | a name reads plain | rename it | anchor: greet")}## TESTS: ##\n- nit: feature.test.ts:3 asserts the call count of greet | rewrite\n`, others: lensAnswer("(none)") });
  await pr.commit("feature.txt", "greet the member\n");

  await expect(answerKnown(pr, "1", 2)).rejects.toThrow(spentOf(4, 1));
  await pr.hedge("review-start", "--scope", "final", "--base", panel);
  await finishWith(pr, "final-1", "No findings.\n");
  let read = await pr.git("rev-parse", "HEAD");
  await pr.commit("feature.txt", "greet every member\n");
  await pr.hedge("review-start", "--scope", "final", "--base", read);
  await finishWith(pr, "final-2", "No findings.\n");
  read = await pr.git("rev-parse", "HEAD");
  await pr.commit("feature.txt", "greet each member\n");
  await pr.hedge("review-start", "--scope", "final", "--base", read);
  await finishWith(pr, "final-3", "No findings.\n");
  expect((await pr.hedge("gate")).output).toContain("review: round 1 has unanswered findings 2;");
  expect((await answerKnown(pr, "1", 2)).code).toBe(0);
});

test("a review that lists only minor or nit items that lead with the severity and a comma or colon needs no answer, while a minor that may be a major still does", async () => {
  const pr = await checkout();
  pr.pullRequestState({ body: graded("non-critical", "medium") });
  await pr.commit("feature.txt", "greet\n");
  await pr.hedge("require", "--none", "--reason", "fixture");
  const panel = await cannedPanel(pr, { design: minor, others: lensAnswer("(none)") });
  const fix = await pr.commit("feature.txt", "greet the member\n");
  expect((await pr.hedge("review-start", "--scope", "final", "--base", panel)).output).toContain(`"id":"final-1"`);
  await finishWith(pr, "final-1", "# GPT-6.1 Sol final read 1\n\n1. minor, feature.txt:1: the word reads oddly.\n2. **nit**, feature.txt:1: the name could be shorter.\n3. nit: feature.test.ts:3 has no case for an empty name.\n4. **Minor:** feature.txt:1 the greeting could be warmer.\n5. nit: feature.ts:2 Use a clearer type name | anchor: type Greeting = string | undefined\n");
  const second = await pr.commit("feature.txt", "greet every member\n");

  expect((await pr.hedge("gate")).output).not.toContain("has unanswered findings");
  await expect(answerKnown(pr, "final-1", 1)).rejects.toThrow(spentOf(4, 2));
  expect((await pr.hedge("review-start", "--scope", "final", "--base", fix)).output).toContain(`"id":"final-2"`);
  await finishWith(pr, "final-2", "No findings.\n");
  await pr.commit("feature.txt", "greet each member\n");
  expect((await pr.hedge("review-start", "--scope", "final", "--base", second)).output).toContain(`"id":"final-3"`);
  await finishWith(pr, "final-3", "- feature.txt:1 | minor (major if two members share a name) | the greeting drops the name\n- minor:42 | blocker | the build breaks on an empty name\n- minor: helpers.ts:42 | blocker | the helper throws on an empty name\n\nTESTS:\n\n- feature.test.ts:4 asserts the hardcoded output Severity | minor\n");
  await pr.commit("feature.txt", "greet all members\n");
  expect((await pr.hedge("gate")).output).toContain("review: final read 3 has unanswered findings 1, 2, 3;");
  expect((await answerKnown(pr, "final-3", 1, 2, 3)).code).toBe(0);
});

test.skipIf(process.getuid?.() === 0)("a findings file that cannot be read stops the next review with the read error, instead of counting its review as unfinished", async () => {
  const pr = await checkout();
  pr.pullRequestState({ body: graded("non-critical", "medium") });
  await pr.commit("feature.txt", "greet\n");
  await pr.hedge("require", "--none", "--reason", "fixture");
  const panel = await cannedPanel(pr, { design: minor, others: lensAnswer("(none)") });
  const fix = await pr.commit("feature.txt", "greet the member\n");
  await pr.hedge("review-start", "--scope", "final", "--base", panel);
  await finishWith(pr, "final-1", "No findings.\n");
  await pr.commit("feature.txt", "greet every member\n");
  const findings = join(pr.pullRequest, "reviews", "final-1", "findings.md");
  chmodSync(findings, 0o000);

  await expect(pr.hedge("review-start", "--scope", "final", "--base", fix)).rejects.toThrow(`EACCES: permission denied, open '${findings}'`);
  chmodSync(findings, 0o600);
  expect((await pr.hedge("review-start", "--scope", "final", "--base", fix)).output).toContain(`"id":"final-2"`);
});

test("for a panel that mixes a prose-only lens with a lens that lists a minor, the gate asks for no answer, and a final read with a prose finding needs one", async () => {
  const pr = await checkout();
  pr.pullRequestState({ body: graded("non-critical", "low") });
  await pr.commit("feature.txt", "greet\n");
  await pr.hedge("require", "--none", "--reason", "fixture");
  const panel = await cannedPanel(pr, { design: lensAnswer("The greeting drops the name."), others: minor });
  const first = await pr.commit("feature.txt", "greet the member\n");

  expect((await pr.hedge("gate")).output).not.toContain("has unanswered findings");
  await expect(answerKnown(pr, "1", 1)).rejects.toThrow(spentOf(3, 1, "low"));
  expect((await pr.hedge("review-start", "--scope", "final", "--base", panel)).output).toContain(`"id":"final-1"`);
  await finishWith(pr, "final-1", "No findings.\n");
  await pr.commit("feature.txt", "greet every member\n");
  expect((await pr.hedge("review-start", "--scope", "final", "--base", first)).output).toContain(`"id":"final-2"`);
  await finishWith(pr, "final-2", lensAnswer("The member goes unnamed."));
  await pr.commit("feature.txt", "greet each member\n");

  expect((await pr.hedge("gate")).output).toContain("review: final read 2 has unanswered findings 1;");
  expect((await answerKnown(pr, "final-2", 1)).code).toBe(0);
});

async function finalReadSpendsTheBudget(pr: Checkout) {
  pr.pullRequestState({ body: graded("non-critical", "low") });
  await pr.commit("feature.txt", "greet\n");
  await pr.hedge("require", "--none", "--reason", "fixture");
  const panel = await cannedPanel(pr, { design: minor, others: major("the greeting drops the name") });
  const first = await pr.commit("feature.txt", "greet the member\n");
  expect((await pr.hedge("review-start", "--scope", "final", "--base", panel)).output).toContain(`"round":"final"`);
  await finishWith(pr, "final-1", "No findings.\n");
  const fix = await pr.commit("feature.txt", "greet every member\n");
  expect((await pr.hedge("review-start", "--scope", "final", "--base", first)).output).toContain(`"id":"final-2"`);
  await finishWith(pr, "final-2", major("the member goes unnamed"));
  const after = await pr.commit("feature.txt", "greet each member\n");
  return { panel, fix, after };
}

const refusal = (run: Promise<unknown>) => run.then(() => "", (error: Error) => error.message);

test("at the budget a final read of a production fix asks the user's --override in mode supervised, and a revert of the fix ends the loop", async () => {
  const pr = await checkout();
  const { panel, fix, after } = await finalReadSpendsTheBudget(pr);

  await expect(pr.hedge("review-start", "--scope", "fixes", "--base", panel)).rejects.toThrow("The review budget of 3 reads at review level low is spent");
  const lead = `The review budget of 3 reads at review level low is spent, and no read checks the production changes since ${fix.slice(0, 7)}. Stop here, or ask the user for one --override read instead of closing and recreating the PR.`;
  await expect(pr.hedge("review-start", "--scope", "final", "--base", fix, "--agent", "One more read checks the last fix.")).rejects.toThrow("the thread runs in mode supervised (hedge mode show), where an agent decides no review round alone");
  expect(await refusal(pr.hedge("review-start", "--scope", "final", "--base", fix))).toStartWith(lead);

  await pr.git("revert", "--no-edit", after);
  expect((await pr.hedge("gate")).output).toContain(`review: final read carried from ${fix.slice(0, 7)}: revert of a PR commit`);
  expect((await answerKnown(pr, "final-2", 1)).code).toBe(0);
});

test("at the budget a merge of the base that resolves a conflict gets its own final read, which counts against no cap", async () => {
  const pr = await checkout();
  const { fix, after } = await finalReadSpendsTheBudget(pr);
  await pr.git("reset", "-q", "--hard", fix);
  const merged = await spawnAsync(["sh", "-c", `git checkout -q main && echo "greet base" > feature.txt && git add feature.txt && git commit -qm "Base greeting" && git update-ref refs/remotes/origin/main HEAD && git checkout -q feature && ! git merge -q main && test -n "$(git diff --name-only --diff-filter=U)" && echo "greet every member" > feature.txt && git add feature.txt && git commit -q --no-edit`], { cwd: pr.repository, env: pr.env });
  expect(merged.exitCode).toBe(0);
  expect(await pr.git("rev-parse", "HEAD^1")).toBe(fix);
  expect(await pr.git("rev-parse", "HEAD^2")).toBe(await pr.git("rev-parse", "main"));
  expect(await pr.git("rev-parse", "HEAD")).not.toBe(after);

  expect((await pr.hedge("review-start", "--scope", "final", "--base", fix)).output).toContain(`"id":"final-3"`);
  await finishWith(pr, "final-3", "No findings.\n");
  await pr.commit("feature.txt", "greet each member\n");
  await expect(pr.hedge("review-start", "--scope", "final", "--base", await pr.git("rev-parse", "HEAD~1"))).rejects.toThrow("The review budget of 3 reads at review level low is spent");
});

test("a test-only commit after the last read at the budget needs no final read, and --agent cannot read it", async () => {
  const pr = await checkout();
  const { fix } = await finalReadSpendsTheBudget(pr);
  await pr.git("reset", "-q", "--hard", fix);

  await pr.commit("feature.test.ts", "test(\"greets every member\", () => {});\n");
  expect((await pr.hedge("gate")).output).toContain("test-only delta");
  await expect(pr.hedge("review-start", "--scope", "final", "--base", fix, "--agent", "One more read checks the test.")).rejects.toThrow("the thread runs in mode supervised (hedge mode show), where an agent decides no review round alone. Run this command again without --agent, and do what it prints");
});

test("a HEAD that the gate carries across a revert of the latest reviewed fix has nothing to read, with or without --agent, and offers no retry, while a --base that is not the latest reviewed commit is refused first", async () => {
  const pr = await checkout();
  const { panel, first, fix } = await atBudget(pr);
  inMode(pr, "auto");
  await pr.git("revert", "--no-edit", fix, first);

  expect((await pr.hedge("gate")).output).toContain(`review: final read carried from ${panel.slice(0, 7)}: revert of a PR commit`);
  const refused = await pr.hedge("review-start", "--scope", "final", "--base", fix).then(() => "", (error: Error) => error.message);
  expect(refused).toBe(`HEAD needs no final read: the commits since ${panel.slice(0, 7)} change no file of the PR, so the read would see nothing. hedge proof gate counts the carry: final read carried from ${panel.slice(0, 7)}: revert of a PR commit`);
  await expect(pr.hedge("review-start", "--scope", "final", "--base", panel)).rejects.toThrow(`Final read base must be the latest reviewed commit ${fix}`);
  await expect(pr.hedge("review-start", "--scope", "final", "--base", fix, "--agent", "The revert needs a read.")).rejects.toThrow(`HEAD needs no final read: the commits since ${panel.slice(0, 7)} change no file of the PR, so the read would see nothing. hedge proof gate counts the carry: final read carried from ${panel.slice(0, 7)}: revert of a PR commit`);
});

test("below the budget, a HEAD the gate carries across a test-only commit gets its needs-no-final-read answer with the mode's retry advice", async () => {
  const pr = await checkout();
  pr.pullRequestState({ body: graded("non-critical", "medium") });
  await pr.commit("feature.txt", "greet\n");
  await pr.hedge("require", "--none", "--reason", "fixture");
  const panel = await cannedPanel(pr, { design: minor, others: minor });
  const fix = await pr.commit("feature.txt", "greet the member\n");
  await pr.hedge("review-start", "--scope", "final", "--base", panel);
  await finishWith(pr, "final-1", major("the member goes unnamed"));
  await pr.commit("feature.test.ts", "expect(greet(\"a\")).toBe(\"hi a\");\n");

  const supervised = await pr.hedge("review-start", "--scope", "final", "--base", fix).then(() => "", (error: Error) => error.message);
  expect(supervised).toContain(`HEAD needs no final read: final read carried from ${fix.slice(0, 7)}: test-only delta. hedge proof gate counts the carry. To read it anyway, pass the user's --override`);
  inMode(pr, "auto");
  const auto = await pr.hedge("review-start", "--scope", "final", "--base", fix).then(() => "", (error: Error) => error.message);
  expect(auto).toContain(`HEAD needs no final read: final read carried from ${fix.slice(0, 7)}: test-only delta. hedge proof gate counts the carry. To read it anyway, pass --agent '<your reason>', or the user's --override`);
});

test("a final read whose round.json is gone while its directory stays leaves the needs-no-final-read answer for a HEAD carried across a revert and a test-only commit, with the retry advice", async () => {
  const pr = await checkout();
  inMode(pr, "auto");
  pr.pullRequestState({ body: graded("non-critical", "medium") });
  await pr.commit("feature.txt", "greet\n");
  await pr.hedge("require", "--none", "--reason", "fixture");
  const panel = await cannedPanel(pr, { design: minor, others: major("the greeting drops the name") });
  const fix = await pr.commit("feature.txt", "greet the member\n");
  await pr.hedge("review-start", "--scope", "fixes", "--base", panel);
  await finishWith(pr, "2", major("the member goes unnamed"));
  const change = await pr.commit("feature.txt", "greet the new member\n");
  const reserved = JSON.parse((await pr.hedge("review-start", "--scope", "final", "--base", fix)).output.split("\n")[0]!);
  expect(reserved).toMatchObject({ round: "final", id: "final-1" });
  rmSync(join(reserved.directory, "round.json"));
  await pr.git("revert", "--no-edit", change);
  await pr.commit("feature.test.ts", "expect(greet(\"a\")).toBe(\"hi a\");\n");

  const refused = await pr.hedge("review-start", "--scope", "final", "--base", fix).then(() => "", (error: Error) => error.message);
  expect(refused).toBe(`HEAD needs no final read: final read carried from ${fix.slice(0, 7)}: test-only delta and revert of a PR commit. hedge proof gate counts the carry. To read it anyway, pass --agent '<your reason>', or the user's --override`);
});

test("a final read skips a slot whose directory lost its round.json but keeps its lock, and takes the next one", async () => {
  const pr = await checkout();
  pr.pullRequestState({ body: graded("non-critical", "medium") });
  await pr.commit("feature.txt", "greet\n");
  await pr.hedge("require", "--none", "--reason", "fixture");
  const panel = await cannedPanel(pr, { design: minor, others: major("the greeting drops the name") });
  const fix = await pr.commit("feature.txt", "greet the member\n");
  await pr.hedge("review-start", "--scope", "fixes", "--base", panel);
  await finishWith(pr, "2", major("the member goes unnamed"));
  await pr.commit("feature.txt", "greet the new member\n");
  const blocked = join(pr.pullRequest, "reviews", "final-1");
  mkdirSync(blocked);
  writeFileSync(join(blocked, "round.lock"), "");

  expect((await pr.hedge("review-start", "--scope", "final", "--base", fix)).output).toContain(`"id":"final-2"`);
});

test("a fixes round left unfinished and then reverted still gets the needs-no-final-read answer, without retry advice that the unfinished review would refuse", async () => {
  const pr = await checkout();
  pr.pullRequestState({ body: graded("non-critical", "medium") });
  await pr.commit("feature.txt", "greet\n");
  await pr.hedge("require", "--none", "--reason", "fixture");
  const panel = await cannedPanel(pr, { design: minor, others: major("the greeting drops the name") });
  const fix = await pr.commit("feature.txt", "greet the member\n");
  await pr.hedge("review-start", "--scope", "fixes", "--base", panel);
  await finishWith(pr, "2", major("the member goes unnamed"));
  const change = await pr.commit("feature.txt", "greet the new member\n");
  expect((await pr.hedge("review-start", "--scope", "fixes", "--base", fix)).output).toContain(`"round":3`);
  await pr.git("revert", "--no-edit", change);

  const refused = await pr.hedge("review-start", "--scope", "final", "--base", fix).then(() => "", (error: Error) => error.message);
  expect(refused).toContain(`HEAD needs no final read: final read carried from ${fix.slice(0, 7)}: revert of a PR commit. hedge proof gate counts the carry.`);
  expect(refused).not.toContain("--agent");
  expect(refused).not.toContain("--override");
});

async function merge21BaseCommits(pr: Checkout, fix: string) {
  const merges = await spawnAsync(["sh", "-ec", `git checkout -q main
for i in $(seq 21); do echo "$i" > base.txt; git add base.txt; git commit -qm "Base $i"; done
git update-ref refs/remotes/origin/main HEAD
git checkout -q feature
for i in $(seq 20 -1 0); do git merge -q --no-edit "main~$i"; done`], { cwd: pr.repository, env: pr.env });
  expect(merges.exitCode).toBe(0);
  const first = await pr.git("rev-parse", "HEAD~20");
  expect(await pr.git("rev-parse", `${first}^1`)).toBe(fix);
  return first;
}

test("the budget lets a final read run when the gate does not carry HEAD across 21 clean base merges, though --base names the first merge", async () => {
  const pr = await checkout();
  const { fix } = await atBudget(pr);
  const first = await merge21BaseCommits(pr, fix);

  expect((await pr.hedge("gate")).output).toContain(`review: HEAD not reviewed, last review covered ${fix.slice(0, 7)}`);
  expect((await pr.hedge("review-start", "--scope", "final", "--base", first)).output).toContain(`"round":"final"`);
});

test("a test-only commit after 21 clean base merges gets its final read without --agent, since the gate does not carry HEAD", async () => {
  const pr = await checkout();
  const { fix } = await atBudget(pr);
  const first = await merge21BaseCommits(pr, fix);
  await pr.commit("feature.test.ts", "test(\"greets the member\", () => {});\n");

  expect((await pr.hedge("gate")).output).toContain(`review: HEAD not reviewed, last review covered ${fix.slice(0, 7)}`);
  expect((await pr.hedge("review-start", "--scope", "final", "--base", first)).output).toContain(`"round":"final"`);
});

test("the budget lets a final read run when the gate does not carry HEAD across 31 test-only commits", async () => {
  const pr = await checkout();
  const { fix } = await atBudget(pr);
  const quiet = await spawnAsync(["sh", "-ec", `for i in $(seq 31); do echo "test(\\"greets $i\\", () => {});" > feature.test.ts; git add feature.test.ts; git commit -qm "Test $i"; done`], { cwd: pr.repository, env: pr.env });
  expect(quiet.exitCode).toBe(0);

  expect((await pr.hedge("gate")).output).toContain(`review: HEAD not reviewed, last review covered ${fix.slice(0, 7)}`);
  expect((await pr.hedge("review-start", "--scope", "final", "--base", fix)).output).toContain(`"round":"final"`);
});

test("a TESTS item of a read after round 1 needs no answer, while one of round 1 still does", async () => {
  const pr = await checkout();
  pr.pullRequestState({ body: graded("non-critical", "medium") });
  await pr.commit("feature.txt", "greet\n");
  await pr.hedge("require", "--none", "--reason", "fixture");
  const panel = await cannedPanel(pr, { design: `${lensAnswer("(none)")}TESTS:\n- feature.test.ts:3 asserts the call count of greet | rewrite\n`, others: lensAnswer("(none)") });
  expect((await pr.hedge("gate")).output).toContain("review: round 1 has unanswered findings 1;");
  writeFileSync(join(pr.repository, "responses.md"), "1. fixed in 1a2b3c4: the test asserts the greeting.\n");
  expect((await pr.hedge("respond", "--round", "1", "responses.md")).code).toBe(0);
  await pr.commit("feature.txt", "greet the member\n");
  await pr.hedge("review-start", "--scope", "final", "--base", panel);
  await finishWith(pr, "final-1", "No findings.\n\nTESTS:\n- feature.test.ts:4 mocks the greeting it checks | rewrite\n");

  const gate = await pr.hedge("gate");
  expect(gate.output).toContain("review: HEAD reviewed in final read 1");
  expect(gate.output).not.toContain("unanswered findings");
});

test("a TESTS item answered known holds no merge and needs no Known issues line", async () => {
  const pr = await checkout();
  pr.pullRequestState({ body: graded("non-critical", "low") });
  await pr.commit("feature.txt", "greet\n");
  await pr.hedge("require", "--none", "--reason", "fixture");
  const panel = await cannedPanel(pr, { design: lensAnswer("(none)"), others: `${lensAnswer("(none)")}TESTS:\n- feature.test.ts:3 asserts the call count of greet | rewrite\n` });
  await pr.commit("feature.txt", "greet the member\n");
  await pr.hedge("review-start", "--scope", "final", "--base", panel);
  await finishWith(pr, "final-1", "No findings.\n");
  const read = await pr.git("rev-parse", "HEAD");
  await pr.commit("feature.txt", "greet every member\n");
  await pr.hedge("review-start", "--scope", "final", "--base", read);
  await finishWith(pr, "final-2", "No findings.\n");
  expect((await answerKnown(pr, "1", 1)).code).toBe(0);

  const unlisted = await pr.hedge("gate");
  expect(unlisted.output).toContain("review: HEAD reviewed in final read 2");
  expect(unlisted.output).not.toContain("known issues:");
  pr.pullRequestState({ body: `${graded("non-critical", "low")}\n## Known issues\n\n- feature.test.ts:3 asserts the call count of greet\n` });
  expect((await pr.hedge("gate")).output).not.toContain("known issues:");
});

test("an item below a prose TESTS line answered known still holds the merge as a known blocker, though it starts with nit", async () => {
  const pr = await checkout();
  pr.pullRequestState({ body: `${graded("non-critical", "low")}\n## Known issues\n\n- feature.txt:1 the greeting could be warmer\n` });
  await pr.commit("feature.txt", "greet\n");
  await pr.hedge("require", "--none", "--reason", "fixture");
  const panel = await cannedPanel(pr, { design: lensAnswer("(none)"), others: `${lensAnswer("(none)")}TESTS pass under Bun.\n\n- nit: feature.txt:1 the greeting could be warmer\n` });
  await pr.commit("feature.txt", "greet the member\n");
  await pr.hedge("review-start", "--scope", "final", "--base", panel);
  await finishWith(pr, "final-1", "No findings.\n");
  const read = await pr.git("rev-parse", "HEAD");
  await pr.commit("feature.txt", "greet every member\n");
  await pr.hedge("review-start", "--scope", "final", "--base", read);
  await finishWith(pr, "final-2", "No findings.\n");
  expect((await answerKnown(pr, "1", 1)).code).toBe(0);

  expect((await pr.hedge("gate")).output).toContain("known issues: round 1 answers findings 1 known, and an open blocker holds the merge");
});
