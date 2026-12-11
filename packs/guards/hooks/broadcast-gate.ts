import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type Hook, printing, runHook } from "../../base/lib/hook.ts";
import { t3ThreadWords, type ThreadWords } from "../../pull-requests/lib/proof-answers.ts";
import { approvedIn, asksBroadcast, broadcastReason, callText, namesPull, type ToolCall } from "../lib/broadcast.ts";

export { broadcastQuestion } from "../lib/broadcast.ts";

export type Where = { home: string; env: Record<string, string | undefined>; words?: ThreadWords };
export type Denial = { hookSpecificOutput: { hookEventName: "PreToolUse"; permissionDecision: "deny"; permissionDecisionReason: string } };

const fallbackPerson = "the person who runs this machine";
const deny = (reason: string): Denial => ({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } });

function personIn(home: string): string {
  try {
    const file = join(home, ".local/state/hedge/settings.json");
    const person = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>)["guards.person"] : undefined;
    return typeof person === "string" && person.trim() ? person.trim() : fallbackPerson;
  } catch {
    return fallbackPerson;
  }
}

export async function broadcastGate(call: ToolCall, where: Where): Promise<Denial | undefined> {
  const text = callText(call);
  if (!asksBroadcast(text)) return undefined;
  const person = personIn(where.home);
  const thread = where.env.T3CODE_THREAD_ID;
  if (!thread) return deny(broadcastReason(person, "T3CODE_THREAD_ID is not set, so the guard cannot read the answer of the thread that asks. Broadcast from a T3 thread, or ask them to post it"));
  let approvals;
  try { approvals = approvedIn(await (where.words ?? t3ThreadWords(where.home))(thread)); }
  catch (error) { return deny(broadcastReason(person, `the answers of this thread could not be read (${(error as Error).message})`)); }
  return approvals.some((approval) => namesPull(text, approval)) ? undefined : deny(broadcastReason(person, "this thread holds no such yes for the pull request it names"));
}

async function answer(input: string, home: string): Promise<Denial | undefined> {
  let call: ToolCall;
  try { call = JSON.parse(input); }
  catch { return asksBroadcast(input) ? deny(broadcastReason(personIn(home), "the hook input is not JSON, so the guard cannot tell which pull request it names")) : undefined; }
  return broadcastGate(call, { home, env: Bun.env });
}

export const hook: Hook = async (_provider, readInput, home) => printing(await answer(await readInput(), home));

export { hook as hedgeHook };

if (import.meta.main) await runHook(hook, { exitOnAnswer: true });
