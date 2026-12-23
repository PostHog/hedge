import { afterEach, expect, test } from "bun:test";
import { appendFileSync, readFileSync } from "node:fs";
import { ledgerPath, type LedgerEvent } from "./decision-ledger.ts";
import { latestGateResult } from "./proof.ts";
import { checkout, cleanFixtures, hubAt, inMode, reviewHead, type Checkout } from "./proof-testing.ts";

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
  await expect(accept(pr)).rejects.toThrow(`a gap recorded again needs a new answer. Ask again: "${replaced}"`);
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

const lastGateAt = (pr: Checkout, head: string) => readFileSync(ledgerPath(pr.home), "utf8").trim().split("\n").map((line) => JSON.parse(line) as LedgerEvent).findLast((event) => event.type === "gate" && event.commit === head);

test("a gap recorded again voids the gate pass that counted the old record", async () => {
  const pr = await owing();
  pr.choose("Accept the gap", await gap(pr, "No production read access", 1));
  await accept(pr);
  expect((await pr.hedge("gate")).code).toBe(0);
  const head = await pr.git("rev-parse", "HEAD");
  expect(lastGateAt(pr, head)).toMatchObject({ passed: true });
  pr.clock.now = new Date("2026-10-25T12:05:00Z");
  const again = await pr.hedge("gap", "--kind", "prod-shape", "--reason", "No production read access");
  expect(again.output).toContain(`gate: a prod-shape gap recorded at ${head.slice(0, 7)} voids its gate pass`);
  expect(lastGateAt(pr, head)).toMatchObject({ passed: false });
});

test("the first gap of a kind also voids the gate pass, though no earlier gap file existed", async () => {
  const pr = await owing();
  pr.choose("Accept the gap", await gap(pr, "No production read access", 1));
  await accept(pr);
  expect((await pr.hedge("gate")).code).toBe(0);
  const head = await pr.git("rev-parse", "HEAD");
  pr.clock.now = new Date("2026-10-25T12:05:00Z");
  const first = await pr.hedge("gap", "--kind", "live-run", "--reason", "No sandbox");
  expect(first.output).toContain(`gate: a live-run gap recorded at ${head.slice(0, 7)} voids its gate pass`);
  expect(lastGateAt(pr, head)).toMatchObject({ passed: false });
});

test("a gap voids the passes of its own PR, whatever the case of the repository, and leaves other PRs' passes alone", async () => {
  const pr = await owing();
  const at = "2026-10-25T11:00:00.000Z";
  const pass = (repository: string, number: number, commit: string) => JSON.stringify({ type: "gate", repository, pr: number, commit, passed: true, machine: "other", at, engineVersion: "gate-v2" });
  appendFileSync(ledgerPath(pr.home), `${pass("Example/Product", 42, "a".repeat(40))}\n${pass("example/product", 43, "b".repeat(40))}\n`);
  const recorded = await pr.hedge("gap", "--kind", "prod-shape", "--reason", "No production read access");
  expect(recorded.output).toContain("voids its gate pass");
  expect(lastGateAt(pr, "a".repeat(40))).toMatchObject({ passed: false });
  expect(lastGateAt(pr, "b".repeat(40))).toMatchObject({ passed: true });
});

test("a gap voids a pass that an older failure, arriving after it, would hide by ledger order", async () => {
  const pr = await owing();
  const row = (passed: boolean, at: string) => JSON.stringify({ type: "gate", repository: "example/product", pr: 42, commit: "c".repeat(40), passed, machine: "other", at, engineVersion: "gate-v2" });
  appendFileSync(ledgerPath(pr.home), `${row(true, "2026-10-25T11:30:00.000Z")}\n${row(false, "2026-10-25T11:00:00.000Z")}\n`);
  expect((await pr.hedge("gap", "--kind", "prod-shape", "--reason", "No production read access")).output).toContain("voids its gate pass");
  expect(lastGateAt(pr, "c".repeat(40))).toMatchObject({ passed: false, machine: expect.not.stringMatching(/^other$/) });
});

test("a gap whose void the hub does not take fails, so no one reads its passes as voided", async () => {
  const pr = await owing();
  const hub = hubAt(pr);
  pr.choose("Accept the gap", await gap(pr, "No production read access", 1));
  await accept(pr);
  expect((await pr.hedge("gate")).code).toBe(0);
  hub.state.hub = "refuses pushes";
  pr.clock.now = new Date("2026-10-25T12:05:00Z");
  await expect(pr.hedge("gap", "--kind", "prod-shape", "--reason", "No production read access")).rejects.toThrow("the failed gate rows that void its passes are on this machine only");
});

test("a gap voids a shared pass that this machine's cached copy of the ledger has not fetched yet", async () => {
  const pr = await owing();
  const hub = hubAt(pr);
  pr.choose("Accept the gap", await gap(pr, "No production read access", 1));
  await accept(pr);
  const unseen = "d".repeat(40);
  hub.appendUnfetched({ type: "gate", repository: "example/product", pr: 42, commit: unseen, passed: true, machine: "other", at: "2026-10-25T12:01:00.000Z", engineVersion: "gate-v2" });
  pr.clock.now = new Date("2026-10-25T12:01:10Z");
  await pr.hedge("gap", "--kind", "prod-shape", "--reason", "No production read access");
  expect(hub.lines().map((line) => JSON.parse(line) as LedgerEvent).findLast((event) => event.type === "gate" && event.commit === unseen)).toMatchObject({ passed: false });
});

test("a plain yes to the gap card counts whatever its case and spacing", async () => {
  const pr = await owing();
  const question = await gap(pr, "No production read access", 1);
  pr.choose("Yes", question.toUpperCase().replace(" GAP?", "  GAP?"));
  expect((await accept(pr)).code).toBe(0);
  expect((await pr.hedge("gate")).code).toBe(0);
});

test("a gap voids a pass stamped by a machine whose clock runs ahead, with a void that sorts no earlier than that pass", async () => {
  const pr = await owing();
  const ahead = "2026-10-25T13:00:00.000Z";
  appendFileSync(ledgerPath(pr.home), `${JSON.stringify({ type: "gate", repository: "example/product", pr: 42, commit: "e".repeat(40), passed: true, machine: "other", at: ahead, engineVersion: "gate-v2" })}\n`);
  pr.clock.now = new Date("2026-10-25T12:05:00Z");
  await pr.hedge("gap", "--kind", "prod-shape", "--reason", "No production read access");
  const rows = readFileSync(ledgerPath(pr.home), "utf8").trim().split("\n").map((line) => JSON.parse(line) as LedgerEvent).filter((event): event is Extract<LedgerEvent, { type: "gate" }> => event.type === "gate" && event.commit === "e".repeat(40));
  expect(latestGateResult(rows.map((event) => ({ passed: event.passed, at: Date.parse(event.at) })))).toMatchObject({ passed: false });
});

test("a gap with no gate pass to void says nothing about one", async () => {
  const pr = await owing();
  expect((await pr.hedge("gap", "--kind", "prod-shape", "--reason", "No production read access")).output).not.toContain("voids its gate pass");
});

test("the card counts whatever its case, spacing or markup, as Hedge's other cards do", async () => {
  const pr = await owing();
  const question = await gap(pr, "No production read access", 1);
  pr.choose("Accept the gap", `**${question.toLowerCase().replace("the ", "the  ")}**`);
  expect((await accept(pr)).code).toBe(0);
  expect((await pr.hedge("gate")).code).toBe(0);
});

test("a plain yes to one card that names two gap records accepts both", async () => {
  const pr = await checkout();
  await pr.commit("feature.txt", "new\n");
  await reviewHead(pr);
  await pr.hedge("require", "--kinds", "prod-shape,live-run");
  const named = async (kind: string, reason: string) => /Accept the (\S+ \([0-9a-f]{16}\)) gap\?/.exec((await pr.hedge("gap", "--kind", kind, "--reason", reason)).output)![1]!;
  pr.choose("Yes", `Accept the ${await named("prod-shape", "No production read access")} and ${await named("live-run", "No sandbox")} gaps? ${ref}: no access to either`);
  expect((await pr.decide("record", "--mark", "👤", "--class", "proof-gap", "--kind", "prod-shape", "--kind", "live-run", "--pr", ref)).code).toBe(0);
  expect((await pr.hedge("gate")).code).toBe(0);
});

test("a question that is not the gap card, or only quotes it, accepts no recorded gap", async () => {
  const pr = await owing();
  inMode(pr, "full");
  const question = await gap(pr, "No production read access", 1);
  const decide = (asked: string) => pr.decide("record", "--mark", "🤖", "--class", "proof-gap", "--kind", "prod-shape", "--pr", ref, "--question", asked, "--answer", "Accept the gap", "--rejected", "Keep the gap open", "--reason", "The change reads no stored rows");
  await expect(decide(`Skip the prod-shape proof? ${ref}`)).rejects.toThrow("does not name the current gap record");
  await expect(decide(`The lane asked: ${question}`)).rejects.toThrow("does not name the current gap record");
});

test("keeping a gap owed needs no current record, so an answer to an older card still keeps it owed", async () => {
  const pr = await owing();
  const shown = await gap(pr, "No production read access", 1);
  await gap(pr, "The sample covers every table", 2);
  pr.choose("Keep the gap open", shown);
  expect((await pr.decide("record", "--mark", "👤", "--class", "proof-gap", "--kind", "prod-shape", "--keep-owed", "--pr", ref)).code).toBe(0);
});

test("a judge gap recorded again at the same head with the same reason is a new record", async () => {
  const pr = await owing();
  const judgeCard = async () => /Accept the judge \([0-9a-f]{16}\) gap\?/.exec((await pr.hedge("gap", "--kind", "judge", "--reason", "The judge reads feature.txt as code")).output)![0];
  const first = await judgeCard();
  pr.clock.now = new Date("2026-10-25T12:05:00Z");
  expect(await judgeCard()).not.toBe(first);
});
