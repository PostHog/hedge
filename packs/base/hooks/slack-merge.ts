import { type Hook, printing, quiet, runHook } from "../lib/hook.ts";
import { shellTools } from "../lib/shell-words.ts";
import { readToolCall } from "../lib/ledger-guard.ts";

export const hedgeHook: Hook = async (_provider, readInput, home) => {
  if (!Bun.env.T3CODE_THREAD_ID) return quiet;
  const call = readToolCall(await readInput());
  if (!call || !(shellTools.has(call.tool_name) || /github|^mcp__t3[-_]code__/i.test(call.tool_name))) return quiet;
  try {
    const { slackMergeGate } = await import("../../guards/hooks/merge-gate.ts");
    return printing(await slackMergeGate(call, { home, env: Bun.env }));
  } catch (error) {
    return printing({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: `Hedge could not run the Slack merge check: ${(error as Error).message}` } });
  }
};

if (import.meta.main) await runHook(hedgeHook, { exitOnAnswer: true });
