import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tempDirs } from "../../../src/testing/git.ts";
import { hedgeOnHub } from "../../hub/lib/hub-transport.ts";
import { decisionCommand } from "./decision-cli.ts";
import { appendUnder, hubLedger, HubOutdated, HubUnreachable, LedgerBusy, ledgerLockPath, ledgerPath, localLedger, withLedgerLock, type LedgerEvent, type Ssh } from "./decision-ledger.ts";
import { ancientHubAppend, checkout, cleanFixtures, graded, hubAt, inMode, oldHubAppend, servedAppend } from "./proof-testing.ts";

const temp = tempDirs();
afterEach(() => { temp.cleanup(); cleanFixtures(); });

const idOf = (n: number) => `d-${String(n).padStart(8, "0")}`;
const voidOf = (n: number, reason = `reason ${n}`): LedgerEvent => ({ type: "void", id: idOf(n), reason, at: "2026-10-25T09:00:00.000Z" });
const rows = (home: string) => readFileSync(ledgerPath(home), "utf8");
const nextTask = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const hubEnv = { HEDGE_SETTINGS: JSON.stringify({ "hub.alias": "hedge-hub" }) };
const decisionEntry = join(import.meta.dir, "../commands/decision.ts");

function appendCli(home: string, events: string, ...args: string[]) {
  const child = Bun.spawn(["bun", decisionEntry, "append", ...args], { env: { HOME: home, PATH: process.env.PATH, HEDGE_SETTINGS: "{}" }, stdin: new Blob([events]), stdout: "pipe", stderr: "pipe" });
  return Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]).then(([code, stdout, stderr]) => ({ code, stdout, stderr }));
}

test("appends from many writers at once land whole, each on its own line, none lost", async () => {
  const home = temp.make("hedge-ledger-");
  const wide = "x".repeat(70_000);
  const ledger = localLedger(home, nextTask);
  const inProcess = Array.from({ length: 12 }, (_, n) => ledger.append(voidOf(n, `${wide}${n}`), voidOf(100 + n)));
  const processes = Array.from({ length: 4 }, (_, p) => appendCli(home, Array.from({ length: 5 }, (_, n) => JSON.stringify(voidOf(200 + p * 10 + n, `${wide}${p}`)) + "\n").join(""), "--events", "5"));
  await Promise.all(inProcess);
  expect((await Promise.all(processes)).map(({ code, stdout }) => [code, stdout])).toEqual(Array.from({ length: 4 }, () => [0, "appended 5\n"]));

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

async function holdLedger(home: string) {
  let release = () => {};
  let acquired = () => {};
  const taken = new Promise<void>((resolve) => { acquired = resolve; });
  const held = withLedgerLock(home, () => { acquired(); return new Promise<void>((resolve) => { release = resolve; }); });
  await taken;
  return async () => { release(); await held; };
}

test("an append waits while another process holds decisions.lock, and lands once it is released", async () => {
  const home = temp.make("hedge-ledger-");
  const release = await holdLedger(home);
  let unwritten: boolean | undefined;
  await localLedger(home, async () => {
    if (unwritten !== undefined) return;
    unwritten = !existsSync(ledgerPath(home));
    await release();
  }).append(voidOf(1));
  expect(unwritten).toBe(true);
  expect(rows(home)).toBe(`${JSON.stringify(voidOf(1))}\n`);
});

test("an append that waits past the limit writes nothing and says so", async () => {
  const home = temp.make("hedge-ledger-");
  const release = await holdLedger(home);
  const waited: number[] = [];
  const failure = await localLedger(home, async (ms) => { waited.push(ms); }).append(voidOf(1)).catch((error: Error) => error);
  expect(failure).toBeInstanceOf(LedgerBusy);
  expect((failure as Error).message).toBe(`another Hedge process held ${ledgerLockPath(home)} for 5 seconds, so nothing was written. Run the same command again`);
  expect(waited.reduce((sum, ms) => sum + ms, 0)).toBe(5_000);
  expect(existsSync(ledgerPath(home))).toBe(false);
  await release();
});

test("a node whose hub keeps decisions.lock busy is told nothing was written and to run again, not that the hub is down", async () => {
  const hub = temp.make("hedge-hub-");
  const release = await holdLedger(hub);
  const failure = await hubLedger(temp.make("hedge-node-"), hubEnv, (_host, command, stdin) => servedAppend(hub, command, stdin!, async () => {})).append(voidOf(1)).catch((error: Error) => error);
  expect(failure).toBeInstanceOf(LedgerBusy);
  expect(failure).not.toBeInstanceOf(HubUnreachable);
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
  }, async () => { throw new Error("waited on its own lock"); });
  expect(rows(home)).toBe([1, 2, 3].map((n) => `${JSON.stringify(voidOf(n))}\n`).join(""));
  expect(() => appendUnder(kept, [voidOf(4)])).toThrow("appendUnder needs the decisions.lock that withLedgerLock still holds");
  expect(rows(home).split("\n").length).toBe(4);
});

test("appendUnder writes none of a batch when one event is not a ledger event", async () => {
  const home = temp.make("hedge-ledger-");
  await expect(withLedgerLock(home, (held) => appendUnder(held, [voidOf(1), { type: "void", id: 7 } as unknown as LedgerEvent]))).rejects.toThrow("event 2 is not a decision ledger event, so nothing was written");
  expect(existsSync(ledgerPath(home))).toBe(false);
});

for (const [what, plant, refusal] of [
  ["the ledger file", (home: string, elsewhere: string) => { mkdirSync(dirname(ledgerPath(home)), { recursive: true }); symlinkSync(join(elsewhere, "decisions.jsonl"), ledgerPath(home)); }, "Will not write the decision ledger through a symlink"],
  ["the lock file", (home: string, elsewhere: string) => { mkdirSync(dirname(ledgerPath(home)), { recursive: true }); symlinkSync(join(elsewhere, "decisions.lock"), ledgerLockPath(home)); }, "Will not lock through a symlink"],
  ["the state folder", (home: string, elsewhere: string) => { mkdirSync(join(home, ".local/state"), { recursive: true }); symlinkSync(elsewhere, join(home, ".local/state/hedge")); }, "Parent is not a real directory"],
] as const) test(`an append through a symlinked ${what} is refused and writes nothing where it points`, async () => {
  const home = temp.make("hedge-ledger-");
  const elsewhere = temp.make("hedge-elsewhere-");
  plant(home, elsewhere);
  await expect(localLedger(home).append(voidOf(1))).rejects.toThrow(refusal);
  await expect(decisionCommand(["append", "--events", "1"], { home, cwd: home, env: { HEDGE_SETTINGS: "{}" }, print: () => {}, stdin: async () => `${JSON.stringify(voidOf(1))}\n` })).rejects.toThrow(refusal);
  expect(existsSync(join(elsewhere, "decisions.jsonl"))).toBe(false);
});

const appendSent = (home: string, stdin: string, count: string) => decisionCommand(["append", "--events", count], { home, cwd: home, env: { HEDGE_SETTINGS: "{}" }, print: () => {}, stdin: async () => stdin });

for (const [what, stdin, count, refusal] of [
  ["a line cut off mid-event", `${JSON.stringify(voidOf(1))}\n${JSON.stringify(voidOf(2)).slice(0, 30)}`, "2", "the events end mid-line, so the connection likely dropped. Nothing was written"],
  ["a batch cut off between lines", `${JSON.stringify(voidOf(1))}\n`, "2", "1 lines came, not the 2 sent. Nothing was written"],
  ["a line that is not JSON", `${JSON.stringify(voidOf(1))}\n{"type":\n`, "2", "line 2 is not JSON. Nothing was written"],
  ["a line that is not a ledger event", `${JSON.stringify(voidOf(1))}\n{"type":"void","id":3}\n`, "2", "line 2 is not a decision ledger event. Nothing was written"],
  ["no events", "", "0", "--events takes the number of events sent, 1 or more"],
] as const) test(`decision append refuses ${what} before it takes decisions.lock or touches the ledger`, async () => {
  const home = temp.make("hedge-ledger-");
  await expect(appendSent(home, stdin, count)).rejects.toThrow(refusal);
  expect(existsSync(ledgerLockPath(home))).toBe(false);
  expect(existsSync(ledgerPath(home))).toBe(false);
});

test("the real decision append command writes a whole batch, and refuses a cut-off one with exit 1 and no file", async () => {
  const home = temp.make("hedge-ledger-");
  const batch = [voidOf(1), voidOf(2)].map((event) => `${JSON.stringify(event)}\n`).join("");
  expect(await appendCli(home, batch.slice(0, -5), "--events", "2")).toEqual({ code: 1, stdout: "", stderr: "hedge: the events end mid-line, so the connection likely dropped. Nothing was written\n" });
  expect(existsSync(dirname(ledgerPath(home)))).toBe(false);
  expect(await appendCli(home, batch, "--events", "2")).toEqual({ code: 0, stdout: "appended 2\n", stderr: "" });
  expect(rows(home)).toBe(batch);
});

test("decision append refuses to write on a machine that reaches its ledger on a hub", async () => {
  const home = temp.make("hedge-ledger-");
  await expect(decisionCommand(["append", "--events", "1"], { home, cwd: home, env: hubEnv, print: () => {}, stdin: async () => `${JSON.stringify(voidOf(1))}\n` })).rejects.toThrow("hedge decision append runs only on the machine that holds the decision ledger");
  expect(existsSync(dirname(ledgerPath(home)))).toBe(false);
});

test("a node appends to the hub's ledger through hedge decision append over SSH, with the events on stdin", async () => {
  const home = temp.make("hedge-node-");
  const hub = temp.make("hedge-hub-");
  const calls: { host: string; command: string; stdin?: string }[] = [];
  const ssh: Ssh = async (host, command, stdin) => { calls.push({ host, command, ...stdin === undefined ? {} : { stdin } }); return servedAppend(hub, command, stdin!); };
  await hubLedger(home, hubEnv, ssh).append(voidOf(1), voidOf(2));
  const sent = [voidOf(1), voidOf(2)].map((event) => `${JSON.stringify(event)}\n`).join("");
  expect(calls).toEqual([{ host: "hedge-hub", command: hedgeOnHub("hedge-hub", ["decision", "append", "--events", "2"]), stdin: sent }]);
  expect(rows(hub)).toBe(sent);
  expect(existsSync(ledgerPath(home))).toBe(false);
});

for (const [age, answer] of [["without decision append", oldHubAppend], ["without hedge decision at all", ancientHubAppend]] as const) test(`a hub ${age} gets a distinct error that asks to update Hedge there, and no raw write`, async () => {
  const home = temp.make("hedge-node-");
  const commands: string[] = [];
  const failure = await hubLedger(home, hubEnv, async (_host, command) => { commands.push(command); return answer; }).append(voidOf(1)).catch((error: Error) => error);
  expect(failure).toBeInstanceOf(HubOutdated);
  expect(failure).not.toBeInstanceOf(HubUnreachable);
  expect((failure as Error).message).toBe("the hub hedge-hub runs a Hedge too old to take decision ledger appends, so nothing was written. Run hedge update on hedge-hub, then run the same command again");
  expect(commands).toEqual([hedgeOnHub("hedge-hub", ["decision", "append", "--events", "1"])]);
});

test("a hub answer without the append line counts as unacknowledged, so the caller reads the ledger back", async () => {
  const home = temp.make("hedge-node-");
  for (const answer of [{ code: 0, stdout: "", stderr: "" }, { code: 0, stdout: "appended 1\n", stderr: "" }, { code: 1, stdout: "", stderr: "hedge: another Hedge process held the lock\n" }]) {
    const failure = await hubLedger(home, hubEnv, async () => answer).append(voidOf(1), voidOf(2)).catch((error: Error) => error);
    expect(failure).toBeInstanceOf(HubUnreachable);
  }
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
  const hub = temp.make("hedge-hub-");
  mkdirSync(dirname(ledgerPath(hub)), { recursive: true });
  writeFileSync(ledgerPath(hub), `${JSON.stringify(voidOf(1))}\n{"type":"decide","decision":{"id":"d-70`);
  await hubLedger(temp.make("hedge-node-"), hubEnv, (_host, command, stdin) => servedAppend(hub, command, stdin!)).append(voidOf(2));
  expect(rows(hub)).toBe(`${JSON.stringify(voidOf(1))}\n{"type":"decide","decision":{"id":"d-70\n${JSON.stringify(voidOf(2))}\n`);
  expect((await localLedger(hub).read()).map((event) => event.type === "void" && event.id)).toEqual(["d-00000001", "d-00000002"]);
});
