import { afterEach, expect, test } from "bun:test";
import { checkout, cleanFixtures, fakeModel, graded, inMode } from "./proof-testing.ts";

afterEach(cleanFixtures);

const rule = [
  "Triage each finding by this rule:",
  "- Fix only a blocker or major whose trigger a normal user meets, such as at a security boundary or on hostile input the code reaches. Name the trigger.",
  "- For an Anti-Overengineering major, cut it or reject it in one line saying why the goal needs it.",
  "- Reject every other finding in one line that says why its trigger does not hold. No fix, no test.",
  "- A round-1 TESTS item asks to rewrite or delete a test. Fix it when that is cheap, and never reject it only because it has no severity. It is never a blocker.",
  "- After read 2, add no new mechanism for a finding: revert the fix, cut the scope, or answer known.",
  "- Fix everything from one read, get CI green on it, then run one verify read.",
  "- NOTES, minors, nits, and TESTS items after round 1 need no answer.",
  "- At the cap, revert the failed fix or list the major under Known issues. An open blocker holds the merge. Follow the refusal for your mode. After a revert, answer the original finding again.",
];

test("the respond help prints the triage rule", async () => {
  const pr = await checkout();
  const help = (await pr.hedge("respond", "--help")).output;
  for (const line of rule) expect(help).toContain(line);
});

test("a finished review lists the findings to answer, then the triage rule", async () => {
  const pr = await checkout();
  inMode(pr, "full");
  pr.pullRequestState({ body: graded("non-critical", "medium") });
  await pr.commit("feature.ts", "export const greet = 1;\n");
  await pr.hedge("require", "--none", "--reason", "fixture");
  fakeModel(pr, "REVIEWER", "FINDINGS:\n- feature.ts:1 | major | Correctness | a member gets no greeting -> the page stays empty | greet each member | anchor: greet\nCOVERED: feature.ts\n");
  await pr.hedge("review");
  const output = (await pr.hedge("review", "--wait")).output;
  const footer = output.slice(output.indexOf("Answer each finding by these numbers, in hedge proof respond:"));
  expect(footer).toContain("1. feature.ts:1 | major | Correctness");
  expect(footer.slice(footer.indexOf(rule[0]!))).toBe(rule.join("\n"));
});
