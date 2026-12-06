import { type Hook, printing, runHook } from "../lib/hook.ts";
import { ledgerCallRisk, readToolCall, unreadableReason } from "../lib/ledger-guard.ts";

const deny = (reason: string) => ({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } });

function answer(input: string) {
  const call = readToolCall(input);
  if (!call) return deny(unreadableReason);
  const risk = ledgerCallRisk(call);
  return risk ? deny(risk) : undefined;
}

export const hook: Hook = async (_provider, readInput) => printing(answer(await readInput()));

export { hook as hedgeHook };

if (import.meta.main) await runHook(hook);
