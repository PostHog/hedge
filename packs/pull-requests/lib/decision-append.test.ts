import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tempDirs } from "../../../src/testing/git.ts";
import { decisionCommand } from "./decision-cli.ts";
import { appendUnder, hubLedger, HubUnreachable, LedgerBusy, ledgerLockPath, ledgerPath, localLedger, withLedgerLock, type LedgerClock, type LedgerEvent, type Ssh } from "./decision-ledger.ts";
import { ancientHubAppend, checkout, cleanFixtures, graded, hubAt, inMode, oldHubAppend, servedAppend, withFakeEngine } from "./proof-testing.ts";

const temp = tempDirs();
afterEach(() => { temp.cleanup(); cleanFixtures(); });

const idOf = (n: number) => `d-${String(n).padStart(8, "0")}`;
const voidOf = (n: number, reason = `reason ${n}`): LedgerEvent => ({ type: "void", id: idOf(n), reason, at: "2026-10-25T09:00:00.000Z" });
const rows = (home: string) => readFileSync(ledgerPath(home), "utf8");
const jsonl = (events: LedgerEvent[]) => events.map((event) => `${JSON.stringify(event)}\n`).join("");
const hubEnv = { HEDGE_SETTINGS: JSON.stringify({ "hub.alias": "hedge-hub" }) };
const decisionEntry = join(import.meta.dir, "../commands/decision.ts");
const lockModule = join(import.meta.dir, "../../../src/lock.ts");

function appendCli(home: string, events: string, ...args: string[]) {
  const child = Bun.spawn(["bun", decisionEntry, "append", ...args], { env: { HOME: home, PATH: process.env.PATH, HEDGE_SETTINGS: "{}" }, stdin: new Blob([events]), stdout: "pipe", stderr: "pipe" });
  return Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]).then(([code, stdout, stderr]) => ({ code, stdout, stderr }));
}

async function holderProcess(home: string) {
  const program = `const held = (await import(${JSON.stringify(lockModule)})).tryLock(process.env.LOCK_PATH); if (!held) process.exit(3); console.log("held"); await Bun.stdin.text(); held.release();`;
  const child = Bun.spawn(["bun", "-e", program], { env: { PATH: process.env.PATH, LOCK_PATH: ledgerLockPath(home) }, stdin: "pipe", stdout: "pipe" });
  const said = await child.stdout.getReader().read();
  expect(new TextDecoder().decode(said.value)).toBe("held\n");
  return async () => { child.stdin.end(); expect(await child.exited).toBe(0); };
}

const runUnchanged = (hub: string): Ssh => async (_host, command, stdin) => {
  const child = Bun.spawn(["sh", "-c", command], { env: { HOME: hub, PATH: process.env.PATH }, stdin: stdin === undefined ? "ignore" : new Blob([stdin]), stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { code, stdout, stderr };
};

function fakeClock(onSleep: () => Promise<void> | void = () => {}): LedgerClock & { at: () => number } {
  let now = 0;
  return { now: () => now, sleep: async (ms) => { await onSleep(); now += ms; }, at: () => now };
}

test("appends from many writers at once land whole, each on its own line, none lost", async () => {
  const home = temp.make("hedge-ledger-");
  const wide = "x".repeat(70_000);
  const ledger = localLedger(home);
  const inProcess = Array.from({ length: 12 }, (_, n) => ledger.append(voidOf(n, `${wide}${n}`), voidOf(100 + n)));
  const processes = Array.from({ length: 4 }, (_, p) => appendCli(home, jsonl(Array.from({ length: 5 }, (_, n) => voidOf(200 + p * 10 + n, `${wide}${p}`))), "--events", "5"));
  await Promise.all(inProcess);
  expect((await Promise.all(processes)).map(({ code }) => code)).toEqual([0, 0, 0, 0]);

  const lines = rows(home).split("\n");
  expect(lines.pop()).toBe("");
  const ids = lines.map((line) => (JSON.parse(line) as { id: string }).id);
  expect(ids.length).toBe(44);
  expect(new Set(ids).size).toBe(44);
  for (let n = 0; n < 12; n++) expect(ids.indexOf(idOf(100 + n))).toBe(ids.indexOf(idOf(n)) + 1);
  for (let p = 0; p < 4; p++) {
    const first = ids.indexOf(idOf(200 + p * 10));
    expect(ids.slice(first, first + 5)).toEqual(Array.from({ length: 5 }, (_, n) => idOf(200 + p * 10 + n)));
  }
});

test("an append waits while another process holds decisions.lock, and lands once it lets go", async () => {
  const home = temp.make("hedge-ledger-");
  const release = await holderProcess(home);
  let writtenWhileHeld: boolean | undefined;
  await localLedger(home, fakeClock(async () => {
    if (writtenWhileHeld !== undefined) return;
    writtenWhileHeld = existsSync(ledgerPath(home));
    await release();
  })).append(voidOf(1));
  expect(writtenWhileHeld).toBe(false);
  expect(rows(home)).toBe(jsonl([voidOf(1)]));
});

test("an append whose lock stays held for 5 seconds writes nothing and says so", async () => {
  const home = temp.make("hedge-ledger-");
  const release = await holderProcess(home);
  const clock = fakeClock();
  const failure = await localLedger(home, clock).append(voidOf(1)).catch((error: Error) => error);
  expect(failure).toBeInstanceOf(LedgerBusy);
  expect((failure as Error).message).toBe(`another Hedge process held ${ledgerLockPath(home)} for 5 seconds, so nothing was written. Run the same command again`);
  expect(clock.at()).toBeGreaterThanOrEqual(5_000);
  expect(existsSync(ledgerPath(home))).toBe(false);
  await release();
});

test("a node whose hub keeps decisions.lock busy is told nothing was written and to run again, not that the hub is down", async () => {
  const hub = temp.make("hedge-hub-");
  const release = await holderProcess(hub);
  const failure = await hubLedger(temp.make("hedge-node-"), hubEnv, (_host, command, stdin) => servedAppend(hub, command, stdin!, fakeClock())).append(voidOf(1)).catch((error: Error) => error);
  expect(failure).toBeInstanceOf(LedgerBusy);
  expect((failure as Error).message).toBe("the hub hedge-hub held decisions.lock for 5 seconds, so nothing was written. Run the same command again");
  expect(existsSync(ledgerPath(hub))).toBe(false);
  await release();
});

test("a caller that holds decisions.lock appends under it more than once without waiting on itself, and not after it lets go", async () => {
  const home = temp.make("hedge-ledger-");
  const kept = await withLedgerLock(home, (held) => {
    appendUnder(held, [voidOf(1)]);
    appendUnder(held, [voidOf(2), voidOf(3)]);
    return held;
  }, { now: () => 0, sleep: async () => { throw new Error("waited on its own lock"); } });
  expect(rows(home)).toBe(jsonl([voidOf(1), voidOf(2), voidOf(3)]));
  expect(() => appendUnder(kept, [voidOf(4)])).toThrow("appendUnder needs the decisions.lock that withLedgerLock still holds at its path, so nothing was written");
  expect(rows(home)).toBe(jsonl([voidOf(1), voidOf(2), voidOf(3)]));
});

test("a holder whose decisions.lock was replaced on disk writes nothing, since another writer can now take the new file", async () => {
  const home = temp.make("hedge-ledger-");
  await localLedger(home).append(voidOf(1));
  await expect(withLedgerLock(home, (held) => {
    writeFileSync(`${ledgerLockPath(home)}.new`, "");
    renameSync(`${ledgerLockPath(home)}.new`, ledgerLockPath(home));
    appendUnder(held, [voidOf(2)]);
  })).rejects.toThrow("appendUnder needs the decisions.lock that withLedgerLock still holds at its path, so nothing was written");
  expect(rows(home)).toBe(jsonl([voidOf(1)]));
});

test("a local append of a batch with one event the reader would drop writes none of the batch", async () => {
  const home = temp.make("hedge-ledger-");
  await localLedger(home).append(voidOf(1));
  const gate: LedgerEvent = { type: "gate", repository: "example/product", pr: 0, commit: "a".repeat(40), passed: true, machine: "node", at: "2026-10-25T09:00:00.000Z" };
  await expect(localLedger(home).append(voidOf(2), gate)).rejects.toThrow("event 2 of 2 is not a whole decision ledger event. Nothing was written");
  expect(rows(home)).toBe(jsonl([voidOf(1)]));
});

const appendSent = (home: string, stdin: string, count: string) => decisionCommand(["append", "--events", count], { home, cwd: home, env: { HEDGE_SETTINGS: "{}" }, print: () => {}, stdin: async () => stdin });

for (const [what, plant, refusal] of [
  ["the ledger file", (home: string, elsewhere: string) => { mkdirSync(dirname(ledgerPath(home)), { recursive: true }); symlinkSync(join(elsewhere, "decisions.jsonl"), ledgerPath(home)); }, "Will not write the decision ledger through a symlink"],
  ["the lock file", (home: string, elsewhere: string) => { mkdirSync(dirname(ledgerPath(home)), { recursive: true }); symlinkSync(join(elsewhere, "decisions.lock"), ledgerLockPath(home)); }, "Will not lock through a symlink"],
  ["the state folder", (home: string, elsewhere: string) => { mkdirSync(join(home, ".local/state"), { recursive: true }); symlinkSync(elsewhere, join(home, ".local/state/hedge")); }, "Parent is not a real directory"],
] as const) test(`an append through a symlinked ${what} is refused and writes nothing where it points`, async () => {
  const home = temp.make("hedge-ledger-");
  const elsewhere = temp.make("hedge-elsewhere-");
  plant(home, elsewhere);
  await expect(localLedger(home).append(voidOf(1))).rejects.toThrow(refusal);
  await expect(appendSent(home, jsonl([voidOf(1)]), "1")).rejects.toThrow(refusal);
  expect(existsSync(join(elsewhere, "decisions.jsonl"))).toBe(false);
});

const decide = { id: "d-00000009", at: "2026-10-25T09:00:00.000Z", class: "merge", mark: "🤖", question: "Merge it?", answer: "Merge", scope: { prs: ["example/product#1"] }, where: { thread: "t", machine: "box" } };
const gate = { type: "gate", repository: "example/product", pr: 1, commit: "a".repeat(40), passed: true, machine: "box", at: "2026-10-25T09:00:00.000Z" };
const notWhole = "line 2 is not a whole decision ledger event. Nothing was written";

for (const [what, stdin, count, refusal] of [
  ["a line cut off mid-event", `${JSON.stringify(voidOf(1))}\n${JSON.stringify(voidOf(2)).slice(0, 30)}`, "2", "the events end mid-line, so the connection likely dropped. Nothing was written"],
  ["a batch cut off between lines", jsonl([voidOf(1)]), "2", "1 lines came, not the 2 sent. Nothing was written"],
  ["a line that is not JSON", `${JSON.stringify(voidOf(1))}\n{"type":\n`, "2", "line 2 is not JSON. Nothing was written"],
  ["a line that is not a ledger event", `${JSON.stringify(voidOf(1))}\n{"type":"void","id":3}\n`, "2", notWhole],
  ["a void with no time", `${JSON.stringify(voidOf(1))}\n{"type":"void","id":"d-00000002","reason":"r"}\n`, "2", notWhole],
  ["a decision whose condition is a number", `${JSON.stringify(voidOf(1))}\n${JSON.stringify({ type: "decide", decision: { ...decide, scope: { prs: ["example/product#1"], condition: 7 } } })}\n`, "2", notWhole],
  ["a decision that carries its own reversal", `${JSON.stringify(voidOf(1))}\n${JSON.stringify({ type: "decide", decision: { ...decide, reversed: { at: 1 } } })}\n`, "2", notWhole],
  ["a decision with no machine", `${JSON.stringify(voidOf(1))}\n${JSON.stringify({ type: "decide", decision: { ...decide, where: { thread: "t" } } })}\n`, "2", notWhole],
  ["a gate whose landed flag is text", `${JSON.stringify(voidOf(1))}\n${JSON.stringify({ ...gate, landed: "yes" })}\n`, "2", notWhole],
  ["no events", "", "0", "--events takes the number of events sent, 1 or more"],
] as const) test(`decision append refuses ${what} before it takes decisions.lock or touches the ledger`, async () => {
  const home = temp.make("hedge-ledger-");
  await expect(appendSent(home, stdin, count)).rejects.toThrow(refusal);
  expect(existsSync(ledgerLockPath(home))).toBe(false);
  expect(existsSync(ledgerPath(home))).toBe(false);
});

test("decision append takes whole decisions and gate rows", async () => {
  const home = temp.make("hedge-ledger-");
  const batch = `${JSON.stringify({ type: "decide", decision: { ...decide, scope: { prs: ["example/product#1"], condition: "abc: merge card" } } })}\n${JSON.stringify({ ...gate, landed: true, agentGaps: ["prod-shape"] })}\n`;
  expect(await appendSent(home, batch, "2")).toBe(0);
  expect(rows(home)).toBe(batch);
});

test("the real decision append command writes a whole batch, and refuses a cut-off one with exit 1 and no file", async () => {
  const home = temp.make("hedge-ledger-");
  const batch = jsonl([voidOf(1), voidOf(2)]);
  expect(await appendCli(home, batch.slice(0, -5), "--events", "2")).toEqual({ code: 1, stdout: "", stderr: "hedge: the events end mid-line, so the connection likely dropped. Nothing was written\n" });
  expect(existsSync(dirname(ledgerPath(home)))).toBe(false);
  expect(await appendCli(home, batch, "--events", "2")).toEqual({ code: 0, stdout: "appended 2\n", stderr: "" });
  expect(rows(home)).toBe(batch);
});

test("decision append refuses to write on a machine that reaches its ledger on a hub", async () => {
  const home = temp.make("hedge-ledger-");
  await expect(decisionCommand(["append", "--events", "1"], { home, cwd: home, env: hubEnv, print: () => {}, stdin: async () => jsonl([voidOf(1)]) })).rejects.toThrow("hedge decision append runs only on the machine that holds the decision ledger");
  expect(existsSync(dirname(ledgerPath(home)))).toBe(false);
});

test("the command a node sends over SSH, run unchanged by the hub's shell, appends the events it carries on stdin", async () => {
  const hub = withFakeEngine(temp.make("hedge-hub-"));
  const calls: { host: string; stdin?: string }[] = [];
  const ssh: Ssh = (host, command, stdin) => {
    calls.push({ host, ...stdin === undefined ? {} : { stdin } });
    return runUnchanged(hub)(host, command, stdin);
  };
  await hubLedger(temp.make("hedge-node-"), hubEnv, ssh).append(voidOf(1), voidOf(2));
  expect(calls).toEqual([{ host: "hedge-hub", stdin: jsonl([voidOf(1), voidOf(2)]) }]);
  expect(rows(hub)).toBe(jsonl([voidOf(1), voidOf(2)]));
});

for (const [age, answer] of [["without decision append", oldHubAppend], ["without hedge decision at all", ancientHubAppend]] as const) test(`a hub ${age} gets an error that asks to update Hedge there`, async () => {
  const failure = await hubLedger(temp.make("hedge-node-"), hubEnv, async () => answer).append(voidOf(1)).catch((error: Error) => error);
  expect(failure).not.toBeInstanceOf(HubUnreachable);
  expect((failure as Error).message).toBe("the hub hedge-hub runs a Hedge too old to take decision ledger appends, so nothing was written. Run hedge update on hedge-hub, then run the same command again");
});

test("the command a node sends to a hub with the old engine leaves the hub's ledger as it was", async () => {
  const hub = withFakeEngine(temp.make("hedge-hub-"), "old");
  mkdirSync(dirname(ledgerPath(hub)), { recursive: true });
  writeFileSync(ledgerPath(hub), jsonl([voidOf(1)]));
  const failure = await hubLedger(temp.make("hedge-node-"), hubEnv, runUnchanged(hub)).append(voidOf(2)).catch((error: Error) => error);
  expect((failure as Error).message).toContain("runs a Hedge too old to take decision ledger appends");
  expect(rows(hub)).toBe(jsonl([voidOf(1)]));
});

const pastWarning = "Warning: Permanently added 'hedge-hub' (ED25519) to the list of known hosts.\n";
for (const [what, answer, reason] of [
  ["refuses a line", { code: 1, stdout: "", stderr: "hedge: line 1 is not a whole decision ledger event. Nothing was written\n" }, "line 1 is not a whole decision ledger event. Nothing was written"],
  ["has the pull-requests pack off, behind an SSH warning", { code: 2, stdout: "hedge decision comes from the Pull requests pack, which is off. Turn it on with hedge packs.\n", stderr: pastWarning }, "hedge decision comes from the Pull requests pack, which is off. Turn it on with hedge packs."],
] as const) test(`a hub that ${what} answers with its reason, not as an unreachable hub`, async () => {
  const failure = await hubLedger(temp.make("hedge-node-"), hubEnv, async () => answer).append(voidOf(1)).catch((error: Error) => error);
  expect(failure).not.toBeInstanceOf(HubUnreachable);
  expect((failure as Error).message).toBe(`the hub hedge-hub answered the append with an error: ${reason}`);
});

test("a hub that runs with HEDGE_DEBUG still gives its reason ahead of the stack", async () => {
  const hub = temp.make("hedge-hub-");
  const child = Bun.spawn(["bun", decisionEntry, "append", "--events", "1"], { env: { HOME: hub, PATH: process.env.PATH, HEDGE_SETTINGS: "{}", HEDGE_DEBUG: "1" }, stdin: new Blob(['{"type":"void","id":3}\n']), stdout: "pipe", stderr: "pipe" });
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  expect(stderr).toContain("    at ");
  const failure = await hubLedger(temp.make("hedge-node-"), hubEnv, async () => ({ code, stdout, stderr })).append(voidOf(1)).catch((error: Error) => error);
  expect((failure as Error).message).toBe("the hub hedge-hub answered the append with an error: line 1 is not a whole decision ledger event. Nothing was written");
});

test("a hub command that fails without a hedge line still counts as an answer, never as an unreachable hub", async () => {
  const failure = await hubLedger(temp.make("hedge-node-"), hubEnv, async () => ({ code: 127, stdout: "", stderr: "sh: 1: bun: not found\n" })).append(voidOf(1)).catch((error: Error) => error);
  expect(failure).not.toBeInstanceOf(HubUnreachable);
  expect((failure as Error).message).toBe("the hub hedge-hub answered the append with an error: sh: 1: bun: not found");
});

test("an SSH failure or a cut connection leaves the append unconfirmed, so callers read the ledger back", async () => {
  for (const answer of [{ code: 255, stdout: "", stderr: "ssh: connect to host hedge-hub port 22: Connection refused\n" }, { code: 143, stdout: "", stderr: "" }]) {
    const failure = await hubLedger(temp.make("hedge-node-"), hubEnv, async () => answer).append(voidOf(1)).catch((error: Error) => error);
    expect(failure).toBeInstanceOf(HubUnreachable);
  }
});

test("a hub command that exits 0 without the receiver's acknowledgement leaves the append unconfirmed, so callers read the ledger back", async () => {
  for (const stdout of ["", "appended 1\n", "hedge decision comes from the Pull requests pack, which is off.\n"]) {
    const failure = await hubLedger(temp.make("hedge-node-"), hubEnv, async () => ({ code: 0, stdout, stderr: "" })).append(voidOf(1), voidOf(2)).catch((error: Error) => error);
    expect(failure).toBeInstanceOf(HubUnreachable);
    expect((failure as Error).message).toBe("the hub hedge-hub ended the append without saying it synced the events");
  }
  expect(await hubLedger(temp.make("hedge-node-"), hubEnv, async () => ({ code: 0, stdout: "Warning: one line before\nappended 2\n", stderr: "" })).append(voidOf(1), voidOf(2))).toBeUndefined();
});

const asRoot = process.getuid?.() === 0;

test.skipIf(asRoot)("an append whose folder sync fails says the events are in the ledger but not synced", async () => {
  const home = temp.make("hedge-ledger-");
  await localLedger(home).append(voidOf(1));
  chmodSync(home, 0o311);
  const failure = await localLedger(home).append(voidOf(2)).catch((error: Error) => error).finally(() => chmodSync(home, 0o755));
  expect((failure as Error).message).toStartWith("the events are in the decision ledger but not synced to disk (EACCES");
  expect(rows(home)).toBe(jsonl([voidOf(1), voidOf(2)]));
});

test.skipIf(asRoot)("a record whose hub wrote the row but failed to sync it fails with the hub's reason, though a read-back would find the row", async () => {
  const pr = await checkout();
  pr.pullRequestState({ body: graded("non-critical") });
  const { remote } = hubAt(pr, "fails to sync appends");
  inMode(pr, "auto");
  const failure = await pr.decide("record", "--mark", "🤖", "--class", "scope", "--pr", "example/product#42", "--question", "Cut the parser?", "--answer", "Cut it", "--rejected", "Fix it again", "--reason", "Each read finds a new case").then(() => "recorded", (error: Error) => error.message);
  expect(failure).toStartWith("the hub hedge-hub answered the append with an error: the events are in the decision ledger but not synced to disk (EACCES");
  expect(rows(remote).split("\n").filter(Boolean).map((line) => JSON.parse(line).type)).toEqual(["mode", "decide"]);
});

test("a record against a hub that runs an old Hedge tells the person to update Hedge on the hub, not to wait for it", async () => {
  const pr = await checkout();
  pr.pullRequestState({ body: graded("non-critical") });
  const { remote } = hubAt(pr, "runs an old Hedge");
  inMode(pr, "auto");
  const failure = await pr.decide("record", "--mark", "🤖", "--class", "scope", "--pr", "example/product#42", "--question", "Cut the parser?", "--answer", "Cut it", "--rejected", "Fix it again", "--reason", "Each read finds a new case").then(() => "recorded", (error: Error) => error.message);
  expect(failure).toBe("the hub hedge-hub runs a Hedge too old to take decision ledger appends, so nothing was written. Run hedge update on hedge-hub, then run the same command again");
  expect(rows(remote).split("\n").filter(Boolean).map((line) => JSON.parse(line).type)).toEqual(["mode"]);
});

test("a torn last line on the hub is closed by the locked append before the new rows", async () => {
  const hub = withFakeEngine(temp.make("hedge-hub-"));
  mkdirSync(dirname(ledgerPath(hub)), { recursive: true });
  writeFileSync(ledgerPath(hub), `${JSON.stringify(voidOf(1))}\n{"type":"decide","decision":{"id":"d-70`);
  await hubLedger(temp.make("hedge-node-"), hubEnv, runUnchanged(hub)).append(voidOf(2));
  expect(rows(hub)).toBe(`${JSON.stringify(voidOf(1))}\n{"type":"decide","decision":{"id":"d-70\n${JSON.stringify(voidOf(2))}\n`);
  expect((await localLedger(hub).read()).map((event) => event.type === "void" && event.id)).toEqual(["d-00000001", "d-00000002"]);
});
