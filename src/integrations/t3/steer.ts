import { T3Refusal, type T3Client } from "./session.ts";

export type SteerRequest = { threadId: string; commandId: string; text: string };
export type SteerState = "accepted" | "queued" | "reopened";
export type Steered = { sent: SteerState } | { gone: string } | { refused: string };

type Projection = {
  thread?: { archivedAt?: string | null; deletedAt?: string | null; settledOverride?: string | null } | null;
  runtimeRequests?: Array<{ status?: unknown }>;
};

export const steerScopes = ["orchestration:read", "orchestration:operate", "access:read"];

const refusedAs = (error: unknown, kind: T3Refusal["kind"]) => error instanceof T3Refusal && error.kind === kind;

function stateOf(projection: Projection): SteerState {
  if (projection.thread?.settledOverride === "settled") return "reopened";
  return projection.runtimeRequests?.some((request) => request.status === "pending") ? "queued" : "accepted";
}

export async function steerThread(client: Pick<T3Client, "call">, { threadId, commandId, text }: SteerRequest): Promise<Steered> {
  const projection = await client.call<Projection>("orchestration.getThreadProjection", { threadId }).catch((error: unknown) => {
    if (refusedAs(error, "not_found")) return undefined;
    throw error;
  });
  const thread = projection?.thread;
  if (!projection || !thread) return { gone: `T3 has no thread ${threadId}` };
  if (thread.deletedAt) return { gone: `thread ${threadId} was deleted` };
  if (thread.archivedAt) return { gone: `thread ${threadId} was archived` };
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
    throw error;
  }
  return { sent: stateOf(projection) };
}
