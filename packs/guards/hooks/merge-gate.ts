import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type Hook, printing, runHook } from "../../base/lib/hook.ts";
import type { Env } from "../../pull-requests/lib/decision-ledger.ts";
import type { ReadThreads } from "../../pull-requests/lib/mode.ts";
import type { FinalAnswer } from "../../pull-requests/lib/gate-override.ts";
import { beforeDeadline, cardDeadlineMs, exemptList, mergeCardRisk, mergeGateRisk, mergeIntent, realGateIO, realIntentIO, unreadBody, unreadBodyNote, type CardAsk, type GateIO, type IntentIO, type ToolCall } from "../lib/merge-gate.ts";

export type Denial = { hookSpecificOutput: { hookEventName: "PreToolUse"; permissionDecision: "deny"; permissionDecisionReason: string } };
export type Where = { home: string; env: Env; gate?: GateIO; github?: Pick<GateIO, "pull" | "pullFor">; intent?: IntentIO; deadline?: Promise<void>; threads?: ReadThreads; finalAnswer?: FinalAnswer };

const fallbackPerson = "the person who runs this machine";
const deny = (reason: string): Denial => ({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } });

type GateSettings = { person: string; exempt: string[]; text: string };

function gateSettings(home: string): GateSettings {
  const file = join(home, ".local/state/hedge/settings.json");
  if (!existsSync(file)) return { person: fallbackPerson, exempt: [], text: "{}" };
  const text = readFileSync(file, "utf8");
  const settings = JSON.parse(text) as Record<string, unknown>;
  if (typeof settings !== "object" || settings === null || Array.isArray(settings)) throw new Error(`${file} is not a JSON object`);
  const person = settings["guards.person"];
  return { person: typeof person === "string" && person.trim() ? person.trim() : fallbackPerson, exempt: exemptList(settings["guards.merge-gate-exempt"]), text };
}

const shellWord = (word: string) => /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`;

function shellCommand(input: Record<string, unknown> = {}) {
  const command = input.command ?? input.cmd;
  if (Array.isArray(command)) return command.length === 3 && /(?:^|\/)(?:ba)?sh$/.test(String(command[0])) && /^-l?c$/.test(String(command[1])) ? String(command[2]) : command.map((word) => shellWord(String(word))).join(" ");
  return typeof command === "string" ? command : "";
}

const questionTool = /(^|__)(AskUserQuestion|request_user_input)$/;
export const cardLog = ".local/state/hedge/logs/merge-card.log";

function cardAsks(input: Record<string, unknown> = {}): CardAsk[] {
  const questions = Array.isArray(input.questions) ? input.questions as Record<string, unknown>[] : [];
  return questions.flatMap((item) => {
    if (typeof item?.question !== "string") return [];
    const options = Array.isArray(item.options) ? item.options.flatMap((option) => typeof option?.label === "string" ? [option.label as string] : typeof option === "string" ? [option] : []) : [];
    return [{ question: item.question, options, multiSelect: item.multiSelect === true }];
  });
}

function logUnchecked(home: string, why: string) {
  try {
    mkdirSync(join(home, ".local/state/hedge/logs"), { recursive: true, mode: 0o700 });
    appendFileSync(join(home, cardLog), `${new Date().toISOString()} merge card went out unchecked: ${why}\n`, { mode: 0o600 });
  } catch {}
}

export async function mergeCardGate(call: ToolCall, where: Where): Promise<Denial | undefined> {
  const asks = cardAsks(call.tool_input);
  if (!asks.length) return undefined;
  let settings: GateSettings;
  try { settings = gateSettings(where.home); }
  catch { logUnchecked(where.home, "the guard settings could not be read"); return undefined; }
  const env = { ...where.env, HEDGE_SETTINGS: where.env.HEDGE_SETTINGS ?? settings.text };
  const io = where.gate ?? { ...realGateIO(where.home, env, where.threads, where.finalAnswer, cardDeadlineMs), ...where.github };
  const check = await mergeCardRisk(asks, io, settings.exempt, settings.person, where.deadline);
  if (check.refusal) return deny(check.refusal);
  if (check.unchecked) logUnchecked(where.home, check.unchecked);
  return undefined;
}

/** Refuses an enqueue or merge until `hedge proof gate` passed at the head of each open layer of the PR's stack, or the person's gate override covers that head, and while a layer holds a gap an agent accepted without the person's merge word for its head, exempt repositories included. */
export async function mergeGate(call: ToolCall, where: Where): Promise<Denial | undefined> {
  let settings: GateSettings | undefined;
  let problem = "";
  try { settings = gateSettings(where.home); }
  catch (error) { problem = (error as Error).message; }
  const intent = mergeIntent(call, shellCommand(call.tool_input), settings?.exempt ?? [], where.intent ?? realIntentIO);
  if (!intent.refusal && !intent.targets.length && !intent.exempt?.length) return undefined;
  const explained = (reason: string) => deny(unreadBody(intent) ? `${unreadBodyNote} ${reason}` : reason);
  if (!settings) return explained(`Hedge blocked this merge: the merge gate could not read its settings (${problem}), so it cannot tell which repositories skip the gate. Fix that file.`);
  const env = { ...where.env, HEDGE_SETTINGS: where.env.HEDGE_SETTINGS ?? settings.text };
  const io = where.gate ?? { ...realGateIO(where.home, env, where.threads, where.finalAnswer), ...where.github };
  const refusal = await beforeDeadline(() => mergeGateRisk(intent, io, settings.person), where.deadline);
  return refusal ? explained(refusal) : undefined;
}

async function answer(input: string, home: string): Promise<Denial | undefined> {
  let call: ToolCall;
  try { call = JSON.parse(input); }
  catch { return deny("Hedge blocked this call: the merge gate could not read the hook input, which is not JSON."); }
  const where = { home, env: Bun.env };
  return questionTool.test(call.tool_name ?? "") ? mergeCardGate(call, where) : mergeGate(call, where);
}

export const hook: Hook = async (_provider, readInput, home) => printing(await answer(await readInput(), home));

export { hook as hedgeHook };

if (import.meta.main) await runHook(hook, { exitOnAnswer: true });
