import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { mergeGate } from "../../guards/hooks/merge-gate.ts";
import { join } from "node:path";
import { fold, localLedger, type LedgerEvent } from "./decision-ledger.ts";
import { lastGateResult } from "./proof.ts";
import { checkout, cleanFixtures, graded, heldText, layer, ledgerDecisions, missingAt, reviewHead, settings, verdict, type Checkout } from "./proof-testing.ts";

afterEach(cleanFixtures);

const ledgerFile = (home: string) => join(home, ".local/state/hedge/decisions.jsonl");
const events = (home: string): Record<string, unknown>[] =>
  existsSync(ledgerFile(home)) ? readFileSync(ledgerFile(home), "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];

test("each gate result, a failure and a pass, lands in the decision ledger at HEAD", async () => {
  const pr = await checkout();
  await pr.commit("feature.txt", "new\n");
  await reviewHead(pr);
  const head = await pr.git("rev-parse", "HEAD");
  const failed = await pr.hedge("gate");
  expect(failed.code).toBe(1);
  expect(failed.output).not.toContain("merge gate:");
  expect(events(pr.home).filter((event) => event.type === "gate")).toEqual([expect.objectContaining({ commit: head, passed: false })]);

  await pr.hedge("require", "--none", "--reason", "docs only");
  const passed = await pr.hedge("gate");
  expect(passed.code).toBe(0);
  expect(passed.output).toContain("merge gate: pass recorded in the decision ledger");
  expect(passed.output.split("\n").at(-1)).toStartWith("gate: pass");
  expect(events(pr.home).filter((event) => event.type === "gate").at(-1)).toEqual(expect.objectContaining({ type: "gate", repository: "example/product", pr: 42, commit: head, passed: true }));
});

test("the ledger keeps a well-formed gate pass, drops a malformed one, and decisions ignore both", async () => {
  const home = join(await checkout().then((pr) => pr.home), "ledger");
  mkdirSync(join(home, ".local/state/hedge"), { recursive: true });
  const pass = { type: "gate", repository: "example/product", pr: 42, commit: "a".repeat(40), passed: true, machine: "box", at: "2026-11-16T08:00:00Z" };
  const { passed: _, ...unsure } = pass;
  const broken = [{ ...pass, commit: "abc123" }, { ...pass, pr: 0 }, { ...pass, repository: "nobody" }, { ...pass, machine: "" }, { ...pass, passed: "yes" }, unsure];
  writeFileSync(ledgerFile(home), [pass, ...broken].map((event) => JSON.stringify(event)).join("\n") + "\n");
  const read: LedgerEvent[] = await localLedger(home).read();
  expect(read).toEqual([pass as LedgerEvent]);
  expect(fold(read)).toEqual([]);
});

test("a valued option given twice is refused before anything is recorded, so a later --mark 🤖 cannot slip past the 👤 rules", async () => {
  const pr = await checkout();
  pr.chooseGap("judge", "the judge is down");
  await expect(pr.decide("record", "--mark", "👤", "--class", "proof-gap", "--kind", "judge", "--pr", "example/product#42", "--mark", "🤖", "--question", "q", "--answer", "a", "--rejected", "r", "--reason", "why"))
    .rejects.toThrow("--mark given twice");
  await expect(pr.decide("record", "--mark", "👤", "--class", "proof-gap", "--kind", "judge", "--pr", "example/product#42", "--thread", "a", "--thread", "b")).rejects.toThrow("--thread given twice");
  expect(ledgerDecisions(pr)).toEqual([]);
});

test("a gate override is the user's 👤 answer for one PR at one full head, with the incident and why", async () => {
  const pr = await checkout();
  const head = "a".repeat(40);
  const override = (...args: string[]) => pr.decide("record", "--class", "merge", "--kind", "gate-override", "--pr", "example/product#42", ...args);
  await expect(override("--mark", "🤖", "--condition", `${head}: incident fix now`, "--question", "q", "--answer", "a", "--rejected", "r", "--reason", "x")).rejects.toThrow("An agent never overrides the merge gate");
  await expect(override("--mark", "👍", "--condition", `${head}: incident fix now`)).rejects.toThrow("--mark 👤");
  await expect(override("--mark", "👤")).rejects.toThrow("full 40-character head sha");
  await expect(override("--mark", "👤", "--condition", "abc123: incident fix now")).rejects.toThrow("full 40-character head sha");
  await expect(override("--mark", "👤", "--pr", "example/product#41", "--condition", `${head}: incident fix now`)).rejects.toThrow("one --pr");
  await expect(pr.decide("record", "--mark", "👤", "--class", "merge", "--kind", "ci", "--pr", "example/product#42")).rejects.toThrow("only --kind gate-override");
  expect(ledgerDecisions(pr)).toEqual([]);

  pr.choose("Keep the gate closed", `Merge example/product#42 at ${head} without a gate pass (gate-override)? The incident cannot wait.`);
  await expect(override("--mark", "👤", "--condition", `${head}: incident fix, the judge is down`)).rejects.toThrow('not "Override the gate"');
  pr.choose("Override the gate", `Merge example/product#42 at ${"b".repeat(40)} without a gate pass (gate-override)? The incident cannot wait.`);
  await expect(override("--mark", "👤", "--condition", `${head}: incident fix, the judge is down`)).rejects.toThrow(`does not name the head ${head}`);
  expect(ledgerDecisions(pr)).toEqual([]);

  pr.choose("Override the gate", `Merge example/product#42 at ${head} without a gate pass (gate-override)? The incident cannot wait.`);
  const recorded = await override("--kind", "gate-override", "--mark", "👤", "--condition", `${head}: incident fix, the judge is down`);
  expect(recorded.code).toBe(0);
  expect(ledgerDecisions(pr).at(-1)).toMatchObject({ class: "merge", mark: "👤", scope: { prs: ["example/product#42"], kinds: ["gate-override", "gate-override"], condition: `${head}: incident fix, the judge is down` } });
});

const standingOrderQuestion = "Standing order (standing-order) for example/maps#7 until its milestone: may this T3 thread merge every PR it merges on your word, gaps an agent accepted included?";

test("record refuses a standing order", async () => {
  const pr = await checkout();
  pr.choose("Merge on your own", standingOrderQuestion);
  await expect(pr.decide("record", "--mark", "👤", "--class", "merge", "--kind", "standing-order", "--pr", "example/maps#7")).rejects.toThrow("A merge decision takes only --kind gate-override");
  expect(ledgerDecisions(pr)).toEqual([]);
});

test("an old standing-order row lists as the user's answer it was", async () => {
  const pr = await checkout();
  const order = { id: "d-order", at: "2026-10-25T10:00:00.000Z", class: "merge", mark: "👤", question: standingOrderQuestion, answer: '2026-10-25 "Merge on your own"', scope: { prs: ["example/maps#7"], kinds: ["standing-order"] }, where: { thread: "mcp:thread-1", message: "m-order", machine: "hub" } };
  mkdirSync(join(pr.home, ".local/state/hedge"), { recursive: true });
  writeFileSync(ledgerFile(pr.home), `${JSON.stringify({ type: "decide", decision: order })}\n`);
  const listed = await pr.decide("list", "--class", "merge", "--live");
  expect(listed.code).toBe(0);
  expect(listed.output).toBe(`- 👤 **${standingOrderQuestion}** 2026-10-25 "Merge on your own" (the user, merge, thread mcp:thread-1) [d-order]`);
});
test("a gate run that throws after a pass at the same head is shared, so another machine's merge gate refuses the merge", async () => {
  const pr = await checkout();
  await pr.commit("feature.txt", "new\n");
  await reviewHead(pr);
  await pr.hedge("require", "--none", "--reason", "docs only");
  const head = await pr.git("rev-parse", "HEAD");
  const other = join(tmpdir(), `merge-gate-other-${process.pid}-${Date.now()}`);
  mkdirSync(join(other, ".local/state/hedge"), { recursive: true });
  writeFileSync(join(other, ".local/state/hedge/settings.json"), "{}");
  const github = { pull: async () => ({ head, base: "main", defaultBranch: "main", open: true }), pullFor: async () => undefined };
  const mergeThere = async () => {
    writeFileSync(join(other, ".local/state/hedge/decisions.jsonl"), readFileSync(ledgerFile(pr.home), "utf8"));
    return mergeGate({ tool_name: "Bash", tool_input: { command: "gh pr merge 42 --repo example/product" }, cwd: "/" }, { home: other, env: { HEDGE_SETTINGS: undefined }, github });
  };
  try {
    expect((await pr.hedge("gate")).code).toBe(0);
    expect(await mergeThere()).toBeUndefined();
    pr.clock.now = new Date(pr.clock.now.getTime() + 60_000);
    rmSync(join(pr.home, ".agents/guides/coding-standards.md"));
    expect((await pr.hedge("gate")).code).toBe(1);
    expect((await mergeThere())?.hookSpecificOutput.permissionDecisionReason).toContain("has not passed at the head of example/product#42");
  } finally { rmSync(other, { recursive: true, force: true }); }
});

test("a gate pass from while autonomy was end lets a merge through only while it is still end, here and on another machine", async () => {
  const pr = await checkout();
  pr.env.HEDGE_SETTINGS = JSON.stringify({ ...JSON.parse(pr.env.HEDGE_SETTINGS ?? "{}"), "pull-requests.autonomy": "end" });
  await pr.commit("feature.txt", "new\n");
  await reviewHead(pr);
  await pr.hedge("require", "--none", "--reason", "docs only");
  const head = await pr.git("rev-parse", "HEAD");
  const github = { pull: async () => ({ head, base: "main", defaultBranch: "main", open: true }), pullFor: async () => undefined };
  const mergeOn = (home: string, autonomy: string) => mergeGate({ tool_name: "Bash", tool_input: { command: "gh pr merge 42 --repo example/product" }, cwd: "/" }, { home, env: { HEDGE_SETTINGS: JSON.stringify({ "pull-requests.autonomy": autonomy }) }, github });
  const other = join(tmpdir(), `merge-gate-end-${process.pid}-${Date.now()}`);
  mkdirSync(join(other, ".local/state/hedge"), { recursive: true });
  try {
    expect((await pr.hedge("gate")).code).toBe(0);
    expect(events(pr.home).filter((event) => event.type === "gate").at(-1)).toEqual(expect.objectContaining({ passed: true, onEnd: true }));
    writeFileSync(join(other, ".local/state/hedge/decisions.jsonl"), readFileSync(ledgerFile(pr.home), "utf8"));
    writeFileSync(ledgerFile(pr.home), "");
    for (const home of [pr.home, other]) {
      expect(await mergeOn(home, "end")).toBeUndefined();
      expect((await mergeOn(home, "ask"))?.hookSpecificOutput.permissionDecisionReason).toContain("nor a pass from while the mode let the agent decide alone, auto or full, once it is supervised again");
    }
  } finally { rmSync(other, { recursive: true, force: true }); }
});

test("a gate run that finds no mode records no failure, so the merge hook still lets the pass at the same head through", async () => {
  const pr = await checkout();
  await pr.commit("feature.txt", "new\n");
  await reviewHead(pr);
  await pr.hedge("require", "--none", "--reason", "docs only");
  const head = await pr.git("rev-parse", "HEAD");
  const other = join(tmpdir(), `merge-gate-nomode-${process.pid}-${Date.now()}`);
  mkdirSync(join(other, ".local/state/hedge"), { recursive: true });
  writeFileSync(join(other, ".local/state/hedge/settings.json"), "{}");
  const github = { pull: async () => ({ head, base: "main", defaultBranch: "main", open: true }), pullFor: async () => undefined };
  const lane = pr.t3.threads;
  try {
    expect((await pr.hedge("gate")).code).toBe(0);
    pr.t3.threads = async () => { throw new Error("T3 is restarting"); };
    const stopped = await pr.hedge("gate").then(({ output }) => output, (error: Error) => error.message);
    expect(stopped).toContain("No mode: the T3 lineage of thread thread-1 could not be read (T3 is restarting)");
    pr.t3.threads = lane;
    expect(events(pr.home).filter((event) => event.type === "gate").map((event) => event.passed)).toEqual([true]);
    writeFileSync(join(other, ".local/state/hedge/decisions.jsonl"), readFileSync(ledgerFile(pr.home), "utf8"));
    for (const home of [pr.home, other]) expect(await mergeGate({ tool_name: "Bash", tool_input: { command: "gh pr merge 42 --repo example/product" }, cwd: "/" }, { home, env: { HEDGE_SETTINGS: undefined }, github })).toBeUndefined();
  } finally {
    pr.t3.threads = lane;
    rmSync(other, { recursive: true, force: true });
  }
});

test("a gate run that finds no mode asks no judge, so no failing verdict is thrown away", async () => {
  const pr = await checkout();
  pr.pullRequestState({ body: graded("non-critical") });
  await pr.commit("feature.txt", "new\n");
  await reviewHead(pr);
  await pr.hedge("require", "--none", "--reason", "docs only");
  expect((await pr.hedge("gate")).code).toBe(0);
  const asked = join(pr.home, "judge-asked");
  pr.env.HEDGE_PROOF_JUDGE = `cat >/dev/null; touch ${asked}; echo '${verdict({ proof: { verdict: "fail", reason: "No evidence shows the greeting", citations: [] } })}'`;
  await pr.hedge("require", "--none", "--reason", "docs only, said again");
  const lane = pr.t3.threads;
  pr.t3.threads = async () => { throw new Error("T3 is restarting"); };
  try {
    const stopped = await pr.hedge("gate").then(({ output }) => output, (error: Error) => error.message);
    expect(stopped).toContain("No mode: the T3 lineage of thread thread-1 could not be read (T3 is restarting)");
    expect(existsSync(asked)).toBe(false);
  } finally { pr.t3.threads = lane; }
  const failed = await pr.hedge("gate");
  expect(existsSync(asked)).toBe(true);
  expect(failed.code).toBe(1);
  expect(events(pr.home).filter((event) => event.type === "gate").map((event) => event.passed)).toEqual([true, false]);
});

test("a --wait run without a mode shares its pending failure and keeps it after the wait, so the merge hook refuses the merge", async () => {
  const pr = await checkout();
  await pr.commit("feature.txt", "new\n");
  await reviewHead(pr);
  await pr.hedge("require", "--none", "--reason", "docs only");
  const head = await pr.git("rev-parse", "HEAD");
  const github = { pull: async () => ({ head, base: "main", defaultBranch: "main", open: true }), pullFor: async () => undefined };
  const lane = pr.t3.threads;
  try {
    expect((await pr.hedge("gate")).code).toBe(0);
    pr.clock.now = new Date(pr.clock.now.getTime() + 60_000);
    pr.ci([{ name: "test", bucket: "pending" }]);
    pr.t3.threads = async () => { throw new Error("T3 is restarting"); };
    pr.panel.onPause = async (ms = 0) => {
      pr.clock.now = new Date(pr.clock.now.getTime() + ms);
      pr.ci([{ name: "test", bucket: "pass" }]);
    };
    const stopped = await pr.hedge("gate", "--wait", "10").then(({ output }) => output, (error: Error) => error.message);
    expect(stopped).toContain("No mode: the T3 lineage of thread thread-1 could not be read (T3 is restarting)");
  } finally { pr.t3.threads = lane; }
  expect(await lastGateResult(pr.home, { repository: "example/product", pr: 42, commit: head })).toMatchObject({ passed: false });
  const merge = await mergeGate({ tool_name: "Bash", tool_input: { command: "gh pr merge 42 --repo example/product" }, cwd: "/" }, { home: pr.home, env: { HEDGE_SETTINGS: undefined }, github });
  expect(merge?.hookSpecificOutput.permissionDecisionReason).toContain("has not passed at the head of example/product#42");
});

test("a gate run reads the mode before it opens its record, so a run stopped while T3 is slow leaves the last pass standing", async () => {
  const pr = await checkout();
  await pr.commit("feature.txt", "new\n");
  await reviewHead(pr);
  await pr.hedge("require", "--none", "--reason", "docs only");
  const head = await pr.git("rev-parse", "HEAD");
  expect((await pr.hedge("gate")).code).toBe(0);
  const github = { pull: async () => ({ head, base: "main", defaultBranch: "main", open: true }), pullFor: async () => undefined };
  const lane = pr.t3.threads;
  const whileT3Reads: unknown[] = [];
  pr.t3.threads = async () => {
    if (!whileT3Reads.length) whileT3Reads.push(await mergeGate({ tool_name: "Bash", tool_input: { command: "gh pr merge 42 --repo example/product" }, cwd: "/" }, { home: pr.home, env: { HEDGE_SETTINGS: undefined }, github }) ?? "allowed");
    return lane();
  };
  try { expect((await pr.hedge("gate")).code).toBe(0); } finally { pr.t3.threads = lane; }
  expect(whileT3Reads).toEqual(["allowed"]);
});

test("a gap recorded while the thread has no mode stores nothing", async () => {
  const pr = await checkout();
  const lane = pr.t3.threads;
  pr.t3.threads = async () => { throw new Error("T3 is restarting"); };
  try {
    const stopped = await pr.hedge("gap", "--kind", "prod-shape", "--reason", "No read access").then(({ output }) => output, (error: Error) => error.message);
    expect(stopped).toContain("No mode: the T3 lineage of thread thread-1 could not be read");
  } finally { pr.t3.threads = lane; }
  expect(existsSync(join(pr.home, ".local/state/hedge/proof/example/product/42/gaps/prod-shape.json"))).toBe(false);
});

test("a gate result in the ledger carries the time its run started, the order the gate runs on this machine keep", async () => {
  const pr = await checkout();
  await pr.commit("feature.txt", "new\n");
  await reviewHead(pr);
  await pr.hedge("require", "--none", "--reason", "docs only");
  const start = pr.clock.now.getTime();
  let reads = 0;
  Object.defineProperty(pr.clock, "now", { get: () => new Date(start + 60_000 * reads++), configurable: true });
  expect((await pr.hedge("gate")).code).toBe(0);
  expect(events(pr.home).filter((event) => event.type === "gate").at(-1)).toMatchObject({ passed: true, at: new Date(start).toISOString() });
});

test("a pass another machine shares after --wait starts but before it reads CI as running loses to the wait's failure", async () => {
  const pr = await checkout();
  await pr.commit("feature.txt", "new\n");
  await reviewHead(pr);
  await pr.hedge("require", "--none", "--reason", "docs only");
  const head = await pr.git("rev-parse", "HEAD");
  const other = join(tmpdir(), `merge-gate-race-${process.pid}-${Date.now()}`);
  mkdirSync(join(other, ".local/state/hedge"), { recursive: true });
  writeFileSync(join(other, ".local/state/hedge/settings.json"), "{}");
  const github = { pull: async () => ({ head, base: "main", defaultBranch: "main", open: true }), pullFor: async () => undefined };
  const mergeThere = async () => {
    writeFileSync(join(other, ".local/state/hedge/decisions.jsonl"), readFileSync(ledgerFile(pr.home), "utf8"));
    return mergeGate({ tool_name: "Bash", tool_input: { command: "gh pr merge 42 --repo example/product" }, cwd: "/" }, { home: other, env: { HEDGE_SETTINGS: undefined }, github });
  };
  const start = pr.clock.now.getTime();
  const shared = join(other, "pass-shared");
  const pass = { type: "gate", repository: "example/product", pr: 42, commit: head, passed: true, machine: "other-box", at: new Date(start + 60_000).toISOString() };
  pr.whileGithubReadsPull(`echo '${JSON.stringify(pass)}' >> "${ledgerFile(pr.home)}"; touch "${shared}"`);
  Object.defineProperty(pr.clock, "now", { get: () => new Date(existsSync(shared) ? start + 120_000 : start), set: () => {}, configurable: true });
  pr.ci([{ name: "test", bucket: "pending" }]);
  try {
    const whileWaiting: (string | undefined)[] = [];
    pr.panel.onPause = async () => {
      whileWaiting.push((await mergeThere())?.hookSpecificOutput.permissionDecisionReason);
      pr.ci([{ name: "test", bucket: "pass" }]);
    };
    expect((await pr.hedge("gate", "--wait", "10")).code).toBe(0);
    expect(whileWaiting[0]).toContain("has not passed at the head of example/product#42");
  } finally { rmSync(other, { recursive: true, force: true }); }
});

test("while --wait waits for CI at a head that passed before, another machine's merge gate refuses the merge until the wait ends in a pass", async () => {
  const pr = await checkout();
  await pr.commit("feature.txt", "new\n");
  await reviewHead(pr);
  await pr.hedge("require", "--none", "--reason", "docs only");
  const head = await pr.git("rev-parse", "HEAD");
  const other = join(tmpdir(), `merge-gate-other-${process.pid}-${Date.now()}`);
  mkdirSync(join(other, ".local/state/hedge"), { recursive: true });
  writeFileSync(join(other, ".local/state/hedge/settings.json"), "{}");
  const github = { pull: async () => ({ head, base: "main", defaultBranch: "main", open: true }), pullFor: async () => undefined };
  const mergeThere = async () => {
    writeFileSync(join(other, ".local/state/hedge/decisions.jsonl"), readFileSync(ledgerFile(pr.home), "utf8"));
    return mergeGate({ tool_name: "Bash", tool_input: { command: "gh pr merge 42 --repo example/product" }, cwd: "/" }, { home: other, env: { HEDGE_SETTINGS: undefined }, github });
  };
  try {
    expect((await pr.hedge("gate")).code).toBe(0);
    pr.clock.now = new Date(pr.clock.now.getTime() + 60_000);
    pr.ci([{ name: "test", bucket: "pending" }]);
    const whileWaiting: (string | undefined)[] = [];
    pr.panel.onPause = async (ms = 0) => {
      whileWaiting.push((await mergeThere())?.hookSpecificOutput.permissionDecisionReason);
      pr.clock.now = new Date(pr.clock.now.getTime() + ms);
      pr.ci([{ name: "test", bucket: "pass" }]);
    };
    expect((await pr.hedge("gate", "--wait", "10")).code).toBe(0);
    expect(whileWaiting[0]).toContain("has not passed at the head of example/product#42");
    expect(await mergeThere()).toBeUndefined();
  } finally { rmSync(other, { recursive: true, force: true }); }
});

describe("a gate pass, an agent-accepted gap and an agent decision recorded under one mode and checked by the merge hook under another", () => {
  const modes = ["supervised", "auto", "full"] as const;
  type Mode = (typeof modes)[number];
  const product = { repository: "example/product", pr: 42 };
  const underMode = (mode: Mode) => JSON.stringify({ ...settings, "pull-requests.mode": mode });
  const reason = "No production read access";

  async function startedUnder(mode: Mode, body = graded("non-critical")) {
    const pr = await checkout();
    pr.env.HEDGE_SETTINGS = underMode(mode);
    pr.pullRequestState({ body });
    await pr.commit("feature.txt", "new\n");
    await reviewHead(pr);
    return { pr, head: await pr.git("rev-parse", "HEAD") };
  }

  const agentGapIn = async (pr: Checkout, kind: string) => {
    const decided = await pr.decide("record", "--mark", "🤖", "--class", "proof-gap", "--kind", kind, "--pr", "example/product#42", "--question", `Accept the ${kind} gap? example/product#42: ${reason}`, "--answer", "Accept the gap", "--rejected", "Keep the gap open", "--reason", "The change reads no stored rows");
    return /\[(d-[0-9a-f]+)\]/.exec(decided.output)![1]!;
  };

  async function checkedUnder(pr: Checkout, head: string, where: "local" | "shared", mode: Mode) {
    const home = where === "local" ? pr.home : join(pr.home, "other-machine");
    mkdirSync(join(home, ".local/state/hedge"), { recursive: true });
    writeFileSync(join(home, ".local/state/hedge/settings.json"), underMode(mode));
    const ledger = readFileSync(ledgerFile(pr.home), "utf8");
    writeFileSync(ledgerFile(home), where === "local" ? "" : ledger);
    const github = { pull: async () => ({ head, base: "main", defaultBranch: "main", open: true }), pullFor: async () => undefined };
    try {
      const denied = await mergeGate({ tool_name: "Bash", tool_input: { command: "gh pr merge 42 --repo example/product" }, cwd: "/" }, { home, env: { HEDGE_SETTINGS: underMode(mode) }, github, deadline: new Promise(() => {}) });
      return denied?.hookSpecificOutput.permissionDecisionReason ?? "merges";
    } finally { if (where === "local") writeFileSync(ledgerFile(pr.home), ledger); }
  }

  async function everyCheck(pr: Checkout, head: string) {
    const answers: Record<string, string> = {};
    for (const where of ["local", "shared"] as const) for (const mode of modes) answers[`${where} ${mode}`] = await checkedUnder(pr, head, where, mode);
    return answers;
  }

  test.each<[Mode, boolean]>([["supervised", false], ["auto", true], ["full", true]])("a gate pass recorded in mode %s, onEnd %p: the hook in mode supervised counts it only when it was recorded there, from the local and the shared record", async (writer, onEnd) => {
    const { pr, head } = await startedUnder(writer);
    await pr.hedge("require", "--none", "--reason", "docs only");
    expect((await pr.hedge("gate")).code).toBe(0);
    const missing = missingAt(product, head);
    expect(await everyCheck(pr, head)).toEqual({
      "local supervised": onEnd ? missing : "merges", "local auto": "merges", "local full": "merges",
      "shared supervised": onEnd ? missing : "merges", "shared auto": "merges", "shared full": "merges",
    });
  });

  test.each<Mode>(["auto", "full"])("a gap the agent accepted in mode %s holds the merge in mode auto, merges in mode full, and counts no pass in mode supervised; the local record alone names no kind", async (writer) => {
    const { pr, head } = await startedUnder(writer);
    await pr.hedge("require", "--kinds", "prod-shape");
    await pr.hedge("gap", "--kind", "prod-shape", "--reason", reason);
    const id = await agentGapIn(pr, "prod-shape");
    expect((await pr.hedge("gate")).code).toBe(0);
    const held = heldText(`${layer(product, head)} (🤖 ${id} for prod-shape)`);
    const heldUnnamed = heldText(`${layer(product, head)} (🤖 ${id})`);
    const missing = missingAt(product, head);
    expect(await everyCheck(pr, head)).toEqual({
      "local supervised": missing, "local auto": heldUnnamed, "local full": "merges",
      "shared supervised": missing, "shared auto": held, "shared full": "merges",
    });
  });

  test("a gap the agent accepted in mode auto on a non-critical PR passes the gate a thread in mode supervised reads, and the hook holds it in modes supervised and auto", async () => {
    const { pr, head } = await startedUnder("auto");
    await pr.hedge("require", "--kinds", "prod-shape");
    await pr.hedge("gap", "--kind", "prod-shape", "--reason", reason);
    const id = await agentGapIn(pr, "prod-shape");
    pr.env.HEDGE_SETTINGS = underMode("supervised");
    const gate = await pr.hedge("gate");
    expect(gate.code).toBe(0);
    const held = heldText(`${layer(product, head)} (🤖 ${id} for prod-shape)`);
    const heldUnnamed = heldText(`${layer(product, head)} (🤖 ${id})`);
    expect(await everyCheck(pr, head)).toEqual({
      "local supervised": heldUnnamed, "local auto": heldUnnamed, "local full": "merges",
      "shared supervised": held, "shared auto": held, "shared full": "merges",
    });
  });

  test("an agent decision recorded after a pass in mode auto is a gap the pass never saw: held in mode auto where the ledger holds it, merged in mode full, and the local record alone does not know it", async () => {
    const { pr, head } = await startedUnder("auto");
    await pr.hedge("require", "--none", "--reason", "docs only");
    expect((await pr.hedge("gate")).code).toBe(0);
    const id = await agentGapIn(pr, "live-run");
    const held = heldText(`${layer(product, head)} (🤖 ${id} for live-run)`);
    const missing = missingAt(product, head);
    expect(await everyCheck(pr, head)).toEqual({
      "local supervised": missing, "local auto": "merges", "local full": "merges",
      "shared supervised": missing, "shared auto": held, "shared full": "merges",
    });
  });
});
