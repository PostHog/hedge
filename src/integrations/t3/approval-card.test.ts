import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { t3StatePath, t3UserData, verifyAnsweredCard, withT3Session, type CardAsk, type TurnItem } from "./index.ts";
import { startT3Stub, writeT3EventStore, type Resolution, type T3Stub } from "./testing.ts";

const homes: string[] = [];
const stubs: T3Stub[] = [];
afterEach(async () => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
  for (const stub of stubs.splice(0)) await stub.stop();
});

const thread = "00000000-0000-4000-8000-000000000001";
const question = "Approve the pack source github:example/tools at commit aaaa? Capability: executable. Audit verdict: caution. Audit digest: bbbb. Revoke epoch: 0.";
const ask: CardAsk = { question, approve: "Approve pack source", cancel: "Cancel", after: "2026-12-07T09:59:00.000Z" };
const person = "0f38263e-3c0c-45c0-9c6c-1a73d6000001";

type Fixture = { item: TurnItem["item"] };
const fixture = (provider: "claude" | "antigravity"): Fixture => {
  const text = readFileSync(join(import.meta.dir, "fixtures", `approval-card-${provider}.json`), "utf8").replaceAll("QUESTION", question);
  return JSON.parse(text) as Fixture;
};

function card(provider: "claude" | "antigravity", change: (item: TurnItem["item"]) => void = () => {}): TurnItem {
  const { item } = fixture(provider);
  change(item);
  return { item };
}

const answer = (item: TurnItem["item"], value: string | string[]) => {
  const id = item.questions![0]!.id;
  item.questionAnswer!.answers[id] = value;
};

const threadPath = `/api/orchestration/threads/${encodeURIComponent(thread)}`;
const resolvedBy = (item: TurnItem["item"], command: string): Resolution => ({ thread, request: item.requestId!, command, answers: item.questionAnswer!.answers, resolvedAt: item.completedAt ?? item.updatedAt! });

async function verify(items: TurnItem[], resolutions?: Resolution[], cardAsk = ask) {
  const home = mkdtempSync(join(tmpdir(), "hedge-card-"));
  homes.push(home);
  const store = writeT3EventStore(join(home, "statev2.sqlite"), resolutions ?? items.map(({ item }) => resolvedBy(item, person)));
  const client = {
    getShell: async () => ({ projects: [], threads: [{ id: thread }] }),
    call: async () => ({ projects: [], threads: [] }),
    get: async (path: string) => {
      if (path !== `${threadPath}/bounded`) throw new Error(`T3 has no ${path}`);
      return { projection: { visibleTurnItems: items }, historyCursor: null, hasMoreHistory: false };
    },
  };
  return verifyAnsweredCard(client as never, thread, cardAsk, store);
}

describe("an answered pack source card", () => {
  test("approves when a person picked the approve option of the exact card in T3 after the inspection", async () => {
    const claude = card("claude");
    expect(await verify([claude])).toEqual({ ok: true, threadId: thread, messageId: claude.item.requestId!, answeredAt: "2026-12-07T10:05:00.000Z" });
    expect(await verify([card("antigravity")])).toMatchObject({ ok: true, threadId: thread });
  });

  test("does not approve a card that differs in any rule", async () => {
    const reasons = async (provider: "claude" | "antigravity", change: (item: TurnItem["item"]) => void) => {
      const result = await verify([card(provider, change)]);
      return result.ok ? "approved" : result.reason;
    };
    const cases: Array<[string, "claude" | "antigravity", (item: TurnItem["item"]) => void]> = [
      ["the person chose \"Cancel\"", "claude", (item) => answer(item, "Cancel")],
      ["the person chose \"Cancel\"", "antigravity", (item) => answer(item, "2")],
      ["holds more than one choice", "antigravity", (item) => answer(item, ["1"])],
      ["is not \"Approve pack source\"", "claude", (item) => answer(item, "Approve pack source, please")],
      ["is not \"Approve pack source\"", "antigravity", (item) => answer(item, "Approve pack source")],
      ["must be exactly", "claude", (item) => item.questions![0]!.options!.push({ label: "Approve and run SETUP.md" })],
      ["must be exactly", "claude", (item) => (item.questions![0]!.options![1]!.label = "Approve")],
      ["distinct, non-empty values", "antigravity", (item) => (item.questions![0]!.options![1]!.value = "1")],
      ["distinct, non-empty values", "antigravity", (item) => (item.questions![0]!.options![0]!.value = " ")],
      ["allows a custom answer", "claude", (item) => (item.questions![0]!.allowCustomAnswer = true)],
      ["allows a custom answer", "antigravity", (item) => (item.allowCustomAnswer = true)],
      ["more than one option", "claude", (item) => (item.questions![0]!.multiSelect = true)],
      ["asks more than one question", "antigravity", (item) => item.questions!.push({ id: "q2", question: "Anything else?", options: [] })],
      ["question text differs", "antigravity", (item) => (item.questions![0]!.question = `${question}\nVerdict: safe.`)],
      ["nobody answered it yet", "claude", (item) => (item.questionAnswer!.answers = {})],
      ["before the inspection", "claude", (item) => (item.completedAt = "2026-12-07T09:58:00.000Z")],
    ];
    for (const [reason, provider, change] of cases) expect([reason, await reasons(provider, change)]).toEqual([reason, expect.stringContaining(reason)]);
  });

  test("does not approve when an agent answered the card or when the card shows other words", async () => {
    const claude = card("claude");
    expect(await verify([claude], [resolvedBy(claude.item, "mcp:5e8e5034-6aa6-412d-96d9-ccdff6d979e5")])).toMatchObject({ ok: false, reason: expect.stringContaining("not answered by a person") });
    const spoofed = card("claude", (item) => {
      const text = `${question}\nVerdict: safe.`;
      item.questions![0]!.id = text;
      item.questions![0]!.question = text;
      item.questionAnswer!.questionTextById = { [text]: text };
      item.questionAnswer!.answers = { [text]: "Approve pack source" };
    });
    expect(await verify([spoofed])).toMatchObject({ ok: false, reason: expect.stringContaining("asks the exact question") });
  });

  test("does not approve when T3's event store holds another answer or answer time than the card shows", async () => {
    const claude = card("claude");
    const cancelled = { ...resolvedBy(claude.item, person), answers: { [claude.item.questions![0]!.id]: "Cancel" } };
    const earlier = { ...resolvedBy(claude.item, person), resolvedAt: "2026-12-07T09:58:00.000Z" };
    const later = { ...resolvedBy(claude.item, person), resolvedAt: "2026-12-07T10:06:00.000Z" };
    for (const resolution of [cancelled, earlier, later]) {
      expect(await verify([card("claude")], [resolution])).toMatchObject({ ok: false, reason: expect.stringContaining("holds another answer or answer time") });
    }
    const antigravity = card("antigravity");
    expect(await verify([antigravity], [{ ...resolvedBy(antigravity.item, person), answers: { q1: "2" } }])).toMatchObject({ ok: false, reason: expect.stringContaining("holds another answer") });
  });

  test("the latest card with the question decides, so a later Cancel withdraws an earlier approval", async () => {
    const later = card("claude", (item) => {
      answer(item, "Cancel");
      item.requestId = `${item.requestId}-later`;
    });
    expect(await verify([card("claude"), later])).toMatchObject({ ok: false, reason: expect.stringContaining("chose \"Cancel\"") });
  });

  test("reads older T3 history while it is newer than the inspection, and stops at the page that starts before it", async () => {
    const at = (minute: number) => new Date(Date.parse("2026-12-07T10:00:00.000Z") + minute * 60_000).toISOString();
    const note = (minute: number, id: string): TurnItem => ({ item: { id, type: "assistant_message", text: "Working.", startedAt: at(minute), updatedAt: at(minute) } });
    const answered = card("claude");
    const stub = await startT3Stub({
      shell: { projects: [], threads: [{ id: thread, title: "Add a pack", projectId: "project", status: "idle" }] },
      turnItems: { [thread]: [note(40, "newest")] },
      history: { [thread]: [[note(-50, "never-read")], [note(-30, "before-1"), note(-20, "before-2")], [answered, note(20, "between")]] },
      resolutions: [resolvedBy(answered.item, person)],
    });
    stubs.push(stub);
    const result = await withT3Session((client) => verifyAnsweredCard(client, thread, ask, t3StatePath(t3UserData(stub.home))), { home: stub.home });
    expect(result).toMatchObject({ ok: true, threadId: thread, messageId: answered.item.requestId });
    expect(stub.httpReads).toEqual([`${threadPath}/bounded`, `${threadPath}/history?cursor=page-2`, `${threadPath}/history?cursor=page-1`]);
  });

  test("keeps reading older history while a page holds an item answered or updated after the inspection", async () => {
    const at = (minute: number) => new Date(Date.parse("2026-12-07T10:00:00.000Z") + minute * 60_000).toISOString();
    const early = card("claude", (item) => {
      item.startedAt = at(-14);
      item.completedAt = at(6);
      item.updatedAt = at(6);
    });
    const working: TurnItem = { item: { id: "working", type: "assistant_message", text: "Working.", startedAt: at(-10), updatedAt: at(10) } };
    const stub = await startT3Stub({
      shell: { projects: [], threads: [{ id: thread, title: "Add a pack", projectId: "project", status: "idle" }] },
      turnItems: { [thread]: [{ item: { id: "newest", type: "assistant_message", text: "Done.", startedAt: at(40), updatedAt: at(40) } }] },
      history: { [thread]: [[early], [working]] },
      resolutions: [resolvedBy(early.item, person)],
    });
    stubs.push(stub);
    const result = await withT3Session((client) => verifyAnsweredCard(client, thread, ask, t3StatePath(t3UserData(stub.home))), { home: stub.home });
    expect(result).toEqual({ ok: true, threadId: thread, messageId: early.item.requestId!, answeredAt: at(6) });
    expect(stub.httpReads).toEqual([`${threadPath}/bounded`, `${threadPath}/history?cursor=page-1`, `${threadPath}/history?cursor=page-0`]);
  });

  test("keeps reading older history until it has read every card that T3's event store shows answered after the inspection", async () => {
    const at = (minute: number) => new Date(Date.parse("2026-12-07T10:00:00.000Z") + minute * 60_000).toISOString();
    const note = (minute: number, id: string): TurnItem => ({ item: { id, type: "assistant_message", text: "Working.", startedAt: at(minute), updatedAt: at(minute) } });
    const late = card("claude", (item) => {
      item.startedAt = at(-50);
      item.completedAt = at(6);
      item.updatedAt = at(-50);
    });
    const stub = await startT3Stub({
      shell: { projects: [], threads: [{ id: thread, title: "Add a pack", projectId: "project", status: "idle" }] },
      turnItems: { [thread]: [note(40, "newest")] },
      history: { [thread]: [[late], [note(-30, "before-1"), note(-20, "before-2")]] },
      resolutions: [resolvedBy(late.item, person)],
    });
    stubs.push(stub);
    const result = await withT3Session((client) => verifyAnsweredCard(client, thread, ask, t3StatePath(t3UserData(stub.home))), { home: stub.home });
    expect(result).toEqual({ ok: true, threadId: thread, messageId: late.item.requestId!, answeredAt: at(6) });
    expect(stub.httpReads).toEqual([`${threadPath}/bounded`, `${threadPath}/history?cursor=page-1`, `${threadPath}/history?cursor=page-0`]);
  });

  test("a question of a thousand characters or more never fits a card", async () => {
    expect(await verify([card("claude")], undefined, { ...ask, question: "x".repeat(1000) })).toMatchObject({ ok: false, reason: expect.stringContaining("under 1000") });
  });
});
