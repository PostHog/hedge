import { afterEach, expect, test } from "bun:test";
import { appendFileSync } from "node:fs";
import { ledgerPath, type LedgerEvent } from "./decision-ledger.ts";
import { checkout, cleanFixtures, inMode, reviewHead, type Checkout } from "./proof-testing.ts";

afterEach(cleanFixtures);

const ref = "example/product#42";
const record = /Accept the prod-shape \([0-9a-f]{16}\) gap\? example\/product#42: [^"']+/;
const card = (output: string) => record.exec(output)![0];
const accept = (pr: Checkout) => pr.decide("record", "--mark", "👤", "--class", "proof-gap", "--kind", "prod-shape", "--pr", ref);
const prodShape = (output: string) => output.split("\n").find((line) => line.startsWith("prod-shape:"));

async function owing() {
  const pr = await checkout();
  await pr.commit("feature.txt", "new\n");
  await reviewHead(pr);
  await pr.hedge("require", "--kinds", "prod-shape");
  return pr;
}

async function gap(pr: Checkout, reason: string, minute: number) {
  pr.clock.now = new Date(`2026-10-25T12:${String(minute).padStart(2, "0")}:00Z`);
  return card((await pr.hedge("gap", "--kind", "prod-shape", "--reason", reason)).output);
}

test("the gap card names the gap record, and an answer to it accepts that record", async () => {
  const pr = await owing();
  const question = await gap(pr, "No production read access", 1);
  pr.choose("Accept the gap", question);
  expect((await accept(pr)).code).toBe(0);
  const gate = await pr.hedge("gate");
  expect(prodShape(gate.output)).toContain("accepted by 👤 decision");
  expect(gate.code).toBe(0);
});

test("a gap recorded again while its card is open needs a new answer, and the recorder refuses the old one", async () => {
  const pr = await owing();
  const shown = await gap(pr, "No production read access", 1);
  const replaced = await gap(pr, "The sample covers every table", 2);
  expect(replaced).not.toBe(shown);
  pr.clock.now = new Date("2026-10-25T12:03:00Z");
  pr.choose("Accept the gap", shown);
  await expect(accept(pr)).rejects.toThrow(`was recorded again after the question the user answered. Ask again: "${replaced}"`);
  const gate = await pr.hedge("gate");
  expect(prodShape(gate.output)).toContain("not accepted");
  pr.choose("Accept the gap", replaced);
  expect((await accept(pr)).code).toBe(0);
  expect((await pr.hedge("gate")).code).toBe(0);
});

test("a gap recorded again after the user accepted it needs a new answer, even with the same reason", async () => {
  const pr = await owing();
  const first = await gap(pr, "No production read access", 1);
  pr.choose("Accept the gap", first);
  await accept(pr);
  expect((await pr.hedge("gate")).code).toBe(0);
  const again = await gap(pr, "No production read access", 5);
  expect(again).not.toBe(first);
  const gate = await pr.hedge("gate");
  expect(prodShape(gate.output)).toContain("not accepted");
  expect(gate.code).not.toBe(0);
});

test("an acceptance whose question names no gap record, as older engines recorded it, accepts no recorded gap", async () => {
  const pr = await owing();
  await gap(pr, "No production read access", 1);
  const legacy: LedgerEvent = { type: "decide", decision: { id: "d-0ld9a9", at: "2026-10-25T12:02:00.000Z", class: "proof-gap", mark: "👤", question: `Accept the prod-shape gap? ${ref}: No production read access`, answer: `2026-10-25 "Accept the gap"`, effect: "accept", scope: { prs: [ref], kinds: ["prod-shape"] }, where: { thread: "thread-1", message: "request-1:0", machine: "box" } } };
  appendFileSync(ledgerPath(pr.home), `${JSON.stringify(legacy)}\n`);
  const gate = await pr.hedge("gate");
  expect(prodShape(gate.output)).toContain("not accepted");
  expect(gate.code).not.toBe(0);
});

test("an agent's acceptance counts only for the gap record its question names", async () => {
  const pr = await owing();
  inMode(pr, "full");
  const printed = (await pr.hedge("gap", "--kind", "prod-shape", "--reason", "No production read access")).output;
  const decide = (question: string) => pr.decide("record", "--mark", "🤖", "--class", "proof-gap", "--kind", "prod-shape", "--pr", ref, "--question", question, "--answer", "Accept the gap", "--rejected", "Keep the gap open", "--reason", "The change reads no stored rows");
  expect((await decide(card(printed))).code).toBe(0);
  expect((await pr.hedge("gate")).code).toBe(0);
  const replaced = await gap(pr, "The sample covers every table", 5);
  await expect(decide(card(printed))).rejects.toThrow(`Ask again: "${replaced}"`);
  expect(prodShape((await pr.hedge("gate")).output)).toContain("not accepted");
  expect((await decide(replaced)).code).toBe(0);
  expect((await pr.hedge("gate")).code).toBe(0);
});

test("one card that names two gap records accepts both, and a record replaced after it needs its own new answer", async () => {
  const pr = await checkout();
  await pr.commit("feature.txt", "new\n");
  await reviewHead(pr);
  await pr.hedge("require", "--kinds", "prod-shape,live-run");
  const named = async (kind: string, reason: string) => /Accept the (\S+ \([0-9a-f]{16}\)) gap\?/.exec((await pr.hedge("gap", "--kind", kind, "--reason", reason)).output)![1]!;
  const question = `Accept the ${await named("prod-shape", "No production read access")} and ${await named("live-run", "No sandbox")} gaps? ${ref}: no access to either`;
  pr.choose("Accept the gaps", question);
  expect((await pr.decide("record", "--mark", "👤", "--class", "proof-gap", "--kind", "prod-shape", "--kind", "live-run", "--pr", ref)).code).toBe(0);
  expect((await pr.hedge("gate")).code).toBe(0);
  pr.clock.now = new Date("2026-10-25T12:09:00Z");
  await pr.hedge("gap", "--kind", "live-run", "--reason", "The sandbox is down");
  const gate = await pr.hedge("gate");
  expect(prodShape(gate.output)).toContain("accepted by 👤 decision");
  expect(gate.output.split("\n").find((line) => line.startsWith("live-run:"))).toContain("not accepted");
});
