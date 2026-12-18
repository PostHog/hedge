import { expect, test } from "bun:test";
import { join } from "node:path";
import { ledgerCallRisk } from "../../../base/lib/ledger-guard.ts";
import { dreamWorktrees, stateDir } from "./digest.ts";

const home = "/home/me";
const calls = [
  "cd {W} && hedge dream budget {W}",
  "hedge dream commit \"Update: rule\" --why a --prevalence b --evidence c --topics d memory/tech/rule.md",
  "sed -i 's/old/new/' memory/tech/rule.md",
  "git status",
  "hedge dream publish {W}",
];
const risks = (worktree: string) => calls.map((call) => ledgerCallRisk({ tool_name: "Bash", tool_input: { command: call.replaceAll("{W}", worktree) }, cwd: worktree }, home));

test("the ledger guard lets the dream's own calls run in its worktree, which sits outside the state folder it protects", () => {
  expect(risks(join(dreamWorktrees(home), "2026-11-05"))).toEqual(calls.map(() => undefined));
  expect(risks(join(stateDir(home, {}), "2026-11-05/repo")).every(Boolean)).toBe(true);
});
