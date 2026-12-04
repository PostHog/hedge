import { afterEach, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fold, type LedgerEvent } from "./decision-ledger.ts";
import { acceptGap, checkout, clean, cleanFixtures, exitedPid, fakeModel, graded, noDecisions, hubAt, inMode, inRepoMode, ledgerDecisions, reviewHead, reviewHeadFixed, settings, ungradedBody, type Checkout, reviewJson } from "./proof-testing.ts";

afterEach(cleanFixtures);

const lineOf = (output: string, start: string) => output.split("\n").find((line) => line.startsWith(start));
const idIn = (output: string) => /\[(d-[0-9a-f]+)\]/.exec(output)![1]!;
const agent = (pr: Checkout, kind: string, ...prs: string[]) => pr.decide("record", "--mark", "🤖", "--class", "proof-gap", "--kind", kind, ...(prs.length ? prs : ["example/product#42"]).flatMap((ref) => ["--pr", ref]), "--question", `Accept the ${kind} gap?`, "--answer", "Accept it", "--rejected", "Ask the user", "--reason", "The proof cannot run here");

async function owing(pr: Checkout, kind: string, reason = "No sandbox") {
  await pr.commit("feature.txt", "new\n");
  await reviewHead(pr);
  await pr.hedge("require", ...(kind === "ci" ? ["--none", "--reason", "docs only"] : ["--kinds", kind]));
  await pr.hedge("gap", "--kind", kind, "--reason", reason);
}

test("a gap reason recorded again after the user's acceptance leaves the gap accepted (2026-11-12)", async () => {
  const pr = await checkout();
  await pr.commit("feature.txt", "new\n");
  await reviewHead(pr);
  await pr.hedge("require", "--kinds", "prod-shape");
  await pr.hedge("gap", "--kind", "prod-shape", "--reason", "No production read access");
  pr.choose("Accept the gap", "Accept the prod-shape gap? example/product#42: No production read access");
  const recorded = await pr.decide("record", "--mark", "👤", "--class", "proof-gap", "--kind", "prod-shape", "--pr", "example/product#42");
  expect(recorded.code).toBe(0);
  const id = idIn(recorded.output);

  await pr.hedge("gap", "--kind", "prod-shape", "--reason", "Still no production read access, reworded");
  const gate = await pr.hedge("gate");
  const short = (await pr.git("rev-parse", "HEAD")).slice(0, 7);
  expect(lineOf(gate.output, "prod-shape:")).toBe(`prod-shape: gap from ${short}, accepted by 👤 decision ${id} (2026-10-25 "Accept the gap"): Still no production read access, reworded`);
  expect(gate.code).toBe(0);
});

test("a gate read in mode supervised counts the panel gap an agent accepted in mode auto", async () => {
  const pr = await checkout();
  inMode(pr, "auto");
  await pr.commit("feature.txt", "new\n");
  pr.pullRequestState({ body: graded("non-critical") });
  await pr.hedge("require", "--none", "--reason", "docs only");
  await pr.hedge("review-start", "--scope", "full");
  writeFileSync(join(pr.repository, "findings.md"), "No findings.\n");
  await pr.hedge("review-finish", "--round", "1", "--reviewer", "gpt-6.1-sol", "findings.md");
  await pr.hedge("gap", "--kind", "panel", "--reason", "A prune lane runs no QA swarm");
  const id = idIn((await pr.decide("record", "--mark", "🤖", "--class", "proof-gap", "--kind", "panel", "--pr", "example/product#42", "--question", "Accept the panel gap?", "--answer", "Accept it", "--rejected", "Ask the user", "--reason", "A prune lane")).output);

  inMode(pr, "supervised");
  const gate = await pr.hedge("gate");
  expect(gate.code).toBe(0);
  expect(gate.output).toContain(`accepted by 🤖 decision ${id}`);
  expect(gate.output).not.toContain("lapsed");
});

test("one answer whose question names three PRs accepts the gap on each of them and no fourth", async () => {
  const pr = await checkout();
  await owing(pr, "prod-shape");
  pr.choose("Accept the gap", "Accept the prod-shape gap? example/product#42, product#43 and https://github.com/example/product/pull/44: No sandbox");
  const prs = ["example/product#42", "example/product#43", "https://github.com/example/product/pull/44"].flatMap((ref) => ["--pr", ref]);
  const id = idIn((await pr.decide("record", "--mark", "👍", "--class", "proof-gap", "--kind", "prod-shape", ...prs)).output);

  for (const ref of ["example/product#43", "example/product#44"]) expect((await pr.decide("list", "--pr", ref)).output).toContain(`[${id}]`);
  expect((await pr.decide("list", "--pr", "example/product#45")).output).toBe("No decisions.");
  expect(lineOf((await pr.hedge("gate")).output, "prod-shape:")).toContain(`accepted by 👍 decision ${id}`);
  await expect(pr.decide("record", "--mark", "👤", "--class", "proof-gap", "--kind", "prod-shape", "--pr", "example/product#45", "--message", "request-1:0")).rejects.toThrow("The question the user answered does not name example/product#45");
});

test("a gap answer names its PR by a link to one of its commits or files or in backticks, as before, and a link that climbs out of the PR or sits on another host names none", async () => {
  const pr = await checkout();
  await owing(pr, "prod-shape");
  pr.choose("Accept the gap", `Accept the prod-shape gap? https://github.com/example/product/pull/42/commits/${"a".repeat(40)}: No sandbox`);
  expect((await pr.decide("record", "--mark", "👍", "--class", "proof-gap", "--kind", "prod-shape", "--pr", "example/product#42")).code).toBe(0);
  pr.choose("Accept the gap", `Accept the prod-shape gap? ${["https://github.com/example/product/pull/43", "..", "44"].join("/")}: No sandbox`);
  await expect(pr.decide("record", "--mark", "👍", "--class", "proof-gap", "--kind", "prod-shape", "--pr", "example/product#43", "--message", "request-2:0")).rejects.toThrow("does not name example/product#43");
  await expect(pr.decide("record", "--mark", "👍", "--class", "proof-gap", "--kind", "prod-shape", "--pr", "example/product#44", "--message", "request-2:0")).rejects.toThrow("does not name example/product#44");
  pr.choose("Accept the gap", `Accept the prod-shape gap? ${["https://github.com/example/product/pull/43", ".."].join("/")}\\44: No sandbox`);
  await expect(pr.decide("record", "--mark", "👍", "--class", "proof-gap", "--kind", "prod-shape", "--pr", "example/product#44", "--message", "request-3:0")).rejects.toThrow("does not name example/product#44");
  for (const [index, host] of ["https://evilgithub.com", "evilgithub.com", "https://gist.github.com", "https://elsewhere.example/github.com"].entries()) {
    pr.choose("Accept the gap", `Accept the prod-shape gap? ${host}/example/product/pull/43: No sandbox`);
    await expect(pr.decide("record", "--mark", "👍", "--class", "proof-gap", "--kind", "prod-shape", "--pr", "example/product#43", "--message", `request-${index + 4}:0`)).rejects.toThrow("does not name example/product#43");
  }
  for (const [index, link] of ["https://elsewhere.example/product#43", "https://elsewhere.example/#43", "https://github.com/example/product/pull/43/..", "<https://elsewhere.example/docs_(draft)#43>", "[docs](https://elsewhere.example/docs_(draft)#43)"].entries()) {
    pr.choose("Accept the gap", `Accept the prod-shape gap? ${link}: No sandbox`);
    await expect(pr.decide("record", "--mark", "👍", "--class", "proof-gap", "--kind", "prod-shape", "--pr", "example/product#43", "--message", `request-${index + 8}:0`)).rejects.toThrow("does not name example/product#43");
  }
  for (const [index, wrapped] of ["`https://github.com/example/product/pull/43`", "**https://github.com/example/product/pull/43**", "https://github.com/example/product/pull/43/files?filter=one%20two"].entries()) {
    pr.choose("Accept the gap", `Accept the prod-shape gap? ${wrapped}: No sandbox`);
    expect((await pr.decide("record", "--mark", "👍", "--class", "proof-gap", "--kind", "prod-shape", "--pr", "example/product#43", "--message", `request-${index + 13}:0`)).code).toBe(0);
  }
});

test("a gap record whose latest answer asks another question refuses, says how to list the ids, and --message then records each PR's gap answer", async () => {
  const pr = await checkout();
  pr.chooseGap("panel", "A prune lane runs no QA swarm", "Accept the gap", 42);
  pr.chooseGap("panel", "A prune lane runs no QA swarm", "Accept the gap", 43);
  pr.choose("Add the standing rule", "Add a standing rule for panel gaps on prune lanes? example/product#42 and example/product#43");
  const record = (ref: string, ...more: string[]) => pr.decide("record", "--mark", "👍", "--class", "proof-gap", "--kind", "panel", "--pr", ref, ...more);
  const listIds = "To record another answer, name it with --message <id>; hedge thread read thread-1 --words lists the ids";

  await expect(record("example/product#42")).rejects.toThrow(`which does not accept the gap. The gap stays open. ${listIds}`);
  expect(ledgerDecisions(pr)).toEqual([]);

  expect((await record("example/product#42", "--message", "request-1:0")).code).toBe(0);
  expect((await record("example/product#43", "--message", "request-2:0")).code).toBe(0);
  expect(lineOf((await pr.decide("list", "--pr", "example/product#42")).output, "- 👍")).toContain("Accept the panel gap? example/product#42: A prune lane runs no QA swarm");
  expect(lineOf((await pr.decide("list", "--pr", "example/product#43")).output, "- 👍")).toContain("Accept the panel gap? example/product#43: A prune lane runs no QA swarm");
});

test("a record without --message says how to list the ids when no answer names the PR", async () => {
  const pr = await checkout();
  pr.chooseGap("panel", "A prune lane runs no QA swarm");

  await expect(pr.decide("record", "--mark", "👍", "--class", "proof-gap", "--kind", "panel", "--pr", "example/product#44")).rejects.toThrow("names example/product#44, the panel gap. Ask them with the question tool and name each PR in the question. Only answers they gave in the T3 app count. To record another answer, name it with --message <id>; hedge thread read thread-1 --words lists the ids");
});

test("a record without --message says how to list the ids when its answer is already recorded", async () => {
  const pr = await checkout();
  pr.chooseGap("panel", "A prune lane runs no QA swarm");
  const record = () => pr.decide("record", "--mark", "👍", "--class", "proof-gap", "--kind", "panel", "--pr", "example/product#42");
  const id = idIn((await record()).output);

  await expect(record()).rejects.toThrow(`That answer is already recorded as decision ${id}. One answer records one decision; it covers the PRs its question named. Ask the user again. To record another answer, name it with --message <id>; hedge thread read thread-1 --words lists the ids`);
});

test("one answer records one decision: the same message twice is refused", async () => {
  const pr = await checkout();
  await owing(pr, "prod-shape");
  pr.chooseGap("prod-shape", "No sandbox");
  const id = idIn((await acceptGap(pr, "prod-shape")).output);
  await expect(acceptGap(pr, "prod-shape")).rejects.toThrow(`That answer is already recorded as decision ${id}. One answer records one decision`);
  await expect(acceptGap(pr, "prod-shape", "--message", "request-1:0")).rejects.toThrow(`already recorded as decision ${id}`);
  expect((await pr.decide("list")).output.split("\n")).toHaveLength(1);
});

test("--message takes an earlier answer by its id, and --words or --message alone", async () => {
  const pr = await checkout();
  await owing(pr, "prod-shape");
  pr.chooseGap("prod-shape", "No sandbox", "Accept the gap (Recommended)");
  pr.chooseGap("prod-shape", "No sandbox", "Keep the gap open");
  await expect(acceptGap(pr, "prod-shape")).rejects.toThrow(`The user chose "Keep the gap open", which does not accept the gap`);
  await expect(acceptGap(pr, "prod-shape", "--message", "request-9:0")).rejects.toThrow("No message of the user's in thread thread-1 has the id request-9:0");
  await expect(acceptGap(pr, "prod-shape", "--message", "request-1:0", "--words", `2026-10-25 "Accept the gap (Recommended)"`)).rejects.toThrow("Pass --message or --words, not both");
  const recorded = await acceptGap(pr, "prod-shape", "--message", "request-1:0");
  expect(recorded.output).toBe(`- 👤 **Accept the prod-shape gap? example/product#42: No sandbox** 2026-10-25 "Accept the gap (Recommended)" (the user, proof-gap, thread mcp:thread-1) [${idIn(recorded.output)}]`);
});

test("a plain yes accepts the gap the question named; an answer that keeps it open or says no never does", async () => {
  const pr = await checkout();
  await owing(pr, "prod-shape");
  pr.chooseGap("prod-shape", "No sandbox", "No, keep it open");
  await expect(acceptGap(pr, "prod-shape")).rejects.toThrow(`The user chose "No, keep it open", which does not accept the gap`);
  pr.chooseGap("prod-shape", "No sandbox", "Yes");
  expect((await acceptGap(pr, "prod-shape")).code).toBe(0);
  expect((await pr.hedge("gate")).code).toBe(0);
});

test("a legacy acceptance in the gap file still counts, and survives a new reason", async () => {
  const pr = await checkout();
  await owing(pr, "prod-shape");
  const head = await pr.git("rev-parse", "HEAD");
  const legacy = { commit: head, reason: "No sandbox", recordedAt: "2026-10-20T10:00:00.000Z", acceptance: { instruction: `2026-10-20 "Accept the gap"`, acceptedAt: "2026-10-20T10:05:00.000Z" } };
  writeFileSync(join(pr.pullRequest, "gaps/prod-shape.json"), JSON.stringify(legacy));
  const gate = await pr.hedge("gate");
  expect(gate.code).toBe(0);
  expect(lineOf(gate.output, "prod-shape:")).toBe(`prod-shape: gap from ${head.slice(0, 7)}, accepted ("2026-10-20 "Accept the gap""): No sandbox`);

  await pr.hedge("gap", "--kind", "prod-shape", "--reason", "The sandbox has no production rows");
  expect(lineOf((await pr.hedge("gate")).output, "prod-shape:")).toBe(`prod-shape: gap from ${head.slice(0, 7)}, accepted ("2026-10-20 "Accept the gap""): The sandbox has no production rows`);
});

test("off the hub the ledger is read and appended over SSH to the hub alias", async () => {
  const pr = await checkout();
  await owing(pr, "prod-shape");
  const { remote, hosts } = hubAt(pr);
  pr.chooseGap("prod-shape", "No sandbox");
  const id = idIn((await acceptGap(pr, "prod-shape")).output);

  expect(existsSync(join(pr.home, ".local/state/hedge/decisions.jsonl"))).toBe(false);
  const lines = readFileSync(join(remote, ".local/state/hedge/decisions.jsonl"), "utf8").trim().split("\n");
  expect(lines.map((line) => JSON.parse(line).decision.id)).toEqual([id]);
  expect((statSync(join(remote, ".local/state/hedge/decisions.jsonl")).mode & 0o777).toString(8)).toBe("600");
  const gate = await pr.hedge("gate");
  expect(gate.code).toBe(0);
  expect(lineOf(gate.output, "prod-shape:")).toContain(`accepted by 👤 decision ${id}`);
  expect(new Set(hosts)).toEqual(new Set(["hedge-hub"]));
});

test("on the hub the ledger is the local file, even when the hub alias does not answer", async () => {
  const pr = await checkout();
  await owing(pr, "prod-shape");
  const { remote } = hubAt(pr, false);
  const seeded = (home: string, id: string) => {
    const decision = { id, at: "2026-10-25T12:00:00.000Z", class: "status", mark: "🤖", question: "Post the status?", answer: "Post it", rejected: "Wait", reason: "CI is green", scope: { prs: ["example/product#42"] }, where: { thread: "thread-1", machine: "box" } };
    mkdirSync(join(home, ".local/state/hedge"), { recursive: true });
    writeFileSync(join(home, ".local/state/hedge/decisions.jsonl"), JSON.stringify({ type: "decide", decision }) + "\n");
  };
  seeded(pr.home, "d-10ca1000");
  seeded(remote, "d-0e307e00");
  mkdirSync(join(pr.home, ".config/hedge"), { recursive: true });
  writeFileSync(join(pr.home, ".config/hedge/machine.json"), JSON.stringify({ role: "hub" }));

  const listed = (await pr.decide("list")).output;
  expect(listed).toContain("[d-10ca1000]");
  expect(listed).not.toContain("d-0e307e00");
  pr.chooseGap("prod-shape", "No sandbox");
  const id = idIn((await acceptGap(pr, "prod-shape")).output);
  expect(ledgerDecisions(pr).map((decision) => decision.id)).toEqual(["d-10ca1000", id]);
});

test("an unreachable hub fails the gate closed with exit 3, and a record says it was not recorded", async () => {
  const pr = await checkout();
  await owing(pr, "prod-shape");
  pr.chooseGap("prod-shape", "No sandbox");
  await acceptGap(pr, "prod-shape");
  hubAt(pr, false);

  const gate = await pr.hedge("gate");
  expect(gate.code).toBe(3);
  expect(gate.output.split("\n")[0]).toBe("Review level: medium (derived: merge-risk grade medium, Tier non-critical, pinned at the PR's first read)");
  expect(lineOf(gate.output, "prod-shape:")).toContain("not accepted: hub unreachable (hub hedge-hub unreachable over SSH (ssh: connect to host hedge-hub port 22: Connection refused)): No sandbox");
  await expect(acceptGap(pr, "prod-shape")).rejects.toThrow("Not recorded: hub hedge-hub unreachable over SSH");
  const fresh = await checkout();
  await fresh.commit("feature.txt", "new\n");
  await fresh.hedge("require", "--none", "--reason", "docs only");
  hubAt(fresh, false);
  expect((await fresh.hedge("gate")).output.split("\n")[0]).toBe("Review level: unknown: the decision ledger cannot be read, so hedge cannot tell whether a level is set");
});

test("in mode auto the gate counts an agent's acceptance on a graded PR, a critical one included, and lapses it on an ungraded PR", async () => {
  const pr = await checkout();
  inMode(pr, "auto");
  await owing(pr, "prod-shape");
  pr.pullRequestState({ body: ungradedBody });
  await expect(agent(pr, "prod-shape")).rejects.toThrow("example/product#42 is ungraded: its merge-risk callout has no Tier line at HEAD. An agent never decides alone on an ungraded PR");
  pr.pullRequestState({ body: graded("critical") });
  const id = idIn((await agent(pr, "prod-shape")).output);
  const accepted = await pr.hedge("gate");
  expect(accepted.code).toBe(0);
  expect(lineOf(accepted.output, "prod-shape:")).toContain(`accepted by 🤖 decision ${id} (Accept it)`);

  pr.pullRequestState({ body: `## Merge risk\n\nNo tier yet.\n${noDecisions}` });
  const ungraded = await pr.hedge("gate");
  expect(ungraded.code).toBe(3);
  expect(lineOf(ungraded.output, "prod-shape:")).toContain(`not accepted (🤖 decision ${id} lapsed: ungraded)`);
  expect(lineOf(ungraded.output, "lapsed:")).toContain(`🤖 decision ${id} no longer counts`);
});

const rateLimited = "gh: API rate limit exceeded for user ID 1. (HTTP 403)";
const failedRead = `gh api repos/example/product/pulls/42 failed (${rateLimited})`;

test("an agent's decision on a PR whose body GitHub does not return names the failed read, never ungraded", async () => {
  const pr = await checkout();
  inMode(pr, "auto");
  await owing(pr, "prod-shape");
  pr.pullRequestState({ unreadable: rateLimited });

  await expect(agent(pr, "prod-shape")).rejects.toThrow(`example/product#42: hedge cannot read the PR body from GitHub (${failedRead}), so it cannot tell its Tier line. Run this command again once gh reads the PR`);
});

test("the gate lapses an agent's acceptance on a PR whose body GitHub does not return with the failed read, never ungraded", async () => {
  const pr = await checkout();
  inMode(pr, "auto");
  await owing(pr, "prod-shape");
  pr.pullRequestState({ body: graded("non-critical") });
  const id = idIn((await agent(pr, "prod-shape")).output);
  pr.pullRequestState({ unreadable: rateLimited });

  const gate = await pr.hedge("gate");
  expect(lineOf(gate.output, "prod-shape:")).toContain(`not accepted (🤖 decision ${id} lapsed: the PR body is unread: ${failedRead})`);
});

test("an agent's ci acceptance counts only while CI has not run on HEAD", async () => {
  const pr = await checkout();
  inMode(pr, "auto");
  pr.pullRequestState({ body: graded("non-critical") });
  await owing(pr, "ci", "Fork CI cannot create its token");
  pr.ci("none");
  const id = idIn((await agent(pr, "ci")).output);
  const none = await pr.hedge("gate");
  expect(none.code).toBe(0);
  expect(lineOf(none.output, "ci:")).toContain(`accepted by 🤖 decision ${id}`);

  pr.ci([{ name: "test", bucket: "fail" }]);
  const red = await pr.hedge("gate");
  expect(red.code).toBe(3);
  expect(lineOf(red.output, "ci:")).toContain(`not accepted (🤖 decision ${id} lapsed: CI on HEAD is red)`);
});

test("the user's keep-owed outranks an agent's acceptance and no void lifts it; a voided decision counts no more", async () => {
  const pr = await checkout();
  inMode(pr, "auto");
  pr.pullRequestState({ body: graded("non-critical") });
  await owing(pr, "prod-shape");
  const agents = idIn((await agent(pr, "prod-shape")).output);
  expect((await pr.hedge("gate")).code).toBe(0);

  pr.chooseGap("prod-shape", "No sandbox", "Keep the gap open");
  await expect(acceptGap(pr, "prod-shape")).rejects.toThrow("does not accept the gap");
  const kept = idIn((await acceptGap(pr, "prod-shape", "--keep-owed")).output);
  const gate = await pr.hedge("gate");
  expect(gate.code).toBe(3);
  expect(lineOf(gate.output, "prod-shape:")).toContain(`not accepted (🤖 decision ${agents} lapsed: the user keeps it owed, decision ${kept})`);
  await expect(pr.decide("record", "--mark", "🤖", "--class", "proof-gap", "--kind", "prod-shape", "--pr", "example/product#42", "--keep-owed", "--question", "q", "--answer", "a", "--rejected", "r", "--reason", "why")).rejects.toThrow("--keep-owed are the user's");

  await expect(pr.decide("void", kept, "--reason", "The user lifted it")).rejects.toThrow(`Decision ${kept} keeps the gap owed, and only the user lifts it`);
  expect((await pr.hedge("gate")).code).toBe(3);

  const voided = await pr.decide("void", agents, "--reason", "Its condition no longer holds");
  expect(voided.output).toEndWith(`[${agents}] voided: Its condition no longer holds`);
  await expect(pr.decide("void", agents, "--reason", "again")).rejects.toThrow(`Decision ${agents} is already voided`);
  expect((await pr.decide("list", "--live")).output).not.toContain(agents);

  pr.chooseGap("prod-shape", "No sandbox");
  await acceptGap(pr, "prod-shape");
  expect((await pr.hedge("gate")).code).toBe(0);
});

test("an unreachable hub hides no keep-owed: a standing rule never accepts the gap while the ledger cannot be read", async () => {
  const pr = await checkout();
  const rule = "Until 2026-11-02, I accept each owed Prod shape gap.";
  writeFileSync(join(pr.home, ".agents/guides/standing-rules.md"), `- ${rule} \`hedge proof standing --kind prod-shape --until 2026-11-02 --rule "${rule}"\`\n`);
  await owing(pr, "prod-shape");
  await pr.hedge("standing", "--kind", "prod-shape", "--until", "2026-11-02", "--rule", rule);
  const { state } = hubAt(pr);
  pr.chooseGap("prod-shape", "No sandbox", "Keep the gap open");
  await acceptGap(pr, "prod-shape", "--keep-owed");
  expect((await pr.hedge("gate")).code).toBe(3);

  state.hub = "down";
  const gate = await pr.hedge("gate");
  expect(lineOf(gate.output, "prod-shape:")).toContain("not accepted: hub unreachable");
  expect(gate.code).toBe(3);
});

test("record without --message takes the latest answer that names each PR and each gap kind", async () => {
  const pr = await checkout();
  await owing(pr, "prod-shape");
  pr.chooseGap("prod-shape", "No sandbox");
  pr.chooseGap("cross-version", "No old client");
  const recorded = await acceptGap(pr, "prod-shape");
  expect(recorded.output).toStartWith("- 👤 **Accept the prod-shape gap? example/product#42: No sandbox**");
  expect((await pr.hedge("gate")).code).toBe(0);
});

for (const where of ["this machine", "the hub"]) test(`a record after a torn last line on ${where} still lands on its own line, and the torn line costs only itself`, async () => {
  const pr = await checkout();
  pr.pullRequestState({ body: graded("non-critical") });
  await owing(pr, "prod-shape");
  const home = where === "the hub" ? hubAt(pr).remote : pr.home;
  inMode(pr, "auto");
  const agents = idIn((await agent(pr, "prod-shape")).output);
  appendFileSync(join(home, ".local/state/hedge/decisions.jsonl"), `{"type":"decide","decision":{"id":"d-70`);

  pr.chooseGap("prod-shape", "No sandbox", "Keep the gap open");
  const kept = idIn((await acceptGap(pr, "prod-shape", "--keep-owed")).output);
  const gate = await pr.hedge("gate");
  expect(lineOf(gate.output, "prod-shape:")).toContain(`not accepted (🤖 decision ${agents} lapsed: the user keeps it owed, decision ${kept})`);
  expect(gate.code).toBe(3);
});

test("a record fails unless its decision is in the ledger when it re-reads it", async () => {
  const pr = await checkout();
  inMode(pr, "auto");
  pr.pullRequestState({ body: graded("non-critical") });
  await owing(pr, "prod-shape");
  hubAt(pr, "drops appends");
  inMode(pr, "auto");
  await expect(agent(pr, "prod-shape")).rejects.toThrow("is not in the decision ledger when Hedge reads it back");
  pr.chooseGap("prod-shape", "No sandbox");
  await expect(acceptGap(pr, "prod-shape")).rejects.toThrow("is not in the decision ledger when Hedge reads it back");
});

test("a review override the hub wrote, but whose acknowledgement SSH lost, keeps its round", async () => {
  const pr = await checkout();
  await pr.commit("feature.txt", "new\n");
  const { remote } = hubAt(pr, "loses the acknowledgement of appends");
  pr.choose("Run one more round");
  const started = await pr.hedge("review-start", "--scope", "full", "--override", `2026-10-25 "Run one more round"`);
  expect(started.code).toBe(0);
  const round = JSON.parse(readFileSync(join(pr.pullRequest, "reviews/1/round.json"), "utf8"));
  const hub = readFileSync(join(remote, ".local/state/hedge/decisions.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line).decision.id);
  expect(hub).toEqual([round.decision.id]);
});

test("an agent decision the hub wrote while it went down says it may be recorded and asks to look for its id before a retry", async () => {
  const pr = await checkout();
  pr.pullRequestState({ body: graded("non-critical") });
  const hub = hubAt(pr, "stalls after it lands an append");
  inMode(pr, "auto");
  const first = pr.decide("record", "--mark", "🤖", "--class", "scope", "--pr", "example/product#42", "--question", "Cut the parser?", "--answer", "Cut it", "--rejected", "Fix it again", "--reason", "Each read finds a new case").then(() => "", (error: Error) => error.message);
  await hub.appendStalled;
  hub.state.hub = "down";
  hub.releaseAppends();
  const [id] = hubLines(hub.remote).map((line) => JSON.parse(line).decision.id);
  const maybe = await first;
  expect(maybe).toStartWith(`Maybe recorded: hedge sent decision ${id} but cannot reach the hub to confirm it (hub hedge-hub unreachable over SSH`);
  expect(maybe).toEndWith(`Once the hub is back, look for ${id} with hedge decision list before you run the command again`);
});

test("an agent decision the hub acknowledged before it went down says it may be recorded, not that it is not", async () => {
  const pr = await checkout();
  pr.pullRequestState({ body: graded("non-critical") });
  const hub = hubAt(pr);
  hub.state.afterAppend = () => { hub.state.hub = "down"; };
  inMode(pr, "auto");
  const refused = await pr.decide("record", "--mark", "🤖", "--class", "scope", "--pr", "example/product#42", "--question", "Cut the parser?", "--answer", "Cut it", "--rejected", "Fix it again", "--reason", "Each read finds a new case").then(() => "", (error: Error) => error.message);
  const [id] = hubLines(hub.remote).map((line) => JSON.parse(line).decision.id);
  expect(refused).toStartWith(`Maybe recorded: hedge sent decision ${id} but cannot reach the hub to confirm it`);
});

const overrideStart = ["review-start", "--scope", "full", "--override", `2026-10-25 "Run one more round"`];
const finishRound = (pr: Checkout) => {
  writeFileSync(join(pr.repository, "findings.md"), "No findings.\n");
  return pr.hedge("review-finish", "--round", "1", "--reviewer", "gpt-6.1-sol", "findings.md");
};
const roundDecision = (pr: Checkout) => JSON.parse(readFileSync(join(pr.pullRequest, "reviews/1/round.json"), "utf8")).decision.id as string;

test("a review-start that dies before its decision reaches the ledger records that decision before review-finish saves the round", async () => {
  const pr = await checkout();
  await pr.commit("feature.txt", "new\n");
  const hub = hubAt(pr, "stalls on appends");
  pr.choose("Run one more round");
  void pr.hedgeAs(await exitedPid(), ...overrideStart);
  await hub.appendStalled;
  hub.state.hub = "up";

  expect((await finishRound(pr)).code).toBe(0);
  expect((await pr.decide("list", "--pr", "example/product#42")).output).toContain(`[${roundDecision(pr)}]`);
});

test("a review-start whose process is gone and whose append fails after review-finish saved the round keeps the round and its findings", async () => {
  const pr = await checkout();
  await pr.commit("feature.txt", "new\n");
  const hub = hubAt(pr, "stalls on appends");
  pr.choose("Run one more round");
  const starting = pr.hedgeAs(await exitedPid(), ...overrideStart);
  await hub.appendStalled;
  hub.state.hub = "up";
  expect((await finishRound(pr)).code).toBe(0);

  hub.state.hub = "down";
  hub.releaseAppends();
  await expect(starting).rejects.toThrow("Maybe recorded");
  hub.state.hub = "up";
  expect(readFileSync(join(pr.pullRequest, "reviews/1/findings.md"), "utf8")).toBe("No findings.\n");
  const listed = (await pr.decide("list", "--pr", "example/product#42")).output.split("\n").filter((line) => line.startsWith("- "));
  expect(listed).toEqual([expect.stringContaining(`[${roundDecision(pr)}]`)]);
});

test("a review-start whose decision the hub drops keeps its round, and the same command records that decision", async () => {
  const pr = await checkout();
  await pr.commit("feature.txt", "new\n");
  const hub = hubAt(pr, "drops appends");
  pr.choose("Run one more round");
  await expect(pr.hedge(...overrideStart)).rejects.toThrow("is not in the decision ledger when Hedge reads it back. Run the same command again");
  const decision = roundDecision(pr);

  hub.state.hub = "up";
  const started = await pr.hedge(...overrideStart);
  expect(started.code).toBe(0);
  expect(JSON.parse(started.output)).toMatchObject({ round: 1, id: "1" });
  expect(roundDecision(pr)).toBe(decision);
  expect((await finishRound(pr)).code).toBe(0);
  const listed = (await pr.decide("list", "--pr", "example/product#42")).output.split("\n").filter((line) => line.startsWith("- "));
  expect(listed).toEqual([expect.stringContaining(`[${decision}]`)]);
});

test("a review-start with another scope refuses the round whose decision is not recorded yet and names it, and the same command still takes it", async () => {
  const pr = await checkout();
  const reviewed = await pr.commit("feature.txt", "new\n");
  const hub = hubAt(pr, "drops appends");
  pr.choose("Run one more round");
  await expect(pr.hedge(...overrideStart)).rejects.toThrow("Not recorded");
  const decision = roundDecision(pr);
  hub.state.hub = "up";

  const round = join(pr.pullRequest, "reviews/1");
  await expect(pr.hedge("review-start", "--scope", "final", "--base", reviewed, "--agent", "one last read")).rejects.toThrow(`Review round 1 at this HEAD is reserved with --scope full, and its decision is not recorded yet. Run its command again with --scope full to record it, or remove ${round} to drop it`);
  expect(roundDecision(pr)).toBe(decision);
  expect((await pr.hedge(...overrideStart)).code).toBe(0);
  expect((await finishRound(pr)).code).toBe(0);
  expect(await listedDecisions(pr)).toEqual([expect.stringContaining(`[${decision}]`)]);
});

test("a review-start for a final read in another phase refuses the final read whose decision is not recorded yet", async () => {
  const pr = await checkout();
  await pr.commit("feature.txt", "new\n");
  await pr.hedge("require", "--none", "--reason", "docs only");
  const reviewed = await reviewHeadFixed(pr, "feature.txt:1", "new");
  await pr.commit("feature.txt", "newer\n");
  const hub = hubAt(pr, "drops appends");
  pr.choose("Run one more round");
  await expect(pr.hedge("review-start", "--scope", "final", "--base", reviewed, "--override", `2026-10-25 "Run one more round"`)).rejects.toThrow("Not recorded");
  hub.state.hub = "up";

  await expect(pr.hedge("review-start", "--scope", "final", "--base", reviewed, "--phase", "babysit", "--agent", "babysit read")).rejects.toThrow("Review round final-1 at this HEAD is reserved with --scope final --base");
});

test("review-finish saves a round whose decision is recorded while the hub is down", async () => {
  const pr = await checkout();
  await pr.commit("feature.txt", "new\n");
  const hub = hubAt(pr);
  pr.choose("Run one more round");
  expect((await pr.hedge(...overrideStart)).code).toBe(0);

  hub.state.hub = "down";
  expect((await finishRound(pr)).code).toBe(0);
  expect(readFileSync(join(pr.pullRequest, "reviews/1/findings.md"), "utf8")).toBe("No findings.\n");
});

test("review-finish refuses a round whose decision is not recorded while the hub is down, and saves it once the hub is back", async () => {
  const pr = await checkout();
  await pr.commit("feature.txt", "new\n");
  const hub = hubAt(pr, "drops appends");
  pr.choose("Run one more round");
  await expect(pr.hedge(...overrideStart)).rejects.toThrow("Not recorded");

  hub.state.hub = "down";
  await expect(finishRound(pr)).rejects.toThrow("Run the same command again once the hub is back");
  expect(existsSync(join(pr.pullRequest, "reviews/1/findings.md"))).toBe(false);
  hub.state.hub = "up";
  expect((await finishRound(pr)).code).toBe(0);
  expect((await pr.decide("list", "--pr", "example/product#42")).output).toContain(`[${roundDecision(pr)}]`);
});

const listedDecisions = async (pr: Checkout) => (await pr.decide("list", "--pr", "example/product#42")).output.split("\n").filter((line) => line.startsWith("- "));
const hubLines = (remote: string) => readFileSync(join(remote, ".local/state/hedge/decisions.jsonl"), "utf8").trim().split("\n").filter((line) => JSON.parse(line).type !== "mode");

test("a second command on a round that a running command works on stops and names that process, and runs once that command ends", async () => {
  const pr = await checkout();
  await pr.commit("feature.txt", "new\n");
  const hub = hubAt(pr, "stalls on appends");
  pr.choose("Run one more round");
  const first = pr.hedge(...overrideStart);
  await hub.appendStalled;
  hub.state.hub = "up";

  const round = join(pr.pullRequest, "reviews/1");
  await expect(pr.hedge(...overrideStart)).rejects.toThrow(`Process ${process.pid}, another hedge proof command, works on ${round} and holds its lock ${join(round, "round.lock")}. Wait for it to end, then run this command again`);
  await expect(finishRound(pr)).rejects.toThrow(`Process ${process.pid}`);
  hub.releaseAppends();
  await expect(first).rejects.toThrow("Not recorded");

  expect((await pr.hedge(...overrideStart)).code).toBe(0);
  expect((await finishRound(pr)).code).toBe(0);
  expect(await listedDecisions(pr)).toEqual([expect.stringContaining(`[${roundDecision(pr)}]`)]);
});

test("a round whose command died is taken over: the same command records its decision and goes on", async () => {
  const pr = await checkout();
  await pr.commit("feature.txt", "new\n");
  const hub = hubAt(pr, "stalls on appends");
  pr.choose("Run one more round");
  void pr.hedgeAs(await exitedPid(), ...overrideStart);
  await hub.appendStalled;
  hub.state.hub = "up";

  const started = await pr.hedge(...overrideStart);
  expect(started.code).toBe(0);
  expect(JSON.parse(started.output)).toMatchObject({ round: 1, id: "1" });
  expect((await finishRound(pr)).code).toBe(0);
  expect(await listedDecisions(pr)).toEqual([expect.stringContaining(`[${roundDecision(pr)}]`)]);
});

test("a lock file that a crashed command left empty holds the round only for a short grace, then the same command takes it over", async () => {
  const pr = await checkout();
  await pr.commit("feature.txt", "new\n");
  const hub = hubAt(pr, "drops appends");
  pr.choose("Run one more round");
  await expect(pr.hedge(...overrideStart)).rejects.toThrow("Not recorded");
  hub.state.hub = "up";
  const round = join(pr.pullRequest, "reviews/1");
  const lock = join(round, "round.lock");
  writeFileSync(lock, "");
  utimesSync(lock, pr.clock.now, pr.clock.now);

  await expect(pr.hedge(...overrideStart)).rejects.toThrow(`Another hedge proof command works on ${round} and holds its lock ${lock}. Wait for it to end, then run this command again`);
  const crashed = new Date(pr.clock.now.getTime() - 120_000);
  utimesSync(lock, crashed, crashed);
  expect((await pr.hedge(...overrideStart)).code).toBe(0);
  expect((await finishRound(pr)).code).toBe(0);
  expect(await listedDecisions(pr)).toEqual([expect.stringContaining(`[${roundDecision(pr)}]`)]);
});

test("a round whose holder's process id now names a process that started later is taken over", async () => {
  const pr = await checkout();
  await pr.commit("feature.txt", "new\n");
  const hub = hubAt(pr, "stalls on appends");
  pr.choose("Run one more round");
  const first = pr.hedge(...overrideStart);
  await hub.appendStalled;
  hub.state.hub = "up";

  pr.startTimes.set(process.pid, "Mon Nov  2 08:00:00 2026");
  const started = await pr.hedge(...overrideStart);
  expect(started.code).toBe(0);
  expect(JSON.parse(started.output)).toMatchObject({ round: 1, id: "1" });
  hub.releaseAppends();
  await first.catch(() => undefined);
  expect((await finishRound(pr)).code).toBe(0);
  expect(await listedDecisions(pr)).toEqual([expect.stringContaining(`[${roundDecision(pr)}]`)]);
});

test("review-finish and --wait on a round that is not reserved say so", async () => {
  const pr = await checkout();
  await pr.commit("feature.txt", "new\n");
  writeFileSync(join(pr.repository, "findings.md"), "No findings.\n");
  await expect(pr.hedge("review-finish", "--round", "3", "--reviewer", "gpt-6.1-sol", "findings.md")).rejects.toThrow("Review round 3 is not reserved. Reserve it with review-start first");
  await expect(pr.hedge("review", "--wait", "--round", "3")).rejects.toThrow("Review round 3 is not reserved. Reserve it with review-start first");
});

test("while the hub is down, a round at an older commit whose decision is not recorded keeps its reservation, and a review at the pinned level that records no decision still runs", async () => {
  const pr = await checkout();
  await pr.commit("feature.txt", "new\n");
  await pr.hedge("require", "--none", "--reason", "docs only");
  const reviewed = await reviewHeadFixed(pr, "feature.txt:1", "new");
  await pr.commit("feature.txt", "newer\n");
  const hub = hubAt(pr, "drops appends");
  pr.choose("Run one more round");
  await expect(pr.hedge("review-start", "--scope", "final", "--base", reviewed, "--override", `2026-10-25 "Run one more round"`)).rejects.toThrow("Not recorded");
  const stranded = readFileSync(join(pr.pullRequest, "reviews/final-1/round.json"), "utf8");
  const head = await pr.commit("feature.txt", "newest\n");
  hub.state.hub = "down";
  fakeModel(pr, "REVIEWER", "No findings.");

  const review = await pr.hedge("review", "--scope", "fixes", "--base", reviewed);
  expect(review.code).toBe(0);
  expect(reviewJson(review.output)).toMatchObject({ round: 2, id: "2" });
  expect(JSON.parse(readFileSync(join(pr.pullRequest, "reviews/2/round.json"), "utf8"))).toMatchObject({ commit: head });
  expect(readFileSync(join(pr.pullRequest, "reviews/final-1/round.json"), "utf8")).toBe(stranded);
});

test("a rerun whose decision is already in the ledger appends it no second time", async () => {
  const pr = await checkout();
  await pr.commit("feature.txt", "new\n");
  const hub = hubAt(pr, "stalls after it lands an append");
  pr.choose("Run one more round");
  void pr.hedgeAs(await exitedPid(), ...overrideStart);
  await hub.appendStalled;
  hub.state.hub = "up";

  expect((await pr.hedge(...overrideStart)).code).toBe(0);
  expect((await finishRound(pr)).code).toBe(0);
  expect(hubLines(hub.remote).map((line) => JSON.parse(line).decision.id)).toEqual([roundDecision(pr)]);
});

test("a late command that marks the round recorded keeps the reviewer that review-finish saved", async () => {
  const pr = await checkout();
  await pr.commit("feature.txt", "new\n");
  const hub = hubAt(pr, "stalls after it lands an append");
  pr.choose("Run one more round");
  const late = pr.hedgeAs(await exitedPid(), ...overrideStart);
  await hub.appendStalled;
  hub.state.hub = "up";
  expect((await finishRound(pr)).code).toBe(0);

  hub.releaseAppends();
  expect((await late).code).toBe(0);
  expect((await pr.hedge("show")).output.split("\n")).toEqual([
    expect.stringMatching(/^round 1 on \w+: finished by gpt-6\.1-sol, saved by the author: /),
    `decided by 👤 decision ${roundDecision(pr)}`,
  ]);
});

test("a round whose decision never reached the ledger, reserved for an older commit, gives way to the next round", async () => {
  const pr = await checkout();
  await pr.commit("feature.txt", "new\n");
  const hub = hubAt(pr, "drops appends");
  pr.choose("Run one more round");
  await expect(pr.hedge(...overrideStart)).rejects.toThrow("Not recorded");
  const fixed = await pr.commit("feature.txt", "newer\n");
  hub.state.hub = "up";

  const started = await pr.hedge(...overrideStart);
  expect(started.code).toBe(0);
  expect(JSON.parse(started.output)).toMatchObject({ round: 1, id: "1" });
  expect((await finishRound(pr)).code).toBe(0);
  expect((await pr.hedge("show")).output).toContain(`round 1 on ${fixed.slice(0, 7)}: finished by gpt-6.1-sol`);
  expect(await listedDecisions(pr)).toEqual([expect.stringContaining(`[${roundDecision(pr)}]`)]);
});

test("a plain yes accepts a gap only when its question asks to accept that gap", async () => {
  const pr = await checkout();
  await owing(pr, "prod-shape");
  pr.choose("Yes", "Keep the prod-shape gap on example/product#42 owed?");
  await expect(acceptGap(pr, "prod-shape")).rejects.toThrow(`The user chose "Yes" to a question that does not ask "Accept the prod-shape gap?"`);
  expect((await pr.hedge("gate")).code).toBe(3);
});

test("an agent's acceptance that lapses under real evidence at HEAD is no lapse the gate prints", async () => {
  const pr = await checkout();
  inMode(pr, "auto");
  pr.pullRequestState({ body: graded("non-critical") });
  await owing(pr, "prod-shape");
  await agent(pr, "prod-shape");
  pr.pullRequestState({ body: graded("critical") });
  writeFileSync(join(pr.repository, "rows.log"), "$ psql -c 'select 1'\n1\nexit=0\n");
  await pr.hedge("save", "--kind", "prod-shape", join(pr.repository, "rows.log"));
  const gate = await pr.hedge("gate");
  expect(gate.code).toBe(0);
  expect(gate.output).not.toContain("lapsed");
});

test("gate --json prints the proof summary: each owed kind's state with its accepting decision, the tier, and the lapsed and voided ids; the gate prints its lines from it", async () => {
  const pr = await checkout();
  inMode(pr, "auto");
  const earlier = await pr.commit("feature.txt", "first\n");
  writeFileSync(join(pr.repository, "diff.log"), "old and new output match on 200 rows");
  await pr.hedge("save", "--kind", "shadow-diff", "diff.log");
  const head = await pr.commit("feature.txt", "second\n");
  await pr.hedge("save", "--kind", "shadow-diff", "--reuse-from", earlier.slice(0, 8), "--reason", "The later commit only renames a variable");
  await pr.hedge("require", "--kinds", "live-run,ui-walk,prod-shape,cross-version,shadow-diff,post-deploy-watch");
  writeFileSync(join(pr.repository, "run.log"), "sent 1 email, delivered");
  await pr.hedge("save", "--kind", "live-run", "run.log");
  await pr.hedge("gap", "--kind", "prod-shape", "--reason", "No production read access");
  await pr.hedge("gap", "--kind", "cross-version", "--reason", "No older client to run");
  await reviewHead(pr);
  pr.chooseGap("prod-shape", "No production read access");
  const users = idIn((await acceptGap(pr, "prod-shape")).output);
  pr.pullRequestState({ body: graded("non-critical") });
  const lapsed = idIn((await agent(pr, "cross-version")).output);
  const voided = idIn((await agent(pr, "ui-walk")).output);
  await pr.decide("void", voided, "--reason", "HEAD now changes the UI");
  pr.pullRequestState({ body: graded("critical") });
  pr.chooseGap("cross-version", "No older client to run", "Keep the gap open");
  const kept = idIn((await acceptGap(pr, "cross-version", "--keep-owed")).output);

  const json = await pr.hedge("gate", "--json");
  expect(json.code).toBe(1);
  const summary = JSON.parse(json.output);
  expect(summary).toMatchObject({ repository: "example/product", pr: 42, commit: head, tier: "critical", reviewLevel: "medium", code: 1, lapsed: [lapsed], voided: [voided] });
  expect(summary.kinds.map(({ line: _, ...kind }: { line: string }) => kind)).toEqual([
    { kind: "live-run", state: "ran", commit: head, directory: expect.stringContaining("live-run") },
    { kind: "ui-walk", state: "missing" },
    { kind: "prod-shape", state: "gap", accepted: true, gap: { commit: head, reason: "No production read access", accepted: { by: "the user", mark: "👤", id: users }, text: `accepted by 👤 decision ${users} (2026-10-25 "Accept the gap")` } },
    { kind: "cross-version", state: "gap", accepted: false, gap: { commit: head, reason: "No older client to run", lapsed: { id: lapsed, reason: `the user keeps it owed, decision ${kept}` }, text: `not accepted (🤖 decision ${lapsed} lapsed: the user keeps it owed, decision ${kept})` } },
    { kind: "shadow-diff", state: "reused", from: earlier, reason: "The later commit only renames a variable", directory: expect.stringContaining("shadow-diff") },
    { kind: "post-deploy-watch", state: "pending" },
  ]);
  expect(summary.review).toMatchObject({ state: "covered", unanswered: [] });
  expect(summary.head).toMatchObject({ state: "pushed" });
  expect(summary.ci).toMatchObject({ state: "green" });

  const gate = await pr.hedge("gate");
  expect(gate.code).toBe(1);
  const lines = [summary.owed.line, ...summary.kinds.map((kind: { line: string }) => kind.line), summary.review.line, summary.head.line, summary.ci.line, summary.lapsedLine].filter(Boolean);
  expect(gate.output.split("\n")).toEqual(["Review level: medium (derived: merge-risk grade medium, Tier non-critical, pinned at the PR's first read)", ...lines, `gate: fail (exit 1): ${lineOf(gate.output, "ui-walk:")}`]);
  expect(lineOf(gate.output, "cross-version:")).toBe(`cross-version: gap from ${head.slice(0, 7)}, not accepted (🤖 decision ${lapsed} lapsed: the user keeps it owed, decision ${kept}): No older client to run`);
});

const ledgerFile = (pr: Checkout) => join(pr.home, ".local/state/hedge/decisions.jsonl");

test("the user reverses an agent decision with their words in the thread: it prints as 👤 with the replaced answer struck through, and counts no more", async () => {
  const pr = await checkout();
  inMode(pr, "auto");
  pr.pullRequestState({ body: graded("non-critical") });
  await owing(pr, "prod-shape");
  const id = idIn((await agent(pr, "prod-shape")).output);
  expect((await pr.hedge("gate")).code).toBe(0);
  pr.say("No, run the prod-shape proof");

  await expect(pr.decide("reverse", id, "--words", `2026-10-25 "Words they never typed"`, "--thread", "thread-1")).rejects.toThrow(`"words they never typed" is not in a message of the user's in thread thread-1`);
  const reversed = await pr.decide("reverse", id, "--words", `2026-10-25 "No, run the prod-shape proof"`, "--thread", "thread-1");
  expect(reversed.code).toBe(0);
  const line = `- 👤 **Accept the prod-shape gap?** 2026-10-25 "No, run the prod-shape proof" (reversed 2026-10-25 from ~~🤖 Accept it Rejected: Ask the user.~~) (the user, proof-gap, thread thread-1) [${id}]`;
  expect(reversed.output).toBe(line);

  const gate = await pr.hedge("gate");
  expect(gate.code).toBe(3);
  expect(lineOf(gate.output, "prod-shape:")).toEndWith(", not accepted: No sandbox");
  expect((await pr.decide("list", "--live")).output).toBe("No decisions.");
  expect((await pr.decide("list")).output).toBe(line);
  await expect(pr.decide("reverse", id, "--words", `2026-10-25 "No, run the prod-shape proof"`, "--thread", "thread-1")).rejects.toThrow(`Decision ${id} is already reversed`);

  const olderReader = readFileSync(ledgerFile(pr), "utf8").trim().split("\n").map((text) => JSON.parse(text) as LedgerEvent).filter((event) => event.type === "decide" || event.type === "void");
  expect(fold(olderReader).find((decision) => decision.id === id)?.voided).toBeDefined();
});

test("a reversal takes only the user's own words in the T3 app, never a GitHub comment, which agents also post as the user", async () => {
  const pr = await checkout();
  inMode(pr, "auto");
  pr.pullRequestState({ body: graded("non-critical") });
  await owing(pr, "prod-shape");
  const id = idIn((await agent(pr, "prod-shape")).output);
  const reverse = (words = `2026-10-25 "Reverse that one"`) => pr.decide("reverse", id, "--words", words, "--thread", "thread-1");

  pr.githubComment(123, "the-user", "Reverse that one", "2026-10-25T13:00:00Z");
  await expect(pr.decide("reverse", id, "--words", `2026-10-25 "Reverse that one"`, "--comment", "https://github.com/example/product/pull/42#issuecomment-123")).rejects.toThrow("Unknown option --comment");
  await expect(pr.decide("reverse", id, "--words", `2026-10-25 "Reverse that one"`)).rejects.toThrow("Pass --thread with the T3 thread where the user reversed it");
  await expect(reverse(`2026-10-25 "***"`)).rejects.toThrow("Quote the user's words with the date they wrote them");
  await expect(reverse()).rejects.toThrow(`"reverse that one" is not in a message of the user's in thread thread-1`);
  expect((await pr.hedge("gate")).code).toBe(0);

  pr.clock.now = new Date("2026-10-25T13:00:00Z");
  pr.say("Reverse that one");
  expect((await reverse()).output).toStartWith(`- 👤 **Accept the prod-shape gap?** 2026-10-25 "Reverse that one" (reversed 2026-10-25 from ~~🤖 Accept it`);
  expect((await pr.hedge("gate")).code).toBe(3);
});
async function reviewPr(pr: Checkout, n: number) {
  fakeModel(pr, "REVIEWER", clean);
  const target = ["--repo", "example/product", "--pr", String(n)];
  await pr.hedge("review", "--lens", "correctness", ...target);
  expect((await pr.hedge("review", "--wait", ...target)).code).toBe(0);
}

test("the end-of-run report prints its six sections in order: still yours, narrow-grant merges, decisions, proofs, review and skipped proofs, side fixes", async () => {
  const pr = await checkout();
  const head = await pr.commit("feature.txt", "new\n");
  const rollouts = join(pr.home, "rollouts.jsonl");
  pr.env.HEDGE_SETTINGS = JSON.stringify({ ...settings, "orchestration.rolloutLog": rollouts });
  inMode(pr, "auto");
  for (const n of [5, 41, 42, 43]) pr.pullRequestState({ number: n, body: graded("non-critical") });

  await pr.hedge("require", "--kinds", "live-run,prod-shape,shadow-diff", "--repo", "example/product", "--pr", "41");
  await reviewPr(pr, 41);
  await pr.hedge("gap", "--kind", "shadow-diff", "--reason", "No old output to diff", "--repo", "example/product", "--pr", "41");
  writeFileSync(join(pr.repository, "run.log"), "sent 1 email, delivered");
  await pr.hedge("save", "--kind", "live-run", "run.log", "--repo", "example/product", "--pr", "41");
  await pr.hedge("gap", "--kind", "prod-shape", "--reason", "No production read access", "--repo", "example/product", "--pr", "41");
  pr.chooseGap("prod-shape", "No production read access", "Accept the gap", 41);
  const users = idIn((await pr.decide("record", "--mark", "👤", "--class", "proof-gap", "--kind", "prod-shape", "--pr", "example/product#41")).output);
  pr.githubComment(9, "the-user", "Proofs at HEAD: live-run passed.", "2026-10-25T12:00:00Z", 41);
  await pr.hedge("receipt", "--comment", "https://github.com/example/product/pull/41#issuecomment-9", "--repo", "example/product", "--pr", "41");
  pr.pullRequestState({ number: 41, merged: true });

  await pr.hedge("require", "--kinds", "prod-shape,cross-version");
  await reviewPr(pr, 42);
  await pr.hedge("gap", "--kind", "prod-shape", "--reason", "No sandbox");
  await pr.hedge("gap", "--kind", "cross-version", "--reason", "No older client to run");
  const lapsed = idIn((await agent(pr, "cross-version")).output);
  const reversed = idIn((await pr.decide("record", "--mark", "🤖", "--class", "design", "--pr", "example/product#42", "--question", "Where does the parser go?", "--answer", "A new module", "--rejected", "The shared parser", "--reason", "Smaller diff")).output);
  pr.say("Use the shared parser");
  await pr.decide("reverse", reversed, "--words", `2026-10-25 "Use the shared parser"`, "--thread", "thread-1");
  await expect(pr.decide("record", "--mark", "🤖", "--class", "design", "--pr", "example/product#42", "--question", "q", "--answer", "a", "--rejected", "r", "--reason", "why", "--link", "t3-thread://elsewhere")).rejects.toThrow("--link belongs to a scope decision");
  const side = idIn((await pr.decide("record", "--mark", "🤖", "--class", "scope", "--pr", "example/product#42", "--question", "Fix the flaky clock test on the side?", "--answer", "Yes, in its own thread", "--rejected", "Leave it", "--reason", "It fails one run in ten", "--link", "t3-thread://side-fix")).output);
  pr.env.T3CODE_THREAD_ID = "other-thread";
  inMode(pr, "auto");
  const lane = pr.t3.threads;
  pr.t3.threads = async () => [{ id: "other-thread", title: "other-thread", projectId: "product", status: "idle" }];
  await pr.decide("record", "--mark", "🤖", "--class", "design", "--pr", "example/other#5", "--question", "Another lane's choice?", "--answer", "Theirs", "--rejected", "Ours", "--reason", "Not this lane");
  pr.env.T3CODE_THREAD_ID = "thread-1";
  pr.t3.threads = lane;
  pr.chooseGap("judge", "The judge times out", "Yes", 41);
  const recommended = idIn((await pr.decide("record", "--mark", "👍", "--class", "proof-gap", "--kind", "judge", "--pr", "example/product#41")).output);
  pr.chooseGap("prod-shape", "A side PR without a sandbox", "Accept the gap", 45);
  const inThread = idIn((await pr.decide("record", "--mark", "👤", "--class", "proof-gap", "--kind", "prod-shape", "--pr", "example/product#45")).output);
  pr.pullRequestState({ number: 42, body: graded("critical (a migration)") });
  pr.chooseGap("cross-version", "No older client to run", "Keep the gap open");
  const kept = idIn((await acceptGap(pr, "cross-version", "--keep-owed")).output);

  await pr.hedge("require", "--none", "--reason", "docs only", "--repo", "example/product", "--pr", "43");
  await reviewPr(pr, 43);
  expect((await pr.hedge("gate", "--repo", "example/product", "--pr", "43")).code).toBe(0);
  expect((await pr.hedge("gate", "--landed", "--repo", "example/product", "--pr", "41")).code).toBe(3);
  expect((await pr.hedge("gate", "--repo", "example/product", "--pr", "42")).code).toBe(3);
  pr.pendingCards.add("thread-1");
  writeFileSync(rollouts, [
    { at: "2026-10-25T09:00:00Z", repo: "example/product", pr: 41, stage: "merged", state: "done", note: "standing merge: narrow grant, card" },
    { at: "2026-10-25T09:05:00Z", repo: "example/product", pr: 44, stage: "merged", state: "done", note: "standing merge: narrow grant" },
    { at: "2026-10-25T09:10:00Z", repo: "example/product", pr: 42, stage: "deployed", state: "done", note: "standing merge: narrow grant" },
    { at: "2026-10-25T09:15:00Z", repo: "example/product", pr: 43, stage: "merged", state: "done", note: "the user's merge word" },
    { at: "yesterday morning", repo: "example/product", pr: 42, stage: "merged", state: "done", note: "standing merge: narrow grant" },
  ].map((line) => JSON.stringify(line)).join("\n") + "\n");

  const printed = await pr.decide("report", "--pr", "example/product#41", "--pr", "https://github.com/example/product/pull/42", "--pr", "example/product#43", "--thread", "thread-1");
  expect(printed.code).toBe(0);
  const report = printed.output.split("\n");
  expect(report[0]).toBe("## End-of-run report: example/product#41, example/product#42, example/product#43");
  expect(report.filter((line) => line.startsWith("### "))).toEqual(["### Still yours", "### Merged under the narrow grant", "### Decisions", "### Proofs", "### Review and skipped proofs", "### Side fixes started"]);
  const section = (heading: string) => { const from = report.indexOf(heading) + 1; const to = report.findIndex((line, index) => index >= from && line.startsWith("### ")); return report.slice(from, to < 0 ? undefined : to).filter(Boolean); };

  expect(section("### Still yours")).toEqual([
    "- **Blocker:** example/product#42 is critical at HEAD and its prod-shape gap is not accepted: No sandbox.",
    `- **Blocker:** example/product#42 is critical at HEAD and its cross-version gap is not accepted: No older client to run (🤖 decision ${lapsed} lapsed: the user keeps it owed, decision ${kept}).`,
    "- A question card waits for your answer in thread thread-1.",
    `- example/product#41: its proofs are not shown to pass at HEAD ${head.slice(0, 7)} as read now (gate exit 3). Run hedge proof gate --landed in its checkout to see why.`,
    "- Merge example/product#43: its proofs pass, and it waits on your merge word.",
  ]);
  expect(section("### Merged under the narrow grant")).toEqual(["- example/product#41 merged 2026-10-25 09:00 UTC (standing merge: narrow grant, card)", "- example/product#42 merged at an unknown time (standing merge: narrow grant)"]);
  const decisions = section("### Decisions");
  expect(decisions.map((line) => [line.slice(2, 4).trim(), idIn(line)])).toEqual([["👤", users], ["👤", reversed], ["👤", inThread], ["👤", kept], ["👍", recommended], ["🤖", lapsed], ["🤖", side]]);
  expect(decisions[1]).toContain("(reversed 2026-10-25 from ~~🤖 A new module Rejected: The shared parser.~~)");
  const short = head.slice(0, 7);
  expect(section("### Proofs")).toEqual([
    "| PR | Ran | Deferred | Voided | Receipt |",
    "| --- | --- | --- | --- | --- |",
    `| example/product#41 | live-run at ${short} | judge: not run at HEAD | none | [receipt](https://github.com/example/product/pull/41#issuecomment-9) |`,
    `| example/product#42 | none | judge: not run at HEAD | ${lapsed} lapsed; ${reversed} reversed | none yet |`,
    "| example/product#43 | none owed (docs only) | none | none | none yet |",
  ]);
  expect(section("### Review and skipped proofs")).toEqual([
    "| PR | Review rounds | Production lines | Skipped proofs |",
    "| --- | --- | --- | --- |",
    `| example/product#41 | 1 round | 1 → 1 (×1.0) | prod-shape: No production read access (👤 the user ${users}); shadow-diff: No old output to diff (not accepted) |`,
    "| example/product#42 | 1 round | 1 → 1 (×1.0) | prod-shape: No sandbox (not accepted); cross-version: No older client to run (not accepted) |",
    "| example/product#43 | 1 round | 1 → 1 (×1.0) | none |",
  ]);
  expect(section("### Side fixes started")).toEqual([`- Fix the flaky clock test on the side? Yes, in its own thread: t3-thread://side-fix [${side}]`]);

  pr.env.HEDGE_SETTINGS = JSON.stringify(settings);
  const unlogged = (await pr.decide("report", "--pr", "example/product#41")).output.split("\n");
  expect(unlogged[unlogged.indexOf("### Merged under the narrow grant") + 1]).toBe("- No rollout log: the setting orchestration.rolloutLog is empty, so merges under the grant are unknown.");
});

test("a reversal refuses the user's keep-owed: only their acceptance lifts it", async () => {
  const pr = await checkout();
  await owing(pr, "prod-shape");
  pr.chooseGap("prod-shape", "No sandbox", "Keep the gap open");
  const kept = idIn((await acceptGap(pr, "prod-shape", "--keep-owed")).output);
  pr.say("Drop that, the gap is fine");

  await expect(pr.decide("reverse", kept, "--words", `2026-10-25 "Drop that, the gap is fine"`, "--thread", "thread-1")).rejects.toThrow(`Decision ${kept} keeps the gap owed, and only the user lifts it`);
  expect((await pr.decide("list", "--live")).output).toContain(kept);
  expect((await pr.hedge("gate")).code).toBe(3);
});

test("a reversal takes the time the user wrote their words, not the time the agent records it", async () => {
  const pr = await checkout();
  inMode(pr, "auto");
  pr.pullRequestState({ body: graded("non-critical") });
  const design = (question: string) => pr.decide("record", "--mark", "🤖", "--class", "design", "--pr", "example/product#42", "--question", question, "--answer", "Keep one module", "--rejected", "Split it", "--reason", "Small change");
  pr.clock.now = new Date("2026-08-25T10:00:00Z");
  const id = idIn((await design("Where does the parser go?")).output);
  pr.clock.now = new Date("2026-09-01T10:00:00Z");
  pr.say("Wrong call");
  pr.clock.now = new Date("2026-10-25T10:00:00Z");

  expect((await pr.decide("reverse", id, "--words", `2026-09-01 "Wrong call"`, "--thread", "thread-1")).output).toContain("(reversed 2026-09-01 from ~~🤖 Keep one module");
});

test("a reversal fails unless it is in the ledger when Hedge reads it back", async () => {
  const pr = await checkout();
  inMode(pr, "auto");
  pr.pullRequestState({ body: graded("non-critical") });
  const { state } = hubAt(pr);
  inMode(pr, "auto");
  const design = (question: string) => pr.decide("record", "--mark", "🤖", "--class", "design", "--pr", "example/product#42", "--question", question, "--answer", "Keep one module", "--rejected", "Split it", "--reason", "Small change");
  const ids = [idIn((await design("Where does the parser go?")).output), idIn((await design("Where does the printer go?")).output), idIn((await design("Where does the report go?")).output)];
  pr.say("Wrong call");
  await pr.decide("reverse", ids[0]!, "--words", `2026-10-25 "Wrong call"`, "--thread", "thread-1");

  state.hub = "drops appends";
  pr.say("Also wrong");
  await expect(pr.decide("reverse", ids[1]!, "--words", `2026-10-25 "Also wrong"`, "--thread", "thread-1")).rejects.toThrow("Not recorded: the event is not in the decision ledger when Hedge reads it back");
  expect((await pr.decide("list", "--live")).output).toContain(ids[1]);

  state.hub = "up";
  expect((await pr.decide("reverse", ids[1]!, "--words", `2026-10-25 "Also wrong"`, "--thread", "thread-1")).output).toContain("(reversed 2026-10-25 from");
});

test("report --lane reads the lane's revoke lines and late puts from the hub's secret log, under still yours and in their own section", async () => {
  const pr = await checkout();
  const { remote } = hubAt(pr);
  mkdirSync(join(remote, ".config/hedge"), { recursive: true });
  writeFileSync(join(remote, ".config/hedge/machine.json"), JSON.stringify({ role: "hub" }));
  mkdirSync(join(remote, ".local/share/hedge/engine"), { recursive: true });
  writeFileSync(join(remote, ".local/share/hedge/engine/hedge"), `shift\nHEDGE_SETTINGS={} HEDGE_HANDLERS={} exec bun ${JSON.stringify(join(import.meta.dir, "../../hub/commands/secret.ts"))} "$@"\n`);
  const put = (id: string, name: string, at: string, why: string, lane: string, revoke?: string) => ({ type: "put", id, name, at, why, storeExpiresAt: "2026-10-31T09:00:00.000Z", machine: "box-a", lane, env: "STRIPE_KEY", ...revoke ? { revoke } : {} });
  mkdirSync(join(remote, ".local/state/hedge"), { recursive: true });
  writeFileSync(join(remote, ".local/state/hedge/secrets.jsonl"), [
    put("p-000000000001", "stripe-test", "2026-10-24T09:00:00.000Z", "intake", "example/tickets#401", "https://example.com/revoke/old"),
    put("p-000000000002", "stripe-test", "2026-10-25T09:00:00.000Z", "expired", "example/tickets#401", "https://example.com/revoke/new"),
    put("p-000000000003", "mail-test", "2026-10-25T11:00:00.000Z", "missed", "example/tickets#401"),
    put("p-000000000004", "other-test", "2026-10-25T11:00:00.000Z", "missed", "example/tickets#402", "https://example.com/revoke/b"),
  ].map((event) => JSON.stringify(event)).join("\n") + "\n");
  const report = (await pr.decide("report", "--pr", "example/product#43", "--lane", "example/tickets#401")).output.split("\n");
  expect(report.filter((line) => line.startsWith("### "))).toEqual(["### Still yours", "### Late secret puts", "### Merged under the narrow grant", "### Decisions", "### Proofs", "### Review and skipped proofs", "### Side fixes started"]);
  const section = (heading: string) => { const from = report.indexOf(heading) + 1; return report.slice(from, report.findIndex((line, index) => index >= from && line.startsWith("### "))).filter(Boolean); };
  expect(section("### Still yours").at(-1)).toBe("- Revoke stripe-test (lane example/tickets#401): https://example.com/revoke/new");
  expect(section("### Late secret puts")).toEqual(["- stripe-test put 2026-10-25 09:00 UTC, why expired.", "- **Miss:** mail-test put 2026-10-25 11:00 UTC, why missed."]);
  expect((await pr.decide("report", "--pr", "example/product#43", "--lane", "example/tickets#403")).output).toContain("### Late secret puts\nNone.");
  expect((await pr.decide("report", "--pr", "example/product#43")).output).not.toContain("### Late secret puts");
});

test("a review round an agent decided in mode auto while the hub dropped it is not recorded while the thread reads as mode supervised, and is kept for a later read", async () => {
  const pr = await checkout();
  inMode(pr, "auto");
  await pr.commit("feature.txt", "new\n");
  pr.pullRequestState({ body: graded("non-critical") });
  await pr.hedge("require", "--none", "--reason", "docs only");
  const reviewed = await reviewHeadFixed(pr, "feature.txt:1", "new");
  await pr.commit("feature.txt", "newer\n");
  const hub = hubAt(pr, "drops appends");
  inMode(pr, "auto");
  const agentRead = ["review-start", "--scope", "final", "--base", reviewed, "--agent", "one last read"];
  await expect(pr.hedge(...agentRead)).rejects.toThrow("Not recorded");
  const round = join(pr.pullRequest, "reviews/final-1");
  expect((await pr.hedge("show", "--round", "final-1")).output).toContain("decided by 🤖 decision");

  hub.state.hub = "up";
  inMode(pr, "supervised");
  await expect(pr.hedge(...agentRead)).rejects.toThrow(`the thread runs in mode supervised (hedge mode show), where an agent decides no review round alone, so the round the agent reserved in ${round} is not recorded`);
  expect((await pr.hedge("show", "--round", "final-1")).output).toContain("decided by 🤖 decision");
  expect((await listedDecisions(pr)).filter((line) => line.includes("Run another review round"))).toEqual([]);
  inMode(pr, "auto");
  expect((await pr.hedge(...agentRead)).code).toBe(0);
  expect((await listedDecisions(pr)).filter((line) => line.includes("Run another review round"))).toHaveLength(1);
});

test("an agent's round whose decision the hub already holds is taken as recorded while T3 cannot give the thread's lineage", async () => {
  const pr = await checkout();
  inRepoMode(pr.home, "auto");
  await pr.commit("feature.txt", "new\n");
  pr.pullRequestState({ body: graded("non-critical") });
  await pr.hedge("require", "--none", "--reason", "docs only");
  const reviewed = await reviewHeadFixed(pr, "feature.txt:1", "new");
  await pr.commit("feature.txt", "newer\n");
  const hub = hubAt(pr, "stalls after it lands an append");
  inRepoMode(hub.remote, "auto");
  void pr.hedgeAs(await exitedPid(), "review-start", "--scope", "final", "--base", reviewed, "--agent", "one last read");
  await hub.appendStalled;
  hub.state.hub = "up";
  const lane = pr.t3.threads;
  pr.t3.threads = async () => { throw new Error("T3 is restarting"); };
  try {
    writeFileSync(join(pr.repository, "findings.md"), "No findings.\n");
    expect((await pr.hedge("review-finish", "--round", "final-1", "--reviewer", "gpt-6.1-sol", "findings.md")).code).toBe(0);
  } finally { pr.t3.threads = lane; }
  expect(hubLines(hub.remote)).toHaveLength(1);
});

test("in mode supervised, an agent's round whose decision the hub already holds is taken as recorded, and the round stays while the hub is down", async () => {
  const pr = await checkout();
  inMode(pr, "auto");
  await pr.commit("feature.txt", "new\n");
  pr.pullRequestState({ body: graded("non-critical") });
  await pr.hedge("require", "--none", "--reason", "docs only");
  const reviewed = await reviewHeadFixed(pr, "feature.txt:1", "new");
  await pr.commit("feature.txt", "newer\n");
  const hub = hubAt(pr, "stalls after it lands an append");
  inMode(pr, "auto");
  const agentRead = ["review-start", "--scope", "final", "--base", reviewed, "--agent", "one last read"];
  void pr.hedgeAs(await exitedPid(), ...agentRead);
  await hub.appendStalled;

  inMode(pr, "supervised");
  hub.state.hub = "down";
  await expect(pr.hedge(...agentRead)).rejects.toThrow("unreachable");
  expect((await pr.hedge("show", "--round", "final-1")).output).toContain("decided by 🤖 decision");

  hub.state.hub = "up";
  expect((await pr.hedge(...agentRead)).code).toBe(0);
  hub.state.hub = "down";
  writeFileSync(join(pr.repository, "findings.md"), "No findings.\n");
  expect((await pr.hedge("review-finish", "--round", "final-1", "--reviewer", "gpt-6.1-sol", "findings.md")).code).toBe(0);
  expect(hubLines(hub.remote)).toHaveLength(1);
});
