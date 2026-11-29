import { afterEach, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { modeQuestion } from "./mode.ts";
import type { ThreadWord } from "./proof-answers.ts";
import { supervise, acceptGap, checkout, cleanFixtures, fakeModel, finishRound, graded, hubAt, reviewHead, settings, verdict, type Checkout } from "./proof-testing.ts";

afterEach(cleanFixtures);

const decideAtEnd = (pr: Checkout) => { pr.env.HEDGE_SETTINGS = JSON.stringify({ ...settings, "pull-requests.autonomy": "end" }); };

async function escalatedRound(pr: Checkout) {
  const head = await pr.commit("feature.txt", "new\n");
  for (const round of ["1", "2"]) {
    await pr.hedge("review-start", ...(round === "1" ? ["--scope", "full"] : ["--scope", "fixes", "--base", head]));
    await finishRound(pr, round);
  }
  pr.env.HEDGE_REVIEW_ARBITER = "cat >/dev/null; echo 'ESCALATE: Round 2 undoes the rename round 1 asked for.'";
  return ["review-start", "--scope", "fixes", "--base", head];
}

test("on end, an escalated round tells the agent to decide it alone, even on a critical PR, and the decision runs the round", async () => {
  const pr = await checkout();
  decideAtEnd(pr);
  pr.pullRequestState({ body: graded("critical", "medium") });
  const third = await escalatedRound(pr);

  await expect(pr.hedge(...third)).rejects.toThrow("The arbiter escalates: Round 2 undoes the rename round 1 asked for. Decide the round yourself: run this command again with --agent '<your reason>'");
  await expect(pr.hedge(...third)).rejects.toThrow("the user reads it in hedge decision report, under Decisions");
  await expect(pr.hedge(...third)).rejects.not.toThrow("Ask the user with your question tool");

  expect((await pr.hedge(...third, "--agent", "Round 1 asked for the rename as a nit")).code).toBe(0);
  expect((await pr.decide("list", "--class", "review")).output).toContain("🤖 ");
});

test("on end, an ungraded PR still sends an escalated round to the user", async () => {
  const pr = await checkout();
  decideAtEnd(pr);
  const third = await escalatedRound(pr);

  await expect(pr.hedge(...third)).rejects.toThrow("The arbiter escalates: Round 2 undoes the rename round 1 asked for. Ask the user with your question tool");
  writeFileSync(join(pr.repository, "findings.md"), "No findings.\n");
  await expect(pr.hedge("review-finish", "--round", "3", "--reviewer", "gpt-6.1-sol", "findings.md")).rejects.toThrow();
});

const oneWayDoor = () => graded("critical", "medium").replace("**Rollback cost:** low ✅", "**Rollback cost:** high ⚠️\n- one-way door: the stored senders change shape");

test("on end, an escalated round on a one-way door goes to the agent like any other round", async () => {
  const pr = await checkout();
  decideAtEnd(pr);
  pr.pullRequestState({ body: oneWayDoor() });
  const third = await escalatedRound(pr);

  await expect(pr.hedge(...third)).rejects.toThrow("The arbiter escalates: Round 2 undoes the rename round 1 asked for. Decide the round yourself: run this command again with --agent '<your reason>'");
  expect((await pr.hedge(...third, "--agent", "Round 1 asked for the rename as a nit")).code).toBe(0);
});

test("on ask, a one-way door still asks the user about an escalated round, and a known answer waits for the budget", async () => {
  const pr = await checkout();
  supervise(pr);
  pr.pullRequestState({ body: oneWayDoor() });
  const third = await escalatedRound(pr);

  await expect(pr.hedge(...third)).rejects.toThrow("Ask the user with your question tool");
  writeFileSync(join(pr.repository, "responses.md"), "1. known: listed under Known issues.\n");
  await expect(pr.hedge("respond", "--round", "2", "responses.md")).rejects.toThrow(`Answer a finding "known" only once`);
});

test("on ask, an escalated round asks the user as before", async () => {
  const pr = await checkout();
  supervise(pr);
  pr.pullRequestState({ body: graded("critical", "medium") });
  const third = await escalatedRound(pr);

  await expect(pr.hedge(...third)).rejects.toThrow("Ask the user with your question tool");
});

test("on end, fixes rounds and final reads past the budget share the agent's three reads, and then the arbiter decides each read", async () => {
  const pr = await checkout();
  pr.env.HEDGE_SETTINGS = JSON.stringify({ ...settings, "pull-requests.reviewCeiling": 2, "pull-requests.autonomy": "end" });
  pr.pullRequestState({ body: graded("non-critical", "medium") });
  let reviewed = await pr.commit("feature.txt", "new\n");
  await pr.hedge("review-start", "--scope", "full");
  await finishRound(pr, "1");
  pr.env.HEDGE_REVIEW_ARBITER = "cat >/dev/null; echo CONTINUE";
  const fixesRound = async (round: number, ...args: string[]) => {
    const head = await pr.commit("feature.txt", `fix ${round}\n`);
    await pr.hedge("review-start", "--scope", "fixes", "--base", reviewed, ...args);
    await finishRound(pr, String(round));
    reviewed = head;
  };
  await fixesRound(2);

  for (const round of [3, 4]) await fixesRound(round, "--agent", "The last fix changed the greeting.");
  await pr.commit("feature.txt", "fix final\n");
  expect((await pr.hedge("review-start", "--scope", "final", "--base", reviewed, "--agent", "The last fix changed the greeting.")).code).toBe(0);
  await finishRound(pr, "final-1");
  pr.env.HEDGE_REVIEW_ARBITER = "cat >/dev/null; echo 'ESCALATE: Round 4 brings back the finding round 2 fixed.'";
  const refused = await fixesRound(5, "--agent", "The last fix changed the greeting.").then(() => "", (error: Error) => error.message);
  expect(refused).toContain("The agent's 3 reads past the budget are spent too, and the review arbiter lets no other run: Round 4 brings back the finding round 2 fixed.");
  expect(refused).toContain("Ask the user nothing about another read.");
  expect(refused).not.toContain("--override");

  const unasked = await pr.hedge("review-start", "--scope", "fixes", "--base", reviewed).then(() => "", (error: Error) => error.message);
  expect(unasked).toContain("Your 3 reads past the budget are spent, so this read runs only when the review arbiter finds the loop converging.");

  pr.env.HEDGE_REVIEW_ARBITER = "cat >/dev/null; echo CONTINUE";
  expect((await pr.hedge("review-start", "--scope", "fixes", "--base", reviewed, "--agent", "The arbiter sees the loop converging.")).code).toBe(0);
  await finishRound(pr, "5");
  await pr.hedge("gate");
  expect((await pr.decide("report", "--pr", "example/product#42")).output).toContain("| example/product#42 | 5 rounds, 1 final read, 4 past the budget |");
});

async function readsPastTheBudget(mode: string) {
  const pr = await checkout();
  pr.env.HEDGE_SETTINGS = JSON.stringify({ ...settings, "pull-requests.reviewCeiling": 2, "pull-requests.mode": mode });
  pr.pullRequestState({ body: graded("non-critical", "medium") });
  let reviewed = await pr.commit("feature.txt", "new\n");
  await pr.hedge("review-start", "--scope", "full");
  await finishRound(pr, "1");
  pr.env.HEDGE_REVIEW_ARBITER = "cat >/dev/null; echo CONTINUE";
  for (const round of [2, 3, 4, 5]) {
    const head = await pr.commit("feature.txt", `fix ${round}\n`);
    await pr.hedge("review-start", "--scope", "fixes", "--base", reviewed, ...(round > 2 ? ["--agent", "The last fix changed the greeting."] : []));
    await finishRound(pr, String(round));
    reviewed = head;
  }
  await pr.commit("feature.txt", "fix 6\n");
  pr.env.HEDGE_REVIEW_ARBITER = "cat >/dev/null; echo 'ESCALATE: Round 5 brings back the finding round 3 fixed.'";
  const next = ["review-start", "--scope", "fixes", "--base", reviewed];
  return { pr, next, refusal: (...args: string[]) => pr.hedge(...next, ...args).then(() => "", (error: Error) => error.message) };
}

test("in mode full, the council decides a read the arbiter escalates past the agent's three, and the user is never asked", async () => {
  const { pr, next, refusal } = await readsPastTheBudget("full");

  const refused = await refusal("--agent", "The last fix changed the greeting.");
  expect(refused).toContain("the review arbiter escalates: Round 5 brings back the finding round 3 fixed. In mode full the council takes this call, never the user.");
  expect(refused).toContain(`Ask the council skill "Run one more review read? example/product#42 at`);
  expect(refused).toContain("--agent '<your reason>' --council '<each round's scores and its answer>'");
  expect(refused).not.toContain("--override");
  expect(await refusal("--override", '2026-11-29 "Run one more round"')).toContain("In mode full the user is not asked about review rounds, so --override counts nothing here.");
  expect(await refusal("--council", "9, 9, 9: run it")).toContain("--council takes the council's scores and answer, beside --agent with your reason");

  expect((await pr.hedge(...next, "--agent", "Only the greeting changed since round 5.", "--council", "Round 1 scored 9, 9, 10: run one more read.")).code).toBe(0);
  expect((await pr.decide("list", "--class", "review")).output).toContain("Council: Round 1 scored 9, 9, 10: run one more read.");
});

test("in mode full, the council counts only on the arbiter's escalation, and an ungraded PR still refuses the user's --override", async () => {
  const { pr, refusal } = await readsPastTheBudget("full");

  pr.env.HEDGE_REVIEW_ARBITER = "exit 1";
  const unavailable = await refusal("--agent", "The last fix changed the greeting.", "--council", "Round 1 scored 9, 9, 9: run it.");
  expect(unavailable).toContain("the review arbiter lets no other run: it gave no verdict");
  expect(unavailable).not.toContain("council");

  pr.pullRequestState({ body: "No callout." });
  expect(await refusal("--override", '2026-11-29 "Run one more round"')).toContain("In mode full the user is not asked about review rounds, so --override counts nothing here.");
});

const inFull = (pr: Checkout) => { pr.env.HEDGE_SETTINGS = JSON.stringify({ ...settings, "pull-requests.mode": "full" }); };
const grantedFull = (pr: Checkout) => {
  decideAtEnd(pr);
  const at = pr.clock.now.toISOString();
  const card: ThreadWord = { thread: "mcp:thread-1", id: "m-full", text: "mode full", answered: modeQuestion("thread-1"), at, source: "question" };
  const words = pr.reader.words!;
  pr.reader.words = async (name) => [...await words(name), card];
  mkdirSync(join(pr.home, ".local/state/hedge"), { recursive: true });
  appendFileSync(join(pr.home, ".local/state/hedge/decisions.jsonl"), `${JSON.stringify({ type: "mode", mode: "full", for: "thread-1", words: '2026-10-25 "mode full"', thread: "thread-1", message: "m-full", machine: "box", at })}\n`);
};
const gradeFirst = "In mode full the user is not asked: grade the PR first. Add the merge-risk callout with its Tier line to the PR body";

test("in mode full, an ungraded PR tells the agent to grade it first and never to ask the user, for a round, a read past the budget and a gap", async () => {
  const round = await checkout();
  inFull(round);
  const third = await escalatedRound(round);
  const escalated = await round.hedge(...third).then(() => "", (error: Error) => error.message);
  expect(escalated).toContain(`The arbiter escalates: Round 2 undoes the rename round 1 asked for. ${gradeFirst}`);
  expect(escalated).not.toContain("Ask the user");
  expect(escalated).not.toContain("--override");

  const { pr, refusal } = await readsPastTheBudget("full");
  pr.pullRequestState({ body: "No callout." });
  const past = await refusal();
  expect(past).toContain(`The review budget of 2 reviews is spent. ${gradeFirst}`);
  expect(past).not.toContain("--override");
  const decided = await refusal("--agent", "The last fix changed the greeting.");
  expect(decided).toContain("example/product#42 is ungraded: its merge-risk callout has no Tier line at HEAD. An agent never decides alone on an ungraded PR. In mode full the user is not asked: grade it with merge-risk first, then run this command again");
  expect(decided).not.toContain("ask the user");

  const gap = (await pr.hedge("gap", "--kind", "prod-shape", "--reason", "No production read access")).output;
  expect(gap).toContain(`${gradeFirst}, as the pr-description skill writes it, then record the gap again with hedge proof gap --kind prod-shape`);
  expect(gap).not.toContain("Ask the user");
});

test("in mode full, a gap the user keeps owed stays owed: no agent accepts it, and nobody asks the user again", async () => {
  const pr = await checkout();
  inFull(pr);
  pr.pullRequestState({ body: graded("non-critical") });
  await pr.commit("feature.txt", "greet new members\n");
  await reviewHead(pr);
  await pr.hedge("require", "--none", "--reason", "Docs only");
  fakeModel(pr, "JUDGE", verdict({ owed: { verdict: "fail", reason: "feature.txt is code, not docs", citations: ["feature.txt"] } }));
  await pr.hedge("gap", "--kind", "judge", "--reason", "The judge reads feature.txt as code");
  pr.chooseGap("judge", "The judge reads feature.txt as code", "Keep the gap open");
  expect((await acceptGap(pr, "judge", "--keep-owed")).code).toBe(0);

  const owed = "The user keeps the judge proof of example/product#42 owed, so no agent accepts this gap, and in mode full nobody asks the user again: produce the proof. The PR stays held until it passes.";
  const gate = (await pr.hedge("gate")).output;
  expect(gate).toContain(owed);
  expect(gate).not.toContain("Ask the user");
  const again = (await pr.hedge("gap", "--kind", "judge", "--reason", "The judge reads feature.txt as code")).output;
  expect(again).toContain(owed);
  expect(again).not.toContain("Ask the user");
  expect(again).not.toContain("Decide the gap yourself");
});

test("in mode full, a judge the arbiter stops sends an ungraded PR to its grade and an owed gap to its proof, never to the user", async () => {
  const pr = await checkout();
  inFull(pr);
  pr.pullRequestState({ body: graded("non-critical") });
  await pr.commit("feature.txt", "greet new members\n");
  await reviewHead(pr);
  await pr.hedge("require", "--none", "--reason", "Docs only");
  fakeModel(pr, "JUDGE", verdict({ owed: { verdict: "fail", reason: "feature.txt is code, not docs", citations: ["feature.txt"] } }));
  pr.env.HEDGE_REVIEW_ARBITER = "cat >/dev/null; echo 'ESCALATE: The judge failed the owed kinds three times.'";
  for (const answer of ["First answer.", "Second answer.", "Third answer."]) {
    writeFileSync(join(pr.repository, "responses.md"), `${answer}\n`);
    await pr.hedge("respond", "--round", "1", "responses.md");
    await pr.hedge("gate").catch(() => undefined);
  }

  const gate = (await pr.hedge("gate")).output;
  expect(gate).toContain("judge: the arbiter stops the retries: The judge failed the owed kinds three times. First record hedge proof gap --kind judge --reason <why>, then do what it prints: decide the gap yourself with its hedge decision record --mark 🤖 command, grade an ungraded PR first, or produce a proof the user keeps owed. In mode full nobody asks the user");
  expect(gate).not.toContain("ask the user its question");
});

test("in mode auto, the council does not count, and an escalated read past the agent's three stays refused", async () => {
  const { refusal } = await readsPastTheBudget("auto");

  const refused = await refusal("--agent", "The last fix changed the greeting.");
  expect(refused).toContain("the review arbiter lets no other run: Round 5 brings back the finding round 3 fixed. Ask the user nothing about another read.");
  expect(refused).not.toContain("council");
  expect(await refusal("--agent", "The last fix changed the greeting.", "--council", "9, 9, 9: run it")).toContain("--council counts only in mode full");
});

test("on end, a gap prints the agent's own decision, and the ledger takes it", async () => {
  const pr = await checkout();
  decideAtEnd(pr);
  pr.pullRequestState({ body: graded("non-critical") });
  await pr.commit("feature.txt", "new\n");

  const gap = await pr.hedge("gap", "--kind", "prod-shape", "--reason", "No production read access");
  expect(gap.output).toContain(`Decide the gap yourself: run hedge decision record --mark 🤖 --class proof-gap --kind prod-shape --pr example/product#42 --question 'Accept the prod-shape gap? example/product#42: No production read access' --answer 'Accept the gap' --rejected 'Keep the gap open' --reason '<your reason>'`);
  expect(gap.output).toContain("the user reads it in hedge decision report, under Decisions");
  expect(gap.output).not.toContain("Ask the user with your question tool");

  const recorded = await pr.decide("record", "--mark", "🤖", "--class", "proof-gap", "--kind", "prod-shape", "--pr", "example/product#42", "--question", "Accept the prod-shape gap? example/product#42: No production read access", "--answer", "Accept the gap", "--rejected", "Keep the gap open", "--reason", "The change reads no stored rows");
  expect(recorded.code).toBe(0);
  expect((await pr.decide("list", "--class", "proof-gap")).output).toContain("🤖 **Accept the prod-shape gap? example/product#42: No production read access** Accept the gap");
});

test("on end, a panel gap, any gap on a one-way door, and a product gap on a critical PR go to the agent", async () => {
  const pr = await checkout();
  decideAtEnd(pr);
  pr.pullRequestState({ body: graded("non-critical") });
  await pr.commit("feature.txt", "new\n");

  expect((await pr.hedge("gap", "--kind", "panel", "--reason", "A docs-only lane")).output).toContain("Decide the gap yourself");
  pr.pullRequestState({ body: oneWayDoor() });
  expect((await pr.hedge("gap", "--kind", "prod-shape", "--reason", "No production read access")).output).toContain("Decide the gap yourself");
  pr.pullRequestState({ body: graded("critical", "high") });
  expect((await pr.hedge("gap", "--kind", "prod-shape", "--reason", "No production read access")).output).toContain("Decide the gap yourself");
});

const acceptAlone = (pr: Checkout, kind: string, reason: string) =>
  pr.decide("record", "--mark", "🤖", "--class", "proof-gap", "--kind", kind, "--pr", "example/product#42", "--question", `Accept the ${kind} gap? example/product#42: ${reason}`, "--answer", "Accept the gap", "--rejected", "Keep the gap open", "--reason", "The change reads no stored rows");

test("on end, the gate counts the agent's acceptance of a panel gap and of a product gap on a one-way door", async () => {
  const pr = await checkout();
  decideAtEnd(pr);
  pr.pullRequestState({ body: oneWayDoor() });
  await pr.commit("feature.txt", "new\n");
  await pr.hedge("require", "--kinds", "prod-shape");
  for (const [kind, reason] of [["panel", "A docs-only lane"], ["prod-shape", "No production read access"]] as const) {
    await pr.hedge("gap", "--kind", kind, "--reason", reason);
    expect((await acceptAlone(pr, kind, reason)).code).toBe(0);
  }

  const gate = (await pr.hedge("gate")).output;
  expect(gate).toMatch(/prod-shape: gap from \w+, accepted by 🤖 decision/);
  expect(gate).toMatch(/panel gap from \w+, accepted by 🤖 decision/);
});

test("on ask, the agent cannot accept a panel gap", async () => {
  const pr = await checkout();
  supervise(pr);
  pr.pullRequestState({ body: graded("non-critical") });
  await pr.commit("feature.txt", "new\n");
  await pr.hedge("gap", "--kind", "panel", "--reason", "A docs-only lane");

  await expect(acceptAlone(pr, "panel", "A docs-only lane")).rejects.toThrow("a panel gap is the user's to accept");
});

test("on end, the gate tells the agent to decide an open judge gap alone", async () => {
  const pr = await checkout();
  decideAtEnd(pr);
  pr.pullRequestState({ body: graded("non-critical") });
  await pr.commit("feature.txt", "greet new members\n");
  await reviewHead(pr);
  await pr.hedge("require", "--none", "--reason", "Docs only");
  fakeModel(pr, "JUDGE", verdict({ owed: { verdict: "fail", reason: "feature.txt is code, not docs", citations: ["feature.txt"] } }));
  await pr.hedge("gap", "--kind", "judge", "--reason", "The judge reads feature.txt as code");

  const gate = await pr.hedge("gate");
  expect(gate.code).not.toBe(0);
  expect(gate.output).toContain("judge gap: not accepted: The judge reads feature.txt as code. Decide the gap yourself: run hedge decision record --mark 🤖 --class proof-gap --kind judge --pr example/product#42");
});

test("on end, the gate's first judge failure on a one-way door tells the agent to decide it alone", async () => {
  const pr = await checkout();
  decideAtEnd(pr);
  pr.pullRequestState({ body: oneWayDoor() });
  await pr.commit("feature.txt", "greet new members\n");
  await reviewHead(pr);
  await pr.hedge("require", "--none", "--reason", "Docs only");
  fakeModel(pr, "JUDGE", verdict({ owed: { verdict: "fail", reason: "feature.txt is code, not docs", citations: ["feature.txt"] } }));

  const gate = await pr.hedge("gate");
  expect(gate.output).toContain("judge gap: when the judge is wrong, record hedge proof gap --kind judge --reason <why> and decide it with hedge decision record --mark 🤖");
});

test("on ask, the gate's first judge failure on a one-way door tells the agent to ask the user", async () => {
  const pr = await checkout();
  supervise(pr);
  pr.pullRequestState({ body: oneWayDoor() });
  await pr.commit("feature.txt", "greet new members\n");
  await reviewHead(pr);
  await pr.hedge("require", "--none", "--reason", "Docs only");
  fakeModel(pr, "JUDGE", verdict({ owed: { verdict: "fail", reason: "feature.txt is code, not docs", citations: ["feature.txt"] } }));

  const gate = await pr.hedge("gate");
  expect(gate.output).toContain("judge gap: when the judge is wrong, record hedge proof gap --kind judge --reason <why> and ask the user: Hedge lets no agent decide it alone here, and hedge mode show names the hold");
  expect(gate.output).not.toContain("--mark 🤖");
});

test("on end, the agent still decides no design ask alone on a critical PR", async () => {
  const pr = await checkout();
  decideAtEnd(pr);
  pr.pullRequestState({ body: graded("critical", "medium") });
  await pr.commit("feature.txt", "new\n");

  await expect(pr.decide("record", "--mark", "🤖", "--class", "design", "--pr", "example/product#42", "--question", "Keep the greeting short?", "--answer", "Keep it short", "--rejected", "Make it long", "--reason", "Short reads better")).rejects.toThrow("example/product#42 is critical at HEAD: an agent decides only process there");
});

test("under the user's full grant, a critical design or scope ask records only with the council's answer, and never goes to the user", async () => {
  const pr = await checkout();
  grantedFull(pr);
  pr.pullRequestState({ body: graded("critical", "medium") });
  await pr.commit("feature.txt", "new\n");
  const design = ["record", "--mark", "🤖", "--class", "design", "--pr", "example/product#42", "--question", "Keep the greeting short?", "--answer", "Keep it short", "--rejected", "Make it long", "--reason", "Short reads better"];

  const alone = await pr.decide(...design).then(() => "", (error: Error) => error.message);
  expect(alone).toContain("example/product#42 is critical at HEAD, and under the user's full grant the council takes a critical design call, never the user. Ask the council skill \"Keep the greeting short?\"");
  expect(alone).toContain("run this command again with --council '<each round's scores and its answer>'");
  expect(alone).not.toContain("Ask the user");

  expect((await pr.decide(...design, "--council", "Round 1 scored 9, 9, 10: keep it short.")).code).toBe(0);
  expect((await pr.decide("list", "--class", "design")).output).toContain("Council: Round 1 scored 9, 9, 10: keep it short.");
  const scope = ["record", "--mark", "🤖", "--class", "scope", "--pr", "example/product#42", "--question", "Cut the farewell?", "--answer", "Cut it", "--rejected", "Keep it", "--reason", "Nobody reads it", "--council", "Round 1 scored 9, 10, 10: cut it."];
  expect((await pr.decide(...scope)).code).toBe(0);
  await expect(pr.decide("record", "--mark", "🤖", "--class", "status", "--pr", "example/product#42", "--question", "Post the status?", "--answer", "Post it", "--rejected", "Wait", "--reason", "It is done", "--council", "9, 9, 9: post it")).rejects.toThrow("--council does not count here: the council takes only a design or scope call on a critical PR, under the user's own full grant");

  pr.pullRequestState({ body: graded("non-critical") });
  await expect(pr.decide(...design, "--council", "Round 1 scored 9, 9, 10: keep it short.")).rejects.toThrow("--council does not count here: the council takes only a design or scope call on a critical PR");

  pr.pullRequestState({ body: "No callout." });
  const ungraded = await pr.decide(...design).then(() => "", (error: Error) => error.message);
  expect(ungraded).toContain("In mode full the user is not asked: grade it with merge-risk first, then run this command again");
  expect(ungraded).not.toContain("ask the user");
});

test("outside the user's full grant, a full default included, --council counts nothing, and a critical design ask still goes to the user", async () => {
  for (const setUp of [decideAtEnd, inFull]) {
    const pr = await checkout();
    setUp(pr);
    pr.pullRequestState({ body: graded("critical", "medium") });
    await pr.commit("feature.txt", "new\n");
    const design = ["record", "--mark", "🤖", "--class", "design", "--pr", "example/product#42", "--question", "Keep the greeting short?", "--answer", "Keep it short", "--rejected", "Make it long", "--reason", "Short reads better"];
    await expect(pr.decide(...design, "--council", "9, 9, 10: keep it short")).rejects.toThrow("--council does not count here: the council takes only a design or scope call on a critical PR, under the user's own full grant; a mode full that comes from a default counts not (hedge mode show)");
    await expect(pr.decide(...design)).rejects.toThrow("example/product#42 is critical at HEAD: an agent decides only process there (review and status asks, judge and post-deploy-watch gaps). Ask the user");
  }
});

test("in mode full, a gap whose ledger read fails after the check tells the agent to record it again, never to ask the user", async () => {
  const pr = await checkout();
  const hub = hubAt(pr);
  pr.env.HEDGE_SETTINGS = JSON.stringify({ ...JSON.parse(pr.env.HEDGE_SETTINGS!), "pull-requests.mode": "full" });
  pr.pullRequestState({ body: graded("non-critical") });
  await pr.commit("feature.txt", "new\n");
  const ssh = pr.hub.ssh!;
  let reads = 0;
  pr.hub.ssh = async (host, command, stdin) => {
    if (stdin === undefined && reads++ > 0) hub.state.hub = "down";
    return ssh(host, command, stdin);
  };

  const gap = (await pr.hedge("gap", "--kind", "prod-shape", "--reason", "No production read access")).output;
  expect(gap).toContain("Hedge cannot tell who decides the prod-shape gap of example/product#42 (ledger: the decision ledger could not be read; to clear it, run it again when the hub answers). In mode full the user is not asked: clear that, then run this command again.");
  expect(gap).not.toContain("Ask the user");
});

test("on end, a judge the arbiter stops tells the agent to decide the judge gap alone", async () => {
  const pr = await checkout();
  decideAtEnd(pr);
  pr.pullRequestState({ body: graded("non-critical") });
  await pr.commit("feature.txt", "greet new members\n");
  await reviewHead(pr);
  await pr.hedge("require", "--none", "--reason", "Docs only");
  fakeModel(pr, "JUDGE", verdict({ owed: { verdict: "fail", reason: "feature.txt is code, not docs", citations: ["feature.txt"] } }));
  pr.env.HEDGE_REVIEW_ARBITER = "cat >/dev/null; echo 'ESCALATE: The judge failed the owed kinds three times.'";
  for (const answer of ["First answer.", "Second answer.", "Third answer."]) {
    writeFileSync(join(pr.repository, "responses.md"), `${answer}\n`);
    await pr.hedge("respond", "--round", "1", "responses.md");
    await pr.hedge("gate").catch(() => undefined);
  }

  const gate = (await pr.hedge("gate")).output;
  expect(gate).toContain("judge: the arbiter stops the retries: The judge failed the owed kinds three times. First record hedge proof gap --kind judge --reason <why>, then do what it prints: decide the gap yourself with its hedge decision record --mark 🤖 command, or, on an ungraded PR or a gap the user keeps owed, ask the user its question");
  expect(gate).not.toContain("escalate to the user");
  expect(gate).not.toContain("or ask the user");
});

test("on end, the printed decision command quotes a gap reason so the shell passes it whole", async () => {
  const pr = await checkout();
  decideAtEnd(pr);
  pr.pullRequestState({ body: graded("non-critical") });
  await pr.commit("feature.txt", "new\n");
  const reason = "The \"staging\" account can't read `rows` in $HOME";

  const printed = (await pr.hedge("gap", "--kind", "prod-shape", "--reason", reason)).output;
  const args = /run hedge decision record (.*?) --reason '<your reason>'/.exec(printed)![1]!;
  const split = Bun.spawnSync(["bash", "-c", `printf '%s\\0' ${args}`]).stdout.toString().split("\0");
  expect(split[split.indexOf("--question") + 1]).toBe(`Accept the prod-shape gap? example/product#42: ${reason}`);
});

test("on end, a judge gap the user keeps owed goes back to the user, not to another agent acceptance", async () => {
  const pr = await checkout();
  decideAtEnd(pr);
  pr.pullRequestState({ body: graded("non-critical") });
  await pr.commit("feature.txt", "greet new members\n");
  await reviewHead(pr);
  await pr.hedge("require", "--none", "--reason", "Docs only");
  fakeModel(pr, "JUDGE", verdict({ owed: { verdict: "fail", reason: "feature.txt is code, not docs", citations: ["feature.txt"] } }));
  await pr.hedge("gap", "--kind", "judge", "--reason", "The judge reads feature.txt as code");
  pr.chooseGap("judge", "The judge reads feature.txt as code", "Keep the gap open");
  expect((await acceptGap(pr, "judge", "--keep-owed")).code).toBe(0);

  const gate = await pr.hedge("gate");
  expect(gate.output).toContain("The judge reads feature.txt as code. Ask the user with your question tool");
  expect(gate.output).not.toContain("Decide the gap yourself");
  const again = await pr.hedge("gap", "--kind", "judge", "--reason", "The judge reads feature.txt as code");
  expect(again.output).toContain("Ask the user with your question tool");
  expect(again.output).not.toContain("Decide the gap yourself");

  pr.clock.now = new Date("2026-10-25T12:30:00Z");
  pr.chooseGap("judge", "The judge reads feature.txt as code", "Accept the gap");
  expect((await acceptGap(pr, "judge")).code).toBe(0);
  expect((await pr.hedge("gap", "--kind", "judge", "--reason", "The judge reads feature.txt as code")).output).toContain("Decide the gap yourself");

  await pr.commit("feature.txt", "greet new members twice\n");
  pr.clock.now = new Date("2026-10-25T13:00:00Z");
  expect((await pr.hedge("gap", "--kind", "judge", "--reason", "The judge reads feature.txt as code")).output).toContain("Decide the gap yourself");
});

test("on end, the gap prompt follows the gate when the user accepts a gap and later keeps it owed", async () => {
  const pr = await checkout();
  decideAtEnd(pr);
  pr.pullRequestState({ body: graded("non-critical") });
  await pr.commit("feature.txt", "greet new members\n");
  await reviewHead(pr);
  await pr.hedge("require", "--kinds", "prod-shape");
  await pr.hedge("gap", "--kind", "prod-shape", "--reason", "No production read access");
  pr.chooseGap("prod-shape", "No production read access", "Accept the gap");
  expect((await acceptGap(pr, "prod-shape")).code).toBe(0);
  pr.clock.now = new Date("2026-10-25T12:30:00Z");
  pr.chooseGap("prod-shape", "No production read access", "Keep the gap open");
  expect((await acceptGap(pr, "prod-shape", "--keep-owed")).code).toBe(0);

  expect((await pr.hedge("gate")).output).toContain("accepted by 👤 decision");
  const again = await pr.hedge("gap", "--kind", "prod-shape", "--reason", "No production read access");
  expect(again.output).toContain("Decide the gap yourself");
});

test("on ask, a gap reads no merge-risk grade from GitHub", async () => {
  const pr = await checkout();
  supervise(pr);
  pr.pullRequestState({ body: graded("non-critical"), unreadable: "stalled" });
  await pr.commit("feature.txt", "new\n");

  expect((await pr.hedge("gap", "--kind", "prod-shape", "--reason", "No production read access")).output).toContain("Ask the user with your question tool");
  const calls = (() => { try { return pr.githubCalls(); } catch { return []; } })();
  expect(calls.filter((call) => call.includes("pulls/42"))).toEqual([]);
});
