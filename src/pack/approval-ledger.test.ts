import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnRunner } from "../adapters/run.ts";
import { tryLock } from "../lock.ts";
import { tempDirs } from "../testing/git.ts";
import {
  answerHubLedgerCall,
  appendApproval,
  appendRevoke,
  CorruptLedgerError,
  currentRevokeEpoch,
  HubLedgerError,
  HubUnreachableError,
  hubMirrorPath,
  knownApproval,
  knownLedger,
  LedgerBusyError,
  listApprovals,
  lookupApproval,
  parseApprovalLedger,
  StaleEpochError,
  type ApprovalInput,
  type LedgerOptions,
  type LedgerRunner,
} from "./approval-ledger.ts";

const temp = tempDirs();
afterEach(() => temp.cleanup());

const sha = "a".repeat(40);
const otherSha = "b".repeat(40);
const longSha = "d".repeat(64);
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
const approveRow = (overrides: Record<string, unknown> = {}) => ({ type: "approve" as const, ...input(), epoch: 0, approvedAt: "2026-12-06T10:00:01.000Z", ...overrides });
const revokeRow = (epoch: number) => ({ type: "revoke" as const, repoKey, epoch, revokedAt: "2026-12-06T10:00:02.000Z" });

const ledgerLines = (home: string) => readFileSync(ledgerFile(home), "utf8").trim().split("\n").map((line) => JSON.parse(line));
const writeLedger = (home: string, rows: unknown[]) => {
  mkdirSync(join(home, ".local/state/hedge"), { recursive: true });
  writeFileSync(ledgerFile(home), rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
};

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

  test("approves a 64-character commit", async () => {
    const home = temp.make("home-");
    const long = await appendApproval(home, input({ commitSha: longSha }), 0, local());
    expect(await lookupApproval(home, repoKey, longSha, local())).toEqual(long);
    expect(ledgerLines(home)).toEqual([long]);
  });

  test("the hub refuses an older node's terminal approval of a blocked commit and keeps its ledger as it was", async () => {
    const home = temp.make("home-");
    writeLedger(home, [approveRow()]);
    const terminal = { type: "approve", expectedEpoch: 0, input: { ...input({ commitSha: otherSha }), verdict: "block", approvedBy: "tty-allow-blocked", threadId: undefined, messageId: undefined } };
    const reply = await answerHubLedgerCall(home, "append", JSON.stringify(terminal), local());
    expect(reply).toMatchObject({ code: 1, stdout: "", stderr: expect.stringContaining("not a valid approval") });
    expect(ledgerLines(home)).toEqual([approveRow()]);
  });

  test("the hub refuses an approval with files that names no file digest, or a plain approval that names one, and keeps its ledger as it was", async () => {
    const home = temp.make("home-");
    writeLedger(home, [approveRow()]);
    const requests = [...[undefined, "", "D".repeat(64), "d".repeat(63)].map((treeDigest) => ({ type: "approve-files", treeDigest })), { type: "approve", treeDigest: "x" }, { type: "approve", treeDigest: "d".repeat(64) }];
    for (const { type, treeDigest } of requests) {
      const reply = await answerHubLedgerCall(home, "append", JSON.stringify({ type, expectedEpoch: 0, input: input({ treeDigest }) }), local());
      expect(reply).toMatchObject({ code: 1, stdout: "", stderr: expect.stringContaining("not an approve or revoke request") });
    }
    expect(ledgerLines(home)).toEqual([approveRow()]);
  });

  test("reads an older terminal approval of a blocked commit, which approves nothing and clears an earlier approval of that commit", async () => {
    const home = temp.make("home-");
    const card = approveRow({ commitSha: otherSha });
    const terminal = approveRow({ commitSha: otherSha, verdict: "block", approvedBy: "tty-allow-blocked", threadId: undefined, messageId: undefined });
    writeLedger(home, [approveRow(), card, terminal]);
    expect(await lookupApproval(home, repoKey, otherSha, local())).toBeUndefined();
    expect(await listApprovals(home, local())).toEqual([approveRow()]);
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

  test.each([
    ["an approval behind its source's epoch", [revokeRow(1), approveRow({ epoch: 0 })]],
    ["an approval ahead of its source's epoch", [approveRow({ epoch: 1 })]],
    ["a revoke that repeats the current epoch", [approveRow(), revokeRow(1), revokeRow(1)]],
    ["a revoke that skips an epoch", [approveRow(), revokeRow(2)]],
  ])("reads %s as corruption", async (_, rows) => {
    const home = temp.make("home-");
    writeLedger(home, rows);
    await expect(lookupApproval(home, repoKey, sha, local())).rejects.toBeInstanceOf(CorruptLedgerError);
    await expect(appendRevoke(home, repoKey, local())).rejects.toBeInstanceOf(CorruptLedgerError);
  });

  test("names the file's own line of a row out of order, also after empty lines", async () => {
    const home = temp.make("home-");
    mkdirSync(join(home, ".local/state/hedge"), { recursive: true });
    writeFileSync(ledgerFile(home), `${JSON.stringify(approveRow())}\n\n${JSON.stringify(revokeRow(2))}\n`);
    await expect(lookupApproval(home, repoKey, sha, local())).rejects.toThrow("line 3 of");
  });

  test("waits for the lock another Hedge run holds, and gives up once the wait runs out", async () => {
    const home = temp.make("home-");
    mkdirSync(join(home, ".local/state/hedge"), { recursive: true });
    const held = tryLock(lockFile(home))!;
    const busy = await appendApproval(home, input(), 0, { now: clock(), sleep: noSleep, lockWaitMs: 1000 }).catch((caught: unknown) => caught);
    expect(busy).toBeInstanceOf(LedgerBusyError);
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
    expect(existsSync(join(elsewhere, "hedge/approved-sources.jsonl"))).toBe(false);

    const linked = temp.make("home-");
    mkdirSync(join(linked, ".local/state/hedge"), { recursive: true });
    writeFileSync(join(elsewhere, "rows.jsonl"), "");
    symlinkSync(join(elsewhere, "rows.jsonl"), ledgerFile(linked));
    await expect(appendApproval(linked, input(), 0, local())).rejects.toThrow();
    await expect(lookupApproval(linked, repoKey, sha, local())).rejects.toThrow();
    expect(readFileSync(join(elsewhere, "rows.jsonl"), "utf8")).toBe("");
  });

  test("refuses a linked lock file and never creates the file it points at", async () => {
    const home = temp.make("home-");
    const elsewhere = temp.make("elsewhere-");
    mkdirSync(join(home, ".local/state/hedge"), { recursive: true });
    symlinkSync(join(elsewhere, "made.lock"), lockFile(home));
    await expect(lookupApproval(home, repoKey, sha, local())).rejects.toThrow();
    expect(existsSync(join(elsewhere, "made.lock"))).toBe(false);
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
    ["an upper-case commit", { commitSha: sha.toUpperCase() }],
    ["an unknown approver", { approvedBy: "agent" }],
    ["a negative epoch", { epoch: -1 }],
    ["an empty source", { repoKey: "" }],
    ["a card approval of a blocked source", { verdict: "block" }],
    ["a card approval without its card", { messageId: undefined }],
    ["a terminal approval of a safe source", { approvedBy: "tty-allow-blocked" }],
  ])("reads a row with %s as corruption", (_, change) => {
    expect(() => parseApprovalLedger(`\n${JSON.stringify(approveRow(change))}\n`)).toThrow(CorruptLedgerError);
  });

  test("skips empty lines and reads a missing ledger as empty", async () => {
    expect(parseApprovalLedger(`\n${JSON.stringify(approveRow())}\n\n`)).toEqual([approveRow()]);
    expect(await listApprovals(temp.make("home-"), local())).toEqual([]);
  });

  test("refuses to write an approval it could not read back", async () => {
    const home = temp.make("home-");
    await expect(appendApproval(home, input({ verdict: "fine" as "safe" }), 0, local())).rejects.toThrow("not a valid approval");
    expect(existsSync(ledgerFile(home))).toBe(false);
  });
});

let hubEntry = "";
beforeAll(() => {
  hubEntry = join(mkdtempSync(join(tmpdir(), "hub-entry-")), "hedge-entry.ts");
  writeFileSync(hubEntry, `
import { answerHubLedgerCall } from ${JSON.stringify(join(import.meta.dir, "approval-ledger.ts"))};
const [command, flag] = process.argv.slice(2);
const call = command === "source" && flag === "--ledger-read" ? "read" : command === "source" && flag === "--ledger-append" ? "append" : undefined;
if (!call) { process.stderr.write("hedge: unknown command\\n"); process.exit(1); }
const reply = await answerHubLedgerCall(process.env.HOME!, call, call === "append" ? await Bun.stdin.text() : "", { now: () => new Date("2026-12-06T12:00:00.000Z") });
process.stdout.write(reply.stdout);
process.stderr.write(reply.stderr);
process.exit(reply.code);
`);
});
afterAll(() => rmSync(dirname(hubEntry), { recursive: true, force: true }));

type Hub = { home: string; down: boolean };

function makeHub(): Hub {
  const home = temp.make("hub-");
  const launcher = join(home, ".local/share/hedge/engine/hedge");
  mkdirSync(join(home, ".local/share/hedge/engine"), { recursive: true });
  writeFileSync(launcher, `exec ${JSON.stringify(process.execPath)} ${JSON.stringify(hubEntry)} "$@"\n`);
  chmodSync(launcher, 0o755);
  return { home, down: false };
}

function sshWouldRun(argv: string[], host: string) {
  if (argv[0] !== "ssh" || argv.at(-2) !== host || !argv.at(-1)) return false;
  const parsed = Bun.spawnSync(["ssh", "-G", ...argv.slice(1, -1)], { stdout: "pipe", stderr: "ignore" });
  const withoutHost = Bun.spawnSync(["ssh", "-G", ...argv.slice(1, -2)], { stdout: "ignore", stderr: "ignore" });
  return parsed.exitCode === 0 && withoutHost.exitCode !== 0 && parsed.stdout.toString().split("\n").includes(`hostname ${host}`);
}


function sshTo(hub: Hub, host = "hub.example"): LedgerRunner {
  return async (argv, options = {}) => {
    if (hub.down) return { code: 255, stdout: "", stderr: `ssh: connect to host ${host} port 22: Connection timed out\n` };
    if (!sshWouldRun(argv, host)) return { code: 255, stdout: "", stderr: "ssh: Could not resolve hostname\n" };
    return spawnRunner(["sh", "-c", argv.at(-1)!], { ...options, home: hub.home });
  };
}

describe("the approvals ledger on a hub", () => {
  const setup = () => {
    const hub = makeHub();
    const node = temp.make("node-");
    const options: LedgerOptions = { hub: { host: "hub.example", run: sshTo(hub) }, now: clock(), sleep: noSleep };
    return { hub, node, options };
  };
  const answering = (stdout: string): LedgerRunner => async () => ({ code: 0, stdout, stderr: "" });

  test("writes approvals and revokes on the hub through its launcher, and the node keeps only its mirror of the hub's answer", async () => {
    const { hub, node, options } = setup();
    expect(await currentRevokeEpoch(node, repoKey, options)).toBe(0);
    const row = await appendApproval(node, input(), 0, options);
    expect(row.approvedAt).toBe("2026-12-06T12:00:00.000Z");
    expect(ledgerLines(hub.home)).toEqual([row]);
    expect(await lookupApproval(node, repoKey, sha, options)).toEqual(row);

    const revoke = await appendRevoke(node, repoKey, options);
    expect(revoke.epoch).toBe(1);
    expect(ledgerLines(hub.home)).toEqual([row, revoke]);
    expect(await lookupApproval(node, repoKey, sha, options)).toBeUndefined();
    expect(existsSync(ledgerFile(node))).toBe(false);
    expect(readFileSync(join(node, hubMirrorPath("hub.example")), "utf8")).toBe(readFileSync(ledgerFile(hub.home), "utf8"));
  });

  test("sends an approval with its files as a request an older hub refuses before it writes, and keeps the files on the hub", async () => {
    const { hub, node, options } = setup();
    const sent: string[] = [];
    const run: LedgerRunner = async (argv, runOptions) => (sent.push(String(runOptions?.input ?? "")), options.hub!.run!(argv, runOptions));
    const row = await appendApproval(node, input({ treeDigest: "d".repeat(64) }), 0, { ...options, hub: { host: "hub.example", run } });
    expect(sent.map((stdin) => (stdin ? JSON.parse(stdin).type : undefined)).filter(Boolean)).toEqual(["approve-files"]);
    expect(ledgerLines(hub.home)).toEqual([row]);
    expect(row.treeDigest).toBe("d".repeat(64));
  });

  test("a hub approve and a hub revoke each write the hub's answer to the mirror, so a hub outage right after still sees them", async () => {
    const { hub, node, options } = setup();
    const row = await appendApproval(node, input(), 0, options);
    hub.down = true;
    expect(await knownApproval(node, repoKey, sha, options)).toEqual({ row, mirror: true });
    hub.down = false;
    await appendRevoke(node, repoKey, options);
    hub.down = true;
    expect(await knownApproval(node, repoKey, sha, options)).toEqual({ row: undefined, mirror: true });
    expect((await knownLedger(node, options)).folded?.get(repoKey)?.epoch).toBe(1);
  });

  test("a hub answer older than the mirror never shortens it, an approval that a newer revoke in the mirror ends fails, and one that does not continue it fails the call", async () => {
    const { node, options } = setup();
    const approval = approveRow({ approvedAt: "2026-12-06T12:00:00.000Z" });
    const newer = `${JSON.stringify(approval)}\n${JSON.stringify(revokeRow(1))}\n`;
    mkdirSync(dirname(join(node, hubMirrorPath("hub.example"))), { recursive: true });
    writeFileSync(join(node, hubMirrorPath("hub.example")), newer);
    const older = answering(JSON.stringify({ outcome: "appended", row: approval, ledger: `${JSON.stringify(approval)}\n` }));
    await expect(appendApproval(node, input(), 0, { ...options, hub: { host: "hub.example", run: older } })).rejects.toBeInstanceOf(StaleEpochError);
    expect(readFileSync(join(node, hubMirrorPath("hub.example")), "utf8")).toBe(newer);
    const otherKey = approveRow({ repoKey: "github.com/example/other", approvedAt: "2026-12-06T12:00:00.000Z" });
    const unrelated = `${JSON.stringify(approval)}\n${JSON.stringify(otherKey)}\n`;
    writeFileSync(join(node, hubMirrorPath("hub.example")), unrelated);
    expect(await appendApproval(node, input(), 0, { ...options, hub: { host: "hub.example", run: older } })).toEqual(approval);
    expect(readFileSync(join(node, hubMirrorPath("hub.example")), "utf8")).toBe(unrelated);
    writeFileSync(join(node, hubMirrorPath("hub.example")), newer);
    const other = approveRow({ commitSha: otherSha, approvedAt: "2026-12-06T12:00:00.000Z" });
    const forked = answering(JSON.stringify({ outcome: "appended", row: other, ledger: `${JSON.stringify(other)}\n` }));
    await expect(appendApproval(node, input({ commitSha: otherSha }), 0, { ...options, hub: { host: "hub.example", run: forked } })).rejects.toBeInstanceOf(HubLedgerError);
    expect(readFileSync(join(node, hubMirrorPath("hub.example")), "utf8")).toBe(newer);
  });

  test("an append waits for the mirror lock before it asks the hub, and asks nothing when the wait runs out", async () => {
    const { hub, node, options } = setup();
    const asked: string[] = [];
    const counting = { ...options, lockWaitMs: 0, hub: { host: "hub.example", run: (async (argv, runOptions) => (asked.push(argv.join(" ")), options.hub!.run!(argv, runOptions))) as LedgerRunner } };
    const held = tryLock(`${join(node, hubMirrorPath("hub.example"))}.lock`)!;
    try {
      await expect(appendApproval(node, input(), 0, counting)).rejects.toBeInstanceOf(HubLedgerError);
      await expect(appendRevoke(node, repoKey, counting)).rejects.toBeInstanceOf(HubLedgerError);
      expect(asked).toEqual([]);
      expect(existsSync(ledgerFile(hub.home))).toBe(false);
    } finally {
      held.release();
    }
    await appendApproval(node, input(), 0, counting);
    expect(asked).toHaveLength(1);
  });

  test("a revoke from another machine makes this node's stale approval fail", async () => {
    const { hub, node, options } = setup();
    const inspected = await currentRevokeEpoch(node, repoKey, options);
    await appendRevoke(temp.make("other-"), repoKey, options);
    await expect(appendApproval(node, input(), inspected, options)).rejects.toBeInstanceOf(StaleEpochError);
    expect(ledgerLines(hub.home).map((each) => each.type)).toEqual(["revoke"]);
  });

  test("the hub answers a read only under its ledger lock, so it never hands out a row still being written", async () => {
    const { hub } = setup();
    writeLedger(hub.home, [approveRow()]);
    const held = tryLock(lockFile(hub.home))!;
    const busy = await answerHubLedgerCall(hub.home, "read", "", { sleep: noSleep, lockWaitMs: 1000 });
    expect(busy).toMatchObject({ code: 1, stdout: "" });
    expect(busy.stderr).toContain("Another Hedge run holds");
    held.release();
    expect((await answerHubLedgerCall(hub.home, "read", "", { sleep: noSleep })).stdout).toBe(`${JSON.stringify(approveRow())}\n`);
  });

  test.each([
    ["without its launcher", (home: string) => rmSync(join(home, ".local/share/hedge"), { recursive: true })],
    ["whose launcher cannot find its runtime", (home: string) => writeFileSync(join(home, ".local/share/hedge/engine/hedge"), "exec /nonexistent/bun \"$@\"\n")],
    ["whose Hedge has no ledger call", (home: string) => writeFileSync(join(home, ".local/share/hedge/engine/hedge"), `echo "hedge: unknown command source" >&2; exit 2\n`)],
  ])("a reachable hub %s is a refusal, not an outage", async (_, breakHub) => {
    const { hub, node, options } = setup();
    breakHub(hub.home);
    for (const call of [() => lookupApproval(node, repoKey, sha, options), () => appendApproval(node, input(), 0, options)]) {
      const error = await call().catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(HubLedgerError);
      expect(error).not.toBeInstanceOf(HubUnreachableError);
    }
  });

  test.each([
    ["an approval for another source", (row: Record<string, unknown>) => ({ ...row, repoKey: "github.com/example/other" })],
    ["an approval for another commit", (row: Record<string, unknown>) => ({ ...row, commitSha: otherSha })],
  ])("refuses a hub answer with %s", async (_, change) => {
    const { node, options } = setup();
    const row = change(approveRow({ approvedAt: "2026-12-06T12:00:00.000Z" }));
    const lying = answering(JSON.stringify({ outcome: "appended", row, ledger: `${JSON.stringify(row)}\n` }));
    await expect(appendApproval(node, input(), 0, { ...options, hub: { host: "hub.example", run: lying } })).rejects.toBeInstanceOf(HubLedgerError);
  });

  test("refuses a hub answer whose ledger lacks the approval it reports", async () => {
    const { node, options } = setup();
    const row = approveRow({ approvedAt: "2026-12-06T12:00:00.000Z" });
    const lying = answering(JSON.stringify({ outcome: "appended", row, ledger: "" }));
    await expect(appendApproval(node, input(), 0, { ...options, hub: { host: "hub.example", run: lying } })).rejects.toBeInstanceOf(HubLedgerError);
  });

  test("refuses a hub revoke answer whose ledger does not hold the revoke", async () => {
    const { node, options } = setup();
    const row = { type: "revoke", repoKey, epoch: 0, revokedAt: "2026-12-06T12:00:00.000Z" };
    const lying = answering(JSON.stringify({ outcome: "appended", row, ledger: "" }));
    await expect(appendRevoke(node, repoKey, { ...options, hub: { host: "hub.example", run: lying } })).rejects.toBeInstanceOf(HubLedgerError);
  });

  test("refuses a hub revoke answer that reuses an earlier revoke followed by an approval", async () => {
    const { node, options } = setup();
    const earlier = revokeRow(1);
    const active = approveRow({ epoch: 1, approvedAt: "2026-12-06T12:05:00.000Z" });
    const lying = answering(JSON.stringify({ outcome: "appended", row: earlier, ledger: `${JSON.stringify(earlier)}\n${JSON.stringify(active)}\n` }));
    await expect(appendRevoke(node, repoKey, { ...options, hub: { host: "hub.example", run: lying } })).rejects.toBeInstanceOf(HubLedgerError);
  });

  test.each([
    ["the epoch the approval expected", 0, ""],
    ["an epoch its ledger does not show", 2, `${JSON.stringify(revokeRow(1))}\n`],
  ])("refuses a stale hub answer that names %s", async (_, current, ledger) => {
    const { node, options } = setup();
    const lying = answering(JSON.stringify({ outcome: "stale", current, ledger }));
    await expect(appendApproval(node, input(), 0, { ...options, hub: { host: "hub.example", run: lying } })).rejects.toBeInstanceOf(HubLedgerError);
  });

  test.each([
    ["a broken line", "{broken\n"],
    ["a revoke that skips an epoch", `${JSON.stringify(revokeRow(2))}\n`],
  ])("reads a hub answer whose ledger holds %s as a hub refusal", async (_, ledger) => {
    const { node, options } = setup();
    const row = approveRow({ approvedAt: "2026-12-06T12:00:00.000Z" });
    const calls: Array<() => Promise<unknown>> = [
      () => appendApproval(node, input(), 0, { ...options, hub: { host: "hub.example", run: answering(JSON.stringify({ outcome: "appended", row, ledger })) } }),
      () => appendApproval(node, input(), 0, { ...options, hub: { host: "hub.example", run: answering(JSON.stringify({ outcome: "stale", current: 1, ledger })) } }),
      () => lookupApproval(node, repoKey, sha, { ...options, hub: { host: "hub.example", run: answering(ledger) } }),
      () => currentRevokeEpoch(node, repoKey, { ...options, hub: { host: "hub.example", run: answering(ledger) } }),
    ];
    for (const call of calls) {
      const error = await call().catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(HubLedgerError);
      expect((error as Error).message).toContain("hub.example");
    }
  });

  test("a node that cannot start ssh has an outage", async () => {
    const { node, options } = setup();
    const noSsh: LedgerRunner = (argv, runOptions) => spawnRunner(["/nonexistent/ssh", ...argv.slice(1)], runOptions);
    await expect(lookupApproval(node, repoKey, sha, { ...options, hub: { host: "hub.example", run: noSsh } })).rejects.toBeInstanceOf(HubUnreachableError);
  });

  test("a hub outage fails reads and writes closed", async () => {
    const { hub, node, options } = setup();
    const row = await appendApproval(node, input(), 0, options);
    hub.down = true;
    await expect(lookupApproval(node, repoKey, sha, options)).rejects.toBeInstanceOf(HubUnreachableError);
    await expect(currentRevokeEpoch(node, repoKey, options)).rejects.toBeInstanceOf(HubUnreachableError);
    await expect(appendRevoke(node, repoKey, options)).rejects.toBeInstanceOf(HubUnreachableError);
    await expect(appendApproval(node, input({ commitSha: otherSha }), 0, options)).rejects.toBeInstanceOf(HubUnreachableError);
    expect(ledgerLines(hub.home)).toEqual([row]);
  });

  test("a corrupt hub ledger fails the call as a refusal, not an outage", async () => {
    const { hub, node, options } = setup();
    await appendApproval(node, input(), 0, options);
    appendFileSync(ledgerFile(hub.home), "{broken\n");
    for (const call of [() => appendRevoke(node, repoKey, options), () => lookupApproval(node, repoKey, sha, options)]) {
      const error = await call().catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(HubLedgerError);
      expect((error as Error).message).toContain("line 2");
    }
  });
});

describe("the known approval of a source", () => {
  const setup = () => {
    const hub = makeHub();
    const node = temp.make("node-");
    const options: LedgerOptions = { hub: { host: "hub.example", run: sshTo(hub) }, now: clock(), sleep: noSleep };
    return { hub, node, options };
  };
  const mirrorFile = (home: string) => join(home, hubMirrorPath("hub.example"));

  test("reads the local ledger when the machine has no hub", async () => {
    const home = temp.make("home-");
    expect(await knownApproval(home, repoKey, sha, local())).toEqual({ row: undefined, mirror: false });
    writeLedger(home, [approveRow()]);
    expect(await knownApproval(home, repoKey, sha, local())).toEqual({ row: approveRow(), mirror: false });
  });

  test("keeps a private mirror of each hub read and answers from it while the hub is down", async () => {
    const { hub, node, options } = setup();
    const row = await appendApproval(node, input(), 0, options);
    expect(await knownApproval(node, repoKey, sha, options)).toEqual({ row, mirror: false });
    expect(statSync(mirrorFile(node)).mode & 0o777).toBe(0o600);
    hub.down = true;
    expect(await knownApproval(node, repoKey, sha, options)).toEqual({ row, mirror: true });
    expect(await knownApproval(node, repoKey, otherSha, options)).toEqual({ row: undefined, mirror: true });
    expect(await knownApproval(node, repoKey, sha, { ...options, hub: { host: "other.example", run: sshTo(hub, "other.example") } })).toEqual({ row: undefined, mirror: true });
  });

  test("a revoke the hub reports replaces the mirror, so a later outage keeps the source revoked", async () => {
    const { hub, node, options } = setup();
    await appendApproval(node, input(), 0, options);
    await knownApproval(node, repoKey, sha, options);
    await appendRevoke(temp.make("other-"), repoKey, options);
    expect((await knownApproval(node, repoKey, sha, options)).row).toBeUndefined();
    hub.down = true;
    expect(await knownApproval(node, repoKey, sha, options)).toEqual({ row: undefined, mirror: true });
  });

  test("a read that answers with an older ledger than the mirror holds never rolls the mirror back", async () => {
    const { hub, node, options } = setup();
    await appendApproval(node, input(), 0, options);
    const hubLedger = join(hub.home, ".local/state/hedge/approved-sources.jsonl");
    const before = readFileSync(hubLedger, "utf8");
    await appendRevoke(temp.make("other-"), repoKey, options);
    await knownApproval(node, repoKey, sha, options);
    writeFileSync(hubLedger, before);
    expect((await knownApproval(node, repoKey, sha, options)).row).toBeUndefined();
    hub.down = true;
    expect(await knownApproval(node, repoKey, sha, options)).toEqual({ row: undefined, mirror: true });
  });

  test("a read asks the hub only under the mirror lock, and trusts nothing while another read holds it too long", async () => {
    const { node, options } = setup();
    await appendApproval(node, input(), 0, options);
    await knownApproval(node, repoKey, sha, options);
    const asked: string[] = [];
    const counting = { ...options, lockWaitMs: 0, hub: { host: "hub.example", run: (async (argv, runOptions) => (asked.push(argv.join(" ")), options.hub!.run!(argv, runOptions))) as LedgerRunner } };
    const held = tryLock(`${mirrorFile(node)}.lock`)!;
    try {
      await expect(knownApproval(node, repoKey, sha, counting)).rejects.toThrow("trusts no approval");
      expect(asked).toEqual([]);
    } finally {
      held.release();
    }
  });

  test("a hub whose ledger does not continue the mirror is trusted for nothing, and the mirror keeps the revoke", async () => {
    const { hub, node, options } = setup();
    await appendApproval(node, input(), 0, options);
    const hubLedger = join(hub.home, ".local/state/hedge/approved-sources.jsonl");
    const before = readFileSync(hubLedger, "utf8");
    await appendRevoke(temp.make("other-"), repoKey, options);
    await knownApproval(node, repoKey, sha, options);
    writeFileSync(hubLedger, before);
    await appendApproval(temp.make("other-"), input({ repoKey: "github.com/example/other" }), 0, options);
    await expect(knownApproval(node, repoKey, sha, options)).rejects.toThrow("does not continue the copy");
    hub.down = true;
    expect(await knownApproval(node, repoKey, sha, options)).toEqual({ row: undefined, mirror: true });
  });

  test("fails closed without a mirror, and refuses a corrupt or linked mirror", async () => {
    const { hub, node, options } = setup();
    hub.down = true;
    expect(await knownApproval(node, repoKey, sha, options)).toEqual({ row: undefined, mirror: true });
    mkdirSync(join(node, ".local/state/hedge"), { recursive: true });
    writeFileSync(mirrorFile(node), "not json\n");
    await expect(knownApproval(node, repoKey, sha, options)).rejects.toBeInstanceOf(CorruptLedgerError);
    rmSync(mirrorFile(node));
    const elsewhere = join(temp.make("elsewhere-"), "ledger.jsonl");
    writeFileSync(elsewhere, `${JSON.stringify(approveRow())}\n`);
    symlinkSync(elsewhere, mirrorFile(node));
    await expect(knownApproval(node, repoKey, sha, options)).rejects.toThrow();
  });

  test("a hub that refuses the read is no outage, so the mirror stays unused", async () => {
    const { hub, node, options } = setup();
    await appendApproval(node, input(), 0, options);
    await knownApproval(node, repoKey, sha, options);
    rmSync(join(hub.home, ".local/share/hedge"), { recursive: true });
    await expect(knownApproval(node, repoKey, sha, options)).rejects.toBeInstanceOf(HubLedgerError);
  });

  test("waits on the mirror lock long enough to cover a slow hub read, then refuses past that bound", async () => {
    const { hub, node, options } = setup();
    const row = await appendApproval(node, input(), 0, options);
    const ledgerText = readFileSync(join(hub.home, ".local/state/hedge/approved-sources.jsonl"), "utf8");
    const okLedger: LedgerRunner = async () => ({ code: 0, stdout: ledgerText, stderr: "" });
    let releaseFirst!: () => void;
    let firstRun!: ReturnType<typeof knownApproval>;
    const firstEntered = new Promise<void>((resolve) => {
      let calls = 0;
      const run: LedgerRunner = async () => {
        if (++calls === 1) {
          resolve();
          await new Promise<void>((done) => void (releaseFirst = done));
        }
        return { code: 0, stdout: ledgerText, stderr: "" };
      };
      firstRun = knownApproval(node, repoKey, sha, { ...options, hub: { host: "hub.example", run, timeoutMs: 20_000 } });
    });
    await firstEntered;
    let waited = 0;
    const secondRun = knownApproval(node, repoKey, sha, {
      ...options,
      hub: { host: "hub.example", run: okLedger, timeoutMs: 20_000 },
      sleep: async (ms) => {
        waited += ms;
        if (waited >= 15_000) {
          releaseFirst();
          await firstRun;
        }
      },
    });
    expect((await Promise.all([firstRun, secondRun])).map((res) => res.row)).toEqual([row, row]);
    expect(waited).toBeGreaterThanOrEqual(15_000);

    let stuckWaited = 0;
    let releaseStuck!: () => void;
    let stuckRun!: ReturnType<typeof knownApproval>;
    const stuckEntered = new Promise<void>((resolve) => {
      const run: LedgerRunner = async () => {
        resolve();
        await new Promise<void>((done) => void (releaseStuck = done));
        return { code: 0, stdout: ledgerText, stderr: "" };
      };
      stuckRun = knownApproval(node, repoKey, sha, { ...options, hub: { host: "hub.example", run, timeoutMs: 12_000 } });
    });
    await stuckEntered;
    try {
      await expect(
        knownApproval(node, repoKey, sha, {
          ...options,
          hub: { host: "hub.example", run: okLedger, timeoutMs: 12_000 },
          sleep: async (ms) => {
            stuckWaited += ms;
          },
        }),
      ).rejects.toBeInstanceOf(HubLedgerError);
      expect(stuckWaited).toBeGreaterThanOrEqual(17_000);
    } finally {
      releaseStuck();
      await stuckRun;
    }
  });
});
