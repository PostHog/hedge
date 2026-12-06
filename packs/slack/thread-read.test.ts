import { expect, test } from "bun:test";
import { mcpThreads, threadRead, ThreadTooLong } from "./lib/thread-read.ts";
import { profileAnswer, recordedThread } from "./testing.ts";

const recorded = () => JSON.parse(recordedThread()) as { messages: string; pagination_info: string };
const answer = (messages: string) => JSON.stringify({ ...recorded(), messages });

test("reads Slack's recorded thread answer whole as the capture's material, and finds its newest message", () => {
  const read = threadRead(recordedThread());

  expect(read.material).toBe(recorded().messages);
  expect(read.latestTs).toBe("1795513900.000500");
});

test("keeps the hash when only names, emails or times change, as when someone renames themselves", () => {
  const renamed = recorded().messages.replaceAll("Person Two <person2@example>", "Sam Renamed <sam@example>").replace(/Time: .*/g, "Time: 2026-12-01 08:00:00 UTC");

  expect(threadRead(answer(renamed)).hash).toBe(threadRead(recordedThread()).hash);
});

test("refuses a thread that has more messages than one read returns, instead of saving part of it", () => {
  const paged = JSON.stringify({ ...recorded(), pagination_info: "There are more messages in this thread. To view the next page, use cursor: `cursor-1`\n" });
  const flagged = JSON.stringify({ ...recorded(), has_more: true });
  const cursored = JSON.stringify({ ...recorded(), response_metadata: { next_cursor: "cursor-1" } });

  for (const text of [paged, flagged, cursored]) expect(() => threadRead(text)).toThrow(ThreadTooLong);
});

test("refuses an answer that does not say the thread ends there, such as one without a paging note or with another one", () => {
  const { pagination_info: _, ...unpaged } = recorded();
  for (const text of [JSON.stringify(unpaged), JSON.stringify({ ...recorded(), pagination_info: "next_cursor: cursor-1" }), JSON.stringify({ ...recorded(), pagination_info: "There are no more messages in this thread, except the next page." })]) {
    expect(() => threadRead(text)).toThrow("Slack answered the thread read in a form Hedge cannot read");
  }
});

test("keeps the hash when Slack adds a line it does not quote as message text, such as a reaction summary", () => {
  const summarized = recorded().messages.replace("> Message 2 line 1 about the launch plan", "> Message 2 line 1 about the launch plan\nReactions: :+1: (3)\nEdited: yes");

  expect(threadRead(answer(summarized)).hash).toBe(threadRead(recordedThread()).hash);
});

test("changes the hash when a message's text, author or time stamp changes, or a reply arrives", () => {
  const base = recorded().messages;
  const changed = [
    base.replace("> Message 2 line 1 about the launch plan", "> Message 2 line 1 about the launch plan, moved to Friday"),
    base.replace("(U0PERSON2)", "(U0PERSON9)"),
    base.replace("Message TS: 1795513720.000200", "Message TS: 1795513720.000201"),
    `${base.replace("(4 total)", "(5 total)").replace(/ of 4 ---/g, " of 5 ---")}\n\n--- Reply 5 of 5 ---\nFrom: Person One <person1@example> (U0PERSON1)\nTime: 2026-11-24 10:16:00 CET\nMessage TS: 1795513960.000600\n> one more thing`,
  ];

  for (const messages of changed) expect(threadRead(answer(messages)).hash).not.toBe(threadRead(recordedThread()).hash);
});

test("refuses an answer whose replies fall short of the total it declares or repeat a message, instead of saving part of the thread", () => {
  const base = recorded().messages;
  const lastReply = base.lastIndexOf("--- Reply 4 of 4 ---");

  expect(() => threadRead(answer(base.slice(0, lastReply)))).toThrow("Slack answered the thread read in a form Hedge cannot read");
  expect(() => threadRead(answer(base.replace("--- Reply 2 of 4 ---", "--- Reply 3 of 4 ---")))).toThrow("Slack answered the thread read in a form Hedge cannot read");
  const third = base.slice(base.indexOf("--- Reply 3 of 4 ---"), lastReply).replace("--- Reply 3 of 4 ---", "--- Reply 4 of 4 ---");
  expect(() => threadRead(answer(`${base.slice(0, lastReply)}${third}`))).toThrow("Slack answered the thread read in a form Hedge cannot read");
});

test("refuses an answer it cannot read instead of hashing it", () => {
  for (const text of ["not json", JSON.stringify({ messages: 3 }), answer("=== THREAD PARENT MESSAGE ===\n> no author or time stamp"), answer("")]) {
    expect(() => threadRead(text)).toThrow("Slack answered the thread read in a form Hedge cannot read");
  }
});

test("reads no thread when Slack's answer to the gateway's own profile read names nobody it can read", async () => {
  const reads: string[] = [];
  const gatewayAnswering = (profile: string) => async () => ({ close: async () => {}, call: async (tool: string) => (reads.push(tool), { text: tool === "slack_read_user_profile" ? profile : recordedThread() }) });
  const unreadable = ["not json", JSON.stringify({ result: 3 }), JSON.stringify({ result: "Username: nora" }), profileAnswer("U0OWNER").replace("User ID: U0OWNER", "Username: nora\\nUser ID: U0OWNER")];

  for (const profile of unreadable) await expect(mcpThreads(gatewayAnswering(profile), "U0OWNER")("C0LAUNCHPLAN", "1795513660.000100")).rejects.toThrow("Slack answered the gateway's profile read in a form Hedge cannot read");
  const read = await mcpThreads(gatewayAnswering(profileAnswer("U0OWNER")), "U0OWNER")("C0LAUNCHPLAN", "1795513660.000100");

  expect(reads.filter((tool) => tool === "slack_read_thread")).toHaveLength(1);
  expect(read.latestTs).toBe("1795513900.000500");
});
