import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type Hook, printing, runHook } from "../../base/lib/hook.ts";
import { t3StatePath, t3UserData, verifyAnsweredCard, withT3Session, type CardAnswer, type CardAsk } from "../../base/lib/t3/index.ts";
import { broadcastChoice, broadcastIn, broadcastQuestion, cardReason, keepQuietChoice, unclearReason, type Target } from "../lib/broadcast.ts";
import type { ToolCall } from "./guards.ts";

export type Verify = (thread: string, ask: CardAsk) => Promise<CardAnswer>;
export type Where = { home: string; env: Record<string, string | undefined>; verify?: Verify; now?: () => number; deadline?: () => Promise<void> };
export type Denial = { hookSpecificOutput: { hookEventName: "PreToolUse"; permissionDecision: "deny"; permissionDecisionReason: string } };

const fallbackPerson = "the person who runs this machine";
const yesLastsMs = 24 * 60 * 60 * 1000;
const answerDeadlineMs = 10_000;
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

const t3Verify = (home: string): Verify => (thread, ask) => withT3Session((client) => verifyAnsweredCard(client, thread, ask, t3StatePath(t3UserData(home))), { home });
const afterDeadline = () => new Promise<void>((done) => { setTimeout(done, answerDeadlineMs).unref(); });

async function answerFor(target: Target, thread: string, where: Where, late: Promise<CardAnswer>): Promise<CardAnswer> {
  const ask: CardAsk = { question: broadcastQuestion(target), approve: broadcastChoice, cancel: keepQuietChoice, after: new Date((where.now ?? Date.now)() - yesLastsMs).toISOString() };
  return Promise.race([(where.verify ?? t3Verify(where.home))(thread, ask), late]).catch((error: Error): CardAnswer => ({ ok: false, reason: `T3 could not be read (${error.message})` }));
}

export async function broadcastGate(call: ToolCall, where: Where): Promise<Denial | undefined> {
  const broadcast = broadcastIn(call);
  if (broadcast.kind === "none") return undefined;
  const person = personIn(where.home);
  if (broadcast.kind === "unclear") return deny(unclearReason(person, broadcast.why));
  const thread = where.env.T3CODE_THREAD_ID;
  const late = (where.deadline ?? afterDeadline)().then((): CardAnswer => ({ ok: false, reason: `T3 did not answer within ${answerDeadlineMs / 1000} seconds` }));
  for (const target of broadcast.targets) {
    const answer: CardAnswer = thread ? await answerFor(target, thread, where, late) : { ok: false, reason: "T3CODE_THREAD_ID is not set, so the guard cannot read a card of the thread that asks" };
    if (!answer.ok) return deny(cardReason(person, target, answer.reason));
  }
  return undefined;
}

async function answer(input: string, home: string): Promise<Denial | undefined> {
  let call: ToolCall;
  try { call = JSON.parse(input); }
  catch { return /allow[-_]broadcast/i.test(input) ? deny(unclearReason(personIn(home), "the hook input is not JSON")) : undefined; }
  return broadcastGate(call, { home, env: Bun.env });
}

export const hook: Hook = async (_provider, readInput, home) => printing(await answer(await readInput(), home));

export { hook as hedgeHook };

if (import.meta.main) await runHook(hook, { exitOnAnswer: true });
