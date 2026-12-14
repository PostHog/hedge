import { afterEach, expect, test } from "bun:test";
import { renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { acceptGap, checkout, cleanFixtures, fakeModel, graded, reviewHead, verdict, inMode, type Checkout } from "./proof-testing.ts";

afterEach(cleanFixtures);

async function reviewedPr() {
  const pr = await checkout();
  await pr.commit("shared.txt", "one\nand the member's name\n");
  await pr.commit("feature.txt", "greet\n");
  await pr.hedge("require", "--none", "--reason", "docs only");
  const reviewed = await reviewHead(pr);
  return { pr, reviewed };
}

test("a final read of a HEAD that only merges the base is refused, because it would read no file of the PR, and the gate carries the read across the merge", async () => {
  const { pr, reviewed } = await reviewedPr();
  await pr.advanceBase("base.md", "the base moves on\n");
  await pr.git("merge", "-q", "--no-edit", "main");
  const reviewer = fakeModel(pr, "REVIEWER", "No findings.");

  const refused = await pr.hedge("review", "--scope", "final", "--base", reviewed).then(() => "", (error: Error) => error.message);

  expect(refused).toBe(`HEAD needs no final read: the commits since ${reviewed.slice(0, 7)} change no file of the PR, so the read would see nothing. hedge proof gate carries the review of ${reviewed.slice(0, 7)} across 1 clean merge(s) of the base`);
  expect(reviewer.prompts()).toEqual([]);
  expect((await pr.hedge("gate")).output).toContain(`review: HEAD carried forward from the review of ${reviewed.slice(0, 7)} across 1 clean merge(s) of the base`);
});

test("a final read after a clean merge of a base that landed the PR's own edit and more is refused, because the gate carries the review across the merge", async () => {
  const { pr, reviewed } = await reviewedPr();
  inMode(pr, "auto");
  await pr.advanceBase("shared.txt", "the base adds a heading\none\nand the member's name\n");
  await pr.git("merge", "-q", "--no-edit", "main");
  const reviewer = fakeModel(pr, "REVIEWER", "No findings.");

  const refused = await pr.hedge("review", "--scope", "final", "--base", reviewed).then(() => "", (error: Error) => error.message);

  expect(refused).toStartWith(`HEAD needs no final read: hedge proof gate carries the review of ${reviewed.slice(0, 7)} across 1 clean merge(s) of the base. To read it anyway, pass`);
  expect(reviewer.prompts()).toEqual([]);
  expect((await pr.hedge("gate")).output).toContain(`review: HEAD carried forward from the review of ${reviewed.slice(0, 7)} across 1 clean merge(s) of the base`);

  pr.pullRequestState({ body: graded("non-critical") });
  pr.choose("Run one more round");
  expect((await pr.hedge("review", "--scope", "final", "--base", reviewed, "--override", `2026-10-25 "Run one more round"`)).code).toBe(0);
  expect(reviewer.prompts().at(-1)).toContain("+the base adds a heading");
});

test("a final read after a conflicting base merge that keeps the PR's side is refused, and says the gate carries the review", async () => {
  const { pr, reviewed } = await reviewedPr();
  await pr.advanceBase("shared.txt", "one\nand the team's name\n");
  await pr.git("merge", "-q", "--no-edit", "main");
  writeFileSync(join(pr.repository, "shared.txt"), "one\nand the member's name\n");
  await pr.git("add", "shared.txt");
  await pr.git("commit", "-q", "--no-edit");
  const reviewer = fakeModel(pr, "REVIEWER", "No findings.");

  const refused = await pr.hedge("review", "--scope", "final", "--base", reviewed).then(() => "", (error: Error) => error.message);

  expect(refused).toBe(`HEAD needs no final read: the commits since ${reviewed.slice(0, 7)} change no file of the PR, so the read would see nothing. hedge proof gate carries the review of ${reviewed.slice(0, 7)} across a resolved merge of the base (reviewed files take precedence over base edits)`);
  const gate = await pr.hedge("gate");
  expect(gate.code).toBe(0);
  expect(gate.output).toContain(`review: HEAD carried forward from the review of ${reviewed.slice(0, 7)} across a resolved merge of the base (reviewed files take precedence over base edits)`);
  expect(reviewer.prompts()).toEqual([]);
});

test("after a squash, a resolved base merge keeps a final read and leaves evidence at the reviewed commit", async () => {
  const pr = await checkout();
  await pr.commit("parent.txt", "from the stack\n");
  const stack = await pr.commit("shared.txt", "parent\n");
  await pr.git("update-ref", "refs/remotes/origin/stack", stack);
  pr.pullRequestState({ base: "stack", baseSha: stack });
  await pr.commit("shared.txt", "child\n");
  const first = await reviewHead(pr);
  const reviewed = await pr.commit("feature.txt", "greet\n");
  await pr.hedge("review-start", "--scope", "final", "--base", first);
  await pr.hedge("review-finish", "--round", "final-1", "--reviewer", "gpt-6.1-sol", "findings.md");
  await pr.hedge("require", "--kinds", "live-run");
  writeFileSync(join(pr.repository, "run.log"), "greet\n");
  await pr.hedge("save", "--kind", "live-run", "run.log");

  await pr.advanceBase("parent.txt", "from the squash\n");
  await pr.advanceBase("shared.txt", "parent\n");
  await pr.advanceBase("base.txt", "new on main\n");
  pr.pullRequestState({ base: "main", baseSha: await pr.git("rev-parse", "main") });
  await pr.git("merge", "-q", "--no-edit", "main");
  await pr.git("checkout", "HEAD", "--", "shared.txt");
  await pr.git("checkout", "main", "--", "parent.txt");
  await pr.git("commit", "-qam", "Keep child");
  await pr.advanceBase("later.txt", "more on main\n");

  const gate = await pr.hedge("gate");
  expect(gate.output).toContain(`review: HEAD carried forward from the review of ${reviewed.slice(0, 7)} across a resolved merge of the base`);
  expect(gate.output).toContain(`live-run: missing at HEAD; the newest evidence is at ${reviewed.slice(0, 7)}`);
});

async function conflictingMerge() {
  const { pr } = await reviewedPr();
  await pr.advanceBase("base.txt", "new on main\n");
  await pr.advanceBase("shared.txt", "one\nand the team's name\n");
  await pr.git("merge", "-q", "--no-edit", "main");
  await pr.git("checkout", "HEAD", "--", "shared.txt");
  return pr;
}

const heldResolutions: Record<string, (pr: Checkout) => Promise<unknown>> = {
  "mixes both sides": async (pr) => {
    writeFileSync(join(pr.repository, "shared.txt"), "one\nand the member's name\nand the team's name\n");
    await pr.git("add", "shared.txt");
  },
  "takes the base version of a PR file": (pr) => pr.git("checkout", "main", "--", "shared.txt"),
  "changes the mode of a PR file": (pr) => pr.git("update-index", "--chmod=+x", "feature.txt"),
  "renames a PR file": (pr) => pr.git("mv", "feature.txt", "renamed.txt"),
  "deletes a PR file": (pr) => pr.git("rm", "feature.txt"),
  "adds a file": async (pr) => {
    writeFileSync(join(pr.repository, "extra\nfile.txt"), "extra\n");
    await pr.git("add", "extra\nfile.txt");
  },
  "edits a base-only file": async (pr) => {
    writeFileSync(join(pr.repository, "base.txt"), "different\n");
    await pr.git("add", "base.txt");
  },
  "discards a base-only addition": (pr) => pr.git("rm", "-f", "base.txt"),
  "merges a branch outside the base": (pr) => pr.git("update-ref", "refs/remotes/origin/main", "main~2"),
};

for (const [change, resolve] of Object.entries(heldResolutions)) {
  test(`a resolved merge that ${change} needs review`, async () => {
    const pr = await conflictingMerge();
    await resolve(pr);
    await pr.git("commit", "-qm", "Resolve");
    expect((await pr.hedge("gate")).output).toContain("review: HEAD not reviewed");
  });
}

test("a resolved merge that has a third parent needs review", async () => {
  const pr = await conflictingMerge();
  const tree = await pr.git("write-tree");
  const merge = await pr.git("commit-tree", tree, "-p", "HEAD", "-p", "main", "-p", "main^", "-m", "Three parents");
  await pr.git("update-ref", "HEAD", merge);
  expect((await pr.hedge("gate")).output).toContain("review: HEAD not reviewed");
});

for (const keepBase of [false, true]) {
  test(`after an earlier clean merge, a resolution that ${keepBase ? "keeps" : "undoes"} a base-only update ${keepBase ? "carries" : "loses"} the final read`, async () => {
    const { pr, reviewed } = await reviewedPr();
    await pr.advanceBase("base.txt", "first\n");
    await pr.git("merge", "-q", "--no-edit", "main");
    await pr.commit("feature.txt", "greet again\n");
    await pr.hedge("review-start", "--scope", "final", "--base", reviewed);
    await pr.hedge("review-finish", "--round", "final-1", "--reviewer", "gpt-6.1-sol", "findings.md");

    await pr.advanceBase("base.txt", "second\n");
    await pr.advanceBase("shared.txt", "one\nand the team's name\n");
    await pr.git("merge", "-q", "--no-edit", "main");
    await pr.git("checkout", "HEAD", "--", "shared.txt");
    if (!keepBase) await pr.git("checkout", "HEAD", "--", "base.txt");
    await pr.git("commit", "-qm", "Resolve");
    expect((await pr.hedge("gate")).output).toContain(keepBase ? "across a resolved merge of the base" : "review: HEAD not reviewed");
  });
}

test("a clean merge on top of a conflict resolution needs its own review", async () => {
  const pr = await conflictingMerge();
  await pr.git("commit", "-qm", "Resolve");
  await pr.advanceBase("another.txt", "another file\n");
  await pr.git("merge", "-q", "--no-edit", "main");
  expect((await pr.hedge("gate")).output).toContain("review: HEAD not reviewed");
});

test("a rename between paths that decode to the same text needs review", async () => {
  const pr = await checkout();
  await pr.commit("shared.txt", "child\n");
  const path = (byte: number) => Buffer.concat([Buffer.from(join(pr.repository, "name")), Buffer.from([byte])]);
  writeFileSync(path(0xff), "same contents\n");
  await pr.git("add", "-A");
  await pr.git("commit", "-qm", "Add file");
  await reviewHead(pr);
  await pr.advanceBase("shared.txt", "base\n");
  await pr.git("merge", "-q", "--no-edit", "main");
  await pr.git("checkout", "HEAD", "--", "shared.txt");
  renameSync(path(0xff), path(0xfe));
  await pr.git("add", "-A", "--", "name*");
  await pr.git("commit", "-qm", "Rename file");
  expect((await pr.hedge("gate")).output).toContain("review: HEAD not reviewed");
});

test("a parent file imported before a final read stays outside the PR after a squash even when the reported base lags", async () => {
  const { pr, reviewed } = await reviewedPr();
  await pr.git("branch", "trunk", "main");
  pr.pullRequestState({ baseSha: await pr.git("rev-parse", "trunk") });
  await pr.advanceBase("imported.txt", "parent only\n");
  await pr.git("merge", "-q", "--no-edit", "main");
  await pr.commit("feature.txt", "greet again\n");
  await pr.hedge("review-start", "--scope", "final", "--base", reviewed);
  await pr.hedge("review-finish", "--round", "final-1", "--reviewer", "gpt-6.1-sol", "findings.md");

  await pr.git("checkout", "-q", "trunk");
  const squash = await pr.commit("shared.txt", "squashed parent\n");
  await pr.git("update-ref", "refs/remotes/origin/trunk", squash);
  pr.pullRequestState({ base: "trunk", baseSha: squash });
  await pr.git("checkout", "-q", "feature");
  await pr.git("merge", "-q", "--no-edit", "trunk");
  await pr.git("checkout", "HEAD", "--", "shared.txt");
  await pr.git("commit", "-qm", "Include the old parent file");
  expect((await pr.hedge("gate")).output).toContain("review: HEAD not reviewed");
});

test("a second conflict cannot hide a change in the first resolution", async () => {
  const { pr } = await reviewedPr();
  for (const [base, resolution] of [["team", "unread"], ["group", "and the member's name"]] as const) {
    await pr.advanceBase("shared.txt", `one\n${base}\n`);
    await pr.git("merge", "-q", "--no-edit", "main");
    writeFileSync(join(pr.repository, "shared.txt"), `one\n${resolution}\n`);
    await pr.git("commit", "-qam", "Resolve");
  }
  expect((await pr.hedge("gate")).output).toContain("review: HEAD not reviewed");
});

test("a final read of a commit that puts a PR file back to the base's text reads that change", async () => {
  const { pr, reviewed } = await reviewedPr();
  await pr.commit("shared.txt", "one\n");
  const reviewer = fakeModel(pr, "REVIEWER", "No findings.");

  expect((await pr.hedge("review", "--scope", "final", "--base", reviewed)).code).toBe(0);

  expect(reviewer.prompts().at(-1)).toContain("-and the member's name");
});

test("a final read reads a merge of the base that conflicts and drops the PR's change to the base's text", async () => {
  const { pr, reviewed } = await reviewedPr();
  await pr.advanceBase("shared.txt", "one\nand the team's name\n");
  await pr.git("merge", "-q", "--no-edit", "main");
  writeFileSync(join(pr.repository, "shared.txt"), "one\nand the team's name\n");
  await pr.git("add", "shared.txt");
  await pr.git("commit", "-q", "--no-edit");
  const reviewer = fakeModel(pr, "REVIEWER", "No findings.");

  expect((await pr.hedge("review", "--scope", "final", "--base", reviewed)).code).toBe(0);

  expect(reviewer.prompts().at(-1)).toContain("-and the member's name");
});

test("a final read reads a change the PR made inside a merge of the base that would merge cleanly", async () => {
  const { pr, reviewed } = await reviewedPr();
  await pr.advanceBase("base.md", "the base moves on\n");
  await pr.git("merge", "-q", "--no-commit", "--no-ff", "main");
  writeFileSync(join(pr.repository, "feature.txt"), "greet by name\n");
  await pr.git("add", "feature.txt");
  await pr.git("commit", "-q", "--no-edit");
  const reviewer = fakeModel(pr, "REVIEWER", "No findings.");

  expect((await pr.hedge("review", "--scope", "final", "--base", reviewed)).code).toBe(0);

  expect(reviewer.prompts().at(-1)).toContain("+greet by name");
});

async function mergeBaseRename(pr: Checkout) {
  await pr.git("checkout", "-q", "main");
  await pr.git("mv", "guide.txt", "handbook.txt");
  await pr.git("commit", "-q", "-m", "Rename the guide");
  await pr.git("update-ref", "refs/remotes/origin/main", "HEAD");
  await pr.git("checkout", "-q", "feature");
  await pr.git("merge", "-q", "--no-edit", "main");
}

async function revertedAfterBaseRename(rewritten: (guide: string) => string) {
  const pr = await checkout();
  const guide = Array.from({ length: 10 }, (_, line) => `step ${line + 1}\n`).join("");
  await pr.advanceBase("guide.txt", guide);
  await pr.git("merge", "-q", "--no-edit", "main");
  await pr.commit("guide.txt", rewritten(guide));
  await pr.commit("feature.txt", "greet\n");
  await pr.hedge("require", "--none", "--reason", "docs only");
  const reviewed = await reviewHead(pr);
  await mergeBaseRename(pr);
  await pr.commit("handbook.txt", guide);
  const reviewer = fakeModel(pr, "REVIEWER", "No findings.");
  expect((await pr.hedge("review", "--scope", "final", "--base", reviewed)).code).toBe(0);
  return reviewer.prompts().at(-1)!;
}

test("a final read reads a commit that puts a PR file back to the base's text after the base renamed that file", async () => {
  expect(await revertedAfterBaseRename((guide) => `${guide}greet the member by name\n`)).toContain("-greet the member by name");
});

test("a final read reads the PR taking back its rewrite of a file that the base renamed", async () => {
  expect(await revertedAfterBaseRename(() => "welcome the member\nshow the rules\npoint to the help page\n")).toContain("-welcome the member");
});

test("a final read reads a PR edit made before a clean merge of a base that renamed the file", async () => {
  const pr = await checkout();
  const guide = Array.from({ length: 10 }, (_, line) => `step ${line + 1}\n`).join("");
  await pr.advanceBase("guide.txt", guide);
  await pr.git("merge", "-q", "--no-edit", "main");
  await pr.commit("feature.txt", "greet\n");
  await pr.hedge("require", "--none", "--reason", "docs only");
  const reviewed = await reviewHead(pr);
  await pr.commit("guide.txt", `${guide}greet the member by name\n`);
  await pr.commit("feature.txt", "greet by name\n");
  await mergeBaseRename(pr);
  const reviewer = fakeModel(pr, "REVIEWER", "No findings.");

  expect((await pr.hedge("review", "--scope", "final", "--base", reviewed)).code).toBe(0);

  expect(reviewer.prompts().at(-1)).toContain("+greet the member by name");
});

test("a final read after two clean merges of a base that added the PR's new file and then renamed it is refused, because the gate carries the review across them", async () => {
  const pr = await checkout();
  const guide = Array.from({ length: 10 }, (_, line) => `step ${line + 1}\n`).join("");
  await pr.commit("guide.txt", guide);
  await pr.hedge("require", "--none", "--reason", "docs only");
  const reviewed = await reviewHead(pr);
  await pr.advanceBase("base.md", "the base moves on\n");
  await pr.advanceBase("guide.txt", guide);
  await pr.git("merge", "-q", "--no-edit", "main");
  await mergeBaseRename(pr);
  const reviewer = fakeModel(pr, "REVIEWER", "No findings.");

  const refused = await pr.hedge("review", "--scope", "final", "--base", reviewed).then(() => "", (error: Error) => error.message);

  expect(refused).toStartWith(`HEAD needs no final read: hedge proof gate carries the review of ${reviewed.slice(0, 7)} across 2 clean merge(s) of the base.`);
  expect(reviewer.prompts()).toEqual([]);
});

test("when the judge finds a standing rule's condition broken, the gate names the rule and asks for no void of a decision it is not", async () => {
  const pr = await checkout();
  const rule = "Until 2026-11-26, in example/product, accept a live-run gap that only a billable run from main can prove.";
  writeFileSync(join(pr.home, ".agents/guides/standing-rules.md"), `- \`hedge proof standing --kind live-run --until 2026-11-26 --repositories example/product --rule "${rule}"\`\n`);
  await pr.hedge("standing", "--kind", "live-run", "--until", "2026-11-26", "--repositories", "example/product", "--rule", rule);
  await pr.commit("feature.txt", "greet new members\n");
  await reviewHead(pr);
  await pr.hedge("require", "--kinds", "live-run");
  await pr.hedge("gap", "--kind", "live-run", "--reason", "only a billable run from main proves it");
  await pr.hedge("gap", "--kind", "judge", "--reason", "The judge misreads the copy");
  pr.chooseGap("judge", "The judge misreads the copy");
  await pr.decide("record", "--mark", "👤", "--class", "proof-gap", "--kind", "judge", "--pr", "example/product#42");
  fakeModel(pr, "JUDGE", verdict({ owed: { verdict: "fail", reason: "HEAD breaks the condition of decision standing rule live-run until 2026-11-26: a free run proves it", citations: [] } }));

  const gate = await pr.hedge("gate");

  expect(gate.code).toBe(3);
  expect(gate.output).toContain("judge gap: not accepted (the judge finds the condition of standing rule live-run until 2026-11-26 broken): The judge misreads the copy. Meet the condition of standing rule live-run until 2026-11-26 that the judge names, then run hedge proof gate again");
  expect(gate.output).not.toContain("hedge decision void");
});

test("when the judge finds both a decision's and a standing rule's condition broken, the gate asks to void the decision and to meet the rule", async () => {
  const pr = await checkout();
  const rule = "Until 2026-11-26, in example/product, accept a live-run gap that only a billable run from main can prove.";
  writeFileSync(join(pr.home, ".agents/guides/standing-rules.md"), `- \`hedge proof standing --kind live-run --until 2026-11-26 --repositories example/product --rule "${rule}"\`\n`);
  await pr.hedge("standing", "--kind", "live-run", "--until", "2026-11-26", "--repositories", "example/product", "--rule", rule);
  await pr.commit("feature.txt", "greet new members\n");
  await reviewHead(pr);
  await pr.hedge("require", "--kinds", "live-run,prod-shape");
  await pr.hedge("gap", "--kind", "live-run", "--reason", "only a billable run from main proves it");
  await pr.hedge("gap", "--kind", "prod-shape", "--reason", "No production read access");
  pr.chooseGap("prod-shape", "No production read access");
  const id = /\[(d-[0-9a-f]+)\]/.exec((await acceptGap(pr, "prod-shape", "--condition", "feature.txt reads no stored rows")).output)![1]!;
  await pr.hedge("gap", "--kind", "judge", "--reason", "The judge misreads the copy");
  pr.chooseGap("judge", "The judge misreads the copy");
  await acceptGap(pr, "judge");
  fakeModel(pr, "JUDGE", verdict({ owed: { verdict: "fail", reason: `HEAD breaks the condition of decision ${id} and of standing rule live-run until 2026-11-26`, citations: [] } }));

  const gate = await pr.hedge("gate");

  expect(gate.code).toBe(3);
  expect(gate.output).toContain(`End decision ${id} with hedge decision void <id> --reason <why its condition no longer holds>, then decide or ask again. Meet the condition of standing rule live-run until 2026-11-26 that the judge names, then run hedge proof gate again`);
});
