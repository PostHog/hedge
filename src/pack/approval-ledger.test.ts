import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnRunner } from "../adapters/run.ts";
import { tryLock } from "../lock.ts";
import { tempDirs } from "../testing/git.ts";
import {
  answerHubLedgerCall,
  appendApproval,
  approvalMirrorPath,
  appendRevoke,
  CorruptLedgerError,
  currentRevokeEpoch,
  HubLedgerError,
  HubUnreachableError,
  LedgerBusyError,
  LedgerMirrorError,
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
const mirrorFile = (home: string, host = "hub.example") => join(home, approvalMirrorPath(host));
const mirrorLines = (home: string) => readFileSync(mirrorFile(home), "utf8").trim().split("\n").map((line) => JSON.parse(line));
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

  test("approves a 64-character commit and an allowed block from the terminal", async () => {
    const home = temp.make("home-");
    const long = await appendApproval(home, input({ commitSha: longSha }), 0, local());
    const blocked = await appendApproval(home, input({ commitSha: otherSha, verdict: "block", approvedBy: "tty-allow-blocked", threadId: undefined, messageId: undefined }), 0, local());
    expect(await lookupApproval(home, repoKey, longSha, local())).toEqual(long);
    expect(await lookupApproval(home, repoKey, otherSha, local())).toEqual(blocked);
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

  test("refuses a linked lock file and never creates the file it points at", async () => {
    const home = temp.make("home-");
    const elsewhere = temp.make("elsewhere-");
    mkdirSync(join(home, ".local/state/hedge"), { recursive: true });
    symlinkSync(join(elsewhere, "made.lock"), lockFile(home));
    await expect(lookupApproval(home, repoKey, sha, local())).rejects.toThrow();
    await expect(readLocalApprovalCache(home)).rejects.toThrow();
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
    await expect(appendApproval(home, input({ verdict: "block" }), 0, local())).rejects.toThrow("not a valid approval");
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
  return parsed.exitCode === 0 && parsed.stdout.toString().split("\n").includes(`hostname ${host}`);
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

  test("writes approvals and revokes on the hub through its launcher and mirrors the hub's ledger on the node", async () => {
    const { hub, node, options } = setup();
    expect(await currentRevokeEpoch(node, repoKey, options)).toBe(0);
    const row = await appendApproval(node, input(), 0, options);
    expect(row.approvedAt).toBe("2026-12-06T12:00:00.000Z");
    expect(ledgerLines(hub.home)).toEqual([row]);
    expect(mirrorLines(node)).toEqual([row]);
    expect(await lookupApproval(node, repoKey, sha, options)).toEqual(row);

    const revoke = await appendRevoke(node, repoKey, options);
    expect(revoke.epoch).toBe(1);
    expect(ledgerLines(hub.home)).toEqual([row, revoke]);
    expect(mirrorLines(node)).toEqual([row, revoke]);
    expect(await lookupApproval(node, repoKey, sha, options)).toBeUndefined();
  });

  test("a revoke from another machine makes this node's stale approval fail and reaches its mirror", async () => {
    const { hub, node, options } = setup();
    const inspected = await currentRevokeEpoch(node, repoKey, options);
    await appendRevoke(temp.make("other-"), repoKey, options);
    await expect(appendApproval(node, input(), inspected, options)).rejects.toBeInstanceOf(StaleEpochError);
    expect(ledgerLines(hub.home).map((each) => each.type)).toEqual(["revoke"]);
    expect((await readLocalApprovalCache(node, options)).get(repoKey)?.epoch).toBe(1);
  });

  test("a hub read refreshes the node's mirror, so a revoke from another machine reaches its offline reads", async () => {
    const { hub, node, options } = setup();
    await appendApproval(node, input(), 0, options);
    await appendRevoke(temp.make("other-"), repoKey, options);
    expect((await readLocalApprovalCache(node, options)).get(repoKey)?.approvals.has(sha)).toBe(true);
    expect(await listApprovals(node, options)).toEqual([]);
    hub.down = true;
    expect((await readLocalApprovalCache(node, options)).get(repoKey)).toEqual({ epoch: 1, approvals: new Map() });
  });

  test("an older hub answer that arrives late never rolls the node's mirror back", async () => {
    const { hub, node, options } = setup();
    await appendApproval(node, input(), 0, options);
    let release = () => {};
    const held = new Promise<void>((done) => (release = done));
    let answered = () => {};
    const readAnswered = new Promise<void>((done) => (answered = done));
    const slow: LedgerRunner = async (argv, runOptions) => {
      const reply = await sshTo(hub)(argv, runOptions);
      answered();
      await held;
      return reply;
    };
    const lateRead = lookupApproval(node, repoKey, sha, { ...options, hub: { host: "hub.example", run: slow } });
    await readAnswered;
    await appendRevoke(node, repoKey, options);
    release();
    expect(await lateRead).toEqual(ledgerLines(hub.home)[0]);
    expect((await readLocalApprovalCache(node, options)).get(repoKey)).toEqual({ epoch: 1, approvals: new Map() });
  });

  test("an empty hub answer that arrives late never erases a revoke the node mirrored", async () => {
    const { hub, node, options } = setup();
    let release = () => {};
    const held = new Promise<void>((done) => (release = done));
    let answered = () => {};
    const readAnswered = new Promise<void>((done) => (answered = done));
    const slow: LedgerRunner = async (argv, runOptions) => {
      const reply = await sshTo(hub)(argv, runOptions);
      answered();
      await held;
      return reply;
    };
    const lateRead = listApprovals(node, { ...options, hub: { host: "hub.example", run: slow } });
    await readAnswered;
    await appendApproval(node, input(), 0, options);
    await appendRevoke(node, repoKey, options);
    release();
    expect(await lateRead).toEqual([]);
    expect(mirrorLines(node).map((row) => row.type)).toEqual(["approve", "revoke"]);
    expect((await readLocalApprovalCache(node, options)).get(repoKey)?.epoch).toBe(1);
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
  ])("a reachable hub %s is a refusal, not an outage", async (_, breakHub) => {
    const { hub, node, options } = setup();
    breakHub(hub.home);
    const error = await lookupApproval(node, repoKey, sha, options).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(HubLedgerError);
    expect(error).not.toBeInstanceOf(HubUnreachableError);
  });

  test("a node that joins a hub drops the approvals it kept alone, also offline", async () => {
    const { node, options } = setup();
    await appendApproval(node, input(), 0, local());
    expect(await listApprovals(node, options)).toEqual([]);
    expect((await readLocalApprovalCache(node, options)).get(repoKey)).toBeUndefined();
  });

  test("a node that wrote alone and rejoins its hub mirrors the hub's ledger again", async () => {
    const { hub, node, options } = setup();
    await appendApproval(node, input(), 0, options);
    await appendApproval(node, input({ commitSha: otherSha }), 0, local());
    expect(await listApprovals(node, options)).toEqual(ledgerLines(hub.home));
    expect(mirrorLines(node)).toEqual(ledgerLines(hub.home));
  });

  test("a node that kept approvals alone serves none offline once a hub is set, even while the hub is down", async () => {
    const { hub, node, options } = setup();
    await appendApproval(node, input(), 0, local());
    hub.down = true;
    expect((await readLocalApprovalCache(node, options)).get(repoKey)).toBeUndefined();
    expect((await readLocalApprovalCache(node)).get(repoKey)?.approvals.has(sha)).toBe(true);
  });

  test.each([
    ["an approval for another source", (row: Record<string, unknown>) => ({ ...row, repoKey: "github.com/example/other" })],
    ["an approval for another commit", (row: Record<string, unknown>) => ({ ...row, commitSha: otherSha })],
  ])("refuses a hub answer with %s", async (_, change) => {
    const { node, options } = setup();
    const row = change(approveRow({ approvedAt: "2026-12-06T12:00:00.000Z" }));
    const answer = JSON.stringify({ outcome: "appended", row, ledger: `${JSON.stringify(row)}\n` });
    const lying: LedgerRunner = async () => ({ code: 0, stdout: answer, stderr: "" });
    await expect(appendApproval(node, input(), 0, { ...options, hub: { host: "hub.example", run: lying } })).rejects.toBeInstanceOf(HubLedgerError);
    expect(existsSync(mirrorFile(node))).toBe(false);
  });

  test("refuses a hub revoke answer whose ledger does not hold the revoke", async () => {
    const { node, options } = setup();
    const row = { type: "revoke", repoKey, epoch: 0, revokedAt: "2026-12-06T12:00:00.000Z" };
    const lying: LedgerRunner = async () => ({ code: 0, stdout: JSON.stringify({ outcome: "appended", row, ledger: "" }), stderr: "" });
    await expect(appendRevoke(node, repoKey, { ...options, hub: { host: "hub.example", run: lying } })).rejects.toBeInstanceOf(HubLedgerError);
  });

  test.each([
    ["the epoch the approval expected", 0, ""],
    ["an epoch its ledger does not show", 2, `${JSON.stringify(revokeRow(1))}\n`],
  ])("refuses a stale hub answer that names %s", async (_, current, ledger) => {
    const { node, options } = setup();
    const lying: LedgerRunner = async () => ({ code: 0, stdout: JSON.stringify({ outcome: "stale", current, ledger }), stderr: "" });
    await expect(appendApproval(node, input(), 0, { ...options, hub: { host: "hub.example", run: lying } })).rejects.toBeInstanceOf(HubLedgerError);
    expect(existsSync(mirrorFile(node))).toBe(false);
  });

  test("a revoke the hub recorded but the node could not copy says so, so the caller never revokes twice", async () => {
    const { hub, node, options } = setup();
    await appendApproval(node, input(), 0, options);
    const held = tryLock(lockFile(node))!;
    const error = await appendRevoke(node, repoKey, { ...options, lockWaitMs: 1000 }).catch((caught: unknown) => caught);
    held.release();
    expect(error).toBeInstanceOf(LedgerMirrorError);
    expect((error as LedgerMirrorError).row).toEqual(ledgerLines(hub.home)[1]);
    expect(ledgerLines(hub.home).map((row) => row.type)).toEqual(["approve", "revoke"]);
  });

  test("refuses a hub answer whose ledger lacks the row it reports", async () => {
    const { node, options } = setup();
    const row = approveRow({ approvedAt: "2026-12-06T12:00:00.000Z" });
    const lying: LedgerRunner = async () => ({ code: 0, stdout: JSON.stringify({ outcome: "appended", row, ledger: "" }), stderr: "" });
    await expect(appendApproval(node, input(), 0, { ...options, hub: { host: "hub.example", run: lying } })).rejects.toBeInstanceOf(HubLedgerError);
  });

  test("names each hub's copy by its exact ssh destination, in a short file name", () => {
    const names = ["reviewer@hub.example", "Reviewer@hub.example", `${"h".repeat(219)}`].map((host) => approvalMirrorPath(host).split("/").at(-1)!);
    expect(new Set(names.map((name) => name.toLowerCase())).size).toBe(3);
    expect(names.every((name) => Buffer.byteLength(name) < 80)).toBe(true);
  });

  test("a node that cannot start ssh has an outage, so its mirror still serves", async () => {
    const { node, options } = setup();
    const row = await appendApproval(node, input(), 0, options);
    const noSsh: LedgerRunner = (argv, runOptions) => spawnRunner(["/nonexistent/ssh", ...argv.slice(1)], runOptions);
    await expect(lookupApproval(node, repoKey, sha, { ...options, hub: { host: "hub.example", run: noSsh } })).rejects.toBeInstanceOf(HubUnreachableError);
    expect((await readLocalApprovalCache(node, options)).get(repoKey)?.approvals.get(sha)).toEqual(row);
  });

  test("a hub outage fails reads and writes closed, and the node's mirror still serves an approved commit", async () => {
    const { hub, node, options } = setup();
    const row = await appendApproval(node, input(), 0, options);
    hub.down = true;
    await expect(lookupApproval(node, repoKey, sha, options)).rejects.toBeInstanceOf(HubUnreachableError);
    await expect(currentRevokeEpoch(node, repoKey, options)).rejects.toBeInstanceOf(HubUnreachableError);
    await expect(appendRevoke(node, repoKey, options)).rejects.toBeInstanceOf(HubUnreachableError);
    await expect(appendApproval(node, input({ commitSha: otherSha }), 0, options)).rejects.toBeInstanceOf(HubUnreachableError);
    const cached = await readLocalApprovalCache(node, options);
    expect(cached.get(repoKey)?.approvals.get(sha)).toEqual(row);
    expect(cached.get(repoKey)?.approvals.has(otherSha)).toBe(false);
    expect(ledgerLines(hub.home)).toEqual([row]);
  });

  test("a hub whose Hedge has no ledger call refuses, which is no outage, and the mirror stays as it was", async () => {
    const { hub, node, options } = setup();
    writeFileSync(join(hub.home, ".local/share/hedge/engine/hedge"), `echo "hedge: unknown command source" >&2; exit 2\n`);
    const error = await appendApproval(node, input(), 0, options).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(HubLedgerError);
    expect(error).not.toBeInstanceOf(HubUnreachableError);
    expect(existsSync(mirrorFile(node))).toBe(false);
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
    expect(mirrorLines(node).length).toBe(1);
  });

  test("the node mirror never writes through a link to its ledger file", async () => {
    const { node, options } = setup();
    await appendApproval(node, input(), 0, options);
    renameSync(mirrorFile(node), `${mirrorFile(node)}.old`);
    symlinkSync(`${mirrorFile(node)}.old`, mirrorFile(node));
    await expect(appendRevoke(node, repoKey, options)).rejects.toThrow();
    expect(readFileSync(`${mirrorFile(node)}.old`, "utf8").trim().split("\n").length).toBe(1);
  });
});
