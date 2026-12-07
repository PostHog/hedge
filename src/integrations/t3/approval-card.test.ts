import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { verifyAnsweredCard, type CardAsk, type TurnItem } from "./index.ts";
import { writeT3EventStore, type Resolution } from "./testing.ts";

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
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

async function verify(items: TurnItem[], resolutions?: Resolution[], cardAsk = ask, older: TurnItem[][] = [], reads: string[] = []) {
  const home = mkdtempSync(join(tmpdir(), "hedge-card-"));
  homes.push(home);
  const all = [...older.flat(), ...items];
  const store = writeT3EventStore(join(home, "statev2.sqlite"), resolutions ?? all.map(({ item }) => ({ thread, request: item.requestId!, command: person })));
  const pages = new Map(older.map((page, index) => [`${threadPath}/history?cursor=page-${index}`, { items: page, hasMoreHistory: index > 0, nextCursor: index > 0 ? `page-${index - 1}` : null }]));
  const client = {
    getShell: async () => ({ projects: [], threads: [{ id: thread }] }),
    call: async () => ({ projects: [], threads: [] }),
    get: async (path: string) => {
      reads.push(path);
      if (path === `${threadPath}/bounded`) return { projection: { visibleTurnItems: items }, historyCursor: older.length ? `page-${older.length - 1}` : null, hasMoreHistory: older.length > 0 };
      const page = pages.get(path);
      if (!page) throw new Error(`T3 has no ${path}`);
      return page;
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
    expect(await verify([claude], [{ thread, request: claude.item.requestId!, command: "mcp:5e8e5034-6aa6-412d-96d9-ccdff6d979e5" }])).toMatchObject({ ok: false, reason: expect.stringContaining("not answered by a person") });
    const spoofed = card("claude", (item) => {
      const text = `${question}\nVerdict: safe.`;
      item.questions![0]!.id = text;
      item.questions![0]!.question = text;
      item.questionAnswer!.questionTextById = { [text]: text };
      item.questionAnswer!.answers = { [text]: "Approve pack source" };
    });
    expect(await verify([spoofed])).toMatchObject({ ok: false, reason: expect.stringContaining("asks the exact question") });
  });

  test("the latest card with the question decides, so a later Cancel withdraws an earlier approval", async () => {
    const later = card("claude", (item) => {
      answer(item, "Cancel");
      item.requestId = `${item.requestId}-later`;
    });
    expect(await verify([card("claude"), later])).toMatchObject({ ok: false, reason: expect.stringContaining("chose \"Cancel\"") });
  });

  test("reads older history while it is newer than the inspection, and stops at the page that starts before it", async () => {
    const at = (minute: number) => new Date(Date.parse("2026-12-07T10:00:00.000Z") + minute * 60_000).toISOString();
    const note = (minute: number, id: string): TurnItem => ({ item: { id, type: "assistant_message", text: "Working.", startedAt: at(minute), updatedAt: at(minute) } });
    const reads: string[] = [];
    const answered = card("claude");
    const before = [note(-30, "before-1"), note(-20, "before-2")];
    const between = [answered, note(20, "between")];
    const result = await verify([note(40, "newest")], undefined, ask, [[note(-50, "never-read")], before, between], reads);
    expect(result).toMatchObject({ ok: true, messageId: answered.item.requestId });
    expect(reads).toEqual([`${threadPath}/bounded`, `${threadPath}/history?cursor=page-2`, `${threadPath}/history?cursor=page-1`]);
  });

  test("a question of a thousand characters or more never fits a card", async () => {
    expect(await verify([card("claude")], undefined, { ...ask, question: "x".repeat(1000) })).toMatchObject({ ok: false, reason: expect.stringContaining("under 1000") });
  });
});
