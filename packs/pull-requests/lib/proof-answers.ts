import { readThreadWords, t3UserData, withT3Session, type ThreadWord } from "../../base/lib/t3/index.ts";
import { t3StatePath } from "../../base/lib/prune.ts";

export type { ThreadWord };
export type HeardAnswer = { thread: string; message: string; words: string; answered: string; at: string; source: ThreadWord["source"] };
export type ThreadWords = (thread: string) => Promise<ThreadWord[]>;

export { normalized } from "./decision-ledger.ts";

export const t3ThreadWords = (home: string, latestOnly = false, since?: string): ThreadWords => (thread) =>
  withT3Session((client) => readThreadWords(client, thread, t3StatePath(t3UserData(home)), latestOnly, since), { home })
    .catch((error: Error) => { throw new Error(`Cannot read T3 thread ${thread} (${error.message})`); });
