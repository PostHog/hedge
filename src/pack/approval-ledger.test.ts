import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tryLock } from "../lock.ts";
import { tempDirs } from "../testing/git.ts";
import {
  answerHubLedgerCall,
  appendApproval,
  appendRevoke,
  CorruptLedgerError,
  currentRevokeEpoch,
  HubUnreachableError,
  LedgerBusyError,
  listApprovals,
  lookupApproval,
  parseApprovalLedger,
  readLocalApprovalCache,
  StaleEpochError,
  type ApprovalInput,
  type LedgerOptions,
  type LedgerRunner,
} from "./approval-ledger.ts";

const temp = tempDirs();
afterEach(() => temp.cleanup());

const sha = "a".repeat(40);
const otherSha = "b".repeat(40);
const repoKey = "github.com/example/pack";
const ledgerFile = (home: string) => join(home, ".local/state/hedge/approved-sources.jsonl");
const lockFile = (home: string) => join(home, ".local/state/hedge/approved-sources.lock");

const clock = (start = Date.parse("2026-12-06T10:00:00.000Z")) => {
  let at = start;
  return () => new Date((at += 1000));
};
const noSleep = async () => {};
const local = (): LedgerOptions => ({ now: clock(), sleep: noSleep });

const input = (overrides: Partial<ApprovalInput> = {}): ApprovalInput => ({
  repoKey,
  commitSha: sha,
  auditDigest: `sha256:${"c".repeat(64)}`,
  capability: "content-only",
  verdict: "safe",
  approvedBy: "t3-card",
  threadId: "thread-1",
  messageId: "message-1",
  ...overrides,
});

const ledgerLines = (home: string) => readFileSync(ledgerFile(home), "utf8").trim().split("\n").map((line) => JSON.parse(line));

describe("the local approvals ledger", () => {
  test("approves a commit at the current revoke epoch and finds it again", async () => {
    const home = temp.make("home-");
    expect(await currentRevokeEpoch(home, repoKey, local())).toBe(0);
    const row = await appendApproval(home, input({ commitSha: sha.toUpperCase() }), 0, local());
    expect(row).toEqual({ type: "approve", ...input(), epoch: 0, approvedAt: "2026-12-06T10:00:01.000Z" });
    expect(await lookupApproval(home, repoKey, sha, local())).toEqual(row);
    expect(await lookupApproval(home, repoKey, otherSha, local())).toBeUndefined();
    expect(await listApprovals(home, local())).toEqual([row]);
    expect(ledgerLines(home)).toEqual([row]);
  });

  test("a revoke raises the epoch and drops every earlier approval of that source only", async () => {
    const home = temp.make("home-");
    const options = local();
    await appendApproval(home, input(), 0, options);
    const kept = await appendApproval(home, input({ repoKey: "github.com/example/other" }), 0, options);
    const revoke = await appendRevoke(home, repoKey, { ...options, reason: "removed by the person" });
    expect(revoke).toEqual({ type: "revoke", repoKey, epoch: 1, revokedAt: "2026-12-06T10:00:03.000Z", reason: "removed by the person" });
    expect(await currentRevokeEpoch(home, repoKey, options)).toBe(1);
    expect(await lookupApproval(home, repoKey, sha, options)).toBeUndefined();
    expect(await listApprovals(home, options)).toEqual([kept]);
    const again = await appendApproval(home, input({ commitSha: otherSha }), 1, options);
    expect(await lookupApproval(home, repoKey, otherSha, options)).toEqual(again);
    expect((await appendRevoke(home, repoKey, options)).epoch).toBe(2);
  });

  test("refuses an approval whose inspection saw an older epoch, so a raced revoke wins", async () => {
    const home = temp.make("home-");
    const inspectedAt = await currentRevokeEpoch(home, repoKey, local());
    await appendRevoke(home, repoKey, local());
    const error = await appendApproval(home, input(), inspectedAt, local()).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(StaleEpochError);
    expect(error).toMatchObject({ repoKey, expected: 0, current: 1 });
    expect(ledgerLines(home).map((row) => row.type)).toEqual(["revoke"]);
    expect(await lookupApproval(home, repoKey, sha, local())).toBeUndefined();
  });

  test("ignores an approve row written behind or ahead of the source's epoch", () => {
    const rows = [
      { type: "revoke", repoKey, epoch: 1, revokedAt: "2026-12-06T10:00:00.000Z" },
      { type: "approve", ...input(), epoch: 0, approvedAt: "2026-12-06T10:00:01.000Z" },
      { type: "approve", ...input({ commitSha: otherSha }), epoch: 2, approvedAt: "2026-12-06T10:00:02.000Z" },
    ];
    const home = temp.make("home-");
    mkdirSync(join(home, ".local/state/hedge"), { recursive: true });
    writeFileSync(ledgerFile(home), rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
    return Promise.all([
      expect(lookupApproval(home, repoKey, sha, local())).resolves.toBeUndefined(),
      expect(lookupApproval(home, repoKey, otherSha, local())).resolves.toBeUndefined(),
      expect(currentRevokeEpoch(home, repoKey, local())).resolves.toBe(1),
    ]);
  });

  test("waits for the lock another Hedge run holds, and gives up once the wait runs out", async () => {
    const home = temp.make("home-");
    mkdirSync(join(home, ".local/state/hedge"), { recursive: true });
    const held = tryLock(lockFile(home))!;
    let waited = 0;
    const busy = await appendApproval(home, input(), 0, { now: clock(), sleep: async (ms) => { waited += ms; }, lockWaitMs: 1000 }).catch((caught: unknown) => caught);
    expect(busy).toBeInstanceOf(LedgerBusyError);
    expect(waited).toBe(1000);
    expect(existsSync(ledgerFile(home))).toBe(false);
    const row = await appendApproval(home, input(), 0, { now: clock(), sleep: async () => held.release(), lockWaitMs: 1000 });
    expect(await lookupApproval(home, repoKey, sha, local())).toEqual(row);
  });

  test("refuses to read or write through a linked state folder or a linked ledger file", async () => {
    const home = temp.make("home-");
    const elsewhere = temp.make("elsewhere-");
    mkdirSync(join(home, ".local"), { recursive: true });
    symlinkSync(elsewhere, join(home, ".local/state"));
    await expect(appendApproval(home, input(), 0, local())).rejects.toThrow("Parent is not a real directory");
    await expect(lookupApproval(home, repoKey, sha, local())).rejects.toThrow("Parent is not a real directory");
    await expect(readLocalApprovalCache(home)).rejects.toThrow("Parent is not a real directory");
    expect(existsSync(join(elsewhere, "hedge/approved-sources.jsonl"))).toBe(false);

    const linked = temp.make("home-");
    mkdirSync(join(linked, ".local/state/hedge"), { recursive: true });
    writeFileSync(join(elsewhere, "rows.jsonl"), "");
    symlinkSync(join(elsewhere, "rows.jsonl"), ledgerFile(linked));
    await expect(appendApproval(linked, input(), 0, local())).rejects.toThrow();
    await expect(lookupApproval(linked, repoKey, sha, local())).rejects.toThrow();
    expect(readFileSync(join(elsewhere, "rows.jsonl"), "utf8")).toBe("");
  });

  test("fails closed on a corrupt line: no read answers and no write lands", async () => {
    const home = temp.make("home-");
    await appendApproval(home, input(), 0, local());
    appendFileSync(ledgerFile(home), '{"type":"revoke","repoKey":\n');
    const before = readFileSync(ledgerFile(home), "utf8");
    const read = await lookupApproval(home, repoKey, sha, local()).catch((caught: unknown) => caught);
    expect(read).toBeInstanceOf(CorruptLedgerError);
    expect((read as Error).message).toContain("line 2");
    await expect(appendRevoke(home, repoKey, local())).rejects.toBeInstanceOf(CorruptLedgerError);
    await expect(appendApproval(home, input({ commitSha: otherSha }), 0, local())).rejects.toBeInstanceOf(CorruptLedgerError);
    expect(readFileSync(ledgerFile(home), "utf8")).toBe(before);
  });

  test.each([
    ["an unknown verdict", { verdict: "fine" }],
    ["a short commit", { commitSha: "abc123" }],
    ["an unknown approver", { approvedBy: "agent" }],
    ["a negative epoch", { epoch: -1 }],
    ["an empty source", { repoKey: "" }],
  ])("reads a row with %s as corruption", (_, change) => {
    const row = { type: "approve", ...input(), epoch: 0, approvedAt: "2026-12-06T10:00:01.000Z", ...change };
    expect(() => parseApprovalLedger(`\n${JSON.stringify(row)}\n`)).toThrow(CorruptLedgerError);
  });

  test("skips empty lines and reads a missing ledger as empty", async () => {
    const row = { type: "approve" as const, ...input(), epoch: 0, approvedAt: "2026-12-06T10:00:01.000Z" };
    expect(parseApprovalLedger(`\n${JSON.stringify(row)}\n\n`)).toEqual([row]);
    expect(await listApprovals(temp.make("home-"), local())).toEqual([]);
  });

  test("refuses to write an approval it could not read back", async () => {
    const home = temp.make("home-");
    await expect(appendApproval(home, input({ verdict: "fine" as "safe" }), 0, local())).rejects.toThrow("not a valid approval");
    expect(existsSync(ledgerFile(home))).toBe(false);
  });
});

type Hub = { home: string; calls: string[][]; down: boolean };

function hubRunner(hub: Hub, host = "hub.example"): LedgerRunner {
  return async (argv, stdin) => {
    hub.calls.push(argv);
    if (hub.down) return { code: 255, stdout: "", stderr: "ssh: connect to host hub.example port 22: Connection timed out\n" };
    expect(argv.slice(0, 2)).toEqual(["ssh", "-T"]);
    expect(argv.at(-2)).toBe(host);
    const remote = argv.at(-1)!;
    const call = remote.endsWith(" source --ledger-read") ? "read" : remote.endsWith(" source --ledger-append") ? "append" : undefined;
    if (!call) return { code: 1, stdout: "", stderr: "hedge: unknown command\n" };
    return answerHubLedgerCall(hub.home, call, stdin, { now: clock(Date.parse("2026-12-06T12:00:00.000Z")), sleep: noSleep });
  };
}

describe("the approvals ledger on a hub", () => {
  const setup = () => {
    const hub: Hub = { home: temp.make("hub-"), calls: [], down: false };
    const node = temp.make("node-");
    const options: LedgerOptions = { hub: { host: "hub.example", run: hubRunner(hub) }, now: clock(), sleep: noSleep };
    return { hub, node, options };
  };

  test("writes approvals and revokes on the hub and mirrors the hub's ledger on the node", async () => {
    const { hub, node, options } = setup();
    expect(await currentRevokeEpoch(node, repoKey, options)).toBe(0);
    const row = await appendApproval(node, input(), 0, options);
    expect(row.approvedAt).toBe("2026-12-06T12:00:01.000Z");
    expect(ledgerLines(hub.home)).toEqual([row]);
    expect(ledgerLines(node)).toEqual([row]);
    expect(await lookupApproval(node, repoKey, sha, options)).toEqual(row);

    const revoke = await appendRevoke(node, repoKey, options);
    expect(revoke.epoch).toBe(1);
    expect(ledgerLines(hub.home)).toEqual([row, revoke]);
    expect(ledgerLines(node)).toEqual([row, revoke]);
    expect(await lookupApproval(node, repoKey, sha, options)).toBeUndefined();
  });

  test("a revoke that lands on the hub from another machine makes this node's stale approval fail", async () => {
    const { hub, node, options } = setup();
    const inspected = await currentRevokeEpoch(node, repoKey, options);
    const other = temp.make("other-");
    await appendRevoke(other, repoKey, { ...options, hub: { host: "hub.example", run: hubRunner(hub) } });
    await expect(appendApproval(node, input(), inspected, options)).rejects.toBeInstanceOf(StaleEpochError);
    expect(ledgerLines(hub.home).map((each) => each.type)).toEqual(["revoke"]);
  });

  test("a hub read refreshes the node's mirror, so a revoke from another machine reaches its offline reads", async () => {
    const { hub, node, options } = setup();
    await appendApproval(node, input(), 0, options);
    await appendRevoke(temp.make("other-"), repoKey, { ...options, hub: { host: "hub.example", run: hubRunner(hub) } });
    expect((await readLocalApprovalCache(node)).get(repoKey)?.approvals.has(sha)).toBe(true);
    expect(await listApprovals(node, options)).toEqual([]);
    hub.down = true;
    expect((await readLocalApprovalCache(node)).get(repoKey)).toEqual({ epoch: 1, approvals: new Map() });
  });

  test("a hub outage fails reads and writes closed, and the node's mirror still serves an approved commit", async () => {
    const { hub, node, options } = setup();
    const row = await appendApproval(node, input(), 0, options);
    hub.down = true;
    await expect(lookupApproval(node, repoKey, sha, options)).rejects.toBeInstanceOf(HubUnreachableError);
    await expect(currentRevokeEpoch(node, repoKey, options)).rejects.toBeInstanceOf(HubUnreachableError);
    await expect(appendRevoke(node, repoKey, options)).rejects.toBeInstanceOf(HubUnreachableError);
    await expect(appendApproval(node, input({ commitSha: otherSha }), 0, options)).rejects.toBeInstanceOf(HubUnreachableError);
    const cached = await readLocalApprovalCache(node);
    expect(cached.get(repoKey)?.approvals.get(sha)).toEqual(row);
    expect(cached.get(repoKey)?.approvals.has(otherSha)).toBe(false);
    expect(ledgerLines(hub.home)).toEqual([row]);
  });

  test("a hub that answers without the ledger call fails closed and leaves the mirror alone", async () => {
    const { node } = setup();
    const options: LedgerOptions = { hub: { host: "hub.example", run: async () => ({ code: 0, stdout: "not json", stderr: "" }) }, now: clock(), sleep: noSleep };
    await expect(appendApproval(node, input(), 0, options)).rejects.toBeInstanceOf(HubUnreachableError);
    expect(existsSync(ledgerFile(node))).toBe(false);
  });

  test("a corrupt hub ledger fails the call on the hub, not just on the node", async () => {
    const { hub, node, options } = setup();
    await appendApproval(node, input(), 0, options);
    appendFileSync(ledgerFile(hub.home), "{broken\n");
    await expect(appendRevoke(node, repoKey, options)).rejects.toThrow("line 2");
    await expect(lookupApproval(node, repoKey, sha, options)).rejects.toThrow("line 2");
    expect(ledgerLines(node).length).toBe(1);
  });

  test("the node mirror replaces its file in one step", async () => {
    const { node, options } = setup();
    await appendApproval(node, input(), 0, options);
    renameSync(ledgerFile(node), `${ledgerFile(node)}.old`);
    symlinkSync(`${ledgerFile(node)}.old`, ledgerFile(node));
    await appendRevoke(node, repoKey, options);
    expect(ledgerLines(node).map((each) => each.type)).toEqual(["approve", "revoke"]);
    expect(readFileSync(`${ledgerFile(node)}.old`, "utf8").trim().split("\n").length).toBe(1);
  });
});
