import { afterEach, expect, test } from "bun:test";
import { localLedger } from "./decision-ledger.ts";
import { answerFixed, checkout, cleanFixtures, fakeModel, graded, inMode, type Checkout } from "./proof-testing.ts";

afterEach(cleanFixtures);

const major = "FINDINGS:\n- feature.ts:1 | major | Correctness | the greeting drops the name | greet by name | anchor: greet\nCOVERED: feature.ts\n";
const clean = "FINDINGS:\n(none)\nCOVERED: feature.ts\n";
const levelCard = "Which review level does example/product#42 get?";
const capReached = "The review budget of 3 reads at review level medium is spent";
const roundCard = `Question: "Run one more review round? example/product#42:`;

async function supervisedAt(grade: string) {
  const pr = await checkout();
  inMode(pr, "supervised");
  pr.pullRequestState({ body: graded("non-critical", grade) });
  await pr.commit("feature.ts", "greet\n");
  await pr.hedge("require", "--none", "--reason", "fixture");
  return { pr, reviewer: fakeModel(pr, "REVIEWER", major) };
}

async function panel(pr: Checkout) {
  await pr.hedge("review");
  expect((await pr.hedge("review", "--wait")).code).toBe(0);
  await answerFixed(pr, "1", 3);
  return pr.git("rev-parse", "HEAD");
}

async function cleanRead(pr: Checkout, base: string, step: number) {
  await pr.commit("feature.ts", `greet ${step}\n`);
  return pr.hedge("review", "--scope", "final", "--base", base);
}

const setLine = (level: string) => new RegExp(`^Review level: ${level} \\(set by 👤 on \\d{4}-\\d{2}-\\d{2}: ${levelCard.replace(/[?#]/g, "\\$&")}\\)$`, "m");

test("in mode supervised level set records the user's answer to the level card as the plain question and level", async () => {
  const { pr } = await supervisedAt("low");
  pr.choose("Medium (Recommended)", levelCard);
  const set = await pr.hedge("level", "set", "medium", "--message", "request-1:0");
  expect(set.output).toMatch(setLine("medium"));
  expect(set.output).toContain("voids its gate pass");
  expect((await pr.hedge("level")).output).toMatch(setLine("medium"));
  expect((await pr.decide("list", "--class", "review")).output).toContain("example/product#42");
});

test("a level set run again with the same answer, after its decision landed, voids the gate passes again and records nothing twice", async () => {
  const { pr } = await supervisedAt("low");
  const original = await pr.git("rev-parse", "HEAD");
  pr.choose("Medium (Recommended)", `Which review level does example/product#42 get for the whole PR (current head ${original})?`);
  expect((await pr.hedge("level", "set", "medium", "--message", "request-1:0")).code).toBe(0);
  const head = await pr.commit("feature.ts", "moved");
  const voids = async () => (await localLedger(pr.home).read()).filter((event) => event.type === "gate" && event.commit === head && !event.passed).length;
  const before = await voids();
  const again = await pr.hedge("level", "set", "medium", "--message", "request-1:0");
  expect(again.output).toMatch(setLine("medium"));
  expect(await voids()).toBeGreaterThan(before);
  expect((await pr.decide("list", "--class", "review")).output.match(/Which review level does example\/product#42 get\?/g)).toHaveLength(1);
});

test("the user's answer to the level card is recorded even when an agent set that level before", async () => {
  const { pr } = await supervisedAt("low");
  inMode(pr, "auto");
  expect((await pr.hedge("level", "set", "medium", "--reason", "the change is small")).code).toBe(0);
  inMode(pr, "supervised");
  pr.choose("Medium (Recommended)", levelCard);
  const set = await pr.hedge("level", "set", "medium", "--message", "request-1:0");
  expect(set.output).toMatch(setLine("medium"));
});

test("a level card answer whose time T3 gives in another form still sets the level", async () => {
  const { pr } = await supervisedAt("low");
  pr.choose("Medium (Recommended)", levelCard);
  const words = pr.reader.words!;
  pr.reader.words = async (thread) => (await words(thread)).map((word) => ({ ...word, at: "2026-12-3 08:00:00 GMT" }));
  expect((await pr.hedge("level", "set", "medium", "--message", "request-1:0")).output).toMatch(setLine("medium"));
});

test("in mode supervised level set refuses a reason of the agent's own and names the card to ask", async () => {
  const { pr } = await supervisedAt("low");
  await expect(pr.hedge("level", "set", "medium", "--reason", "the change is small")).rejects.toThrow(`the thread runs in mode supervised (hedge mode show), where the user sets the level. Ask "${levelCard}"`);
});

test("in mode supervised level set refuses a card answered with another level", async () => {
  const { pr } = await supervisedAt("low");
  pr.choose("High", levelCard);
  await expect(pr.hedge("level", "set", "medium", "--message", "request-1:0")).rejects.toThrow(`The user chose "High", not "medium"`);
});

test("in mode supervised level set takes a choice that joins the level and its recommended mark, and refuses one that names no level", async () => {
  const { pr } = await supervisedAt("low");
  pr.choose("Medium(Recommended)", levelCard);
  expect((await pr.hedge("level", "set", "medium", "--message", "request-1:0")).output).toContain("Review level: medium (set by 👤");
  pr.choose("Whatever you think", levelCard);
  await expect(pr.hedge("level", "set", "medium", "--message", "request-2:0")).rejects.toThrow(`The user chose "Whatever you think", which names no level`);
});

test("in mode supervised level set refuses another PR's card", async () => {
  const { pr } = await supervisedAt("low");
  pr.choose("Medium", "Which review level does example/product#7 get?");
  await expect(pr.hedge("level", "set", "medium", "--message", "request-1:0")).rejects.toThrow("not the level card");
});

test("a level card with words after the question counts, and one with a condition after it is refused and leaves the level derived", async () => {
  const { pr } = await supervisedAt("low");
  pr.choose("Medium", `${levelCard} Unless the gate fails.`);
  await expect(pr.hedge("level", "set", "medium", "--message", "request-1:0")).rejects.toThrow("not the level card");
  expect((await pr.hedge("level")).output).toContain("Review level: low (derived");
  expect((await pr.decide("list", "--class", "review")).output).not.toContain("example/product#42");
  pr.choose("Medium", `${levelCard} It touches the gate.`);
  expect((await pr.hedge("level", "set", "medium", "--message", "request-2:0")).output).toContain("Review level: medium (set by 👤");
});

test("a level the user picked with 👍 through decision record sets the level, and its budget ends the reads without --override", async () => {
  const { pr, reviewer } = await supervisedAt("low");
  pr.choose("medium", levelCard);
  expect((await pr.decide("record", "--mark", "👍", "--class", "review", "--pr", "example/product#42", "--message", "request-1:0")).code).toBe(0);
  expect((await pr.hedge("level")).output).toContain("Review level: medium (set by 👍");
  let base = await panel(pr);
  reviewer.answer(clean);
  for (const step of [1, 2]) {
    expect((await cleanRead(pr, base, step)).code).toBe(0);
    base = await pr.git("rev-parse", "HEAD");
  }
  await expect(cleanRead(pr, base, 3)).rejects.toThrow(capReached);
});

test("in mode supervised a level the user set runs the reads of its budget with no card, and the read past it asks for --override", async () => {
  const { pr, reviewer } = await supervisedAt("medium");
  pr.choose("Medium", levelCard);
  await pr.hedge("level", "set", "medium", "--message", "request-1:0");
  let base = await panel(pr);
  reviewer.answer(clean);
  for (const step of [1, 2]) {
    expect((await cleanRead(pr, base, step)).code).toBe(0);
    base = await pr.git("rev-parse", "HEAD");
  }
  const refused = await cleanRead(pr, base, 3).then(() => "ran", (error: Error) => error.message);
  expect(refused).toContain(capReached);
  expect(refused).toContain("Triage each finding by this rule:\n- Fix only a blocker or major");
  expect(refused).toContain(roundCard);
});

test("a read under another spelling of the repository counts in the same budget", async () => {
  const { pr, reviewer } = await supervisedAt("medium");
  let base = await panel(pr);
  reviewer.answer(clean);
  for (const step of [1, 2]) {
    expect((await cleanRead(pr, base, step)).code).toBe(0);
    base = await pr.git("rev-parse", "HEAD");
  }
  const respelled = ["--repo", "Example/Product", "--pr", "42"];
  await pr.hedge("require", "--none", "--reason", "fixture", ...respelled);
  await pr.commit("feature.ts", "greet 3\n");
  await expect(pr.hedge("review", ...respelled)).rejects.toThrow(capReached);
});

test("reads under two spellings of the repository land in one record, so either spelling shows each read", async () => {
  const { pr, reviewer } = await supervisedAt("medium");
  const base = await panel(pr);
  reviewer.answer(clean);
  const respelled = ["--repo", "Example/Product", "--pr", "42"];
  await pr.commit("feature.ts", "greet 1\n");
  const read = await pr.hedge("review", "--scope", "final", "--base", base, ...respelled).then(({ code }) => `exit ${code}`, (error: Error) => error.message);
  expect(read).toBe("exit 0");
  expect((await pr.hedge("show", "--round", "final-1")).output).toContain("final-1");
  expect((await pr.hedge("show", "--round", "1", ...respelled)).output).toContain("round 1");
});

test("a reworded level card with a matching GitHub link sets the same PR-wide level as the plain card", async () => {
  const { pr } = await supervisedAt("low");
  pr.choose("High", "What review level should [Example/Product#42](https://github.com/example/product/pull/42) get?");
  expect((await pr.hedge("level", "set", "high", "--message", "request-1:0")).output).toMatch(setLine("high"));
  await pr.commit("feature.ts", "new head");
  expect((await pr.hedge("level")).output).toMatch(setLine("high"));
});

test("a whole-PR choice checks the current GitHub head and stays high after the first read and a push", async () => {
  const { pr } = await supervisedAt("low");
  const head = "a".repeat(40);
  pr.githubHead(head);
  pr.choose("High", `Which review level should example/product#42 get for the whole PR (current head ${head})?`);
  expect((await pr.hedge("level", "set", "high", "--message", "request-1:0")).output).toMatch(setLine("high"));
  pr.githubHead(undefined);
  await pr.hedge("review");
  expect((await pr.hedge("review", "--wait")).code).toBe(0);
  await pr.commit("feature.ts", "new head");
  expect((await pr.hedge("level")).output).toMatch(/Review level: high \(set by 👤 .*pinned at the PR's first read/);
});

test("a stale head, unclear scope or incomplete question leaves the derived level alone", async () => {
  const { pr } = await supervisedAt("low");
  const head = await pr.git("rev-parse", "HEAD");
  pr.githubHead("a".repeat(40));
  const ref = "example/product#42";
  const url = "https://github.com/example/product/pull/42";
  const cards = [
    `Which review level does ${ref} at ${"a".repeat(40)} or ${"b".repeat(40)} get?`,
    ...["aaaaaaa", "a".repeat(39), "a".repeat(41)].map((sha) => `What review level should ${ref} get for the whole PR (current head ${sha})?`),
    ...["fork/product#42", "example/product#7", `[#7](${url})`, `[fork/product#42](${url})`, `[${ref}](${url}0)`, `${ref} example/product#7`, "exаmple/product#42", ""].map((slot) => `What review level should ${slot} get?`),
    "", `"${levelCard}"`, `If green, ${levelCard}`, `${levelCard} Only if CI passes.`,
    `What review level should ${ref} not get?`, levelCard.padEnd(1000),
  ];
  for (const [i, card] of cards.entries()) {
    pr.choose("High", card);
    await expect(pr.hedge("level", "set", "high", "--message", `request-${i + 1}:0`)).rejects.toThrow("not the level card");
  }
  pr.choose("High", `Which review level does example/product#42 get for the whole PR (current head ${head})?`);
  await expect(pr.hedge("level", "set", "high", "--message", `request-${cards.length + 1}:0`)).rejects.toThrow("head changed");
  expect((await pr.hedge("level")).output).toContain("Review level: low (derived");
  expect((await pr.decide("list", "--class", "review")).output).not.toContain("example/product#42");
});

test("a full hex repository name still identifies a PR without a head", async () => {
  const { pr } = await supervisedAt("low");
  const repo = `example/${"a".repeat(40)}`;
  await pr.git("remote", "set-url", "origin", `https://github.com/${repo}.git`);
  pr.choose("High", `Which review level should ${repo}#42 get?`.padEnd(999));
  await pr.hedge("level", "set", "high", "--repo", repo, "--pr", "42", "--message", "request-1:0");
  await pr.commit("feature.ts", "another change");
  expect((await pr.hedge("level", "--repo", repo, "--pr", "42")).output).toContain("Review level: high (set by 👤");
});

test("a repository name that can render as emphasis must be shown literally", async () => {
  const { pr } = await supervisedAt("low");
  const repo = "example/__product__";
  await pr.git("remote", "set-url", "origin", `https://github.com/${repo}.git`);
  const set = (slot: string, id: number) => {
    pr.choose("High", `What review level should [${slot}](https://github.com/${repo}/pull/42) get?`);
    return pr.hedge("level", "set", "high", "--repo", repo, "--pr", "42", "--message", `request-${id}:0`);
  };
  await expect(set("example/__product__#42", 1)).rejects.toThrow("not the level card");
  expect((await set("`example/__product__#42`", 2)).output).toContain("Review level: high (set by 👤");
});

test("underscores inside words stay visible on plain and linked level cards", async () => {
  const repo = "example/my_product_name";
  for (const slot of [`${repo}#42`, `[${repo}#42](https://github.com/${repo}/pull/42)`]) {
    const { pr } = await supervisedAt("low");
    await pr.git("remote", "set-url", "origin", `https://github.com/${repo}.git`);
    pr.choose("High", `What review level should ${slot} get?`);
    const set = await pr.hedge("level", "set", "high", "--repo", repo, "--pr", "42", "--message", "request-1:0");
    expect(set.output).toContain("Review level: high (set by 👤");
  }
});
