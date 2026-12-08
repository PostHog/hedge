import { afterEach, expect, test } from "bun:test";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { checkout, cleanFixtures, fakeModel, graded, noDecisions, reviewHeadFixed, reviewJson, type Checkout } from "./proof-testing.ts";

afterEach(cleanFixtures);

const oneWayDoor = `## Merge risk\n\n<!-- merge-risk -->\n**Merge risk: medium** · one-way door: the stored greetings change shape\n\n**Tier:** non-critical\n<!-- /merge-risk -->\n${noDecisions}`;

async function reviewedPr(body: string) {
  const pr = await checkout();
  pr.pullRequestState({ body });
  await pr.advanceBase("names.txt", "ada\ngrace\n");
  await pr.git("merge", "-q", "--ff-only", "main");
  await pr.commit("feature.txt", "greet\n");
  await pr.hedge("require", "--none", "--reason", "the greeting has no runtime");
  const reviewed = await reviewHeadFixed(pr, "feature.txt:1", "greet");
  await pr.commit("feature.txt", "greet\nwave\n");
  await pr.commit("shared.txt", "one\ntwo\n");
  await pr.commit("names.txt", "ada\n");
  await pr.commit("greet.test.ts", "expect(greet()).toBe(\"hi\");\n");
  for (const file of ["findings.md", "responses.md"]) rmSync(join(pr.repository, file), { force: true });
  return { pr, reviewed };
}

const finalRead = (pr: Checkout, base: string) => pr.hedge("review", "--scope", "final", "--base", base);
const sweep = (pr: Checkout, ...lines: string[]) => pr.hedge("run", "--kind", "mutation-sweep", "--", "printf", `${lines.join("\n")}\n`);
const refused = (read: Promise<unknown>) => read.then(() => "the read ran", (error: Error) => error.message);
const reserved = (pr: Checkout) => existsSync(join(pr.pullRequest, "reviews", "final-1"));

test("the first final read of a critical PR names each changed production hunk that no killed mutant covers, and the command that saves the sweep", async () => {
  const { pr, reviewed } = await reviewedPr(graded("critical"));
  const reviewer = fakeModel(pr, "REVIEWER", "No findings.");
  expect((await sweep(pr, "killed feature.txt:2 by greet.test.ts", "survived shared.txt:2 by shared.test.ts", "killed shared.txt:1 by shared.test.ts", "killed shared.txt:2")).code).toBe(0);

  const refusal = await refused(finalRead(pr, reviewed));

  expect(refusal).toContain("example/product#42 is critical, so its first final read needs mutation-sweep evidence");
  expect(refusal).toContain("No killed mutant covers:\n- shared.txt:2\n");
  expect(refusal).toContain("hedge proof run --kind mutation-sweep -- <your sweep command>");
  expect(refusal).not.toContain("feature.txt");
  expect(refusal).not.toContain("greet.test.ts");
  expect(reviewer.prompts()).toEqual([]);
  expect(reserved(pr)).toBe(false);
});

test("the first final read of a one-way door needs the sweep of every changed production hunk", async () => {
  const { pr, reviewed } = await reviewedPr(oneWayDoor);

  const refusal = await refused(finalRead(pr, reviewed));

  expect(refusal).toContain("example/product#42 is a one-way door, so its first final read needs mutation-sweep evidence");
  expect(refusal).toContain("No killed mutant covers:\n- feature.txt:1-2\n- shared.txt:2\n");
  expect(reserved(pr)).toBe(false);
});

test("a sweep that kills a mutant in every changed production hunk lets the first final read run, and later final reads need no new sweep", async () => {
  const { pr, reviewed } = await reviewedPr(graded("critical"));
  fakeModel(pr, "REVIEWER", "No findings.");
  expect((await sweep(pr, "killed feature.txt:1 by greet.test.ts")).code).toBe(0);
  expect((await sweep(pr, "killed shared.txt:2 by shared.test.ts")).code).toBe(0);

  const first = await finalRead(pr, reviewed);
  const firstRead = await pr.git("rev-parse", "HEAD");
  await pr.commit("feature.txt", "greet\nwave\nbow\n");
  const second = await finalRead(pr, firstRead);

  expect(reviewJson(first.output)).toMatchObject({ round: "final", id: "final-1" });
  expect(reviewJson(second.output)).toMatchObject({ round: "final", id: "final-2" });
});
