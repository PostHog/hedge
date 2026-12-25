import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type Hook, printing, runHook } from "../../base/lib/hook.ts";
import { installedOwners } from "../lib/allowlist.ts";
import { downloadRisk } from "../lib/download.ts";
import { encodedCodeRisk } from "../lib/encoded.ts";
import { allowRuleList, ghRisk, ownerList } from "../lib/gh.ts";
import { gitRisk, pushesIn, repoList, workflowOffPush } from "../lib/git.ts";
import { killRisk } from "../lib/kill.ts";
import { levelChainRisk } from "../lib/level.ts";
import { guardSettingRisk } from "../../base/lib/guard-setting.ts";
import { roundRisk } from "../lib/round.ts";
import { shellCommand, shellRefusal, shellTools } from "../../base/lib/shell-words.ts";

export type ToolCall = { tool_name?: string; tool_input?: Record<string, unknown>; cwd?: string };
export type Answer = {
  hookSpecificOutput: { hookEventName: "PreToolUse"; permissionDecision: "deny"; permissionDecisionReason: string };
};

const fallbackPerson = "the person who runs this machine";

type Settings = { person: string; owners: Set<string> | null; mainPushRepos: Set<string>; allowRules: Set<string>; hasExclusions?: boolean; unreadable?: string };

function guardSettings(home: string): Settings {
  const file = join(home, ".local/state/hedge/settings.json");
  if (!existsSync(file)) return { person: fallbackPerson, owners: null, mainPushRepos: new Set(), allowRules: new Set() };
  try {
    const settings: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (typeof settings !== "object" || settings === null || Array.isArray(settings)) throw new Error("it is not a JSON object");
    const { "guards.person": person, "guards.owners": owners, "guards.main-push-repos": mainPushRepos, "guards.allow-rules": allowRules, "guards.workflow-off-repos": exclusions } = settings as Record<string, unknown>;
    if (owners !== undefined && owners !== null && typeof owners !== "string") throw new Error("guards.owners is not text");
    if (mainPushRepos !== undefined && mainPushRepos !== null && typeof mainPushRepos !== "string") throw new Error("guards.main-push-repos is not text");
    return { person: typeof person === "string" && person.trim() ? person.trim() : fallbackPerson, owners: ownerList(owners), mainPushRepos: repoList(mainPushRepos), allowRules: allowRuleList(allowRules), hasExclusions: typeof exclusions === "string" && exclusions.length > 0 };
  } catch (error) {
    return { person: fallbackPerson, owners: null, mainPushRepos: new Set(), allowRules: new Set(), unreadable: `${file} (${error instanceof Error ? error.message : String(error)})` };
  }
}

const deny = (reason: string): Answer => ({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } });

const unreadableReason = (problem: string, person: string) => `Hedge blocked this call: the shell guards could not read their settings in ${problem}, `
  + `so they cannot tell which GitHub owners and repositories agents may use. Fix that file, or stop and ask ${person}.`;

const uncheckedReason = (error: unknown, person: string) => `Hedge blocked this call: the shell guards could not check it (${error instanceof Error ? error.message : String(error)}). `
  + `Split it into simpler commands, or stop and ask ${person}.`;

function check(command: string, cwd: string, home: string, { person, owners, mainPushRepos, allowRules }: Settings, off?: string): string | undefined {
  return shellRefusal(command) ?? downloadRisk(command, cwd, person) ?? encodedCodeRisk(command, person) ?? ghRisk(command, owners, person, process.env.GH_REPO, allowRules) ?? killRisk(command, person) ?? levelChainRisk(command, person)
    ?? gitRisk(command, cwd, person, mainPushRepos, off) ?? guardSettingRisk(command, person) ?? roundRisk(command, cwd, person, home, off);
}

function checkedCall(call: ToolCall, home: string, root: string) {
  if (!shellTools.has(call.tool_name ?? "")) return {};
  const settings = guardSettings(home);
  if (settings.unreadable) return { refused: deny(unreadableReason(settings.unreadable, settings.person)) };
  try {
    const command = shellCommand(call.tool_input);
    const cwd = call.cwd ?? "/";
    const workdir = call.tool_input?.workdir;
    const off = settings.hasExclusions && (workdir === undefined || workdir === cwd) ? workflowOffPush(command, cwd, home) : undefined;
    const checked = { ...settings, owners: installedOwners(root) ?? settings.owners };
    const risk = check(command, cwd, home, checked, off);
    return risk ? { refused: deny(risk) } : { command, cwd, off };
  } catch (error) {
    return { refused: deny(uncheckedReason(error, settings.person)) };
  }
}

export function guard(call: ToolCall, home: string, root = "/"): Answer | undefined {
  return checkedCall(call, home, root).refused;
}

export async function guardCall(call: ToolCall, home: string, root = "/"): Promise<Answer | undefined> {
  const { refused, command, cwd, off } = checkedCall(call, home, root);
  if (!command || !cwd) return refused;
  const risk = await pushRisk(command, cwd, home, off).catch(() => undefined);
  return risk ? deny(risk) : undefined;
}

async function pushRisk(command: string, cwd: string, home: string, off?: string): Promise<string | undefined> {
  if (!pushesIn(command, cwd).length) return undefined;
  const { carryRisk } = await import("../lib/carry.ts");
  return carryRisk(command, cwd, home, off);
}

async function answer(input: string, home: string): Promise<Answer | undefined> {
  let call: ToolCall;
  try {
    call = JSON.parse(input);
  } catch {
    return deny(uncheckedReason(new Error("the hook input is not JSON"), guardSettings(home).person));
  }
  return guardCall(call, home);
}

export const hook: Hook = async (_provider, readInput, home) => printing(await answer(await readInput(), home));

export { hook as hedgeHook };

if (import.meta.main) await runHook(hook);
