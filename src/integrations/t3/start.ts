import { homedir } from "node:os";
import type { ModelRow } from "../../pack/types.ts";
import type { StartedThread, Threads } from "../../sdk/index.ts";
import { exhaustedRefusal } from "./availability.ts";
import { launchScratchThread } from "./launch.ts";
import { findThread, sendMessage } from "./threads.ts";
import { withT3Session, type T3HttpClient, type T3SessionOptions } from "./session.ts";

const startScopes = ["orchestration:read", "orchestration:operate", "access:read"];
const titleLookMs = 2_000;

export type TitleClock = { now(): number; sleep(ms: number): Promise<void> };
const realClock: TitleClock = { now: Date.now, sleep: Bun.sleep };

export function t3Threads(models: ModelRow[], session: T3SessionOptions = {}, clock: TitleClock = realClock): Threads {
  return {
    async start({ key, threadId, title, prompt, modelRole, generateTitle, runtimeMode }) {
      const row = models.find((candidate) => candidate.role === modelRole);
      if (!row) throw new Error(`The model table of your AI plan has no ${modelRole} row, so Hedge cannot start the thread.`);
      const refusal = exhaustedRefusal(session.home ?? homedir(), row, title, Date.now());
      if (refusal) throw new Error(refusal);
      let started: StartedThread | undefined;
      try {
        return await withT3Session(async (client) => {
          started = { id: await launchScratchThread(client, { title, prompt, row, commandId: key, threadId, generateTitle, runtimeMode }) };
          const environment = await environmentOf(client);
          if (environment) started.url = threadUrl(environment, started.id);
          return started;
        }, { ...session, scopes: startScopes });
      } catch (error) {
        if (started) return started;
        throw error;
      }
    },
    send: ({ id, text }) => withT3Session(async (client) => {
      const thread = await findThread(client, id);
      if (!thread || thread.archivedAt) return false;
      await sendMessage(client, thread, text);
      return true;
    }, { ...session, scopes: startScopes }),
    title: ({ id, waitMs }) => withT3Session((client) => generatedTitle(client, id, clock.now() + waitMs, clock), { ...session, scopes: ["orchestration:read"] }),
  };
}

async function generatedTitle(client: T3HttpClient, threadId: string, until: number, clock: TitleClock): Promise<string> {
  let latest: string | undefined;
  for (;;) {
    const read = await readTitle(client, threadId, Math.max(until - clock.now(), 1)).catch((error: Error) => {
      if (latest === undefined) throw error;
      return undefined;
    });
    if (!read) return latest!;
    latest = read.title;
    const left = until - clock.now();
    if (!read.generating || left <= 0) return latest;
    await clock.sleep(Math.min(titleLookMs, left));
  }
}

async function readTitle(client: T3HttpClient, threadId: string, timeoutMs: number): Promise<{ title: string; generating: boolean }> {
  const { thread } = await client.call<{ thread?: { title?: unknown; titleRegeneration?: unknown } }>("orchestration.getThreadProjection", { threadId }, timeoutMs);
  if (typeof thread?.title !== "string" || !thread.title) throw new Error(`T3 answered thread ${threadId} without a title`);
  return { title: thread.title, generating: Boolean(thread.titleRegeneration) };
}

export function threadUrl(environmentId: string, threadId: string) {
  return `https://app.t3.codes/threads/${environmentId}/${threadId}`;
}

async function environmentOf(client: T3HttpClient): Promise<string | undefined> {
  const answer = await client.get<{ environmentId?: unknown }>("/.well-known/t3/environment").catch(() => undefined);
  return typeof answer?.environmentId === "string" ? answer.environmentId : undefined;
}
