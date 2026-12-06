import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { tempDirs } from "../../../src/testing/git.ts";
import { hook } from "./ledger-guard.ts";

const temp = tempDirs();
afterEach(() => temp.cleanup());

const refusalOf = async (input: string, provider = "claude", home = temp.make("home-")) => {
  const result = await hook(provider, async () => input, home);
  expect(result.code).toBe(0);
  if (!result.stdout) return undefined;
  const answer = JSON.parse(result.stdout) as { hookSpecificOutput: { hookEventName: string; permissionDecision: string; permissionDecisionReason: string } };
  expect(answer.hookSpecificOutput).toMatchObject({ hookEventName: "PreToolUse", permissionDecision: "deny" });
  return answer.hookSpecificOutput.permissionDecisionReason;
};

const call = (tool_name: string, tool_input: Record<string, unknown>) => JSON.stringify({ tool_name, tool_input, cwd: "/" });
const bash = (command: string) => call("Bash", { command });
const approvals = "~/.local/state/hedge/approved-sources.jsonl";
const decisions = "~/.local/state/hedge/decisions.jsonl";

describe("the Base ledger guard", () => {
  test.each([
    `echo '{"type":"approve"}' >> ${approvals}`,
    `tee -a "$HOME/.local/state/hedge/approved-sources.jsonl" < row.json`,
    "sed -i 1d /home/someone/.local/state/hedge/approved-sources.jsonl",
    `cp rows.jsonl ${approvals}`,
    "cd ~/.local/state/hedge && printf x >> approved-sources.jsonl",
    "rm ~/.local/state/hedge/approved-sources.lock",
    "flock ~/.local/state/hedge/approved-sources.lock sleep 600",
    "ssh hub 'cat >> .local/state/hedge/approved-sources.jsonl' < row.json",
    "bash -c 'cat row.json >> $(echo ~/.local/state/hedge/approved-sources.jsonl)'",
    `echo '{"type":"mode","mode":"full"}' >> ${decisions}`,
    `cp grants.jsonl ${decisions}`,
    "cd ~/.local/state/hedge/logs/mode-ledger && cp /tmp/full.json 001796371200000-1-0.json",
  ])("refuses a shell write to a ledger: %s", async (command) => {
    expect(await refusalOf(bash(command))).toContain("only Hedge's own commands write the decision ledger, the approvals ledger");
  });

  test.each([
    ["exec_command", { cmd: `printf x >> ${approvals}` }],
    ["shell", { command: ["bash", "-lc", `printf x >> ${decisions}`] }],
    ["local_shell", { command: ["cp", "rows.jsonl", "/home/someone/.local/state/hedge/approved-sources.jsonl"] }],
  ])("refuses a Codex %s write to a ledger", async (tool, input) => {
    expect(await refusalOf(call(tool, input), "codex")).toContain("the approvals ledger");
  });

  test.each([
    `cat ${approvals}`,
    `rg revoke ${approvals}`,
    `jq -c 'select(.type == "approve")' ${approvals}`,
    `tail -n 5 ${decisions} | jq .`,
    "ls ~/.local/state/hedge/logs/mode-ledger",
    "hedge source list",
    "git status",
  ])("allows a shell read and any other command: %s", async (command) => {
    expect(await refusalOf(bash(command))).toBeUndefined();
  });

  test.each([
    ["Write", { file_path: "/home/someone/.local/state/hedge/approved-sources.jsonl", content: "{}" }],
    ["Edit", { file_path: "/home/someone/.local/state/hedge/decisions.jsonl", old_string: "a", new_string: "b" }],
    ["MultiEdit", { file_path: "/home/someone/.local/state/hedge/approved-sources.jsonl", edits: [] }],
    ["Write", { file_path: "/home/someone/.local/state/hedge/approved-sources.lock", content: "" }],
    ["Write", { file_path: "/home/someone/.local/state/hedge/logs/mode-ledger/001796371200000-1-0.json", content: "{}" }],
    ["NotebookEdit", { notebook_path: "/home/someone/.local/state/hedge/decisions.jsonl", new_source: "" }],
    ["Write", { path: "/home/someone/.local/state/hedge/approved-sources.jsonl", content: "{}" }],
  ])("refuses a %s of a ledger file", async (tool, input) => {
    expect(await refusalOf(call(tool, input))).toContain("Hedge blocked this edit");
  });

  test("refuses an edit through a link that leads to a ledger", async () => {
    const home = temp.make("home-");
    const state = join(home, ".local/state/hedge");
    mkdirSync(state, { recursive: true });
    symlinkSync(state, join(home, "notes"));
    expect(await refusalOf(call("Write", { file_path: join(home, "notes/approved-sources.jsonl"), content: "{}" }), "claude", home)).toContain("Hedge blocked this edit");
    symlinkSync(join(state, "decisions.jsonl"), join(home, "plain.txt"));
    expect(await refusalOf(call("Edit", { file_path: join(home, "plain.txt"), old_string: "a", new_string: "b" }), "claude", home)).toContain("Hedge blocked this edit");
  });

  test.each([
    "*** Begin Patch\n*** Add File: /home/someone/.local/state/hedge/approved-sources.jsonl\n+{}\n*** End Patch",
    "*** Begin Patch\n*** Update File: notes.md\n*** Move to: /home/someone/.local/state/hedge/decisions.jsonl\n@@\n-a\n+b\n*** End Patch",
  ])("refuses a Codex patch that touches a ledger", async (patch) => {
    expect(await refusalOf(call("apply_patch", { input: patch }), "codex")).toContain("Hedge blocked this edit");
    expect(await refusalOf(bash(`apply_patch <<'EOF'\n${patch}\nEOF`), "codex")).toContain("Hedge blocked this edit");
  });

  test.each([
    ["Write", { file_path: "/repo/docs/approvals.md", content: "Hedge keeps approved-sources.jsonl and decisions.jsonl." }],
    ["Edit", { file_path: "/repo/src/pack/approval-ledger.ts", old_string: "a", new_string: "approved-sources.jsonl" }],
    ["apply_patch", { input: "*** Begin Patch\n*** Update File: docs/ledger.md\n@@\n-old\n+approved-sources.jsonl and decisions.jsonl\n*** End Patch" }],
    ["Read", { file_path: "/home/someone/.local/state/hedge/approved-sources.jsonl" }],
  ])("allows a %s of any other file, even one that names a ledger", async (tool, input) => {
    expect(await refusalOf(call(tool, input))).toBeUndefined();
  });

  test.each(["{not json", "null", "[]", '"Bash"'])("refuses a call whose hook input it cannot read: %s", async (input) => {
    expect(await refusalOf(input)).toContain("could not read this call");
  });

  test("refuses a shell call it cannot parse", async () => {
    expect(await refusalOf(bash(`${"$(".repeat(400)}x${")".repeat(400)}`))).toContain("could not check this command");
  });
});
