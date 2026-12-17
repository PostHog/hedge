import { afterEach, expect, test } from "bun:test";
import { appendFileSync, readFileSync } from "node:fs";
import { mergeCardGate, mergeGate } from "../../guards/hooks/merge-gate.ts";
import { ledgerPath, type LedgerEvent } from "./decision-ledger.ts";
import { askedLast, gapCardKinds, isRoundCardFor, mergeCardIn } from "./pr-card.ts";
import { answerFixed, checkout, cleanFixtures, fakeModel, graded, inMode, reviewHead, type Checkout } from "./proof-testing.ts";
import { levelCardChoice } from "./review-level.ts";

afterEach(cleanFixtures);

const ref = "example/product#42";
const link = "[example/product#42](https://github.com/example/product/pull/42)";

async function reviewed(kinds?: string) {
  const pr = await checkout();
  pr.pullRequestState({ body: graded("non-critical", "medium") });
  await pr.commit("feature.txt", "new\n");
  await reviewHead(pr);
  await pr.hedge("require", ...kinds ? ["--kinds", kinds] : ["--none", "--reason", "docs only"]);
  return { pr, head: await pr.git("rev-parse", "HEAD") };
}

async function gated() {
  const at = await reviewed();
  expect((await at.pr.hedge("gate")).code).toBe(0);
  return at;
}

function hooks(pr: Checkout, head: string) {
  const where = {
    home: pr.home, env: { HEDGE_SETTINGS: pr.env.HEDGE_SETTINGS!, T3CODE_THREAD_ID: "thread-1" }, threads: () => pr.t3.threads(),
    github: { pull: async () => ({ head, base: "main", defaultBranch: "main", open: true }), pullFor: async () => undefined },
    intent: { readText: () => undefined, checkoutRepo: () => "example/product", aliases: () => ({}) },
  };
  const asks = async (...questions: string[]) => (await mergeCardGate({ tool_name: "AskUserQuestion", tool_input: { questions: questions.map((question) => ({ question, header: "Merge", options: [{ label: "Merge" }, { label: "Keep it open" }], multiSelect: false })) } }, where))?.hookSpecificOutput.permissionDecisionReason;
  const refusal = async () => (await mergeGate({ tool_name: "Bash", tool_input: { command: `gh pr merge 42 --repo example/product --merge --match-head-commit ${head}` }, cwd: "/" }, where))?.hookSpecificOutput.permissionDecisionReason;
  return { asks, refusal, merges: async () => await refusal() === undefined };
}

const recordMerge = (pr: Checkout, ...extra: string[]) => pr.decide("record", "--mark", "👤", "--class", "merge", "--pr", ref, ...extra);

test("a merge card that names the PR as a bare owner/repo#n, answered Merge and recorded without --condition, lets the merge through (2026-12-17)", async () => {
  const { pr, head } = await gated();
  const { asks, refusal, merges } = hooks(pr, head);
  const bare = `Merge ${ref} at ${head}?`;
  expect(await asks(bare)).toBeUndefined();
  pr.choose("Merge", bare);
  expect(await refusal()).toContain(`already answered the merge card for ${ref} at ${head} in this thread, record that answer with`);
  const recorded = await recordMerge(pr);
  expect(recorded.output).toContain(`This is the user's merge word for ${ref} at ${head.slice(0, 12)}`);
  expect(await merges()).toBe(true);
});

test("a Merge an older engine recorded without the merge-card condition counts at its head, and only there", async () => {
  const { pr, head } = await gated();
  const legacy = (id: string, question: string, message: string): LedgerEvent => ({ type: "decide", decision: { id, at: "2026-10-25T12:00:00.000Z", class: "merge", mark: "👤", question, answer: `2026-10-25 "Merge"`, scope: { prs: [ref] }, where: { thread: "thread-1", message, machine: "box" } } });
  appendFileSync(ledgerPath(pr.home), `${JSON.stringify(legacy("d-37c68807", `Merge ${ref} at ${"c".repeat(40)}?`, "request-9:0"))}\n`);
  expect(await hooks(pr, head).merges()).toBe(false);
  appendFileSync(ledgerPath(pr.home), `${JSON.stringify(legacy("d-37c68808", `Merge ${ref} at ${head}?`, "request-10:0"))}\n`);
  expect(await hooks(pr, head).merges()).toBe(true);
});

test("the merge card counts with the PR as a Markdown link or its URL, and a card with more in its question is refused before the user sees it", async () => {
  const { pr, head } = await gated();
  const { asks, merges } = hooks(pr, head);
  const url = `Merge https://github.com/example/product/pull/42 at ${head}`;
  expect(await asks(`Merge ${link} at ${head}?`)).toBeUndefined();
  expect(await asks(url)).toBeUndefined();
  expect(await asks(`Merge ${link} at ${head}? CI is green and the review is done.`)).toContain(`its question is not the merge question for ${ref} at its head ${head}`);
  expect(await asks(`Merge ${ref} at ${head}? But only if CI stays green.`)).toContain("is not the merge question");
  expect(await asks(`Merge ${ref} at https://github.com/example/product/commit/${head}?`)).toContain("is not the merge question");
  expect(await asks(`Merge ${ref} at ${"c".repeat(40)}?`)).toContain("is not the merge question");
  expect(await asks(`Merge ${ref} and example/product#43 at ${head}?`)).toContain("names more than one PR");
  pr.choose("Merge (Recommended)", url);
  await recordMerge(pr, "--condition", `${head}: merge card`);
  expect(await merges()).toBe(true);
});

test("a typed Merge or yes counts only right after a message whose last line is the merge question", async () => {
  const { pr, head } = await gated();
  const words = (text: string) => ["--words", `2026-10-25 "${text}"`];
  pr.say("ok", `Both checks are green.\nMerge ${link} at ${head}?`);
  await expect(recordMerge(pr, ...words("ok"))).rejects.toThrow("The user chose \"ok\", not \"Merge\" or \"Keep it open\"");
  pr.say("yes", `Merge ${link} at ${head}? Both checks are green.`);
  await expect(recordMerge(pr, ...words("yes"))).rejects.toThrow("is a message the user typed");
  pr.say("yes", `Merge ${link}?`);
  await expect(recordMerge(pr, ...words("yes"))).rejects.toThrow("is a message the user typed");
  expect(await hooks(pr, head).merges()).toBe(false);
  pr.say("Merge", `Both checks are green.\n\nMerge ${link} at ${head}?`);
  await recordMerge(pr, ...words("Merge"));
  expect(await hooks(pr, head).merges()).toBe(true);
});

test("a typed run one more round counts only after the round question; a yes to another question is refused", async () => {
  const pr = await checkout();
  const reviewedAt = await pr.commit("feature.txt", "greet\n");
  await pr.hedge("require", "--none", "--reason", "docs only");
  const reviewer = fakeModel(pr, "REVIEWER", "FINDINGS:\n- feature.txt:1 | major | Correctness | the greeting names no member | name the member | anchor: greet\nCOVERED: feature.txt\n");
  await pr.hedge("review", "--lens", "correctness");
  expect((await pr.hedge("review", "--wait")).code).toBe(0);
  await answerFixed(pr, "1", 3);
  reviewer.answer("FINDINGS:\n(none)\nCOVERED: feature.txt\n");
  await pr.commit("feature.txt", "greet the member\n");
  const fixes = ["review", "--lens", "correctness", "--scope", "fixes", "--base", reviewedAt];
  pr.say("run one more round");
  await expect(pr.hedge(...fixes, "--override", `2026-10-25 "run one more round"`)).rejects.toThrow("answers another question");
  pr.say("yes", `Should we stop the review round on ${ref}?`);
  await expect(pr.hedge(...fixes, "--override", `2026-10-25 "yes"`)).rejects.toThrow("answers another question");
  pr.say("yes", `Run one more review round? ${link}: review example/product#43 instead.`);
  await expect(pr.hedge(...fixes, "--override", `2026-10-25 "yes"`)).rejects.toThrow("answers another question");
  pr.say("yes", `Run one more review round? ${link}: only if CI passes first.`);
  await expect(pr.hedge(...fixes, "--override", `2026-10-25 "yes"`)).rejects.toThrow("a typed reply counts only when the last line of your message is");
  pr.say("don't run one more round", `The budget is spent.\nRun one more review round? ${link}`);
  await expect(pr.hedge(...fixes, "--override", `2026-10-25 "don't run one more round"`)).rejects.toThrow("not \"Run one more round\"");
  pr.say("Run one more round.", `The budget is spent and the fixes need a read.\nRun one more review round? ${link}`);
  await pr.hedge(...fixes, "--override", `2026-10-25 "Run one more round."`);
  expect((await pr.hedge("review", "--wait")).code).toBe(0);
});

test("the level card counts with a Markdown link, not with context in its question, and a typed level counts after the level question", async () => {
  const pr = await checkout();
  inMode(pr, "supervised");
  pr.pullRequestState({ body: graded("non-critical", "low") });
  await pr.commit("feature.ts", "greet\n");
  await pr.hedge("require", "--none", "--reason", "fixture");
  pr.choose("medium", `What review level should ${link} get? It touches the merge gate.`);
  await expect(pr.hedge("level", "set", "medium", "--message", "request-1:0")).rejects.toThrow("not the level card");
  pr.choose("medium", `What review level should ${link} get?`);
  expect((await pr.hedge("level", "set", "medium", "--message", "request-2:0")).output).toContain("Review level: medium (set by 👤");
  pr.say("high", `It touches the merge gate.\nWhich review level does ${link} get?`, "message-2");
  expect((await pr.hedge("level", "set", "high", "--message", "message-2")).output).toContain("Review level: high (set by 👤");
});

test("a typed yes right after the gap question accepts the gap; a typed refusal leaves it open", async () => {
  const { pr } = await reviewed("prod-shape");
  await pr.hedge("gap", "--kind", "prod-shape", "--reason", "No production read access");
  const gap = (words: string) => pr.decide("record", "--mark", "👤", "--class", "proof-gap", "--kind", "prod-shape", "--pr", ref, "--words", `2026-10-25 "${words}"`);
  pr.say("yes", `Accept the prod-shape gap? ${link}: only once CI passes`);
  await expect(gap("yes")).rejects.toThrow("with the reason on a line above it");
  pr.say("no, keep the gap open", `No production read access.\nAccept the prod-shape gap? ${link}`);
  await expect(gap("no, keep the gap open")).rejects.toThrow("does not accept the gap");
  pr.say("yes", `No production read access.\nAccept the prod-shape gap? ${link}`);
  await gap("yes");
  expect((await pr.hedge("gate")).code).toBe(0);
});

test("when the user's gaps are all that hold the gate, it prints one card whose Merge accepts the gaps at that head and gives the merge word", async () => {
  const { pr, head } = await reviewed("prod-shape");
  await pr.hedge("gap", "--kind", "prod-shape", "--reason", "No production read access");
  const held = await pr.hedge("gate").catch((error: Error) => ({ code: 1, output: error.message }));
  const card = `Merge ${link} at ${head}? It accepts the prod-shape gap.`;
  expect(held.output).toContain("gaps the card accepts: prod-shape: No production read access");
  expect(held.output).toContain(`merge question with the gaps (thread thread-1): ${card}`);
  pr.clock.now = new Date("2026-10-25T12:05:00Z");
  const { asks, merges, refusal } = hooks(pr, head);
  expect(await asks(card)).toBeUndefined();
  pr.choose("Merge", card);
  const recorded = await recordMerge(pr);
  expect(recorded.output).toContain("also accepts the prod-shape gap");
  expect((await pr.hedge("gate")).code).toBe(0);
  expect(await refusal()).toBeUndefined();
  expect(await merges()).toBe(true);
});

test("the card with the gaps accepts no gap on Keep it open, none recorded after the answer, and none at another head", async () => {
  const { pr, head } = await reviewed("prod-shape");
  const gate = async () => (await pr.hedge("gate").catch((error: Error) => ({ code: 1, output: error.message }))).code;
  const card = `Merge ${link} at ${head}? It accepts the prod-shape gap.`;
  pr.choose("Merge", card);
  await recordMerge(pr);
  pr.clock.now = new Date("2026-10-25T12:05:00Z");
  await pr.hedge("gap", "--kind", "prod-shape", "--reason", "No production read access");
  expect(await gate()).not.toBe(0);
  const other = "c".repeat(40);
  pr.choose("Merge", `Merge ${link} at ${other}? It accepts the prod-shape gap.`);
  await recordMerge(pr, "--condition", `${other}: merge card`).catch(() => undefined);
  expect(await gate()).not.toBe(0);
  pr.choose("Keep it open", card);
  await recordMerge(pr);
  expect(await gate()).not.toBe(0);
  pr.choose("Merge", card);
  await recordMerge(pr);
  expect(await gate()).toBe(0);
});

test("two combined cards at one head each keep the gaps they accepted", async () => {
  const { pr, head } = await reviewed("live-run,prod-shape");
  const gate = async () => (await pr.hedge("gate").catch((error: Error) => ({ code: 1, output: error.message }))).code;
  await pr.hedge("gap", "--kind", "live-run", "--reason", "No sandbox");
  pr.choose("Merge", `Merge ${link} at ${head}? It accepts the live-run gap.`);
  await recordMerge(pr);
  await pr.hedge("gap", "--kind", "prod-shape", "--reason", "No production read access");
  pr.choose("Merge", `Merge ${link} at ${head}? It accepts the prod-shape gap.`);
  await recordMerge(pr);
  expect(await gate()).toBe(0);
});

test("a typed Merge counts when the agent's gap the PR once had no longer holds it at the gated head", async () => {
  const { pr, head } = await gated();
  const gap: LedgerEvent = { type: "decide", decision: { id: "d-0a1b2c3d", at: "2026-10-25T11:00:00.000Z", class: "proof-gap", mark: "🤖", question: "Accept the live-run gap?", answer: "no sandbox", effect: "accept", scope: { prs: [ref], kinds: ["live-run"] }, where: { thread: "thread-1", message: "m-gap", machine: "box" } } };
  appendFileSync(ledgerPath(pr.home), `${JSON.stringify(gap)}\n`);
  expect((await pr.hedge("gate")).code).toBe(0);
  pr.say("Merge", `Merge ${link} at ${head}?`);
  await recordMerge(pr, "--words", `2026-10-25 "Merge"`);
});

const gateOutput = async (pr: Checkout) => (await pr.hedge("gate").catch((error: Error) => ({ code: 1, output: error.message }))).output;

test("the help of hedge decision, review and gate says a typed reply right after Hedge's question counts, and names the card with the gaps", async () => {
  const pr = await checkout();
  const help = async (run: Promise<{ output: string }>) => (await run).output.replace(/\s+/g, " ");
  const decision = await help(pr.decide("--help"));
  expect(decision).toContain("A message the user typed counts for a merge card, a proof gap, a review round and a review level only when it comes right after your message");
  expect(decision).toContain("(#n, repo#n, owner/repo#n, a Markdown link or its URL)");
  expect(decision).toContain("records --condition '<full head sha>: merge card' itself when you leave it out");
  expect(decision).toContain(`When hedge proof gate prints "merge question with the gaps", its card ends with "It accepts the <kind> gap."`);
  expect(await help(pr.hedge("review", "--help"))).toContain(`Their choice of "Run one more round" counts, and so does "run one more round" or "yes" typed right after your message whose last line is that question`);
  const gate = await help(pr.hedge("gate", "--help"));
  expect(gate).toContain(`"merge question with the gaps (thread <id>): Merge <PR> at <head>? It accepts the <kind> gap."`);
  expect(gate).toContain(`"merge question (thread <id>): ...", is a question the merge-card hook takes for its card`);
  expect(gate).toContain("or your own 🤖 decision in mode auto or full. A refusal never accepts it.");
});

test("a typed Keep it open right after the merge question holds the merge, and a later typed yes there is the merge word", async () => {
  const { pr, head } = await gated();
  const { merges, refusal } = hooks(pr, head);
  expect(await refusal()).toContain(`\`hedge decision record --mark 👤 --class merge --pr ${ref} --condition '${head}: merge card'\``);
  const question = `Both checks are green.\nMerge ${link} at ${head}?`;
  pr.say("Keep it open", question);
  await recordMerge(pr, "--words", `2026-10-25 "Keep it open"`);
  expect(await merges()).toBe(false);
  pr.clock.now = new Date("2026-10-25T12:05:00Z");
  pr.say("yes", question);
  await recordMerge(pr, "--words", `2026-10-25 "yes"`);
  expect(await merges()).toBe(true);
});

test("the recorder refuses a card with the gaps that names a kind twice or a kind Hedge does not know", async () => {
  const { pr, head } = await gated();
  pr.choose("Merge", `Merge ${link} at ${head}? It accepts the prod-shape and prod-shape gaps.`);
  await expect(recordMerge(pr)).rejects.toThrow("is not the merge card");
  pr.choose("Merge", `Merge ${link} at ${head}? It accepts the shape gap.`);
  await expect(recordMerge(pr)).rejects.toThrow("Unknown gap kind shape");
});

test("with two open gaps the card names both and leaves out a gap the user accepted; Keep it open accepts none; only mode supervised prints it", async () => {
  const { pr, head } = await reviewed("live-run,prod-shape,ui-walk");
  for (const [kind, why] of [["live-run", "No sandbox"], ["prod-shape", "No production read access"], ["ui-walk", "No browser"]] as const) await pr.hedge("gap", "--kind", kind, "--reason", why);
  pr.chooseGap("ui-walk", "No browser");
  await pr.decide("record", "--mark", "👤", "--class", "proof-gap", "--kind", "ui-walk", "--pr", ref);
  const card = `Merge ${link} at ${head}? It accepts the live-run and prod-shape gaps.`;
  const held = await gateOutput(pr);
  expect(held).toContain(`merge question with the gaps (thread thread-1): ${card}`);
  expect(held).toContain(`with the options "Merge" and "Keep it open", and record the answer`);
  expect(held).toContain(`"Merge" accepts the gaps at ${head.slice(0, 12)} and is the merge word for it`);
  pr.clock.now = new Date("2026-10-25T12:05:00Z");
  pr.choose("Keep it open", card);
  expect((await recordMerge(pr)).output).not.toContain("also accepts");
  inMode(pr, "auto");
  expect(await gateOutput(pr)).not.toContain("merge question with the gaps");
});

test("a gate that waits on more than the user's gaps prints no card with the gaps", async () => {
  const { pr } = await reviewed("prod-shape");
  await pr.commit("feature.txt", "newer\n");
  await pr.hedge("gap", "--kind", "prod-shape", "--reason", "No production read access");
  const held = await gateOutput(pr);
  expect(held).toContain("prod-shape");
  expect(held).not.toContain("merge question with the gaps");
});

test("a voided Merge on the card with the gaps, or an agent's Merge on it, accepts no gap", async () => {
  const { pr, head } = await reviewed("prod-shape");
  await pr.hedge("gap", "--kind", "prod-shape", "--reason", "No production read access");
  const card = `Merge ${link} at ${head}? It accepts the prod-shape gap.`;
  pr.clock.now = new Date("2026-10-25T12:05:00Z");
  const agents: LedgerEvent = { type: "decide", decision: { id: "d-4e5f6a7b", at: "2026-10-25T12:05:00.000Z", class: "merge", mark: "🤖", question: card, answer: "Merge", rejected: "Keep it open", reason: "the gaps are small", scope: { prs: [ref], condition: `${head}: merge card` }, where: { thread: "thread-1", machine: "box" } } };
  appendFileSync(ledgerPath(pr.home), `${JSON.stringify(agents)}\n`);
  expect((await pr.hedge("gate").catch((error: Error) => ({ code: 1, output: error.message }))).code).not.toBe(0);
  pr.choose("Merge", card);
  const id = /\[(d-[0-9a-f]+)\]/.exec((await recordMerge(pr)).output)?.[1];
  expect((await pr.hedge("gate")).code).toBe(0);
  await pr.decide("void", id!, "--reason", "asked before the last push");
  expect((await pr.hedge("gate").catch((error: Error) => ({ code: 1, output: error.message }))).code).not.toBe(0);
});

test("a typed yes right after the round question, recorded as a decision, names the --override command", async () => {
  const pr = await checkout();
  await pr.commit("feature.txt", "new\n");
  pr.say("yes", `Run one more review round? ${ref}: the review budget is spent.`);
  await expect(pr.decide("record", "--mark", "👤", "--class", "review", "--pr", ref, "--words", `2026-10-25 "yes"`)).rejects.toThrow(`Pass it to the read instead: hedge proof review --repo example/product --pr 42 --override '2026-10-25 "yes"'`);
});

test("Hedge's question is the last line of the message, after list marks and bold, and only when no earlier line asks", () => {
  expect(askedLast("CI is green.\n\n- **Merge example/product#42 at its head?**")).toBe("Merge example/product#42 at its head?");
  expect(askedLast("CI is green.\n1. Merge example/product#42?")).toBe("Merge example/product#42?");
  expect(askedLast("Shall I also deploy it?\nMerge example/product#42?")).toBe("");
});

test("a card for a PR number below 1, a repository path that climbs, or with a character outside printable ASCII is no card", () => {
  const head = "a".repeat(40);
  const product = { repository: "example/product", pr: 42 };
  expect(mergeCardIn(`Merge example/product#42 at ${head}?`, product)?.head).toBe(head);
  expect(mergeCardIn(`Merge example/product#0 at ${head}?`, { ...product, pr: 0 })).toBeUndefined();
  expect(mergeCardIn(`Merge ../product#42 at ${head}?`, { ...product, repository: "../product" })).toBeUndefined();
  expect(mergeCardIn(`Merge\u00a0example/product#42 at ${head}?`, product)).toBeUndefined();
});

test("a round or gap card whose reason names another PR, even one whose name ends like this one, is no card for this PR, and the level refusal names the forms a PR may take", () => {
  const product = { repository: "example/product", pr: 42 };
  expect(isRoundCardFor("Run one more review round? example/product#42: the fixes need a read.", product)).toBe(true);
  expect(isRoundCardFor("Run one more review round? example/product#42: see my-example/product#42 too.", product)).toBe(false);
  expect(gapCardKinds("Accept the prod-shape gap? example/product#42: No production read access", product)).toEqual(["prod-shape"]);
  expect(gapCardKinds("Accept the prod-shape gap? example/product#42: as on example/product#43", product)).toBeUndefined();
  expect(() => levelCardChoice("Which color?", "medium", product)).toThrow("with the PR as owner/repo#n, a Markdown link or its URL");
});

test("a typed yes accepts only the gaps its question asks to accept", async () => {
  const { pr } = await reviewed("live-run,prod-shape");
  await pr.hedge("gap", "--kind", "live-run", "--reason", "No sandbox");
  await pr.hedge("gap", "--kind", "prod-shape", "--reason", "No production read access");
  pr.say("yes", `The live-run gap has no sandbox either.\nAccept the prod-shape gap? ${link}`);
  await expect(pr.decide("record", "--mark", "👤", "--class", "proof-gap", "--kind", "prod-shape", "--kind", "live-run", "--pr", ref, "--words", `2026-10-25 "yes"`)).rejects.toThrow("does not name the live-run gap");
});

test("a typed Merge reads the agent's gaps from the gate at the merge question's head, not a later gate at another head", async () => {
  const { pr, head } = await gated();
  const gap: LedgerEvent = { type: "decide", decision: { id: "d-0a1b2c3d", at: "2026-10-25T11:00:00.000Z", class: "proof-gap", mark: "🤖", question: "Accept the live-run gap?", answer: "no sandbox", effect: "accept", scope: { prs: [ref], kinds: ["live-run"] }, where: { thread: "thread-1", message: "m-gap", machine: "box" } } };
  appendFileSync(ledgerPath(pr.home), `${JSON.stringify(gap)}\n`);
  expect((await pr.hedge("gate")).code).toBe(0);
  const passed = readFileSync(ledgerPath(pr.home), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as LedgerEvent).findLast((event) => event.type === "gate");
  appendFileSync(ledgerPath(pr.home), `${JSON.stringify({ ...passed, commit: "c".repeat(40), base: "other" })}\n`);
  pr.say("Merge", `Merge ${link} at ${head}?`);
  await recordMerge(pr, "--words", `2026-10-25 "Merge"`);
});

test("a typed Merge counts when an earlier Merge card in the thread already lifted the agent's gap", async () => {
  const { pr, head } = await gated();
  const gapId = "d-0a1b2c3d";
  const gap: LedgerEvent = { type: "decide", decision: { id: gapId, at: "2026-10-25T11:00:00.000Z", class: "proof-gap", mark: "🤖", question: "Accept the live-run gap?", answer: "no sandbox", effect: "accept", scope: { prs: [ref], kinds: ["live-run"] }, where: { thread: "thread-1", message: "m-gap", machine: "box" } } };
  const passed = readFileSync(ledgerPath(pr.home), "utf8").trim().split("\n").map((line) => JSON.parse(line) as LedgerEvent).findLast((event) => event.type === "gate");
  appendFileSync(ledgerPath(pr.home), `${JSON.stringify(gap)}\n${JSON.stringify({ ...passed, at: "2026-10-25T11:30:00.000Z", agentGaps: [gapId], seenGaps: [gapId] })}\n`);
  const lifting = `Merge ${link} at ${head}? An agent accepted ${gapId} for live-run.`;
  pr.choose("Merge", lifting);
  await recordMerge(pr, "--condition", `${head}: merge card`);
  pr.say("Merge", `Merge ${link} at ${head}?`);
  await recordMerge(pr, "--words", `2026-10-25 "Merge"`);
});

test("the card with the gaps names the agent's gaps the merge hook still holds, so the hook takes it and its Merge lifts them", async () => {
  const { pr, head } = await reviewed("live-run,prod-shape");
  await pr.hedge("gap", "--kind", "live-run", "--reason", "No sandbox");
  const gapId = "d-0a1b2c3d";
  const gap: LedgerEvent = { type: "decide", decision: { id: gapId, at: "2026-10-25T11:00:00.000Z", class: "proof-gap", mark: "🤖", question: "Accept the live-run gap?", answer: "no sandbox", effect: "accept", scope: { prs: [ref], kinds: ["live-run"] }, where: { thread: "thread-1", message: "m-gap", machine: "box" } } };
  appendFileSync(ledgerPath(pr.home), `${JSON.stringify(gap)}\n`);
  await pr.hedge("gap", "--kind", "prod-shape", "--reason", "No production read access");
  const card = `Merge ${link} at ${head}? An agent accepted ${gapId} for live-run. It accepts the prod-shape gap.`;
  expect(await gateOutput(pr)).toContain(`merge question with the gaps (thread thread-1): ${card}`);
  pr.clock.now = new Date("2026-10-25T12:05:00Z");
  const { asks, merges } = hooks(pr, head);
  expect(await asks(card)).toBeUndefined();
  pr.choose("Merge", card);
  await recordMerge(pr);
  expect((await pr.hedge("gate")).code).toBe(0);
  expect(await merges()).toBe(true);
});

test("after the agent's gap that a pass counted is voided, the card with the gaps names it no more, as the merge hook reads the ledger", async () => {
  const { pr, head } = await reviewed("live-run");
  await pr.hedge("gap", "--kind", "live-run", "--reason", "No sandbox");
  const gapId = "d-0a1b2c3d";
  const gap: LedgerEvent = { type: "decide", decision: { id: gapId, at: "2026-10-25T11:00:00.000Z", class: "proof-gap", mark: "🤖", question: "Accept the live-run gap?", answer: "no sandbox", effect: "accept", scope: { prs: [ref], kinds: ["live-run"] }, where: { thread: "thread-1", message: "m-gap", machine: "box" } } };
  appendFileSync(ledgerPath(pr.home), `${JSON.stringify(gap)}\n`);
  expect((await pr.hedge("gate")).code).toBe(0);
  await pr.decide("void", gapId, "--reason", "the agent had no grant");
  const card = `Merge ${link} at ${head}? It accepts the live-run gap.`;
  expect(await gateOutput(pr)).toContain(`merge question with the gaps (thread thread-1): ${card}`);
  expect(await hooks(pr, head).asks(card)).toBeUndefined();
});

test("the merge hook refuses a card with the gaps when more than those gaps holds the gate, and takes it once only they do", async () => {
  const { pr, head } = await reviewed("live-run,prod-shape");
  await pr.hedge("gap", "--kind", "prod-shape", "--reason", "No production read access");
  const card = `Merge ${link} at ${head}? It accepts the prod-shape gap.`;
  expect(await gateOutput(pr)).not.toContain("merge question with the gaps");
  expect(await hooks(pr, head).asks(card)).toContain("has not passed at the head of example/product#42");
  await pr.hedge("save", "--kind", "live-run", "feature.txt");
  expect(await gateOutput(pr)).toContain(`merge question with the gaps (thread thread-1): ${card}`);
  expect(await hooks(pr, head).asks(card)).toBeUndefined();
  expect(await hooks(pr, head).asks(`Merge ${link} at ${head}? It accepts the live-run and prod-shape gaps.`)).toContain("has not passed at the head of example/product#42");
});

test("an earlier question with text after its question mark, such as Hedge's own gap or round question, makes the last line no lone question", () => {
  const merge = "Merge example/product#42 at its head?";
  expect(askedLast(`Accept the prod-shape gap? example/product#42\n${merge}`)).toBe("");
  expect(askedLast(`Run one more review round? example/product#42\n${merge}`)).toBe("");
  expect(askedLast(`Shall I? I can.\n${merge}`)).toBe("");
  expect(askedLast(`The log is at https://example.com/run?id=7.\n${merge}`)).toBe(merge);
});

test("the record command without --words takes the latest typed reply right after the merge question, a refusal too, over an older card answer", async () => {
  const { pr, head } = await gated();
  const question = `Merge ${link} at ${head}?`;
  pr.say("Merge", question);
  expect((await recordMerge(pr)).output).toContain(`This is the user's merge word for ${ref} at ${head.slice(0, 12)}`);
  expect(await hooks(pr, head).merges()).toBe(true);
  const later = await gated();
  const laterQuestion = `Merge ${link} at ${later.head}?`;
  later.pr.choose("Merge", laterQuestion);
  later.pr.say("Keep it open", laterQuestion);
  await recordMerge(later.pr);
  expect(await hooks(later.pr, later.head).merges()).toBe(false);
});

test("after a gate pass the merge hook refuses a card that accepts any gap, a gap Hedge does not know too", async () => {
  const { pr, head } = await gated();
  const { asks } = hooks(pr, head);
  expect(await asks(`Merge ${link} at ${head}? It accepts the shape gap.`)).toContain("accepts gaps");
  expect(await asks(`Merge ${link} at ${head}? It accepts the live-run gap.`)).toContain("accepts gaps");
  expect(await asks(`Merge ${link} at ${head}?`)).toBeUndefined();
});

test("a landed gate prints no card with the gaps for a merged PR whose post-deploy-watch gap is open", async () => {
  const pr = await checkout();
  await pr.commit("feature.txt", "greet new members\n");
  pr.pullRequestState({ body: graded("non-critical", "medium"), merged: true });
  await reviewHead(pr);
  await pr.hedge("require", "--kinds", "post-deploy-watch");
  await pr.hedge("gap", "--kind", "post-deploy-watch", "--reason", "No production read access");
  const landed = (await pr.hedge("gate", "--landed").catch((error: Error) => ({ code: 1, output: error.message }))).output;
  expect(landed).toContain("post-deploy-watch");
  expect(landed).not.toContain("merge question with the gaps");
});

test("a typed Merge reads the agent's gaps from the newest gate at the head, even when an older failed row arrives after it", async () => {
  const { pr, head } = await gated();
  const gapId = "d-0a1b2c3d";
  const gap: LedgerEvent = { type: "decide", decision: { id: gapId, at: "2026-10-25T11:00:00.000Z", class: "proof-gap", mark: "🤖", question: "Accept the live-run gap?", answer: "no sandbox", effect: "accept", scope: { prs: [ref], kinds: ["live-run"] }, where: { thread: "thread-1", message: "m-gap", machine: "box" } } };
  const passed = readFileSync(ledgerPath(pr.home), "utf8").trim().split("\n").map((line) => JSON.parse(line) as LedgerEvent).findLast((event) => event.type === "gate")!;
  const newer = { ...passed, at: "2026-10-25T12:01:00.000Z", agentGaps: [], seenGaps: [gapId] };
  const { base: _base, agentGaps: _agentGaps, seenGaps: _seenGaps, ...older } = { ...passed, at: "2026-10-25T11:10:00.000Z", passed: false } as Record<string, unknown>;
  appendFileSync(ledgerPath(pr.home), `${JSON.stringify(gap)}\n${JSON.stringify(newer)}\n${JSON.stringify(older)}\n`);
  pr.say("Merge", `Merge ${link} at ${head}?`);
  await recordMerge(pr, "--words", `2026-10-25 "Merge"`);
});

test("in mode full a typed yes after an earlier Keep it open is the merge word, though an agent accepted a gap", async () => {
  const { pr, head } = await gated();
  inMode(pr, "full");
  const gap: LedgerEvent = { type: "decide", decision: { id: "d-0a1b2c3d", at: "2026-10-25T11:00:00.000Z", class: "proof-gap", mark: "🤖", question: "Accept the live-run gap?", answer: "no sandbox", effect: "accept", scope: { prs: [ref], kinds: ["live-run"] }, where: { thread: "thread-1", message: "m-gap", machine: "box" } } };
  appendFileSync(ledgerPath(pr.home), `${JSON.stringify(gap)}\n`);
  const question = `Merge ${link} at ${head}?`;
  pr.choose("Keep it open", question);
  await recordMerge(pr);
  pr.clock.now = new Date("2026-10-25T12:05:00Z");
  pr.say("yes", question);
  await recordMerge(pr, "--words", `2026-10-25 "yes"`);
  expect(await hooks(pr, head).merges()).toBe(true);
});
