import { realpathSync } from "node:fs";
import { join } from "node:path";
import { type Hook, printing, quiet, runHook, t3CodexHook } from "../lib/hook.ts";
import { commandsIn, shellCommand, shellTools } from "../lib/shell-words.ts";
import { readToolCall } from "../lib/ledger-guard.ts";

export function fullGateInstalled(home: string): boolean {
  try {
    const installed = realpathSync(join(home, ".config/hedge/hooks/PreToolUse/merge-gate.ts"));
    return installed === realpathSync(join(import.meta.dir, "../../guards/hooks/merge-gate.ts"));
  } catch { return false; }
}

export const hedgeHook: Hook = async (provider, readInput, home) => {
  const codex = t3CodexHook(provider);
  if (!Bun.env.T3CODE_THREAD_ID && !codex) return quiet;
  const input = await readInput();
  const call = readToolCall(input);
  const where = { home, env: Bun.env, codexInput: codex ? input : undefined };
  if (!call || !(shellTools.has(call.tool_name) || /github|^mcp__t3[-_]code__/i.test(call.tool_name))) return quiet;
  try {
    const send = call.tool_name.endsWith("__t3_thread_send");
    const command = shellTools.has(call.tool_name) ? shellCommand(call.tool_input) : "";
    const shellSend = command.includes("thread") && commandsIn(command).some(({ args }) => args.some((arg, i) => arg === "thread" && args[i + 1] === "send"));
    if (send || shellSend || /__(t3_thread_launch|create_threads)$/.test(call.tool_name)) {
      const { startedFromSlack, t3Threads } = await import("../../pull-requests/lib/mode.ts");
      const { hookThread } = await import("../../guards/lib/codex-thread.ts");
      const at = await hookThread(where).catch(() => undefined);
      if (!at) return quiet;
      const threads = at.threads ?? t3Threads(home);
      if (!await startedFromSlack(home, at.env.T3CODE_THREAD_ID, threads)) return quiet;
      const { threadId, environmentId } = call.tool_input;
      if (send && !environmentId && typeof threadId === "string" && await startedFromSlack(home, threadId, threads)) return quiet;
      return printing({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "Keep Slack work in this thread or use delegate_task so the child keeps the merge card requirement." } });
    }
    if (fullGateInstalled(home)) return quiet;
    const { slackMergeGate } = await import("../../guards/hooks/merge-gate.ts");
    return printing(await slackMergeGate(call, where));
  } catch (error) {
    return printing({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: `Hedge could not run the Slack merge check: ${(error as Error).message}` } });
  }
};

if (import.meta.main) await runHook(hedgeHook, { exitOnAnswer: true });
