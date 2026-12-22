import { modelTable } from "../../../base/lib/models.ts";
import { stringSetting } from "../../../base/lib/settings.ts";
import { spawnText, threadModel, threadScript } from "../hub-job.ts";
import { readTries, saveTries, type Tries } from "./tries.ts";

export type OutageEntry = Tries & { triedAt?: string };
export type RanOut = { name: string; error: string };

type Env = Record<string, string | undefined>;

const alertTimeoutMs = 600_000;
const outageFile = "outage-resume.json";

export const readOutages = (home: string) => readTries<OutageEntry>(home, outageFile, (entry) => entry.triedAt);
export const saveOutages = (home: string, threads: Record<string, OutageEntry>) => saveTries(home, outageFile, threads);

export function alertOutages(threads: RanOut[], env: Env): Promise<boolean> {
  const count = threads.length === 1 ? "1 thread keeps" : `${threads.length} threads keep`;
  const list = threads.map((thread) => `- ${thread.name}: ${thread.error.slice(0, 200)}`).join("\n");
  const prompt = `Hedge continued these T3 threads after provider errors, four times each. Each try failed again, and Hedge stopped retrying them:
${list}

Run no commands and resume nothing. Reply in at most 10 lines: list the threads and their errors, and tell your user to resume them in T3 on this machine once the provider works.`;
  return startAlert(`${count} failing on provider errors`, prompt, env);
}

export async function startAlert(title: string, prompt: string, env: Env): Promise<boolean> {
  try {
    const fallback = modelTable(env)[0]?.model ?? "";
    const script = threadScript(stringSetting("hub.threadFolder", env), title, threadModel("lookup", fallback, env));
    return (await spawnText(["sh", "-c", script], env, { stdin: prompt, timeoutMs: alertTimeoutMs })).code === 0;
  } catch {
    return false;
  }
}
