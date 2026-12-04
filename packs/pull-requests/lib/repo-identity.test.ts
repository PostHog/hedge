import { afterEach, expect, test } from "bun:test";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mergeGate } from "../../guards/hooks/merge-gate.ts";
import { ledgerPath, type LedgerEvent } from "./decision-ledger.ts";
import { checkout, cleanFixtures, graded, inMode, reviewHead, type Checkout } from "./proof-testing.ts";

afterEach(cleanFixtures);

const renamed = readFileSync(join(import.meta.dir, "../../guards/fixtures/renamed-repo.json"), "utf8");
const answer = (body: string, status = "200 OK") => `HTTP/2.0 ${status}\r\n\r\n${body}`;
const github = (pr: Checkout) => join(pr.home, "..", "github");

async function agentAcceptedProdShape(ref = "example/product#42") {
  const pr = await checkout();
  inMode(pr, "auto");
  pr.pullRequestState({ body: graded("non-critical") });
  await pr.commit("feature.txt", "greet new members\n");
  await reviewHead(pr);
  await pr.hedge("require", "--kinds", "prod-shape");
  await pr.hedge("gap", "--kind", "prod-shape", "--reason", "No production read access");
  await pr.decide("record", "--mark", "🤖", "--class", "proof-gap", "--kind", "prod-shape", "--pr", ref, "--question", `Accept the prod-shape gap? ${ref}: No production read access`, "--answer", "Accept the gap", "--rejected", "Keep the gap open", "--reason", "The change reads no stored rows");
  return pr;
}

const keptOwedAs = (pr: Checkout, ref: string) => {
  const kept: LedgerEvent = { type: "decide", decision: { id: "d-owed", at: "2026-10-25T08:00:00Z", class: "proof-gap", mark: "👤", question: `Accept the prod-shape gap? ${ref}`, answer: "Keep the gap open", scope: { prs: [ref], kinds: ["prod-shape"] }, effect: "keep-owed", where: { thread: "t", message: "m-owed", machine: "hub" } } };
  appendFileSync(ledgerPath(pr.home), `${JSON.stringify(kept)}\n`);
};

const repository = (pr: Checkout, name: string, body: string, status = "200 OK") => writeFileSync(join(github(pr), `repo-${name.replace("/", "_")}`), answer(body, status));
const renamedTo = (pr: Checkout) => { repository(pr, "example/product", renamed); repository(pr, "example/old-name", renamed); };

test("the gate keeps a proof owed that the person kept owed under another name of the repository, so the agent's acceptance lapses", async () => {
  const pr = await agentAcceptedProdShape();
  expect((await pr.hedge("gate")).output).toMatch(/prod-shape: gap from \w+, accepted by 🤖 decision/);
  keptOwedAs(pr, "example/old-name#42");
  renamedTo(pr);
  const gate = await pr.hedge("gate");
  expect(gate.code).not.toBe(0);
  expect(gate.output).toContain("the user keeps it owed, decision d-owed");
});

test("a keep-owed under the name of another repository leaves the agent's acceptance in place", async () => {
  const pr = await agentAcceptedProdShape();
  keptOwedAs(pr, "example/old-name#42");
  repository(pr, "example/product", renamed);
  repository(pr, "example/old-name", JSON.stringify({ ...JSON.parse(renamed), id: 102, full_name: "example/old-name" }));
  expect((await pr.hedge("gate")).output).toMatch(/prod-shape: gap from \w+, accepted by 🤖 decision/);
});

test("a keep-owed under a name GitHub cannot answer for counts no agent acceptance, and the gate names GitHub's answer", async () => {
  const pr = await agentAcceptedProdShape();
  keptOwedAs(pr, "example/old-name#42");
  repository(pr, "example/product", renamed);
  repository(pr, "example/old-name", "{}", "502 Bad Gateway");
  const gate = await pr.hedge("gate");
  expect(gate.code).not.toBe(0);
  expect(gate.output).not.toMatch(/accepted by 🤖 decision/);
  expect(gate.output).toContain("GitHub answered 502 for repos/example/old-name");
});

test("an agent's acceptance recorded under the old name accepts no gap of the new name", async () => {
  const pr = await agentAcceptedProdShape("example/old-name#42");
  renamedTo(pr);
  const gate = await pr.hedge("gate");
  expect(gate.code).not.toBe(0);
  expect(gate.output).not.toMatch(/accepted by 🤖 decision/);
});

async function gapUnderOldName() {
  const pr = await checkout();
  inMode(pr, "auto");
  const head = await pr.commit("feature.txt", "greet new members\n");
  await reviewHead(pr);
  await pr.hedge("require", "--none", "--reason", "docs only");
  pr.ci([{ name: "test", bucket: "pass" }]);
  await pr.decide("record", "--mark", "🤖", "--class", "proof-gap", "--kind", "prod-shape", "--pr", "example/old-name#42", "--question", "Accept the prod-shape gap? example/old-name#42: No production read access", "--answer", "Accept the gap", "--rejected", "Keep the gap open", "--reason", "The change reads no stored rows");
  const ids: Record<string, number> = { "example/product": 101, "example/old-name": 101 };
  const github = { pull: async () => ({ head, base: "main", defaultBranch: "main", open: true }), pullFor: async () => undefined, repoId: async (name: string) => ids[name] };
  const merge = async () => (await mergeGate({ tool_name: "Bash", tool_input: { command: "gh pr comment 42 --repo example/product --body '/trunk merge'" }, cwd: "/" }, { home: pr.home, env: { HEDGE_SETTINGS: undefined, T3CODE_THREAD_ID: pr.env.T3CODE_THREAD_ID ?? "thread-1" }, github }))?.hookSpecificOutput.permissionDecisionReason;
  return { pr, merge };
}

test("a clean gate under the new name sees an agent's gap recorded under the old name, so the merge hook stops holding it", async () => {
  const { pr, merge } = await gapUnderOldName();
  renamedTo(pr);
  expect((await pr.hedge("gate")).code).toBe(0);
  expect(await merge()).toBeUndefined();
});

test("a clean gate that GitHub cannot answer for the old name leaves the agent's gap holding the merge", async () => {
  const { pr, merge } = await gapUnderOldName();
  repository(pr, "example/product", renamed);
  repository(pr, "example/old-name", "{}", "502 Bad Gateway");
  expect((await pr.hedge("gate")).code).toBe(0);
  expect(await merge()).toContain("an agent accepted proof gaps of example/product#42");
});

test("a clean gate asks GitHub nothing for a voided agent decision under another name", async () => {
  const pr = await checkout();
  await pr.commit("feature.txt", "greet new members\n");
  await reviewHead(pr);
  await pr.hedge("require", "--none", "--reason", "docs only");
  pr.ci([{ name: "test", bucket: "pass" }]);
  const voided: LedgerEvent = { type: "decide", decision: { id: "d-gone", at: "2026-10-25T08:00:00Z", class: "proof-gap", mark: "🤖", question: "Accept the prod-shape gap? example/other#42", answer: "Accept the gap", scope: { prs: ["example/other#42"], kinds: ["prod-shape"] }, effect: "accept", where: { thread: "t", message: "m-gone", machine: "hub" } } };
  appendFileSync(ledgerPath(pr.home), `${JSON.stringify(voided)}\n${JSON.stringify({ type: "void", id: "d-gone", reason: "wrong PR", at: "2026-10-25T09:00:00Z" })}\n`);
  expect((await pr.hedge("gate")).code).toBe(0);
  expect(readFileSync(join(github(pr), "calls"), "utf8")).not.toContain("repos/example/other");
});

test("a clean gate marks a gap under a confirmed old name as seen while GitHub fails for another name", async () => {
  const { pr } = await gapUnderOldName();
  await pr.decide("record", "--mark", "🤖", "--class", "proof-gap", "--kind", "live-run", "--pr", "example/other#42", "--question", "Accept the live-run gap? example/other#42: No sandbox", "--answer", "Accept the gap", "--rejected", "Keep the gap open", "--reason", "Docs only");
  renamedTo(pr);
  repository(pr, "example/other", "{}", "502 Bad Gateway");
  expect((await pr.hedge("gate")).code).toBe(0);
  const events = readFileSync(ledgerPath(pr.home), "utf8").trim().split("\n").map((line) => JSON.parse(line) as LedgerEvent);
  const oldName = events.flatMap((event) => event.type === "decide" && event.decision.scope.prs.includes("example/old-name#42") ? [event.decision.id] : []);
  const seen = events.flatMap((event) => event.type === "gate" && event.passed ? event.seenGaps ?? [] : []);
  expect(oldName).toHaveLength(1);
  expect(seen).toContain(oldName[0]);
});

test("a clean gate asks GitHub for the PR's own repository once, however many other names and checks need it", async () => {
  const { pr } = await gapUnderOldName();
  keptOwedAs(pr, "example/old-name#42");
  await pr.decide("record", "--mark", "🤖", "--class", "proof-gap", "--kind", "live-run", "--pr", "example/other#42", "--question", "Accept the live-run gap? example/other#42: No sandbox", "--answer", "Accept the gap", "--rejected", "Keep the gap open", "--reason", "Docs only");
  renamedTo(pr);
  repository(pr, "example/other", JSON.stringify({ ...JSON.parse(renamed), id: 102, full_name: "example/other" }));
  expect((await pr.hedge("gate")).code).toBe(0);
  expect(readFileSync(join(github(pr), "calls"), "utf8").split("\n").filter((call) => call === "api -i repos/example/product")).toHaveLength(1);
});
