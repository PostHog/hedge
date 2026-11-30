import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDirs } from "../../src/testing/git.ts";
import { secretStore } from "../../src/runner/context.ts";
import type { Context } from "../../src/sdk/index.ts";
import { page } from "../incident-io/lib/page.ts";
import { mentionPager, type PagerSettings } from "./lib/pager.ts";
import type { SlackApi } from "./lib/slack.ts";

const temp = tempDirs();
const stops: Array<() => void> = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  temp.cleanup();
});

const minute = 60_000;
const ownerId = "U0OWNER";
const sam = "U0SAM";
const bot = "U0NOISYBOT";
const dash = "U0DASH";
const tuesday = Date.UTC(2026, 10, 24, 10, 0);
const saturday = Date.UTC(2026, 10, 28, 10, 0);
const settings: PagerSettings = { timeZone: "Europe/Berlin", from: 5, until: 21, ignoredUsers: [bot], ignoredChannels: ["github", "CX"] };

type Posted = { channel: string; user: string; ts: string; text: string; thread_ts?: string; subtype?: string; bot_id?: string };

function fakeSlack(clock: { now: number }, channels: Record<string, string>) {
  const messages: Posted[] = [];
  const people: Record<string, string> = { [ownerId]: "Nora Example", [sam]: "Sam Example", [bot]: "Noisy Bot", [dash]: "-dash Example" };
  const unreachable = new Set<string>();
  let tick = 0;
  const inRange = (args: Record<string, string | undefined>) => (message: Posted) =>
    (args.oldest === undefined || (args.inclusive ? Number(message.ts) >= Number(args.oldest) : Number(message.ts) > Number(args.oldest)))
    && (args.latest === undefined || (args.inclusive ? Number(message.ts) <= Number(args.latest) : Number(message.ts) < Number(args.latest)));
  const byTs = (a: Posted, b: Posted) => Number(a.ts) - Number(b.ts);
  const topLevel = (message: Posted) => !message.thread_ts || message.thread_ts === message.ts || message.subtype === "thread_broadcast";
  const latestReply = (message: Posted) => messages.filter((reply) => reply.thread_ts === message.ts && reply.ts !== message.ts).map((reply) => reply.ts).sort().at(-1);
  const hooks: Array<(method: string, args: Record<string, unknown>) => Promise<void> | void> = [];
  const api: SlackApi = async (method, args) => {
    for (const hook of hooks) await hook(method, args);
    const channel = String(args.channel);
    const here = messages.filter((message) => message.channel === channel);
    if (method === "conversations.info") {
      if (unreachable.delete(channel)) throw new Error("conversations.info: ratelimited");
      if (!channels[channel]) throw new Error("conversations.info: channel_not_found");
      return { ok: true, channel: { id: channel, name: channels[channel] } };
    }
    if (method === "conversations.replies") {
      const parent = here.find((message) => message.ts === args.ts);
      if (!parent) throw new Error("conversations.replies: thread_not_found");
      const replies = here.filter((message) => message.thread_ts === args.ts && message.ts !== args.ts).filter(inRange(args)).sort(byTs);
      const start = Number(args.cursor ?? 0);
      const end = start + Number(args.limit ?? 1000);
      const thread = [parent, ...replies];
      return { ok: true, messages: thread.slice(start, end), ...(end < thread.length ? { has_more: true, response_metadata: { next_cursor: String(end) } } : {}) };
    }
    if (method === "conversations.history") {
      const found = here.filter(topLevel).filter(inRange(args)).sort(byTs).reverse().slice(0, Number(args.limit ?? 100));
      return { ok: true, messages: found.map((message) => ({ ...message, ...(latestReply(message) ? { latest_reply: latestReply(message) } : {}) })) };
    }
    if (method === "chat.getPermalink") return { ok: true, permalink: `https://example.slack.com/archives/${channel}/p${String(args.message_ts).replace(".", "")}` };
    if (method === "users.info") return { ok: true, user: { real_name: people[String(args.user)] ?? "", profile: { title: "" } } };
    throw new Error(`${method}: unknown_method`);
  };
  return {
    api,
    during: (hook: (typeof hooks)[number]) => void hooks.push(hook),
    infoFailsOnce: (channel: string) => void unreachable.add(channel),
    post(channel: string, user: string, text: string, fields: Partial<Posted> = {}): Posted {
      const message = { channel, user, text, ts: `${Math.floor(clock.now / 1000)}.${String(++tick).padStart(6, "0")}`, ...fields };
      messages.push(message);
      return message;
    },
    event: (message: Posted) => ({ type: "message", channel_type: "channel", ...message }),
  };
}

function fakeHaiku() {
  const dir = temp.make("haiku-");
  const bin = join(dir, "claude");
  writeFileSync(bin, `#!/bin/sh
dir='${dir}'
case " $* " in *" --model claude-haiku-5-5 --effort high "*"--output-format json --json-schema "*) ;; *) echo "unexpected argv" >&2; exit 2;; esac
i=1
while ! mkdir "$dir/claim.$i" 2>/dev/null; do i=$((i+1)); done
cat > "$dir/prompt.$i"
if [ -f "$dir/fail.$i" ]; then cat "$dir/fail.$i" >&2; exit 1; fi
if [ -f "$dir/answer.$i" ]; then cat "$dir/answer.$i"; exit 0; fi
echo "no answer for call $i" >&2
exit 1
`);
  chmodSync(bin, 0o755);
  let next = 0;
  const verdict = (page: boolean) => ({ type: "result", is_error: false, result: "", structured_output: { critical: page ? 8 : 2, time_sensitive: page ? 8 : 1, needs_recipient: page ? 9 : 2, page, reason: page ? "Checkout is down and only Nora can roll it back." : "An FYI that can wait." } });
  return {
    bin,
    answers(...calls: Array<"page" | "wait" | "fail">) {
      for (const call of calls) {
        next++;
        if (call === "fail") writeFileSync(join(dir, `fail.${next}`), "API Error: 529 overloaded\n");
        else writeFileSync(join(dir, `answer.${next}`), JSON.stringify(verdict(call === "page")));
      }
    },
    failsWith(stderr: string) {
      writeFileSync(join(dir, `fail.${++next}`), stderr);
    },
    calls: () => readdirSync(dir).filter((name) => name.startsWith("prompt.")).length,
    prompt: (call: number) => readFileSync(join(dir, `prompt.${call}`), "utf8"),
  };
}

function fakeIncidentIo() {
  const received: Array<Record<string, unknown>> = [];
  const failing = { next: 0, message: "" };
  const hooks: { firing?: () => Promise<void> } = {};
  const path = `/v2/alert_events/http/${crypto.randomUUID().replaceAll("-", "")}`;
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch: async (request) => {
      if (new URL(request.url).pathname !== path) return new Response("not this test's source", { status: 404 });
      const event = await request.json();
      if (event.status === "firing" && hooks.firing) await hooks.firing();
      if (failing.next > 0) return failing.next--, Response.json({ status: "error", ...(failing.message ? { message: failing.message } : {}) }, { status: 500 });
      received.push(event);
      return Response.json({ status: "accepted" }, { status: 202 });
    },
  });
  stops.push(() => server.stop(true));
  return { url: `http://127.0.0.1:${server.port}${path}`, received, failing, hooks };
}

async function pagerAt(start: number, channels: Record<string, string> = { C1: "team-checkout", C2: "team-billing", C9: "github", CW: "wiz-alerts", CX: "team-quiet" }) {
  const home = temp.make("home-");
  const clock = { now: start };
  const slack = fakeSlack(clock, channels);
  const haiku = fakeHaiku();
  const incident = fakeIncidentIo();
  const pageSecrets = secretStore(home, "incident-io");
  await pageSecrets.write("source", JSON.stringify({ url: incident.url, token: "page-token" }));
  const stateDir = join(home, ".local/state/hedge/slack");
  const logs: string[] = [];
  const launch = () => mentionPager({
    ownerId, settings, stateDir, home, slack: slack.api, now: () => clock.now, log: (line) => void logs.push(line), claude: haiku.bin,
    page: async (args) => {
      const output: string[] = [];
      const code = await page(args, { print: (line: string) => output.push(line), secrets: pageSecrets } as unknown as Context);
      return { code, output: output.join(" ") };
    },
  });
  let pager = launch();
  const logPath = join(stateDir, "mention-pager.jsonl");
  return {
    get pager() { return pager; },
    restart: () => void (pager = launch()),
    slack, haiku, clock, logs,
    failPages: (count: number, message = "") => void Object.assign(incident.failing, { next: count, message }),
    whileFiring: (hook: () => Promise<void>) => void (incident.hooks.firing = hook),
    pages: () => incident.received,
    log: () => (existsSync(logPath) ? readFileSync(logPath, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, any>) : []),
    kinds() { return this.log().map((entry) => entry.kind); },
    async mention(channel: string, text = `<@${ownerId}> checkout is down for everyone, can you look?`, fields: Partial<Posted> = {}) {
      const message = slack.post(channel, sam, text, fields);
      await pager.onEvent(slack.event(message));
      return message;
    },
    async ownerPosts(channel: string, fields: Partial<Posted> = {}) {
      await pager.onEvent(slack.event(slack.post(channel, ownerId, "on it", fields)));
    },
    async checkAt(message: Posted, minutes: number) {
      clock.now = Math.ceil(Number(message.ts) * 1000) + minutes * minute;
      await pager.check();
    },
  };
}

const permalinkOf = (message: Posted) => `https://example.slack.com/archives/${message.channel}/p${message.ts.replace(".", "")}`;

test("pages when 2 of 3 checks say page, with who needs you, where, the message, and its link", async () => {
  const run = await pagerAt(tuesday);
  const message = await run.mention("C1");
  run.slack.post("C1", sam, "anyone? orders are failing", { thread_ts: message.ts });
  run.haiku.answers("page", "page", "wait");
  await run.checkAt(message, 5);
  expect(run.pages()).toEqual([{
    title: "Sam Example needs you in #team-checkout",
    status: "firing",
    deduplication_key: `mention:C1:${message.ts}`,
    description: `"@Nora Example checkout is down for everyone, can you look?"\n\nWhy: Checkout is down and only Nora can roll it back.\nNo reply from you for 5 min.\nOpen in Slack: ${permalinkOf(message)}`,
    source_url: permalinkOf(message),
    metadata: { sent_by: "hedge page" },
  }]);
  expect(run.haiku.prompt(1)).toContain(`>>> [2026-11-24 10:00 UTC] Sam Example: @Nora Example checkout is down for everyone, can you look?`);
  expect(run.haiku.prompt(1)).toContain("--- Messages in the 5 minutes after the mention (the recipient has not replied yet) ---\n[2026-11-24 10:00 UTC] Sam Example: anyone? orders are failing");
});

test("1 of 3 does not page, and the next checkpoint judges again", async () => {
  const run = await pagerAt(tuesday);
  const message = await run.mention("C1");
  run.haiku.answers("page", "wait", "wait");
  await run.checkAt(message, 5);
  expect(run.pages()).toEqual([]);
  run.haiku.answers("page", "page", "page");
  await run.checkAt(message, 15);
  expect(run.pages()).toMatchObject([{ status: "firing", description: expect.stringContaining("No reply from you for 15 min.") }]);
});

test("stops checking once the owner answers, and asks Haiku nothing more", async () => {
  const run = await pagerAt(tuesday);
  const message = await run.mention("C1");
  run.clock.now += 3 * minute;
  run.slack.post("C1", ownerId, "on it", { thread_ts: message.ts });
  await run.checkAt(message, 5);
  await run.checkAt(message, 15);
  await run.checkAt(message, 30);
  expect([run.haiku.calls(), run.pages()]).toEqual([0, []]);
  expect(run.log().filter((entry) => entry.kind === "answered")).toMatchObject([{ minutes: 3 }]);
});

test("withdraws the page once the owner answers in Slack", async () => {
  const run = await pagerAt(tuesday);
  const message = await run.mention("C1");
  run.haiku.answers("page", "page", "page");
  await run.checkAt(message, 5);
  run.clock.now += 5 * minute;
  run.slack.post("C1", ownerId, "rolling back now");
  await run.checkAt(message, 15);
  expect(run.pages().map((event) => [event.status, event.deduplication_key])).toEqual([["firing", `mention:C1:${message.ts}`], ["resolved", `mention:C1:${message.ts}`]]);
  expect(run.haiku.calls()).toBe(3);
});

test("pages a channel at most once in 3 hours", async () => {
  const run = await pagerAt(tuesday);
  const first = await run.mention("C1");
  run.haiku.answers("page", "page", "page");
  await run.checkAt(first, 5);
  run.clock.now = tuesday + 60 * minute;
  const second = await run.mention("C1", `<@${ownerId}> still broken`);
  const elsewhere = await run.mention("C2", `<@${ownerId}> invoices are failing`);
  run.haiku.answers("page", "page", "page", "page", "page", "page");
  await run.checkAt(second, 5);
  expect(run.pages().map((event) => event.deduplication_key)).toEqual([`mention:C1:${first.ts}`, `mention:C2:${elsewhere.ts}`]);
  expect(run.log().filter((entry) => entry.kind === "suppressed").map((entry) => entry.ts)).toEqual([second.ts]);
});

test("outside the paging hours a page is only logged", async () => {
  const run = await pagerAt(saturday);
  const message = await run.mention("C1");
  run.haiku.answers("page", "page", "page", "page", "page", "page");
  await run.checkAt(message, 5);
  await run.checkAt(message, 15);
  expect(run.pages()).toEqual([]);
  expect(run.kinds()).toEqual(["mention", "check", "quiet", "check", "quiet"]);
});

test("a page held back just before the paging hours goes out at the next checkpoint inside them", async () => {
  const run = await pagerAt(Date.UTC(2026, 10, 24, 3, 52));
  const message = await run.mention("C1");
  run.haiku.answers("page", "page", "page", "page", "page", "page");
  await run.checkAt(message, 5);
  expect(run.pages()).toEqual([]);
  await run.checkAt(message, 15);
  expect(run.pages()).toMatchObject([{ status: "firing", description: expect.stringContaining("No reply from you for 15 min.") }]);
});

test("counts only people's @-mentions of the owner, outside the ignored channels", async () => {
  const run = await pagerAt(tuesday);
  const events = [
    { ...run.slack.post("C1", sam, `<@${ownerId}> from a bot`), bot_id: "B1" },
    run.slack.post("C1", bot, `<@${ownerId}> an alert fired`),
    run.slack.post("C1", ownerId, `note to self <@${ownerId}>`),
    run.slack.post("C1", sam, "no mention here"),
    run.slack.post("C9", sam, `<@${ownerId}> your PR merged`),
    run.slack.post("C1", sam, `<@${ownerId}> edited`, { subtype: "message_changed" }),
  ];
  for (const event of events) await run.pager.onEvent(run.slack.event(event));
  const counted = [
    run.slack.post("C1", sam, `<@${ownerId}|nora> see this`, { thread_ts: "1700000000.000001", subtype: "thread_broadcast" }),
    run.slack.post("C1", sam, `<@${ownerId}> screenshot of the error`, { subtype: "file_share" }),
    run.slack.post("C1", sam, `waves at <@${ownerId}>`, { subtype: "me_message" }),
  ];
  for (const event of counted) await run.pager.onEvent(run.slack.event(event));
  expect(run.log()).toMatchObject(counted.map((event) => ({ kind: "mention", ts: event.ts, channelName: "team-checkout", author: "Sam Example" })));
});

test("an answer over the Socket Mode feed counts in any thread of the channel, also while Haiku judges", async () => {
  const run = await pagerAt(tuesday);
  const old = run.slack.post("C1", sam, "yesterday's deploy thread");
  run.clock.now += 2 * 86_400_000;
  const first = await run.mention("C1");
  await run.ownerPosts("C1", { thread_ts: old.ts });
  await run.checkAt(first, 5);
  expect(run.haiku.calls()).toBe(0);
  const second = await run.mention("C2");
  let answered = false;
  run.slack.during(async (method, args) => {
    if (method !== "users.info" || args.user !== ownerId || answered) return;
    answered = true;
    await run.ownerPosts("C2", { thread_ts: second.ts });
  });
  run.haiku.answers("page", "page", "page");
  await run.checkAt(second, 5);
  expect([run.haiku.calls(), run.pages()]).toEqual([3, []]);
  expect(run.log().filter((entry) => entry.kind === "answered").map((entry) => entry.ts)).toEqual([first.ts, second.ts]);
});

test("keeps a page open until its withdrawal goes through, also after the last checkpoint", async () => {
  const run = await pagerAt(tuesday);
  const message = await run.mention("C1");
  run.haiku.answers("page", "page", "page");
  await run.checkAt(message, 5);
  await run.checkAt(message, 60);
  run.clock.now += 30 * minute;
  run.failPages(1);
  await run.ownerPosts("C1");
  expect(run.pages().map((event) => event.status)).toEqual(["firing"]);
  await run.pager.check();
  expect(run.pages().map((event) => event.status)).toEqual(["firing", "resolved"]);
  await run.pager.check();
  expect(run.pages()).toHaveLength(2);
});

test("after a restart, checkpoints that passed long ago are logged, not judged", async () => {
  const run = await pagerAt(tuesday);
  const message = await run.mention("C1");
  run.haiku.answers("page", "page", "page");
  run.restart();
  await run.checkAt(message, 120);
  expect([run.haiku.calls(), run.pages()]).toEqual([0, []]);
  expect(run.log().filter((entry) => entry.kind === "late").map((entry) => entry.checkpoint)).toEqual([5, 15, 30]);
});

test("a slow check in one channel does not hold up another channel", async () => {
  const run = await pagerAt(tuesday);
  const first = await run.mention("C1");
  run.clock.now += 2 * minute;
  const second = await run.mention("C2", `<@${ownerId}> invoices are failing`);
  let nested = false;
  run.slack.during(async (method, args) => {
    if (method !== "users.info" || args.user !== ownerId || nested) return;
    nested = true;
    run.clock.now = Math.ceil(Number(second.ts) * 1000) + 5 * minute;
    await run.pager.check();
  });
  run.haiku.answers("wait", "wait", "wait", "wait", "wait", "wait");
  await run.checkAt(first, 5);
  expect(run.haiku.prompt(1)).toContain("Channel: #team-billing");
  expect(run.haiku.prompt(4)).toContain("Channel: #team-checkout");
});

test("keeps secret-shaped text out of Haiku, the page, and the log", async () => {
  const run = await pagerAt(tuesday);
  const token = ["ghp", "_", "A1b2C3d4".repeat(5)].join("");
  const message = await run.mention("C1", `<@${ownerId}> deploy is stuck, I used ${token} to retry`);
  run.haiku.answers("page", "page");
  run.haiku.failsWith(`could not parse ${token}\n`);
  await run.checkAt(message, 5);
  const seen = [run.haiku.prompt(1), JSON.stringify(run.pages()), JSON.stringify(run.log())];
  expect(seen.map((text) => [text.includes(token), text.includes("[redacted GitHub token]")])).toEqual([[false, true], [false, true], [false, true]]);
});

test("keeps a secret that incident.io echoes out of the trigger log", async () => {
  const run = await pagerAt(tuesday);
  const token = ["ghp", "_", "Z9y8X7w6".repeat(5)].join("");
  const message = await run.mention("C1");
  run.failPages(1, `rejected ${token}`);
  run.haiku.answers("page", "page", "page");
  await run.checkAt(message, 5);
  const paged = run.logs.filter((line) => line.includes("paged (1)"));
  expect(paged.map((line) => [line.includes(token), line.includes("[redacted GitHub token]")])).toEqual([[false, true]]);
});

test("pages under the owner's ID while Slack cannot read the owner's profile, and names the owner once it can", async () => {
  const run = await pagerAt(tuesday);
  const message = await run.mention("C1");
  let limited = true;
  run.slack.during((method, args) => {
    if (limited && method === "users.info" && args.user === ownerId) throw new Error("users.info: ratelimited");
  });
  run.haiku.answers("page", "page", "page");
  await run.checkAt(message, 5);
  expect(run.pages()).toMatchObject([{ title: "Sam Example needs you in #team-checkout" }]);
  expect(run.haiku.prompt(1)).toContain(`Recipient: ${ownerId}\n`);
  limited = false;
  const later = await run.mention("C2");
  run.haiku.answers("wait", "wait", "wait");
  await run.checkAt(later, 5);
  expect(run.haiku.prompt(4)).toContain("Recipient: Nora Example\n");
});

test("finds the mention in a thread longer than the 1,000 replies it pages through", async () => {
  const run = await pagerAt(tuesday);
  const parent = run.slack.post("C1", sam, "incident thread");
  for (let reply = 0; reply < 1250; reply++) run.slack.post("C1", sam, `update ${reply}`, { thread_ts: parent.ts });
  const message = await run.mention("C1", `<@${ownerId}> need your call on the rollback`, { thread_ts: parent.ts });
  run.haiku.answers("page", "page", "page");
  await run.checkAt(message, 5);
  expect(run.haiku.prompt(1)).toContain(">>> [2026-11-24 10:00 UTC] Sam Example: @Nora Example need your call on the rollback");
  expect(run.pages()).toMatchObject([{ description: expect.stringContaining('"@Nora Example need your call on the rollback"') }]);
});

test("withdraws a page whose send failed, once the owner answers", async () => {
  const run = await pagerAt(tuesday);
  const message = await run.mention("C1");
  run.haiku.answers("page", "page", "page");
  run.failPages(1);
  await run.checkAt(message, 5);
  run.clock.now += minute;
  await run.ownerPosts("C1");
  expect(run.pages().map((event) => [event.status, event.deduplication_key])).toEqual([["resolved", `mention:C1:${message.ts}`]]);
});

test("a mention held back by the 3 hours pages at a later checkpoint once they pass", async () => {
  const run = await pagerAt(tuesday);
  const first = await run.mention("C1");
  run.haiku.answers("page", "page", "page");
  await run.checkAt(first, 5);
  run.clock.now = tuesday + 5 * minute + 170 * minute;
  const second = await run.mention("C1", `<@${ownerId}> still broken`);
  run.haiku.answers("page", "page", "page", "page", "page", "page");
  await run.checkAt(second, 5);
  expect(run.pages().map((event) => event.deduplication_key)).toEqual([`mention:C1:${first.ts}`]);
  await run.checkAt(second, 15);
  expect(run.pages().map((event) => event.deduplication_key)).toEqual([`mention:C1:${first.ts}`, `mention:C1:${second.ts}`]);
});

test("an answer that arrives while the page is sent withdraws the page after it lands", async () => {
  const run = await pagerAt(tuesday);
  const message = await run.mention("C1");
  run.haiku.answers("page", "page", "page");
  run.whileFiring(() => run.ownerPosts("C1"));
  await run.checkAt(message, 5);
  expect(run.pages().map((event) => event.status)).toEqual(["firing", "resolved"]);
});

test("a page whose sends failed is withdrawn when Slack history shows the answer after the last checkpoint", async () => {
  const run = await pagerAt(tuesday);
  const message = await run.mention("C1");
  run.haiku.answers(...Array(9).fill("page"));
  run.failPages(3);
  for (const minutes of [5, 15, 30, 60]) await run.checkAt(message, minutes);
  run.slack.post("C1", ownerId, "sorry, was offline", { thread_ts: message.ts });
  await run.checkAt(message, 95);
  expect([run.haiku.calls(), run.pages().map((event) => event.status)]).toEqual([9, ["resolved"]]);
});

test("after the last checkpoint, Slack history is read once every 30 minutes", async () => {
  const run = await pagerAt(tuesday);
  const message = await run.mention("C1");
  run.haiku.answers("page", "page", "page");
  await run.checkAt(message, 5);
  await run.checkAt(message, 60);
  let reads = 0;
  run.slack.during((method) => void (method === "conversations.history" && reads++));
  for (let minutes = 61; minutes < 90; minutes++) await run.checkAt(message, minutes);
  expect(reads).toBe(0);
  await run.checkAt(message, 90);
  expect(reads).toBe(1);
});

test("after the last checkpoint, an answer that the feed missed still withdraws the page", async () => {
  const run = await pagerAt(tuesday);
  const message = await run.mention("C1");
  run.haiku.answers("page", "page", "page");
  await run.checkAt(message, 5);
  await run.checkAt(message, 60);
  await run.checkAt(message, 90);
  run.slack.post("C1", ownerId, "sorry, was offline", { thread_ts: message.ts });
  run.restart();
  await run.checkAt(message, 125);
  expect(run.pages().map((event) => event.status)).toEqual(["firing", "resolved"]);
});

test("reads Slack once more before it pages, so an answer posted while Haiku judged stops the page", async () => {
  const run = await pagerAt(tuesday);
  const message = await run.mention("C1");
  let posted = false;
  run.slack.during((method, args) => {
    if (posted || run.haiku.calls() === 0) return;
    posted = true;
    run.slack.post("C1", ownerId, "looking", { thread_ts: message.ts });
  });
  run.haiku.answers("page", "page", "page");
  await run.checkAt(message, 5);
  expect([run.haiku.calls(), run.pages()]).toEqual([3, []]);
});

test.each(["im", "mpim", "group"])("a page for a private conversation (%s) names who, without where or its text", async (channelType) => {
  const run = await pagerAt(tuesday);
  const message = run.slack.post("C2", sam, `<@${ownerId}> the payroll export has the wrong totals`);
  await run.pager.onEvent({ ...run.slack.event(message), channel_type: channelType });
  run.haiku.answers("page", "page", "page");
  await run.checkAt(message, 5);
  expect(run.pages()).toMatchObject([{ title: "Sam Example needs you in a private conversation", description: `No reply from you for 5 min.\nOpen in Slack: ${permalinkOf(message)}` }]);
});

test("ignores a channel named by its ID", async () => {
  const run = await pagerAt(tuesday);
  const message = await run.mention("CX");
  run.haiku.answers("page", "page", "page");
  await run.checkAt(message, 5);
  expect([run.kinds(), run.haiku.calls()]).toEqual([[], 0]);
});

test("pages what Haiku voted for when the last answer read fails", async () => {
  const run = await pagerAt(tuesday);
  const message = await run.mention("C1");
  run.haiku.answers("page", "page", "page");
  run.slack.during((method) => {
    if (method === "conversations.replies" && run.haiku.calls() > 0) throw new Error("ratelimited");
  });
  await run.checkAt(message, 30);
  expect(run.pages()).toHaveLength(1);
});

test("pages for an author whose name starts with a dash", async () => {
  const run = await pagerAt(tuesday);
  const message = run.slack.post("C1", dash, `<@${ownerId}> checkout is down`);
  await run.pager.onEvent(run.slack.event(message));
  run.haiku.answers("page", "page", "page");
  await run.checkAt(message, 5);
  expect(run.pages()).toMatchObject([{ title: "-dash Example needs you in #team-checkout" }]);
});

test("names the channel again when its first lookup failed, and drops a mention in an ignored channel", async () => {
  const run = await pagerAt(tuesday);
  run.slack.infoFailsOnce("C9");
  const message = await run.mention("C9", `<@${ownerId}> your PR broke main`);
  run.haiku.answers("page", "page", "page");
  await run.checkAt(message, 5);
  expect([run.haiku.calls(), run.pages(), run.kinds()]).toEqual([0, [], ["mention", "ignored"]]);
});

test("redacts a token that stands alone on its line before Slack text reaches Haiku", async () => {
  const run = await pagerAt(tuesday);
  const token = ["Ab1Cd2Ef3G", "h4Ij5Kl6Mn7Op8Qr9St0Uv"].join("-");
  const message = await run.mention("C1");
  run.slack.post("C1", sam, token, { thread_ts: message.ts });
  run.haiku.answers("wait", "wait", "wait");
  await run.checkAt(message, 5);
  expect([run.haiku.prompt(1).includes(token), run.haiku.prompt(1).includes("[redacted Coder session token]")]).toEqual([false, true]);
});
