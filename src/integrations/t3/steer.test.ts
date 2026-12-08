import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { refusalKind, steerScopes, steerThread, withT3Session, type Steered, type SteerRequest } from "./index.ts";
import { startT3Stub, type T3Stub } from "./testing.ts";

type Exit = { _tag: string; value?: { thread?: Record<string, unknown>; runtimeRequests?: unknown[] }; cause?: unknown };
type Recorded = Record<string, { _tag: "Exit"; requestId: string; exit: Exit }>;

const recorded = JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "steer-rpc.json"), "utf8")) as Recorded;
const exitOf = (name: string): Exit => structuredClone(recorded[name]!.exit);
const threadId = "thread-1";

function projection(change: (thread: Record<string, unknown>, value: NonNullable<Exit["value"]>) => void = () => {}): Exit {
  const exit = exitOf("projectionSettled");
  change(exit.value!.thread!, exit.value!);
  return exit;
}

const preparing: Exit = (() => {
  const exit = exitOf("dispatchRejected");
  const error = (exit.cause as Array<{ error: Record<string, unknown> }>)[0]!.error;
  const said = "Thread thread-1 is still preparing its worktree. Send the message once its worktree is set up.";
  Object.assign(error, { message: said, detail: said, cause: { name: "OrchestratorDispatchError", message: "Failed to dispatch orchestration command message.dispatch (00000000-0000-4000-8000-000000000020).", cause: said } });
  return exit;
})();

const live = () => projection((thread) => Object.assign(thread, { settledAt: null, settledOverride: null }));

const stubs: T3Stub[] = [];
afterEach(async () => {
  for (const stub of stubs.splice(0)) await stub.stop();
});

async function steerWith(answers: { projection?: Exit; after?: Exit; dispatch?: Exit[]; failRevoke?: true }, request: SteerRequest = { threadId, commandId: "command-1", text: "Also check the cart." }, revokeFailed?: (failure: string) => void): Promise<{ steered: Steered | Error; stub: T3Stub }> {
  const dispatches = [...(answers.dispatch ?? [exitOf("dispatchAccepted")])];
  let reads = 0;
  const projectionNow = () => ((reads += 1) > 1 && answers.after ? answers.after : answers.projection ?? live());
  const stub = await startT3Stub({
    shell: { projects: [], threads: [] },
    exit: (tag) => (tag === "orchestration.getThreadProjection" ? projectionNow() : tag === "orchestration.dispatchCommand" ? dispatches.shift() : undefined),
    ...(answers.failRevoke ? { failRevoke: true as const } : {}),
  });
  stubs.push(stub);
  const steered = await withT3Session((client) => steerThread(client, request), { home: stub.home, scopes: steerScopes, ...(revokeFailed ? { revokeFailed } : {}) }).catch((error: Error) => error);
  return { steered, stub };
}

const dispatched = (stub: T3Stub) => stub.rpcCalls.filter((call) => call.tag === "orchestration.dispatchCommand").map((call) => call.payload);

describe("T3's refusals keep their kind", () => {
  test.each([
    ["projectionNotFound", "not_found"],
    ["projectionDeleted", "not_found"],
    ["dispatchMissingThread", "not_found"],
    ["dispatchInvalidMode", "invalid"],
    ["dispatchInvalidDeliveryIntent", "invalid"],
    ["dispatchMissingKey", "invalid"],
    ["dispatchRejected", "invalid"],
    ["dispatchPreviouslyRejected", "invalid"],
    ["dispatchCommandIdConflict", "invalid"],
  ])("the recorded %s answer is %s", (name, kind) => {
    expect(refusalKind(exitOf(name).cause)).toBe(kind as "not_found");
  });

  test("a defect that only reads like a schema error, without its path line, is transient", () => {
    expect(refusalKind([{ _tag: "Die", defect: "Expected upstream to reconnect" }])).toBe("failed");
    expect(refusalKind([{ _tag: "Die", defect: "Missing key in the cache" }])).toBe("failed");
    expect(refusalKind([{ _tag: "Die", defect: "Expected upstream to reconnect\n  at [eval]:1:1" }])).toBe("failed");
    expect(refusalKind([{ _tag: "Die", defect: 'Expected upstream to reconnect\n  at ["socket"] (eval:1:1)' }])).toBe("failed");
  });

  test("T3's refusal of a message while the thread still prepares its worktree is retried with a new command ID", () => {
    expect(refusalKind(preparing.cause)).toBe("retry");
    expect(refusalKind([{ _tag: "Fail", error: { _tag: "OrchestrationV2DispatchCommandError", message: "Thread t is still preparing its worktree.", cause: { name: "ProjectionStoreError" } } }])).toBe("failed");
  });

  test("any other failure, such as an unknown method or a defect that is not a schema error, is transient", () => {
    expect(refusalKind({ _tag: "Fail", error: { _tag: "UnknownMethod" } })).toBe("failed");
    expect(refusalKind([{ _tag: "Die", defect: "boom" }])).toBe("failed");
    expect(refusalKind([{ _tag: "Fail", error: { _tag: "OrchestrationV2DispatchCommandError", message: "Thread is still preparing its worktree." } }])).toBe("failed");
  });
});

describe("a follow-up into an existing T3 thread", () => {
  test("queues the message after the active run, never with a delivery intent, so an open question card stays open", async () => {
    const { steered, stub } = await steerWith({});

    expect(steered).toEqual({ sent: "accepted", title: "probe" });
    expect(dispatched(stub)).toEqual([{
      type: "message.dispatch", commandId: "command-1", messageId: "command-1", threadId, text: "Also check the cart.", attachments: [],
      dispatchMode: { type: "queue_after_active" }, explicitQueue: true, createdBy: "user", creationSource: "server",
    }]);
  });

  test.each([
    ["a question", "user_input", "queued"],
    ["another request, such as an approval", "command_execution_approval", "held"],
  ] as const)("says it queued behind %s when the thread waits on a runtime request", async (_, kind, sent) => {
    const waiting = projection((thread, value) => (Object.assign(thread, { settledAt: null, settledOverride: null }), (value.runtimeRequests = [{ id: "request-1", kind, status: "resolved" }, { id: "request-2", kind, status: "pending" }])));
    expect((await steerWith({ projection: waiting })).steered).toEqual({ sent, title: "probe" });
  });

  test.each([
    ["archived", exitOf("projectionArchived")],
    ["deleted", exitOf("projectionDeleted")],
  ])("says the thread closed when T3 %s it as the follow-up arrived, since T3 takes a send to a closed thread", async (_, after) => {
    const { steered, stub } = await steerWith({ after });
    expect(steered).toMatchObject({ sent: "closed" });
    expect(stub.rpcCalls.map((call) => call.tag)).toEqual(["orchestration.getThreadProjection", "orchestration.dispatchCommand", "orchestration.getThreadProjection"]);
  });

  test("counts the follow-up as sent to a live thread when T3 cannot answer the second read, and names no title from before the send", async () => {
    const { steered } = await steerWith({ after: { _tag: "Failure", cause: [{ _tag: "Die", defect: "boom" }] } });
    expect(steered).toEqual({ sent: "accepted" });
  });

  test("answers retry when T3 refused the message while the thread prepares its worktree", async () => {
    expect((await steerWith({ dispatch: [preparing] })).steered).toEqual({ retry: expect.stringContaining("is still preparing its worktree") });
  });

  test("keeps an acknowledged send when T3 cannot revoke the session, and reports the revoke", async () => {
    const reported: string[] = [];
    const { steered } = await steerWith({ failRevoke: true }, undefined, (failure) => void reported.push(failure));
    expect(steered).toEqual({ sent: "accepted", title: "probe" });
    expect(reported).toEqual([expect.stringMatching(/^T3 auth session revoke failed: shell-session /)]);
    expect((await steerWith({ failRevoke: true })).steered).toBeInstanceOf(Error);
  });

  test("keeps the first error of a failed send when T3 cannot revoke the session either, and reports the revoke apart, without a session ID in the error", async () => {
    const reported: string[] = [];
    const { steered } = await steerWith({ failRevoke: true, dispatch: [{ _tag: "Failure", cause: [{ _tag: "Die", defect: "boom" }] }] }, undefined, (failure) => void reported.push(failure));
    expect(steered).toBeInstanceOf(Error);
    expect((steered as Error).message).not.toContain("revoke");
    expect((steered as Error).message).not.toContain("session");
    expect(reported).toEqual([expect.stringMatching(/^T3 auth session revoke failed: /)]);
  });

  test.each([
    ["T3 settled it by hand", (thread: Record<string, unknown>) => Object.assign(thread, { settledOverride: "settled" })],
    ["T3 settled it on its own", (thread: Record<string, unknown>) => Object.assign(thread, { settledOverride: null })],
  ])("sends nothing to open threads only when %s", async (_, change) => {
    const { steered, stub } = await steerWith({ projection: projection(change) }, { threadId, commandId: "command-1", text: "x", openOnly: true });
    expect(steered).toEqual({ gone: `thread ${threadId} was settled` });
    expect(dispatched(stub)).toEqual([]);
  });

  test("sends nothing when the sender withdraws the message right before the dispatch, after it read the thread", async () => {
    const order: string[] = [];
    const { steered, stub } = await steerWith({}, { threadId, commandId: "command-1", text: "x", beforeDispatch: async () => (order.push("checked"), false) });
    expect(steered).toEqual({ revoked: expect.any(String) });
    expect(order).toEqual(["checked"]);
    expect(stub.rpcCalls.map((call) => call.tag)).toEqual(["orchestration.getThreadProjection"]);
    const going = await steerWith({}, { threadId, commandId: "command-1", text: "x", beforeDispatch: async () => true });
    expect(going.steered).toEqual({ sent: "accepted", title: "probe" });
  });

  test("names the thread by its title after the send, when T3 has renamed it", async () => {
    const renamed = live();
    renamed.value!.thread!.title = "Checkout fails on Safari";
    expect((await steerWith({ after: renamed })).steered).toEqual({ sent: "accepted", title: "Checkout fails on Safari" });
  });

  test("reopens a settled thread by sending to it, which T3 unsettles", async () => {
    const { steered, stub } = await steerWith({ projection: projection() });
    expect(steered).toEqual({ sent: "reopened", title: "probe" });
    expect(dispatched(stub)).toHaveLength(1);
  });

  test.each([
    ["archived", exitOf("projectionArchived")],
    ["deleted, which T3 answers as not found", exitOf("projectionDeleted")],
    ["unknown to T3", exitOf("projectionNotFound")],
  ])("sends nothing to a thread that is %s, because T3 accepts a send to an archived or deleted thread", async (_, answer) => {
    const { steered, stub } = await steerWith({ projection: answer });
    expect(steered).toMatchObject({ gone: expect.any(String) });
    expect(dispatched(stub)).toEqual([]);
  });

  test("counts T3's answer to a repeated command ID as delivered", async () => {
    const first = await steerWith({ dispatch: [exitOf("dispatchDuplicate")] });
    expect(first.steered).toEqual({ sent: "accepted", title: "probe" });
  });

  test.each([
    ["a schema refusal", "dispatchInvalidMode", /^T3 RPC request failed: Expected /],
    ["a missing field", "dispatchMissingKey", /^T3 RPC request failed: Missing key/],
    ["a rejected command", "dispatchRejected", /^T3 RPC request failed: Message exceeds 120,000 characters/],
    ["a command T3 rejected before", "dispatchPreviouslyRejected", /was previously rejected/],
  ])("names %s so the caller stops sending it", async (_, name, said) => {
    const { steered } = await steerWith({ dispatch: [exitOf(name)] });
    expect(steered).toEqual({ refused: expect.stringMatching(said) });
  });

  test("calls a thread T3 no longer has at dispatch gone", async () => {
    expect((await steerWith({ dispatch: [exitOf("dispatchMissingThread")] })).steered).toMatchObject({ gone: expect.any(String) });
  });

  test("throws on any other failure, so the caller retries with the same command ID", async () => {
    const { steered } = await steerWith({ dispatch: [{ _tag: "Failure", cause: [{ _tag: "Fail", error: { _tag: "OrchestrationV2DispatchCommandError", message: "Thread is still preparing its worktree." } }] }] });
    expect(steered).toBeInstanceOf(Error);
  });
});
