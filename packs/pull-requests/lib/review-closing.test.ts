import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { guardCall } from "../../guards/hooks/guards.ts";
import { checkout, cleanFixtures, fakeModel, graded, inMode, type Checkout } from "./proof-testing.ts";

const roots: string[] = [];
afterAll(() => { cleanFixtures(); roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })); });

const blocker = (anchor: string) => `FINDINGS:\n- feature.ts:1 | blocker | Correctness | the greeting drops the name | greet by name | anchor: ${anchor}\nCOVERED: feature.ts\n`;
const major = (anchor: string) => `FINDINGS:\n- feature.ts:1 | major | Correctness | the greeting drops the name | greet by name | anchor: ${anchor}\nCOVERED: feature.ts\n`;
const clean = "FINDINGS:\n(none)\nCOVERED: feature.ts\n";
const spent = "The review budget of 2 reads at review level low is spent";
const closingSpent = "No closing read runs: this PR's one closing read is spent";
const endWithoutUser = "When a blocker stays open, end the PR without the user. Cut first: revert whole, with git revert <sha>, each PR commit that holds an open blocker";
const askNothing = "Ask the user nothing: no round card, no override card, no question.";
const retry = "Mode full gives this PR one closing read";
const capCard = "Question: \"Run one more review round?";
const refusal = (run: Promise<unknown>) => run.then(() => "ran", (error: Error) => error.message);
const closingOf = (pr: Checkout, name: string) => JSON.parse(readFileSync(join(pr.pullRequest, "reviews", name, "round.json"), "utf8")).closing;

async function respond(pr: Checkout, round: string, verdict: string) {
  const numbers = [...(await pr.hedge("show", "--round", round)).output.matchAll(/^(\d+)\. /gm)].map(([, number]) => number);
  writeFileSync(join(pr.repository, "responses.md"), numbers.map((number) => `${number}. ${verdict}\n`).join(""));
  expect((await pr.hedge("respond", "--round", round, "responses.md")).code).toBe(0);
}

async function spentOnBlocker(mode: "full" | "auto", last = blocker("greet 1")) {
  const pr = await checkout();
  inMode(pr, mode);
  pr.pullRequestState({ body: graded("non-critical", "low") });
  await pr.commit("feature.ts", "greet\n");
  await pr.hedge("require", "--none", "--reason", "fixture");
  const reviewer = fakeModel(pr, "REVIEWER", major("greet"));
  await pr.hedge("review");
  expect((await pr.hedge("review", "--wait")).code).toBe(0);
  await respond(pr, "1", "fixed: the greeting names the member");
  const panel = await pr.git("rev-parse", "HEAD");
  await pr.commit("feature.ts", "greet 1\n");
  reviewer.answer(last);
  expect((await pr.hedge("review", "--scope", "final", "--base", panel)).code).toBe(0);
  const read = await pr.git("rev-parse", "HEAD");
  await pr.commit("feature.ts", "greet by name\n");
  return { pr, reviewer, read, next: ["review", "--scope", "final", "--base", read] };
}

test("in mode full, a spent cap whose latest read left blockers answered fixed runs one closing read on the unpushed fix, which then pushes", async () => {
  const { pr, reviewer, next } = await spentOnBlocker("full");
  const fix = await pr.git("rev-parse", "HEAD");
  await respond(pr, "final-1", `fixed in ${fix.slice(0, 7)}: the greeting names the member`);
  reviewer.answer(clean);

  expect((await pr.hedge(...next)).code).toBe(0);

  expect(closingOf(pr, "final-2")).toBe(true);
  expect((await pr.hedge("gate").then((run) => run.output, (error: Error) => error.message))).not.toContain("HEAD not reviewed");
  const root = mkdtempSync(join(tmpdir(), "closing-push-root-"));
  roots.push(root);
  expect(await guardCall({ tool_name: "Bash", tool_input: { command: "git push origin feature" }, cwd: pr.repository }, pr.home, root)).toBeUndefined();
});

test("after the closing read, a blocker it finds ends the PR without the user: no read, no card", async () => {
  const { pr, reviewer, next } = await spentOnBlocker("full");
  await respond(pr, "final-1", "fixed: the greeting names the member");
  reviewer.answer(blocker("greet by name"));
  expect((await pr.hedge(...next)).code).toBe(0);
  const closing = await pr.git("rev-parse", "HEAD");
  await respond(pr, "final-2", "fixed: the greeting names the member again");
  await pr.commit("feature.ts", "greet each member by name\n");

  const refused = await refusal(pr.hedge("review", "--scope", "final", "--base", closing));

  expect(refused).toContain(`${spent}, and no read checks the production changes since ${closing.slice(0, 7)}. No agent read runs past the cap in mode full (hedge mode show). ${closingSpent}.`);
  expect(refused).toContain(endWithoutUser);
  expect(refused).toContain("says the work goes on by reopening this PR, never by a new one");
  expect(refused).toContain(askNothing);
  expect(refused).not.toContain(capCard);
});

test("a closing read that gave no answer is retried in its own slot, and takes no second one", async () => {
  const { pr, reviewer, next } = await spentOnBlocker("full");
  await respond(pr, "final-1", "fixed: the greeting names the member");
  reviewer.answer("");
  expect(await refusal(pr.hedge(...next))).toContain("gave no findings");
  reviewer.answer(clean);

  expect((await pr.hedge(...next)).code).toBe(0);

  expect(closingOf(pr, "final-2")).toBe(true);
  expect(await refusal(pr.hedge("show", "--round", "final-3"))).not.toBe("ran");
});

test.each([
  ["unanswered", undefined],
  ["answered rejected", "rejected: the trigger does not hold"],
  ["answered known", "known: listed under Known issues"],
])("a blocker %s gets no closing read, and the refusal says how to earn it", async (_, verdict) => {
  const { pr, next } = await spentOnBlocker("full");
  if (verdict) await respond(pr, "final-1", verdict);

  const refused = await refusal(pr.hedge(...next));

  expect(refused).toStartWith(spent);
  expect(refused).toContain(`. ${retry}: a final read that hedge runs to check the fixes of the latest read's blockers.`);
  expect(refused).toContain(`answer each blocker with hedge proof respond, "<n>. fixed in <sha>: <how>", then run this command again on that commit, before you push it.`);
  expect(refused).not.toContain(capCard);
  expect(await refusal(pr.hedge("show", "--round", "final-2"))).not.toBe("ran");
});

test("a latest read with no blocker gets no closing read in mode full", async () => {
  const { pr, next } = await spentOnBlocker("full", major("greet 1"));
  await respond(pr, "final-1", "fixed: the greeting names the member");

  const refused = await refusal(pr.hedge(...next));

  expect(refused).toContain("No closing read runs: final read 1 reported no blocker.");
  expect(refused).toContain(endWithoutUser);
});

test("mode auto gets no closing read", async () => {
  const { pr, next } = await spentOnBlocker("auto");
  await respond(pr, "final-1", "fixed: the greeting names the member");

  const refused = await refusal(pr.hedge(...next));

  expect(refused).toContain("No agent read runs past the cap in mode auto (hedge mode show).");
  expect(refused).not.toContain(retry);
  expect(refused).not.toContain("closing read");
});

test.each([
  ["review-start", ["review-start", "--scope", "final"]],
  ["a panel", ["review", "--lens", "correctness", "--scope", "final"]],
])("%s never takes the closing read", async (_, command) => {
  const { pr, read } = await spentOnBlocker("full");
  await respond(pr, "final-1", "fixed: the greeting names the member");

  const refused = await refusal(pr.hedge(...command, "--base", read));

  expect(refused).toContain("No closing read runs: only a final read that hedge runs, hedge proof review --scope final, takes the closing read.");
});

test.each([
  ["a dropped read", (pr: Checkout) => join(pr.pullRequest, "reviews", "dropped", "final-7-00000000-0000-4000-8000-000000000000")],
  ["another spelling of the repository", (pr: Checkout) => join(pr.pullRequest, "../../..", "Example", "Product", "42", "reviews", "final-7")],
])("a closing read in %s spends the PR's one closing read", async (_, place) => {
  const { pr, next } = await spentOnBlocker("full");
  await respond(pr, "final-1", "fixed: the greeting names the member");
  const directory = place(pr);
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "round.json"), JSON.stringify({ repository: "example/product", pr: 42, commit: "0".repeat(40), round: "final", scope: "final", closing: true, capped: true, reservationId: "planted", startedAt: "2026-12-10T00:00:00.000Z" }) + "\n");

  const refused = await refusal(pr.hedge(...next));

  expect(refused).toContain(closingSpent);
});
