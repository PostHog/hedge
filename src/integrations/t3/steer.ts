import { T3Refusal, type T3Client } from "./session.ts";

export type SteerRequest = { threadId: string; commandId: string; text: string; openOnly?: true; beforeDispatch?: () => Promise<boolean> };
export type SteerState = "accepted" | "queued" | "held" | "reopened" | "closed";
export type Steered = { sent: SteerState; title?: string } | { gone: string } | { refused: string } | { retry: string } | { revoked: string };

type Projection = {
  thread?: { title?: unknown; archivedAt?: string | null; deletedAt?: string | null; settledAt?: string | null; settledOverride?: string | null } | null;
  runtimeRequests?: Array<{ status?: unknown; kind?: unknown }>;
};

export const steerScopes = ["orchestration:read", "orchestration:operate", "access:read"];

const refusedAs = (error: unknown, kind: T3Refusal["kind"]) => error instanceof T3Refusal && error.kind === kind;

const settled = (thread: Projection["thread"]) => !!thread && (thread.settledOverride === "settled" || !!thread.settledAt);

function stateOf(projection: Projection): SteerState {
  if (settled(projection.thread)) return "reopened";
  const waiting = projection.runtimeRequests?.filter((request) => request.status === "pending") ?? [];
  if (waiting.some((request) => request.kind === "user_input")) return "queued";
  return waiting.length ? "held" : "accepted";
}

const closed = (thread: Projection["thread"]) => !thread || !!thread.deletedAt || !!thread.archivedAt;

async function readProjection(client: Pick<T3Client, "call">, threadId: string): Promise<Projection | undefined> {
  return client.call<Projection>("orchestration.getThreadProjection", { threadId }).catch((error: unknown) => {
    if (refusedAs(error, "not_found")) return undefined;
    throw error;
  });
}

export async function steerThread(client: Pick<T3Client, "call">, { threadId, commandId, text, openOnly, beforeDispatch }: SteerRequest): Promise<Steered> {
  const projection = await readProjection(client, threadId);
  const thread = projection?.thread;
  if (!projection || !thread) return { gone: `T3 has no thread ${threadId}` };
  if (thread.deletedAt) return { gone: `thread ${threadId} was deleted` };
  if (thread.archivedAt) return { gone: `thread ${threadId} was archived` };
  if (openOnly && settled(thread)) return { gone: `thread ${threadId} was settled` };
  if (beforeDispatch && !(await beforeDispatch())) return { revoked: "the sender withdrew the message before it was sent" };
  try {
    await client.call("orchestration.dispatchCommand", {
      type: "message.dispatch",
      commandId,
      messageId: commandId,
      threadId,
      text,
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      explicitQueue: true,
      createdBy: "user",
      creationSource: "server",
    });
  } catch (error) {
    if (refusedAs(error, "not_found")) return { gone: `T3 has no thread ${threadId}` };
    if (refusedAs(error, "invalid")) return { refused: (error as Error).message };
    if (refusedAs(error, "retry")) return { retry: (error as Error).message };
    throw error;
  }
  const after = await readProjection(client, threadId).then((read) => read ?? {}, () => undefined);
  const title = typeof after?.thread?.title === "string" && after.thread.title.trim() ? after.thread.title : undefined;
  return { sent: after && closed(after.thread) ? "closed" : stateOf(projection), ...(title ? { title } : {}) };
}
