import { afterEach, expect, test } from "bun:test";
import { askClasses, type AskClass } from "./decision-ledger.ts";
import { checkout, cleanFixtures, finishRound, graded, inMode, ledgerDecisions, type Checkout } from "./proof-testing.ts";
import type { Mode } from "./mode.ts";

afterEach(cleanFixtures);

const supervisedRefusal = "example/product#42: the thread runs in mode supervised (hedge mode show), where an agent decides nothing alone. Ask the user with your question tool";
const supervisedRoundRefusal = "example/product#42: the thread runs in mode supervised (hedge mode show), where an agent decides no review round alone. Run this command again without --agent, and do what it prints";
const ungradedRefusal = "example/product#42 is ungraded: its merge-risk callout has no Tier line at HEAD. An agent never decides alone on an ungraded PR; grade it with merge-risk, or ask the user";

async function startedIn(mode: Mode, body?: string) {
  const pr = await checkout();
  inMode(pr, mode);
  if (body !== undefined) pr.pullRequestState({ body });
  await pr.commit("feature.txt", "new\n");
  return pr;
}

const decideAlone = (pr: Checkout, decisionClass: AskClass) => pr.decide(
  "record", "--mark", "🤖", "--class", decisionClass, ...decisionClass === "proof-gap" ? ["--kind", "prod-shape"] : [], "--pr", "example/product#42",
  "--question", `Decide the ${decisionClass} ask of example/product#42?`, "--answer", "Go ahead", "--rejected", "Ask the user", "--reason", "The change is small",
);

test.each(askClasses)("mode supervised refuses the agent's own %s decision on a graded PR, and records nothing", async (decisionClass) => {
  const pr = await startedIn("supervised", graded("non-critical"));

  await expect(decideAlone(pr, decisionClass)).rejects.toThrow(supervisedRefusal);
  expect(ledgerDecisions(pr)).toEqual([]);
});

test("mode supervised refuses the agent's own decision before it asks for the lane's thread", async () => {
  const pr = await startedIn("supervised", graded("non-critical"));
  delete pr.env.T3CODE_THREAD_ID;

  await expect(decideAlone(pr, "design")).rejects.toThrow(supervisedRefusal);
});

test("mode supervised refuses the agent's own review round with --agent, and records nothing", async () => {
  const pr = await startedIn("supervised", graded("non-critical", "medium"));
  const head = (await pr.git("rev-parse", "HEAD")).trim();
  for (const round of ["1", "2"]) {
    await pr.hedge("review-start", ...(round === "1" ? ["--scope", "full"] : ["--scope", "fixes", "--base", head]));
    await finishRound(pr, round);
  }
  pr.env.HEDGE_REVIEW_ARBITER = "cat >/dev/null; echo 'ESCALATE: Round 2 undoes the rename round 1 asked for.'";

  await expect(pr.hedge("review-start", "--scope", "fixes", "--base", head, "--agent", "Round 1 asked for the rename as a nit")).rejects.toThrow(supervisedRoundRefusal);
  expect(ledgerDecisions(pr)).toEqual([]);
});

test.each<[Mode, AskClass]>([["auto", "design"], ["auto", "scope"], ["full", "design"], ["full", "scope"]])("mode %s records the agent's own %s decision on a critical PR", async (mode, decisionClass) => {
  const pr = await startedIn(mode, graded("critical", "high"));

  expect((await decideAlone(pr, decisionClass)).code).toBe(0);
  expect(ledgerDecisions(pr)).toMatchObject([{ class: decisionClass, mark: "🤖", scope: { prs: ["example/product#42"] } }]);
});

test.each<[Mode, string]>([["supervised", supervisedRefusal], ["auto", ungradedRefusal], ["full", ungradedRefusal]])("mode %s refuses the agent's own decision on an ungraded PR", async (mode, refusal) => {
  const pr = await startedIn(mode);

  await expect(decideAlone(pr, "status")).rejects.toThrow(refusal);
  expect(ledgerDecisions(pr)).toEqual([]);
});
