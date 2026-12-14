import { expect, test } from "bun:test";
import { join } from "node:path";
import { tempDirs } from "../../../src/testing/git.ts";
import { slackThreadId } from "../lib/slack-started.ts";

test("the Base hook checks Slack work without a local launch record or the Guards pack", () => {
  const temp = tempDirs();
  const home = temp.make("slack-merge-");
  const run = (tool_name: string, tool_input: object) => {
    const result = Bun.spawnSync([process.execPath, join(import.meta.dir, "slack-merge.ts"), "codex"], {
      stdin: Buffer.from(JSON.stringify({ tool_name, tool_input })),
      env: { HOME: home, T3CODE_THREAD_ID: slackThreadId("start"), HEDGE_SETTINGS: "{}" },
    });
    expect(result.exitCode).toBe(0);
    return result.stdout.toString();
  };
  try {
    expect(run("Read", { file_path: "README.md" })).toBe("");
    expect(run("Bash", { command: "git status" })).toBe("");
    expect(JSON.parse(run("mcp__t3_code__t3_thread_launch", {})).hookSpecificOutput.permissionDecision).toBe("deny");
    expect(run("mcp__t3_code__delegate_task", {})).toBe("");
    const result = run("Bash", { command: "gh pr merge 9 --repo example/product --auto" });
    expect(JSON.parse(result).hookSpecificOutput.permissionDecision).toBe("deny");
  } finally { temp.cleanup(); }
});
