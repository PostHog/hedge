import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decisionCommand } from "./decision-cli.ts";
import type { LedgerEvent } from "./decision-ledger.ts";

const homes: string[] = [];
afterEach(() => { for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true }); });

const commit = (digit: string) => digit.repeat(40);
const gate = (at: string, extra: Partial<LedgerEvent> = {}): LedgerEvent =>
  ({ type: "gate", repository: "example/product", pr: 42, commit: commit("a"), passed: true, machine: "node-1", at, landed: false, ...extra } as LedgerEvent);
const decide: LedgerEvent = {
  type: "decide",
  decision: { id: "d-1", at: "2026-12-02T10:00:00Z", class: "proof-gap", mark: "👍", question: "Accept the panel gap?", answer: "Accept it", scope: { prs: ["example/product#42"] }, where: { thread: "thread-1", machine: "node-1" } },
};
const unlanded = { type: "gate", repository: "example/product", pr: 7, commit: commit("b"), passed: false, machine: "node-2", at: "2026-12-03T09:00:00Z" } as LedgerEvent;
const ledgerText = (events: LedgerEvent[]) => events.map((event) => JSON.stringify(event)).join("\n") + "\n";

function homeWith(events: LedgerEvent[]) {
  const home = mkdtempSync(join(tmpdir(), "hedge-decision-gates-"));
  homes.push(home);
  mkdirSync(join(home, ".local/state/hedge"), { recursive: true });
  writeFileSync(join(home, ".local/state/hedge/decisions.jsonl"), ledgerText(events));
  return home;
}

async function gates(home: string, args: string[], env: Record<string, string> = { HEDGE_SETTINGS: "{}" }, ssh?: Parameters<typeof decisionCommand>[1]["ssh"]) {
  const lines: string[] = [];
  const code = await decisionCommand(["gates", ...args], { home, cwd: home, env, print: (line) => lines.push(line), ...ssh ? { ssh } : {} });
  return { code, lines };
}

test("gates lists gate rows, one per line, and leaves out decisions", async () => {
  const home = homeWith([decide, gate("2026-12-02T11:00:00Z"), unlanded]);
  expect(await gates(home, [])).toEqual({
    code: 0,
    lines: [
      `2026-12-02T11:00:00Z example/product#42 ${commit("a")} passed landed=false node-1`,
      `2026-12-03T09:00:00Z example/product#7 ${commit("b")} failed landed=unset node-2`,
    ],
  });
});

test("--since keeps rows at or after the time, by at", async () => {
  const home = homeWith([gate("2026-11-30T23:59:59Z"), gate("2026-12-01T18:24:00Z", { commit: commit("c") }), unlanded]);
  const { lines } = await gates(home, ["--since", "2026-12-01T18:24:00Z"]);
  expect(lines.map((line) => line.split(" ")[0])).toEqual(["2026-12-01T18:24:00Z", "2026-12-03T09:00:00Z"]);
  await expect(gates(home, ["--since", "last week"])).rejects.toThrow("--since takes an ISO time");
});

test("--json prints every field of each row, a row without landed included, and --repo matches in lower case", async () => {
  const held = gate("2026-12-02T11:00:00Z", { repository: "Example/Product", onEnd: true, agentGaps: ["d-2"] } as Partial<LedgerEvent>);
  const home = homeWith([decide, held, unlanded, gate("2026-12-04T08:00:00Z", { repository: "example/other" })]);
  const { lines } = await gates(home, ["--json", "--repo", "example/product"]);
  expect(lines.map((line) => JSON.parse(line))).toEqual([held, unlanded]);
});

test("gates says when there is no gate row, and prints nothing in --json", async () => {
  const home = homeWith([decide]);
  expect((await gates(home, [])).lines).toEqual(["No gate rows."]);
  expect((await gates(home, ["--json"])).lines).toEqual([]);
});

test("gates reads the hub's ledger over SSH and writes nothing", async () => {
  const home = homeWith([]);
  const commands: string[] = [];
  const ssh = async (_host: string, command: string, stdin?: string) => {
    commands.push(command);
    return stdin === undefined ? { code: 0, stdout: ledgerText([decide, unlanded]), stderr: "" } : { code: 1, stdout: "", stderr: "no writes" };
  };
  const { lines } = await gates(home, [], { HEDGE_SETTINGS: JSON.stringify({ "hub.alias": "hedge-hub" }) }, ssh);
  expect(lines).toEqual([`2026-12-03T09:00:00Z example/product#7 ${commit("b")} failed landed=unset node-2`]);
  expect(commands).toHaveLength(1);
  expect(readFileSync(join(home, ".local/state/hedge/decisions.jsonl"), "utf8")).toBe("\n");
});
