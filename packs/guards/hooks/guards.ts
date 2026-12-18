import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type Hook, printing, runHook } from "../../base/lib/hook.ts";
import { installedOwners } from "../lib/allowlist.ts";
import { downloadRisk } from "../lib/download.ts";
import { encodedCodeRisk } from "../lib/encoded.ts";
import { allowRuleList, ghRisk, ownerList } from "../lib/gh.ts";
import { gitRisk, repoList } from "../lib/git.ts";
import { killRisk } from "../lib/kill.ts";
import { levelChainRisk } from "../lib/level.ts";
import { guardSettingRisk } from "../lib/guard-setting.ts";
import { carryRisk } from "../lib/carry.ts";
import { roundRisk } from "../lib/round.ts";
import { shellCommand, shellRefusal, shellTools } from "../../base/lib/shell-words.ts";
import { backgroundWaitRisk, isBackgroundWait } from "../lib/wait.ts";

export type ToolCall = { tool_name?: string; tool_input?: Record<string, unknown>; cwd?: string; transcript_path?: string; agent_id?: unknown };
export type Answer = {
  hookSpecificOutput: { hookEventName: "PreToolUse"; permissionDecision: "deny"; permissionDecisionReason: string };
};

const fallbackPerson = "the person who runs this machine";

type Settings = { person: string; owners: Set<string> | null; mainPushRepos: Set<string>; allowRules: Set<string>; unreadable?: string };

function guardSettings(home: string): Settings {
  const file = join(home, ".local/state/hedge/settings.json");
  if (!existsSync(file)) return { person: fallbackPerson, owners: null, mainPushRepos: new Set(), allowRules: new Set() };
  try {
    const settings: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (typeof settings !== "object" || settings === null || Array.isArray(settings)) throw new Error("it is not a JSON object");
    const { "guards.person": person, "guards.owners": owners, "guards.main-push-repos": mainPushRepos, "guards.allow-rules": allowRules } = settings as Record<string, unknown>;
    if (owners !== undefined && owners !== null && typeof owners !== "string") throw new Error("guards.owners is not text");
    if (mainPushRepos !== undefined && mainPushRepos !== null && typeof mainPushRepos !== "string") throw new Error("guards.main-push-repos is not text");
    return { person: typeof person === "string" && person.trim() ? person.trim() : fallbackPerson, owners: ownerList(owners), mainPushRepos: repoList(mainPushRepos), allowRules: allowRuleList(allowRules) };
  } catch (error) {
    return { person: fallbackPerson, owners: null, mainPushRepos: new Set(), allowRules: new Set(), unreadable: `${file} (${error instanceof Error ? error.message : String(error)})` };
  }
}

const deny = (reason: string): Answer => ({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } });

const unreadableReason = (problem: string, person: string) => `Hedge blocked this call: the shell guards could not read their settings in ${problem}, `
  + `so they cannot tell which GitHub owners and repositories agents may use. Fix that file, or stop and ask ${person}.`;

const uncheckedReason = (error: unknown, person: string) => `Hedge blocked this call: the shell guards could not check it (${error instanceof Error ? error.message : String(error)}). `
  + `Split it into simpler commands, or stop and ask ${person}.`;

function check(call: ToolCall, home: string, provider: string, { person, owners, mainPushRepos, allowRules, unreadable }: Settings): string | undefined {
  if (isBackgroundWait(call.tool_name)) return backgroundWaitRisk(call, provider);
  if (!shellTools.has(call.tool_name ?? "")) return undefined;
  if (unreadable) return unreadableReason(unreadable, person);
  const command = shellCommand(call.tool_input);
  const cwd = call.cwd ?? "/";
  return shellRefusal(command) ?? downloadRisk(command, cwd, person) ?? encodedCodeRisk(command, person) ?? ghRisk(command, owners, person, process.env.GH_REPO, allowRules) ?? killRisk(command, person) ?? levelChainRisk(command, person)
    ?? gitRisk(command, cwd, person, mainPushRepos) ?? guardSettingRisk(command, person) ?? roundRisk(command, cwd, person, home);
}

export function guard(call: ToolCall, home: string, root = "/", provider = ""): Answer | undefined {
  const settings = guardSettings(home);
  try {
    const checked = { ...settings, owners: installedOwners(root) ?? settings.owners };
    const risk = check(call, home, provider, checked);
    return risk ? deny(risk) : undefined;
  } catch (error) {
    return deny(uncheckedReason(error, settings.person));
  }
}

export async function guardCall(call: ToolCall, home: string, root = "/", provider = ""): Promise<Answer | undefined> {
  const refused = guard(call, home, root, provider);
  if (refused || !shellTools.has(call.tool_name ?? "") || guardSettings(home).unreadable) return refused;
  const risk = await carryRisk(shellCommand(call.tool_input), call.cwd ?? "/", home).catch(() => undefined);
  return risk ? deny(risk) : undefined;
}

async function answer(input: string, home: string, provider: string): Promise<Answer | undefined> {
  let call: ToolCall;
  try {
    call = JSON.parse(input);
  } catch {
    return deny(uncheckedReason(new Error("the hook input is not JSON"), guardSettings(home).person));
  }
  return guardCall(call, home, "/", provider);
}

export const hook: Hook = async (provider, readInput, home) => printing(await answer(await readInput(), home, provider));

export { hook as hedgeHook };

if (import.meta.main) await runHook(hook);
