import { afterEach, expect, test } from "bun:test";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ledgerPath, type LedgerEvent } from "./decision-ledger.ts";
import { checkout, cleanFixtures, graded, inMode, reviewHead, type Checkout } from "./proof-testing.ts";

afterEach(cleanFixtures);

const renamed = readFileSync(join(import.meta.dir, "../../guards/fixtures/renamed-repo.json"), "utf8");
const answer = (body: string, status = "200 OK") => `HTTP/2.0 ${status}\r\n\r\n${body}`;
const github = (pr: Checkout) => join(pr.home, "..", "github");

async function agentAcceptedProdShape() {
  const pr = await checkout();
  inMode(pr, "auto");
  pr.pullRequestState({ body: graded("non-critical") });
  await pr.commit("feature.txt", "greet new members\n");
  await reviewHead(pr);
  await pr.hedge("require", "--kinds", "prod-shape");
  await pr.hedge("gap", "--kind", "prod-shape", "--reason", "No production read access");
  await pr.decide("record", "--mark", "🤖", "--class", "proof-gap", "--kind", "prod-shape", "--pr", "example/product#42", "--question", "Accept the prod-shape gap? example/product#42: No production read access", "--answer", "Accept the gap", "--rejected", "Keep the gap open", "--reason", "The change reads no stored rows");
  return pr;
}

const keptOwedAs = (pr: Checkout, ref: string) => {
  const kept: LedgerEvent = { type: "decide", decision: { id: "d-owed", at: "2026-10-25T08:00:00Z", class: "proof-gap", mark: "👤", question: `Accept the prod-shape gap? ${ref}`, answer: "Keep the gap open", scope: { prs: [ref], kinds: ["prod-shape"] }, effect: "keep-owed", where: { thread: "t", message: "m-owed", machine: "hub" } } };
  appendFileSync(ledgerPath(pr.home), `${JSON.stringify(kept)}\n`);
};

test("the gate keeps a proof owed that the person kept owed under another name of the repository, so the agent's acceptance lapses", async () => {
  const pr = await agentAcceptedProdShape();
  expect((await pr.hedge("gate")).output).toMatch(/prod-shape: gap from \w+, accepted by 🤖 decision/);
  keptOwedAs(pr, "example/old-name#42");
  writeFileSync(join(github(pr), "repo-example_product"), answer(renamed));
  writeFileSync(join(github(pr), "repo-example_old-name"), answer(renamed));
  expect((await pr.hedge("gate")).output).toContain("the user keeps it owed, decision d-owed");
});

test("a keep-owed under the name of another repository leaves the agent's acceptance in place, and a name GitHub cannot answer for fails the gate", async () => {
  const pr = await agentAcceptedProdShape();
  keptOwedAs(pr, "example/old-name#42");
  writeFileSync(join(github(pr), "repo-example_product"), answer(renamed));
  writeFileSync(join(github(pr), "repo-example_old-name"), answer(JSON.stringify({ ...JSON.parse(renamed), id: 102, full_name: "example/old-name" })));
  expect((await pr.hedge("gate")).output).toMatch(/prod-shape: gap from \w+, accepted by 🤖 decision/);
  writeFileSync(join(github(pr), "repo-example_old-name"), answer("{}", "502 Bad Gateway"));
  const gate = await pr.hedge("gate");
  expect(gate.code).not.toBe(0);
  expect(gate.output).not.toMatch(/accepted by 🤖 decision/);
  expect(gate.output).toContain("GitHub answered 502 for repos/example/old-name");
});
