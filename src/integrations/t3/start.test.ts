import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelRow } from "../../pack/types.ts";
import { t3CliRunner, t3Threads } from "./index.ts";
import { startT3Stub, type T3Fixture, type T3Stub } from "./testing.ts";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

const models: ModelRow[] = [
  { role: "implementation", work: "Implementation", provider: "claude", model: "claude-big", effort: "high" },
  { role: "lookup", work: "Lookups", provider: "codex", model: "gpt-small", effort: "medium" },
];

async function t3(fixture: Partial<T3Fixture> = {}): Promise<T3Stub> {
  let launched = 0;
  const stub = await startT3Stub({
    shell: { projects: [], threads: [] },
    environmentId: "env-1",
    rpc(tag) {
      if (tag === "projects.ensureScratch") return { projectId: "scratch-1" };
      if (tag === "orchestration.launchThread") return { threadId: `thread-${++launched}` };
    },
    ...fixture,
  });
  cleanups.push(() => stub.stop());
  return stub;
}

const request = { title: "Slack: the build is red", prompt: "Find out why the build is red.", modelRole: "implementation" };

test("a second start with the same key returns the first thread and its link, and a new key starts a new thread", async () => {
  const stub = await t3();
  const threads = t3Threads(models, { home: stub.home });
  const first = await threads.start({ ...request, key: "slack-message-1" });
  expect(first).toEqual({ id: "thread-1", url: "https://app.t3.codes/threads/env-1/thread-1" });
  expect(await threads.start({ ...request, key: "slack-message-1" })).toEqual(first);
  expect((await threads.start({ ...request, key: "slack-message-2" })).id).toBe("thread-2");
  expect(stub.threads.map((thread) => thread.id)).toEqual(["thread-1", "thread-2"]);
});

test("after T3 starts a thread but its answer is lost, a retry with the same key returns that thread", async () => {
  let lost = false;
  const stub = await t3({ loseAnswer: (tag) => tag === "orchestration.launchThread" && !lost && (lost = true) });
  await expect(t3Threads(models, { home: stub.home }).start({ ...request, key: "slack-message-1" })).rejects.toThrow();
  expect(await t3Threads(models, { home: stub.home }).start({ ...request, key: "slack-message-1" })).toEqual({ id: "thread-1", url: "https://app.t3.codes/threads/env-1/thread-1" });
  expect(stub.threads.map((thread) => thread.id)).toEqual(["thread-1"]);
});

test("the model role starts the thread with that row's provider, model, and effort", async () => {
  const stub = await t3();
  await t3Threads(models, { home: stub.home }).start({ ...request, key: "k", modelRole: "lookup" });
  expect(stub.threads).toEqual([{ id: "thread-1", title: request.title, prompt: request.prompt, modelSelection: { instanceId: "codex", model: "gpt-small", options: [{ id: "reasoningEffort", value: "medium" }] }, runtimeMode: "full-access" }]);
});

test("a row of another T3 provider starts the thread on that instance, and an availability report never refuses it", async () => {
  const stub = await t3();
  writeReport(stub.home, { claude: "exhausted", codex: "exhausted" });
  const rows: ModelRow[] = [{ role: "survey", work: "Surveys", provider: "antigravity", model: "gemini-4-neon", effort: "high" }];
  await t3Threads(rows, { home: stub.home }).start({ ...request, key: "k", modelRole: "survey" });
  expect(stub.threads[0]!.modelSelection).toEqual({ instanceId: "antigravity", model: "gemini-4-neon" });
});

test("a row's service tier starts the thread on it when T3 offers it for the model, and on the standard tier otherwise", async () => {
  const offered = (tiers: string[]) => ({ providers: [{ instanceId: "codex", models: [{ slug: "gpt-small", capabilities: { optionDescriptors: [{ id: "reasoningEffort" }, { id: "serviceTier", options: tiers.map((id) => ({ id })) }] } }] }] });
  const rows: ModelRow[] = [{ role: "incident", work: "Incidents", provider: "codex", model: "gpt-small", effort: "high", serviceTier: "ultrafast" }];
  for (const [config, options] of [
    [offered(["priority", "ultrafast"]), [{ id: "reasoningEffort", value: "high" }, { id: "serviceTier", value: "ultrafast" }]],
    [offered(["priority"]), [{ id: "reasoningEffort", value: "high" }]],
    [undefined, [{ id: "reasoningEffort", value: "high" }]],
  ] as const) {
    const stub = await t3({ rpc(tag) {
      if (tag === "projects.ensureScratch") return { projectId: "scratch-1" };
      if (tag === "server.getConfig") return config;
      if (tag === "orchestration.launchThread") return { threadId: "thread-1" };
    } });
    await t3Threads(rows, { home: stub.home }).start({ ...request, key: "k", modelRole: "incident" });
    expect(stub.threads[0]!.modelSelection).toEqual({ instanceId: "codex", model: "gpt-small", options });
  }
});

test("a role the model table lacks fails with a sentence that names it", async () => {
  const stub = await t3();
  await expect(t3Threads(models, { home: stub.home }).start({ ...request, key: "k", modelRole: "review" })).rejects.toThrow("The model table of your AI plan has no review row");
  expect(stub.threads).toEqual([]);
});

test("without T3 on the machine, a start fails with a sentence that says T3 is not running", async () => {
  const home = mkdtempSync(join(tmpdir(), "hedge-no-t3-"));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  await expect(t3Threads(models, { home }).start({ ...request, key: "k" })).rejects.toThrow(/^T3 is not running on this machine: .* Start T3 Code, then try again\.$/);
});

test("a thread without a known environment has no link", async () => {
  const stub = await t3({ environmentId: undefined });
  expect(await t3Threads(models, { home: stub.home }).start({ ...request, key: "k" })).toEqual({ id: "thread-1" });
});

test("a thread that started counts as started when revoking its T3 session fails", async () => {
  const stub = await t3();
  const runCli = t3CliRunner();
  const threads = t3Threads(models, { home: stub.home, runCli: (server, args) => (args.slice(0, 3).join(" ") === "auth session revoke" ? { status: 1, stdout: "", stderr: "revoke failed" } : runCli(server, args)) });
  expect(await threads.start({ ...request, key: "slack-message-1" })).toEqual({ id: "thread-1", url: "https://app.t3.codes/threads/env-1/thread-1" });
});

function writeReport(home: string, providers: Record<string, string>, checkedAt = new Date().toISOString()) {
  mkdirSync(join(home, ".local/state/hedge"), { recursive: true });
  writeFileSync(join(home, ".local/state/hedge/provider-availability.json"), JSON.stringify({ checkedAt, providers }));
}

test("a start whose model role maps to an exhausted provider is refused with a sentence, and the other provider still starts", async () => {
  const stub = await t3();
  writeReport(stub.home, { claude: "exhausted", codex: "available" });
  const threads = t3Threads(models, { home: stub.home });
  await expect(threads.start({ ...request, key: "k" })).rejects.toThrow(/^Hedge did not start "Slack: the build is red": claude, the provider of the implementation model claude-big, has spent its quota \(hedge providers checked .*\)\. Wait until hedge providers says claude is available, or start it on another model\.$/);
  expect(stub.threads).toEqual([]);
  expect((await threads.start({ ...request, key: "k2", modelRole: "lookup" })).id).toBe("thread-1");
});

test("a report over five minutes old, or one that says unknown, refuses nothing", async () => {
  const stub = await t3();
  writeReport(stub.home, { claude: "exhausted", codex: "exhausted" }, new Date(Date.now() - 6 * 60_000).toISOString());
  expect((await t3Threads(models, { home: stub.home }).start({ ...request, key: "k" })).id).toBe("thread-1");
  writeReport(stub.home, { claude: "unknown", codex: "unknown" });
  expect((await t3Threads(models, { home: stub.home }).start({ ...request, key: "k2" })).id).toBe("thread-2");
});

test("a send delivers the text in auto mode for an idle thread", async () => {
  const stub = await t3({
    shell: { projects: [], threads: [{ id: "thread-7", title: "Mail", projectId: "scratch-1", status: "idle" }] },
    tools: (name, args) => (name === "t3_thread_send" ? { threadId: args.threadId, messageId: "message:1", delivery: "started" } : undefined),
  });
  expect(await t3Threads(models, { home: stub.home }).send({ id: "thread-7", text: "A new reply arrived." })).toBe(true);
  expect(stub.toolCalls).toEqual([
    { name: "t3_thread_send", args: expect.objectContaining({ threadId: "thread-7", message: "A new reply arrived.", mode: "auto" }) },
  ]);
});

test("a send to a thread that T3 no longer has, or has archived, answers false and delivers nothing", async () => {
  const stub = await t3({
    archived: { projects: [], threads: [{ id: "thread-8", title: "Mail", projectId: "scratch-1", status: "idle", archivedAt: "2026-11-10T08:00:00Z" }] },
    rpc: (tag) => (tag === "orchestration.dispatchCommand" ? {} : undefined),
  });
  const threads = t3Threads(models, { home: stub.home });
  expect(await threads.send({ id: "thread-gone", text: "hello" })).toBe(false);
  expect(await threads.send({ id: "thread-8", text: "hello" })).toBe(false);
  expect(stub.rpcTags).not.toContain("orchestration.dispatchCommand");
  expect(stub.toolCalls).toEqual([]);
});

test("a start asks T3 to write the thread's title from its first message only when the caller asks, and keeps the given title until then", async () => {
  const stub = await t3();
  const threads = t3Threads(models, { home: stub.home });
  await threads.start({ ...request, key: "k1" });
  await threads.start({ ...request, key: "k2", generateTitle: true });
  expect(stub.rpcCalls.filter((call) => call.tag === "orchestration.launchThread").map((call) => (call.payload as { generateTitle: boolean }).generateTitle)).toEqual([false, true]);
});

test("a start asks T3 for the thread id the caller chose, and lets T3 choose one otherwise", async () => {
  const stub = await t3();
  const threads = t3Threads(models, { home: stub.home });
  await threads.start({ ...request, key: "k1", threadId: "slack:launch:abc" });
  await threads.start({ ...request, key: "k2" });
  expect(stub.rpcCalls.filter((call) => call.tag === "orchestration.launchThread").map((call) => (call.payload as { threadId?: string }).threadId)).toEqual(["slack:launch:abc", undefined]);
});

test("a start runs the thread in full access unless the caller names another runtime mode", async () => {
  const stub = await t3();
  const threads = t3Threads(models, { home: stub.home });
  await threads.start({ ...request, key: "k1" });
  await threads.start({ ...request, key: "k2", runtimeMode: "auto" });
  expect(stub.threads.map((thread) => thread.runtimeMode)).toEqual(["full-access", "auto"]);
});

describe("title", () => {
  const fixture = (name: string) => Bun.file(join(import.meta.dir, "fixtures", name)).json();
  const id = "thread:project:00000000-0000-4000-8000-00000000000a:00000000-0000-4000-8000-0000000000b1";

  async function titleRig(answer: (elapsed: number) => unknown) {
    let now = 1_000_000;
    const stub = await t3({ rpc: (tag, payload) => (tag === "orchestration.getThreadProjection" && (payload as { threadId: string }).threadId === id ? answer(now - 1_000_000) : undefined) });
    const clock = { now: () => now, sleep: async (ms: number) => void (now += ms) };
    const expiring = Promise.withResolvers<() => void>();
    let projections = 0;
    const threads = t3Threads(models, { home: stub.home, deadline: (what, ms, expire) => (what === "orchestration.getThreadProjection" && ++projections === 2 && expiring.resolve(() => ((now += ms), expire())), () => {}) }, clock);
    return { threads, expire: async () => (await expiring.promise)(), waited: () => now - 1_000_000 };
  }

  test("answers the title T3 wrote at the first read after it clears its marker, from T3's own answers", async () => {
    const [generating, generated] = [await fixture("title-generating.json"), await fixture("title-generated.json")];
    const { threads, waited } = await titleRig((elapsed) => (elapsed >= 3_000 ? generated : generating));
    expect(await threads.title({ id, waitMs: 60_000 })).toBe("Capital of France");
    expect(waited()).toBe(4_000);
  });

  test("when T3 stops answering, answers the title the thread had once the wait runs out", async () => {
    const generating = await fixture("title-generating.json");
    const { threads, expire, waited } = await titleRig((elapsed) => (elapsed === 0 ? generating : new Promise(() => {})));
    const title = threads.title({ id, waitMs: 60_000 });
    await expire();
    expect(await title).toBe("Slack: what is the capital of Fra");
    expect(waited()).toBe(60_000);
  });

  test("a read that fails after the first answers the title the thread had, and a first read that fails fails", async () => {
    const generating = await fixture("title-generating.json");
    const { threads } = await titleRig((elapsed) => (elapsed === 0 ? generating : undefined));
    expect(await threads.title({ id, waitMs: 60_000 })).toBe("Slack: what is the capital of Fra");
    await expect(threads.title({ id: "thread-gone", waitMs: 60_000 })).rejects.toThrow();
  });

  test("an answer without a string title counts as a failed read and never replaces the title the thread had", async () => {
    const generating = await fixture("title-generating.json");
    const later = (await titleRig((elapsed) => (elapsed === 0 ? generating : { thread: { title: 7, titleRegeneration: null } }))).threads;
    expect(await later.title({ id, waitMs: 60_000 })).toBe("Slack: what is the capital of Fra");
    const first = (await titleRig(() => ({ thread: { titleRegeneration: null } }))).threads;
    await expect(first.title({ id, waitMs: 60_000 })).rejects.toThrow(`T3 answered thread ${id} without a title`);
  });
});
