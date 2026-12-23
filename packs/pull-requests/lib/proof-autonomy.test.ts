import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { gapCard, acceptGap, checkout, cleanFixtures, fakeModel, finishRound, graded, inMode, recordingModel, reviewHead, verdict, type Checkout } from "./proof-testing.ts";
import type { Mode } from "./mode.ts";

afterEach(cleanFixtures);

const decideAtEnd = (pr: Checkout) => inMode(pr, "auto");

const oneWayDoor = () => graded("critical", "medium").replace("**Rollback cost:** low ✅", "**Rollback cost:** high ⚠️\n- one-way door: the stored senders change shape");

for (const mode of ["auto", "full"] as const) test(`in mode ${mode}, the agent runs each read under the cap on its own, no model weighs it, and none past it`, async () => {
  const pr = await checkout();
  inMode(pr, mode);
  pr.pullRequestState({ body: graded("non-critical", "medium") });
  recordingModel(pr, "claude", "ESCALATE: Round 3 brings back the finding round 2 fixed.");
  let reviewed = await pr.commit("feature.txt", "new\n");
  await pr.hedge("review-start", "--scope", "full");
  await finishRound(pr, "1");
  for (const round of [2, 3]) {
    const head = await pr.commit("feature.txt", `fix ${round}\n`);
    expect((await pr.hedge("review-start", "--scope", "fixes", "--base", reviewed)).code).toBe(0);
    await finishRound(pr, String(round));
    reviewed = head;
  }
  await pr.commit("feature.txt", "fix 4\n");
  await expect(pr.hedge("review-start", "--scope", "fixes", "--base", reviewed)).rejects.toThrow(`The review budget of 3 reads at review level medium is spent. No agent read runs past the cap in mode ${mode} (hedge mode show).`);

  expect(existsSync(join(pr.home, "claude-calls"))).toBe(false);
  expect((await pr.decide("list", "--class", "review")).output).not.toContain("🤖 ");
  await pr.hedge("gate");
  expect((await pr.decide("report", "--pr", "example/product#42")).output).toContain("| example/product#42 | 3 rounds |");
});

test("hedge proof review and review-start refuse --council as an unknown option", async () => {
  const pr = await checkout();
  pr.pullRequestState({ body: graded("non-critical", "medium") });
  await pr.commit("feature.txt", "new\n");

  for (const command of ["review", "review-start"]) await expect(pr.hedge(command, "--scope", "full", "--council", "9, 9, 9: run it")).rejects.toThrow("Unknown option --council");
});

test("on end, a gap prints the agent's own decision, and the ledger takes it", async () => {
  const pr = await checkout();
  decideAtEnd(pr);
  pr.pullRequestState({ body: graded("non-critical") });
  await pr.commit("feature.txt", "new\n");

  const gap = await pr.hedge("gap", "--kind", "prod-shape", "--reason", "No production read access");
  expect(gap.output).toContain(`Decide the gap yourself: run hedge decision record --mark 🤖 --class proof-gap --kind prod-shape --pr example/product#42 --question '${gapCard(pr.home, "prod-shape")}' --answer 'Accept the gap' --rejected 'Keep the gap open' --reason '<your reason>'`);
  expect(gap.output).toContain("the user reads it in hedge decision report, under Decisions");
  expect(gap.output).not.toContain("Ask the user with your question tool");

  const recorded = await pr.decide("record", "--mark", "🤖", "--class", "proof-gap", "--kind", "prod-shape", "--pr", "example/product#42", "--question", gapCard(pr.home, "prod-shape"), "--answer", "Accept the gap", "--rejected", "Keep the gap open", "--reason", "The change reads no stored rows");
  expect(recorded.code).toBe(0);
  expect((await pr.decide("list", "--class", "proof-gap")).output).toContain(`🤖 **${gapCard(pr.home, "prod-shape")}** Accept the gap`);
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
  pr.decide("record", "--mark", "🤖", "--class", "proof-gap", "--kind", kind, "--pr", "example/product#42", "--question", gapCard(pr.home, kind, reason), "--answer", "Accept the gap", "--rejected", "Keep the gap open", "--reason", "The change reads no stored rows");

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

test("on ask, the agent accepts no gap alone, a panel gap included", async () => {
  const pr = await checkout();
  pr.pullRequestState({ body: graded("non-critical") });
  await pr.commit("feature.txt", "new\n");
  await pr.hedge("gap", "--kind", "panel", "--reason", "A docs-only lane");

  await expect(acceptAlone(pr, "panel", "A docs-only lane")).rejects.toThrow("the thread runs in mode supervised (hedge mode show), where an agent decides nothing alone");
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

test("on ask, the gate's first judge failure tells the agent to ask the user", async () => {
  const pr = await checkout();
  pr.pullRequestState({ body: oneWayDoor() });
  await pr.commit("feature.txt", "greet new members\n");
  await reviewHead(pr);
  await pr.hedge("require", "--none", "--reason", "Docs only");
  fakeModel(pr, "JUDGE", verdict({ owed: { verdict: "fail", reason: "feature.txt is code, not docs", citations: ["feature.txt"] } }));

  const gate = await pr.hedge("gate");
  expect(gate.output).toContain("judge gap: when the judge is wrong, record hedge proof gap --kind judge --reason <why> and ask the user; in mode supervised an agent decides nothing alone");
  expect(gate.output).not.toContain("--mark 🤖");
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
  expect(split[split.indexOf("--question") + 1]).toBe(gapCard(pr.home, "prod-shape", reason));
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
  expect((await pr.hedge("gap", "--kind", "judge", "--reason", "The judge reads feature.txt as code")).output).toContain("Ask the user with your question tool");

  await pr.commit("feature.txt", "greet new members twice\n");
  pr.clock.now = new Date("2026-10-25T13:00:00Z");
  expect((await pr.hedge("gap", "--kind", "judge", "--reason", "The judge reads feature.txt as code")).output).toContain("Ask the user with your question tool");
});

test("on end, the gap prompt follows the gate when the user accepts a gap and later keeps it owed, and a new record of the gap goes back to the user", async () => {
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
  expect(again.output).toContain(`Ask the user with your question tool. Question: "${gapCard(pr.home, "prod-shape")}"`);
  expect(again.output).not.toContain("Decide the gap yourself");
  expect((await pr.hedge("gate")).output).toContain("prod-shape: gap from");
  expect((await pr.hedge("gate")).output).not.toContain("accepted by 👤 decision");
});

test("a judge gap recorded again keeps the user's keep-owed at the gate, so an agent's acceptance of the new record does not pass it", async () => {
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

  pr.clock.now = new Date("2026-10-25T12:30:00Z");
  await pr.hedge("gap", "--kind", "judge", "--reason", "The judge reads feature.txt as code");
  await pr.decide("record", "--mark", "🤖", "--class", "proof-gap", "--kind", "judge", "--pr", "example/product#42", "--question", gapCard(pr.home, "judge", "The judge reads feature.txt as code"), "--answer", "Accept the gap", "--rejected", "Keep the gap open", "--reason", "Docs only").catch(() => undefined);
  const gate = await pr.hedge("gate");
  expect(gate.code).not.toBe(0);
  expect(gate.output).toContain("The judge reads feature.txt as code. Ask the user with your question tool");
});

test("on ask, a gap reads no merge-risk grade from GitHub", async () => {
  const pr = await checkout();
  pr.pullRequestState({ body: graded("non-critical"), unreadable: "stalled" });
  await pr.commit("feature.txt", "new\n");

  expect((await pr.hedge("gap", "--kind", "prod-shape", "--reason", "No production read access")).output).toContain("Ask the user with your question tool");
  const calls = (() => { try { return pr.githubCalls(); } catch { return []; } })();
  expect(calls.filter((call) => call.includes("pulls/42"))).toEqual([]);
});
