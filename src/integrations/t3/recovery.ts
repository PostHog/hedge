import { readT3Settings, type T3Client, type T3HttpClient } from "./session.ts";

export type StoppedThread = {
  id: string;
  title?: string;
  status: string;
  lastError?: string | null;
  lastErrorClass?: string | null;
  lastErrorCode?: string | null;
  latestRunId: string | null;
  latestRunRequestedAt?: string | null;
  latestRunStartedAt?: string | null;
  latestRunCompletedAt?: string | null;
  latestRunStopRequested?: boolean;
  activeRunId?: string | null;
  providerInstanceId: string;
  modelSelection: { instanceId: string; model: string };
  pendingRuntimeRequest?: unknown;
  archivedAt?: string | null;
  deletedAt?: string | null;
  settledAt?: string | null;
  settledOverride?: string | null;
  snoozedUntil?: string | null;
  creationSource?: string;
  lineage?: { parentThreadId?: string | null; rootThreadId?: string | null; relationshipToParent?: string | null };
  limitRecovery?: { autoResume: boolean } | null;
};

export type ContinueMessage = { threadId: string; runId: string; commandId: string; continuesRun: boolean; text?: string };

export const recoveryScopes = ["orchestration:read", "orchestration:operate", "access:read"];
export const continueText = "Continue where you left off.";

export async function listLocalThreads(client: Pick<T3Client, "getShell">): Promise<StoppedThread[]> {
  return (await client.getShell<{ threads: StoppedThread[] }>()).threads;
}

export async function sendContinue(client: Pick<T3Client, "call">, message: ContinueMessage): Promise<void> {
  await client.call("orchestration.dispatchCommand", {
    type: "message.dispatch",
    commandId: message.commandId,
    messageId: message.commandId,
    threadId: message.threadId,
    ...(message.continuesRun ? { manualContinuationOfRunId: message.runId } : {}),
    text: message.text ?? continueText,
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "user",
    creationSource: "server",
  });
}

export const preparationFailedCode = "workspace_preparation_failed";

export async function retryPreparation(client: Pick<T3Client, "call">, retry: { threadId: string; runId: string; commandId: string }): Promise<void> {
  await client.call("orchestration.dispatchCommand", { type: "prepared-run.retry", ...retry });
}

export type ScheduledTask = { scheduledTaskId: string; title: string; enabled: boolean; schedule: { type: string }; nextRunAt: string | null };

export async function listScheduledTasks(client: Pick<T3HttpClient, "callTool">): Promise<ScheduledTask[]> {
  return (await client.callTool<{ tasks: ScheduledTask[] }>("list_scheduled_tasks", {})).tasks;
}

export type ThreadRuns = {
  runs: { id: string; userMessageId: string; requestedAt: string }[];
  messages: { id: string; scheduledTaskId?: string }[];
};

export async function readThreadRuns(client: Pick<T3HttpClient, "get">, threadId: string): Promise<ThreadRuns> {
  return (await client.get<{ projection: ThreadRuns }>(`/api/orchestration/threads/${encodeURIComponent(threadId)}/bounded`)).projection;
}

export type ProviderInstance = { driver: string; enabled?: boolean; config?: Record<string, unknown>; [field: string]: unknown };

export const settingsScopes: string[] = [];

export async function readProviderInstances(client: Pick<T3Client, "call">): Promise<Record<string, ProviderInstance>> {
  return (await readT3Settings<{ providerInstances?: Record<string, ProviderInstance> }>(client)).providerInstances ?? {};
}

export async function upsertProviderInstance(client: Pick<T3Client, "call">, instanceId: string, instance: ProviderInstance): Promise<void> {
  await client.call("server.updateSettings", { patch: {}, providerInstanceMutation: { operation: "upsert", instanceId, instance } });
}
