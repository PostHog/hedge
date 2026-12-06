import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writePrivateFile } from "../../../src/files/private.ts";
import { NoGatewayKey, StateNotSaved, searchMentions, type Found } from "./pager-search.ts";
import type { SlackCall } from "./slack-read.ts";

export type PollDeps = {
  ownerId: string; ignoredUsers: string[]; stateDir: string; now: () => number; keptFor: number;
  polling: (now: number) => boolean; track: (found: Found[]) => void;
};

const pollEvery = 2 * 60_000;
const overlap = 300;
const coldStart = 900;

export function mentionSearch(deps: PollDeps) {
  const checkpointPath = join(deps.stateDir, "mention-pager-search.json");
  let startedAt = -Infinity;
  let running = false;

  const nextFrom = (): number | undefined => {
    try {
      return (JSON.parse(readFileSync(checkpointPath, "utf8")) as { nextFrom?: number }).nextFrom;
    } catch {
      return undefined;
    }
  };

  const keep = async (from: number) => {
    try {
      mkdirSync(deps.stateDir, { recursive: true, mode: 0o700 });
      await writePrivateFile(checkpointPath, `${JSON.stringify({ nextFrom: from })}\n`);
    } catch (error) {
      throw new StateNotSaved(`The pager could not save where its next search starts: ${(error as { code?: string })?.code ?? (error as Error)?.name ?? "an error"}`);
    }
  };

  const startOf = (now: number) => {
    const saved = nextFrom();
    return { saved, after: Math.max(saved ?? Math.floor(now / 1000) - coldStart, Math.floor((now - deps.keptFor) / 1000)) };
  };

  async function hold(reason: unknown): Promise<void> {
    const now = deps.now();
    if (running || reason instanceof NoGatewayKey || !deps.polling(now)) return;
    const { saved, after } = startOf(now);
    if (saved === undefined) await keep(after);
  }

  async function poll(slack: SlackCall & { ready(): Promise<unknown> }): Promise<boolean> {
    const now = deps.now();
    if (running || now - startedAt < pollEvery || !deps.polling(now)) return false;
    running = true;
    startedAt = now;
    try {
      const nowSeconds = Math.floor(now / 1000);
      const { saved, after } = startOf(now);
      await slack.ready().catch(async (error: unknown) => {
        if (saved === undefined && !(error instanceof NoGatewayKey)) await keep(after);
        throw error;
      });
      if (saved === undefined) await keep(after);
      const found = await searchMentions(slack, deps.ownerId, after, deps.ignoredUsers);
      deps.track([...found.values()].filter((hit) => Number(hit.ts) > after));
      await keep(nowSeconds - overlap);
      return true;
    } finally {
      running = false;
    }
  }

  return Object.assign(poll, { hold });
}
