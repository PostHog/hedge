import { realpathSync } from "node:fs";
import { join } from "node:path";
import { type Hook, printing, quiet, runHook } from "../lib/hook.ts";
import { shellTools } from "../lib/shell-words.ts";
import { readToolCall } from "../lib/ledger-guard.ts";

export function fullGateInstalled(home: string): boolean {
  try {
    const installed = realpathSync(join(home, ".config/hedge/hooks/PreToolUse/merge-gate.ts"));
    return installed === realpathSync(join(import.meta.dir, "../../guards/hooks/merge-gate.ts"));
  } catch { return false; }
}

export const hedgeHook: Hook = async (_provider, readInput, home) => {
  if (!Bun.env.T3CODE_THREAD_ID) return quiet;
  const call = readToolCall(await readInput());
  if (!call || !(shellTools.has(call.tool_name) || /github|^mcp__t3[-_]code__/i.test(call.tool_name))) return quiet;
  try {
    if (/__(t3_thread_launch|create_threads)$/.test(call.tool_name)) {
      const { startedFromSlack, t3Threads } = await import("../../pull-requests/lib/mode.ts");
      if (!await startedFromSlack(home, Bun.env.T3CODE_THREAD_ID, t3Threads(home))) return quiet;
      return printing({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "Keep Slack work in this thread or use delegate_task so the child keeps the merge card requirement." } });
    }
    if (fullGateInstalled(home)) return quiet;
    const { slackMergeGate } = await import("../../guards/hooks/merge-gate.ts");
    return printing(await slackMergeGate(call, { home, env: Bun.env }));
  } catch (error) {
    return printing({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: `Hedge could not run the Slack merge check: ${(error as Error).message}` } });
  }
};

if (import.meta.main) await runHook(hedgeHook, { exitOnAnswer: true });
