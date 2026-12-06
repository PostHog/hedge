import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writePrivateFile } from "../../../src/files/private.ts";
import { NoGatewayKey, StateNotSaved, searchMentions, type Found } from "./pager-search.ts";
import { AccountUnchecked, type SlackCall } from "./slack-read.ts";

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
  let running: { intact: () => boolean; before: number } | undefined;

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

  const stopped = () => running !== undefined && !running.intact();
  const lastStart = () => (stopped() ? running!.before : startedAt);
  const due = (now = deps.now()) => (running === undefined || stopped()) && now - lastStart() >= pollEvery && deps.polling(now);

  const poll = async (slack: SlackCall & { ready(): Promise<unknown>; intact(): boolean }): Promise<boolean> => {
    const now = deps.now();
    if (!due(now)) return false;
    const mine = { intact: slack.intact, before: lastStart() };
    running = mine;
    startedAt = now;
    try {
      const nowSeconds = Math.floor(now / 1000);
      const saved = nextFrom();
      const after = Math.max(saved ?? nowSeconds - coldStart, Math.floor((now - deps.keptFor) / 1000));
      await slack.ready().catch(async (error: unknown) => {
        if (saved === undefined && !(error instanceof NoGatewayKey)) await keep(after);
        throw error;
      });
      if (saved === undefined) await keep(after);
      const found = await searchMentions(slack, deps.ownerId, after, deps.ignoredUsers);
      deps.track([...found.values()].filter((hit) => Number(hit.ts) > after));
      await keep(nowSeconds - overlap);
      return true;
    } catch (error) {
      if (error instanceof AccountUnchecked && startedAt === now) startedAt = mine.before;
      throw error;
    } finally {
      if (running === mine) running = undefined;
    }
  };
  return Object.assign(poll, { due });
}
