import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { contextHook, runHook } from "../../base/lib/hook.ts";
import { type HookInput, indexLimit, logShown, memoryRoot, type Provider, repoIndexPath, repoOf, startupIndex } from "../lib/notes.ts";

function renderIndex(path: string, text: string) {
  const full = startupIndex(path, text);
  if (full.length <= indexLimit) return full;
  const leading = text.slice(0, text.length - text.trimStart().length).split("\n").length - 1;
  let end = full.lastIndexOf("\n", indexLimit);
  while (end >= 0) {
    const prefix = full.slice(0, end);
    const next = leading + prefix.split("\n").length - 1;
    const result = `${prefix}\n[… open ${path} from line ${next} for the rest]`;
    if (result.length <= indexLimit) return result;
    end = full.lastIndexOf("\n", end - 1);
  }
  return "Shared memory index is too long. Open it in ~/.agents/memory/.";
}

export async function sessionIndexes(input: HookInput, provider: Provider, home: string): Promise<string | undefined> {
  const session = input.session_id;
  const root = memoryRoot(home);
  if (!session || input.source === "resume" || !existsSync(root)) return undefined;
  const repo = await repoOf(input.cwd ?? process.cwd());
  const wanted = [...(provider === "codex" ? ["MEMORY.md"] : []), ...(repo ? [repoIndexPath(repo)] : [])];
  const shown = wanted.flatMap((path) => {
    try {
      return [{ path, text: readFileSync(join(root, path), "utf8") }];
    } catch {
      return [];
    }
  });
  for (const { path } of shown) {
    try {
      logShown(home, { session, agent: input.agent_id, via: "index", note: path });
    } catch {}
  }
  return shown.length ? shown.map(({ path, text }) => renderIndex(path, text)).join("\n\n") : undefined;
}

export const hook = contextHook<HookInput>("SessionStart", sessionIndexes);

export { hook as hedgeHook };

if (import.meta.main) await runHook(hook);
