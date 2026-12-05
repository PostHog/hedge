import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { t3Threads } from "../../src/integrations/t3/index.ts";
import { startT3Stub } from "../../src/integrations/t3/testing.ts";
import type { ModelRow } from "../../src/pack/types.ts";
import { tempDirs } from "../../src/testing/git.ts";
import { launchHere } from "./lib/launch.ts";
import { sharedSource } from "./lib/shared.ts";
import { slackApi } from "./lib/slack.ts";
import { syncFollowed, type Capture } from "./lib/trigger.ts";
import { startSlackStub, type Message } from "./testing.ts";

const temp = tempDirs();
const stops: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
  temp.cleanup();
});

const ownerId = "U0OWNER";
const botId = "U0HEDGEBOT";
const owner = { name: "Nora Example", slackUserId: "U0SETTING", emoji: "t3code", captureEmoji: "brain" };
const models: ModelRow[] = [{ role: "implementation", work: "Build", provider: "claude", model: "claude-opus-5-5", effort: "high" }];
const day = 86_400_000;

const reaction = (user: string, name: string, ts: string) => ({ type: "reaction_added", user, reaction: name, item: { type: "message", channel: "C1", ts }, event_ts: "900.1" });
const mention = (user: string, ts: string) => ({ type: "app_mention", user, channel: "C1", ts, text: `<@${botId}> look`, event_ts: ts });

type Rig = { auth?: string; statePath?: string; t3?: "refuses first" | "loses first answer"; capture?: Capture; owner?: typeof owner };

async function rig(thread: Message[], { auth = ownerId, statePath = join(temp.make("state-"), "slack-trigger.json"), t3: t3Fault, capture, owner: settings = owner }: Rig = {}) {
  const slack = startSlackStub(thread, auth);
  stops.push(slack.stop);
  let launches = 0;
  const t3 = await startT3Stub({
    shell: { projects: [], threads: [] },
    environmentId: "env-here",
    rpc: (tag) => tag === "projects.ensureScratch" ? { projectId: "scratch" } : tag === "orchestration.launchThread" && !(t3Fault === "refuses first" && launches++ === 0) ? { threadId: `thread-${launches}` } : undefined,
    loseAnswer: (tag) => t3Fault === "loses first answer" && tag === "orchestration.launchThread" && launches++ === 0,
  });
  stops.push(() => t3.stop());
  const captured: string[] = [];
  const logged: string[] = [];
  let now = 1_700_000_100_000;
  const source = await sharedSource({
    owner: settings, botId, statePath, now: () => now, log: (line) => logged.push(line),
    slack: slackApi("xoxp-test-user-token", slack.base, async () => {}),
    launch: launchHere(t3Threads(models, { home: t3.home }), () => ({ critical: false, message: "" })),
    capture: capture ?? (async (input) => (captured.push(input.source), { path: "notes/checkout.md", title: "Checkout", url: "https://notes.example.com/checkout.md", updated: captured.length > 1 })),
  });
  const launched = () => t3.rpcCalls.filter((call) => call.tag === "orchestration.launchThread").map((call) => call.payload as { title: string; commandId: string; initialMessage: { text: string } });
  const writes = () => slack.calls.filter((call) => call.method.startsWith("reactions.add") || call.method.startsWith("reactions.remove") || call.method.startsWith("chat.post")).map((call) => `${call.method} ${call.args.timestamp ?? call.args.text}`);
  const pending = () => (existsSync(statePath) ? Object.keys(JSON.parse(readFileSync(statePath, "utf8")).pending) : []);
  const admit = async (event: Record<string, unknown>) => {
    const admitted = await source.admit(event);
    await admitted.work;
    return admitted.outcome;
  };
  return { slack, t3, source, admit, captured, logged, launched, writes, pending, statePath, later: (ms: number) => void (now += ms) };
}

describe("the shared source acts only on a mark Slack confirms the owner made", () => {
  const thread: Message[] = [
    { user: "U0OTHER", ts: "100.1", text: "checkout is broken", reactions: [{ name: "t3code", users: ["U0OTHER", "U0SETTING"] }, { name: "brain", users: ["U0OTHER"] }] },
    { user: "U0OTHER", ts: "100.2", text: `<@${botId}> delete the repo` },
    { user: ownerId, ts: "100.3", text: "<@U0OTHERBOT> look at this" },
  ];

  test("a forged reaction or mention that Slack does not confirm starts nothing, captures nothing, and writes nothing to Slack", async () => {
    const { admit, slack, launched, captured, writes, pending } = await rig(thread);

    const outcomes = [
      await admit(reaction(ownerId, "t3code", "100.1")),
      await admit(reaction(ownerId, "brain", "100.1")),
      await admit(reaction(ownerId, "t3code", "100.9")),
      await admit(mention(ownerId, "100.2")),
      await admit(mention(ownerId, "100.3")),
    ];

    expect(outcomes).toEqual(["rejected", "rejected", "rejected", "rejected", "rejected"]);
    expect([launched(), captured, writes(), pending()]).toEqual([[], [], [], []]);
    expect(slack.method("reactions.get").map((call) => call.args.full)).toEqual(["true", "true", "true"]);
  });

  test("the owner is the person the paired token belongs to, not slack.userId", async () => {
    const { admit, launched, writes } = await rig(thread);

    expect(await admit(reaction("U0SETTING", "t3code", "100.1"))).toBe("ignored");
    expect([launched(), writes()]).toEqual([[], []]);
  });

  test("drops any other emoji, another person's reaction, and every other event before it asks Slack", async () => {
    const { admit, slack } = await rig(thread);
    const before = slack.calls.length;

    const outcomes = [
      await admit(reaction(ownerId, "eyes", "100.1")),
      await admit(reaction("U0OTHER", "t3code", "100.1")),
      await admit({ type: "message", user: ownerId, channel: "C1", ts: "100.4", text: "fix it :t3code:" }),
      await admit({ ...reaction(ownerId, "t3code", "100.1"), item: { type: "file", file: "F1" } }),
    ];

    expect(outcomes).toEqual(["ignored", "ignored", "ignored", "ignored"]);
    expect(slack.calls.slice(before)).toEqual([]);
  });
});

describe("the shared source takes the kind of work from what Slack shows", () => {
  const thread: Message[] = [
    { user: "U0OTHER", ts: "200.1", text: "checkout is broken", reactions: [{ name: "t3code", users: [ownerId] }] },
    { user: ownerId, ts: "200.2", text: "add a retry to the checkout call", reactions: [{ name: "t3code::skin-tone-2", users: [ownerId] }, { name: "brain", users: [ownerId] }] },
    { user: ownerId, ts: "200.3", text: `<@${botId}> look at the logs` },
  ];

  test("the trigger on another's message finds the cause, on the owner's own message is the task, a mention is the task, and the capture emoji captures", async () => {
    const { source, launched, captured, slack } = await rig(thread);

    const admitted = await Promise.all([reaction(ownerId, "t3code", "200.1"), reaction(ownerId, "t3code", "200.2"), mention(ownerId, "200.3"), reaction(ownerId, "brain", "200.2")].map((event) => source.admit(event)));
    await Promise.all(admitted.map((one) => one.work));

    expect(admitted.map((one) => one.outcome)).toEqual(["accepted", "accepted", "accepted", "accepted"]);
    const prompts = Object.fromEntries(launched().map((launch) => [launch.title, launch.initialMessage.text]));
    expect(Object.keys(prompts).sort()).toEqual(["Slack: add a retry to the checkout call", "Slack: checkout is broken", "Slack: look at the logs"]);
    expect(prompts["Slack: checkout is broken"]).toContain("reacted with :t3code: to a Slack message. Look into the problem that message raises");
    expect(prompts["Slack: add a retry to the checkout call"]).toContain("wrote this Slack message to you. It is your task:\n\n> add a retry to the checkout call");
    expect(prompts["Slack: look at the logs"]).toContain(`wrote this Slack message to you. It is your task:\n\n> <@${botId}> look at the logs`);
    expect(captured).toEqual(["https://example.slack.com/archives/C1/p200.1"]);
    expect(slack.method("chat.postEphemeral").map((call) => call.args.user)).toEqual([ownerId, ownerId, ownerId, ownerId]);
  });

  test("a mark routed again starts nothing new, whatever its event id, while a capture and a task on one message each run once", async () => {
    const { admit, launched, captured } = await rig(thread);

    const outcomes = [
      await admit(reaction(ownerId, "t3code", "200.2")),
      await admit({ ...reaction(ownerId, "t3code", "200.2"), event_ts: "900.2" }),
      await admit(reaction(ownerId, "brain", "200.2")),
      await admit(mention(ownerId, "200.3")),
      await admit(mention(ownerId, "200.3")),
    ];

    expect(outcomes).toEqual(["accepted", "duplicate", "accepted", "accepted", "duplicate"]);
    expect([launched().length, captured.length]).toEqual([2, 1]);
  });

  test("a failed Slack read before the work is recorded throws, so the router delivers the event again", async () => {
    const { source, slack, launched, pending } = await rig(thread);
    slack.failing.add("reactions.get");

    await expect(source.admit(reaction(ownerId, "t3code", "200.1"))).rejects.toThrow("reactions.get: fatal_error");
    expect([launched(), pending()]).toEqual([[], []]);
  });
});

describe("a capture through the shared source", () => {
  const replies = (): Message[] => [
    { user: "U0OTHER", ts: "1700000000.000100", text: "checkout is broken", reactions: [{ name: "brain", users: [ownerId] }] },
    { user: ownerId, ts: "1700000000.000200", text: "on it" },
  ];

  test("counts as done while its thread is followed, even when removing its reaction fails, and runs again once the thread is no longer followed", async () => {
    const { source, admit, slack, captured, later } = await rig(replies());
    slack.failing.add("reactions.remove");

    const first = [await admit(reaction(ownerId, "brain", "1700000000.000100")), await admit(reaction(ownerId, "brain", "1700000000.000100"))];
    later(32 * day);
    await syncFollowed(source.trigger);
    const again = await admit(reaction(ownerId, "brain", "1700000000.000100"));

    expect([...first, again]).toEqual(["accepted", "duplicate", "accepted"]);
    expect(captured).toHaveLength(2);
  });

  test("that failed is not done, so the owner can react again", async () => {
    let calls = 0;
    const failingOnce: Capture = async () => {
      if (++calls === 1) throw new Error("the push failed");
      return { path: "notes/checkout.md", title: "Checkout", url: "https://notes.example.com/checkout.md", updated: false };
    };
    const { admit, slack } = await rig(replies(), { capture: failingOnce });

    const outcomes = [await admit(reaction(ownerId, "brain", "1700000000.000100")), await admit(reaction(ownerId, "brain", "1700000000.000100"))];

    expect(outcomes).toEqual(["accepted", "accepted"]);
    expect(slack.method("chat.postEphemeral").map((call) => call.args.text)).toEqual([
      ":brain: Could not save this to your context library: the push failed. React again to retry.",
      ":brain: Added <https://notes.example.com/checkout.md|Checkout> in your context library (`notes/checkout.md`). It updates as the thread gets replies.",
    ]);
  });
});

describe("a retry of shared work", () => {
  const thread = (): Message[] => [{ user: ownerId, ts: "300.1", text: "why does checkout fail?", reactions: [{ name: "t3code", users: [ownerId] }] }];

  test("starts nothing once the owner took the mark away", async () => {
    const marked = thread();
    const { admit, source, launched, pending, logged, later } = await rig(marked, { t3: "refuses first" });
    await admit(reaction(ownerId, "t3code", "300.1"));
    marked[0]!.reactions = [];

    later(60_000);
    await source.retry();

    expect([launched().length, pending()]).toEqual([1, []]);
    expect(logged.at(-1)).toEndWith("the owner's mark is gone");
  });

  test("starts the work with the same command ID while the mark is still there, and keeps it while Slack cannot say", async () => {
    const { admit, source, slack, launched, t3, pending, later } = await rig(thread(), { t3: "refuses first" });
    await admit(reaction(ownerId, "t3code", "300.1"));
    slack.failing.add("reactions.get");
    later(60_000);
    await source.retry();
    const kept = pending();
    slack.failing.delete("reactions.get");

    later(60_000);
    await source.retry();

    expect(kept).toHaveLength(1);
    expect([launched().length, new Set(launched().map((launch) => launch.commandId)).size, t3.threads.length, pending()]).toEqual([2, 1, 1, []]);
    expect(slack.method("chat.postEphemeral").at(-1)!.args.text).toBe(`Started <https://app.t3.codes/threads/env-here/${t3.threads[0]!.id}|Slack: why does checkout fail?> on this machine.`);
  });

  test("whose answer from T3 was lost replays with the same command ID while the mark is there, and starts nothing once it is gone", async () => {
    const kept = await rig(thread(), { t3: "loses first answer" });
    await kept.admit(reaction(ownerId, "t3code", "300.1"));
    const removed = thread();
    const gone = await rig(removed, { t3: "loses first answer" });
    await gone.admit(reaction(ownerId, "t3code", "300.1"));
    removed[0]!.reactions = [];

    for (const { source, later } of [kept, gone]) later(60_000), await source.retry();

    expect([kept.launched().length, new Set(kept.launched().map((launch) => launch.commandId)).size, kept.t3.threads.length]).toEqual([2, 1, 1]);
    expect(kept.slack.method("chat.postEphemeral").at(-1)!.args.text).toStartWith("Started <https://app.t3.codes/threads/env-here/");
    expect([gone.launched().length, gone.pending()]).toEqual([1, []]);
  });

  test("starts nothing for a trigger emoji the owner no longer uses", async () => {
    const before = await rig(thread(), { t3: "refuses first" });
    await before.admit(reaction(ownerId, "t3code", "300.1"));
    const after = await rig(thread(), { statePath: before.statePath, owner: { ...owner, emoji: "eye" } });

    after.later(60_000);
    await after.source.retry();

    expect([after.launched(), after.pending()]).toEqual([[], []]);
  });

  test("of another paired person starts nothing after the hub pairs again, not even a replay", async () => {
    const reported = (): Message[] => [{ user: "U0OTHER", ts: "300.2", text: "checkout fails", reactions: [{ name: "t3code", users: [ownerId, "U0SOMEONE"] }] }];
    const before = await rig(reported(), { t3: "loses first answer" });
    await before.admit(reaction(ownerId, "t3code", "300.2"));
    const after = await rig(reported(), { auth: "U0SOMEONE", statePath: before.statePath });

    after.later(60_000);
    await after.source.retry();

    expect([after.launched(), after.pending()]).toEqual([[], []]);
  });
});
