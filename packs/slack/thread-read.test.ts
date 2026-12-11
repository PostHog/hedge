import { afterEach, describe, expect, test } from "bun:test";
import { mcpThreads, threadRead, ThreadTooLong } from "./lib/thread-read.ts";
import { profileAnswer, recordedText, recordedThread, startThreadGateway, type Message } from "./testing.ts";

const recorded = () => JSON.parse(recordedThread()) as { messages: string; pagination_info: string };
const answer = (messages: string) => JSON.stringify({ ...recorded(), messages });

test("reads Slack's recorded thread answer whole as the capture's material, and finds its newest message", () => {
  const read = threadRead(recordedThread());

  expect(read.material).toBe(recorded().messages);
  expect(read.latestTs).toBe("1795513900.000500");
});

test("reads the thread answer Slack gives today, which names the channel and counts replies as shown of all", () => {
  const read = threadRead(recordedText("thread-of-replies").content[0]!.text);

  expect([read.latestTs, read.material.includes("--- Reply 3 of 3 ---")]).toEqual(["1795600300.000300", true]);
  expect(threadRead(recordedText("thread-of-none").content[0]!.text).latestTs).toBe("1795600600.000600");
  expect(() => threadRead(recordedText("thread-of-page-1").content[0]!.text)).toThrow(ThreadTooLong);
});

test("keeps the hash when Slack's quoted summary of replies and reactions under a message changes, but not when the words above it do", () => {
  const today = JSON.parse(recordedText("thread-of-replies").content[0]!.text) as { messages: string };
  const read = (messages: string) => threadRead(JSON.stringify({ ...today, messages })).hash;
  const reacted = today.messages.replace("> Reactions: on-it (2)", "> Reactions: on-it (3), eyes (1)").replace("> I will start on this now", "> I will start on this now\n> Reactions: eyes (1)");
  const unsummarized = today.messages.replace("> Thread: 3 replies (latest: 2026-11-24 10:05:00 CET)\n> Reactions: on-it (2)\n", "");

  expect([read(reacted), read(unsummarized)]).toEqual([read(today.messages), read(today.messages)]);
  expect(read(today.messages.replace("> 2. the notice sent", "> 2. the notice drafted"))).not.toBe(read(today.messages));
  expect(read(today.messages.replace("> Reactions: on-it (2)", "> Reactions: on-it (2)\n> one more line"))).not.toBe(read(today.messages));
  const written = (line: string) => read(today.messages.replace("> I will start on this now", `> I will start on this now\n> ${line}`));
  expect(written("Reactions: hold deployment")).not.toBe(written("Reactions: approve deployment"));
});

test("refuses a thread answer whose replies do not match the count it shows", () => {
  const today = JSON.parse(recordedText("thread-of-replies").content[0]!.text) as { messages: string };
  const counted = (messages: string) => JSON.stringify({ ...today, messages });

  for (const messages of [today.messages.replace("(3 of 3 replies)", "(2 of 3 replies)"), today.messages.replace("(3 of 3 replies)", "(4 of 4 replies)")]) {
    expect(() => threadRead(counted(messages))).toThrow("Slack answered the thread read in a form Hedge cannot read");
  }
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

describe("the gateway's own profile read before a thread read", () => {
  const thread: Message[] = [{ user: "U0OTHER", ts: "1700000000.000100", text: "checkout is broken" }, { user: "U0OWNER", ts: "1700000000.000200", text: "looking" }];
  const stops: Array<() => void> = [];
  const gateway = () => {
    const started = startThreadGateway({ "C1:1700000000.000100": thread });
    stops.push(started.stop);
    return started;
  };
  afterEach(() => stops.splice(0).forEach((stop) => stop()));

  test.each(["not json", JSON.stringify({ result: 3 }), JSON.stringify({ result: "Username: nora" }), profileAnswer("U0OWNER").replace("User ID: U0OWNER", "Username: nora\\nUser ID: U0OWNER")])("reads no thread when Slack's answer names nobody Hedge can read: %s", async (profile) => {
    const slack = gateway();
    slack.person.answer = profile;

    await expect(mcpThreads(slack.open, "U0OWNER")("C1", "1700000000.000100")).rejects.toThrow("Slack answered the gateway's profile read in a form Hedge cannot read");
    expect(slack.reads).toEqual([]);
  });

  test("reads no thread when the gateway opens no session that ties the read to the checked person", async () => {
    const slack = gateway();
    slack.person.session = false;

    await expect(mcpThreads(slack.open, "U0OWNER")("C1", "1700000000.000100")).rejects.toThrow("the MCP gateway opened no session, so Hedge cannot tie the thread read to the Slack person it checks, and reads nothing with it");
    expect(slack.tools).toEqual([]);
  });

  test("reads the thread once Slack names the paired person, in the same session", async () => {
    const slack = gateway();

    const read = await mcpThreads(slack.open, "U0OWNER")("C1", "1700000000.000100");

    expect([read.latestTs, slack.reads.length, slack.tools.map(([tool]) => tool), new Set(slack.tools.map(([, session]) => session)).size]).toEqual(["1700000000.000200", 1, ["slack-slack_read_user_profile", "slack-slack_read_thread", "slack-slack_read_user_profile"], 1]);
  });

  test("keeps nothing of a thread read when the gateway reads Slack as another person after it", async () => {
    const slack = gateway();
    slack.person.afterRead = "U0SOMEONE";

    await expect(mcpThreads(slack.open, "U0OWNER")("C1", "1700000000.000100")).rejects.toThrow("the MCP gateway reads Slack as another person than the one this hub is paired as, so Hedge reads nothing with it");
    expect(slack.reads).toHaveLength(1);
  });
});
