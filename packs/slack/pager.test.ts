import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDirs } from "../../src/testing/git.ts";
import { secretStore } from "../../src/runner/context.ts";
import type { Context } from "../../src/sdk/index.ts";
import { page } from "../incident-io/lib/page.ts";
import { mentionPager, type PagerSettings } from "./lib/pager.ts";
import type { SlackApi } from "./lib/slack.ts";
import { recordedAnswer, searchTypes, startSlackGateway, type SlackGateway } from "./testing.ts";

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
const settings: PagerSettings = { timeZone: "Europe/Berlin", from: 5, until: 21, ignoredUsers: [bot], ignoredChannels: ["github", "CX"], githubLogin: "", githubRepo: "" };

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
      const all = here.filter(topLevel).filter(inRange(args)).sort(byTs).reverse();
      const from = Number(args.cursor ?? 0);
      const to = from + Number(args.limit ?? 100);
      const found = all.slice(from, to);
      return { ok: true, messages: found.map((message) => ({ ...message, ...(latestReply(message) ? { latest_reply: latestReply(message) } : {}) })), response_metadata: { next_cursor: to < all.length ? String(to) : "" } };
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
while ! (set -C; : > "$dir/claim.$i") 2>/dev/null; do [ -e "$dir/claim.$i" ] || exit 3; i=$((i+1)); done
cat > "$dir/prompt.$i"
if [ -f "$dir/fail.$i" ]; then cat "$dir/fail.$i" >&2; exit 1; fi
if [ -f "$dir/garbled.$i" ]; then cat "$dir/garbled.$i" >&2; echo "not json"; exit 0; fi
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
    garbles(stderr: string) {
      writeFileSync(join(dir, `garbled.${++next}`), stderr);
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

const defaultChannels = { C1: "team-checkout", C2: "team-billing", C9: "github", CW: "wiz-alerts", CX: "team-quiet", CI: "inc-2026-11-24-checkout-down" };

type FakePr = { repo: string; number: number; title: string; author: string | null; mergedAt: string | null; indexed?: false; readable?: false };

function fakeGh(prs: FakePr[], login = "nora-example", org = "octo-org") {
  const dir = temp.make("gh-");
  const bin = join(dir, "gh");
  const found = prs.filter((pr) => pr.author === login && pr.mergedAt && pr.indexed !== false);
  writeFileSync(join(dir, "search.json"), JSON.stringify({ total_count: found.length, incomplete_results: false, items: found.map((pr) => ({ repository_url: `https://api.github.com/repos/${org}/${pr.repo}`, number: pr.number, title: pr.title, pull_request: { merged_at: pr.mergedAt } })) }));
  for (const pr of prs.filter((each) => each.readable !== false)) writeFileSync(join(dir, `pull.repos_${org}_${pr.repo}_pulls_${pr.number}.json`), JSON.stringify({ number: pr.number, title: pr.title, user: pr.author === null ? null : { login: pr.author }, merged_at: pr.mergedAt }));
  writeFileSync(bin, `#!/bin/sh
filter=""; previous=""
for arg in "$@"; do [ "$previous" = "--jq" ] && filter="$arg"; previous="$arg"; done
case " $* " in
  *" api -X GET search/issues -f q=author:${login} is:pr is:merged org:${org} merged:>="*" -f per_page=100 --paginate --jq "*) page=search.json ;;
  *" api repos/${org}/"*"/pulls/"*" --jq "*) page="pull.$(echo "$2" | tr / _).json" ;;
  *) echo "unexpected argv: $*" >&2; exit 2 ;;
esac
[ -f '${dir}/'"$page" ] || { echo "gh: Not Found (HTTP 404)" >&2; exit 1; }
exec jq -r "$filter" '${dir}/'"$page"
`);
  chmodSync(bin, 0o755);
  return bin;
}

async function pagerAt(start: number, { channels = defaultChannels, github: firstGithub, gateway, changed }: { channels?: Record<string, string>; github?: { login: string; repo: string; gh: string }; gateway?: SlackGateway; changed?: Partial<PagerSettings> } = {}) {
  const home = temp.make("home-");
  const clock = { now: start };
  const slack = fakeSlack(clock, channels);
  const haiku = fakeHaiku();
  const incident = fakeIncidentIo();
  const pageSecrets = secretStore(home, "incident-io");
  await pageSecrets.write("source", JSON.stringify({ url: incident.url, token: "page-token" }));
  const stateDir = join(home, ".local/state/hedge/slack");
  const logs: string[] = [];
  let github = firstGithub;
  const launch = () => mentionPager({
    ownerId, settings: { ...settings, ...changed, githubLogin: github?.login ?? "", githubRepo: github?.repo ?? "" }, stateDir, home, slack: slack.api, now: () => clock.now, log: (line) => void logs.push(line), claude: haiku.bin, gh: github?.gh, slackMcp: gateway?.open,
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
    stateDir,
    restart: (next = github) => void ((github = next), (pager = launch())),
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

test("retries a failed call once and judges with the retries", async () => {
  const run = await pagerAt(tuesday);
  const message = await run.mention("C1");
  run.haiku.answers("fail", "fail", "fail", "page", "page", "wait");
  await run.checkAt(message, 5);
  expect(run.pages()).toMatchObject([{ status: "firing", title: "Sam Example needs you in #team-checkout" }]);
  const failures = run.log().filter((entry) => entry.kind === "failure");
  expect(failures).toHaveLength(3);
  expect(failures).toMatchObject(Array(3).fill({ ts: message.ts, checkpoint: 5, error: "claude-haiku-5-5 exited with 1", stderr: "API Error: 529 overloaded" }));
});

test("when every call fails in an alert channel, it pages that it could not judge", async () => {
  const run = await pagerAt(tuesday);
  const message = await run.mention("CW", `<@${ownerId}> is this your devbox?`);
  run.haiku.answers(...Array<"fail">(6).fill("fail"));
  await run.checkAt(message, 5);
  expect(run.pages()).toMatchObject([{
    title: "Pager could not judge a mention in #wiz-alerts",
    status: "firing",
    deduplication_key: `mention:CW:${message.ts}`,
    source_url: permalinkOf(message),
    description: `Sam Example mentioned you, and too few checks of it answered at +5 min, so read it yourself.\nOpen in Slack: ${permalinkOf(message)}`,
  }]);
  expect(run.log().filter((entry) => entry.kind === "failure").map((entry) => `${entry.attempt} ${entry.stderr}`).sort()).toEqual([...Array(3).fill("1 API Error: 529 overloaded"), ...Array(3).fill("2 API Error: 529 overloaded")]);
});

test("pages that it could not judge for an author whose name starts with a dash", async () => {
  const run = await pagerAt(tuesday);
  const message = run.slack.post("CW", dash, `<@${ownerId}> is this your devbox?`);
  await run.pager.onEvent(run.slack.event(message));
  run.haiku.answers(...Array<"fail">(6).fill("fail"));
  await run.checkAt(message, 5);
  expect(run.pages()).toMatchObject([{ description: expect.stringMatching(/^-dash Example mentioned you/) }]);
});

test("when every call fails in another channel, it only logs and tries again at the next checkpoint", async () => {
  const run = await pagerAt(tuesday);
  const message = await run.mention("C1");
  run.haiku.answers(...Array<"fail">(6).fill("fail"));
  await run.checkAt(message, 5);
  expect(run.pages()).toEqual([]);
  expect(run.kinds().filter((kind) => kind !== "failure")).toEqual(["mention", "check", "unjudged"]);
  run.haiku.answers("page", "page", "wait");
  await run.checkAt(message, 15);
  expect(run.pages()).toHaveLength(1);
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

test("security, alert, and incident channels get the could-not-judge page, and others do not", async () => {
  const names = ["alerts-payments", "inc-2026-01-05-checkout-down", "team-security", "prod_alert", "incidentally", "general"];
  const run = await pagerAt(tuesday, { channels: Object.fromEntries(names.map((name, at) => [`CA${at}`, name])) });
  for (const [at] of names.entries()) {
    const message = await run.mention(`CA${at}`, `<@${ownerId}> please look`);
    run.haiku.answers(...Array<"fail">(6).fill("fail"));
    await run.checkAt(message, 5);
  }
  expect(run.pages().map((event) => event.title)).toEqual(names.slice(0, 4).map((name) => `Pager could not judge a mention in #${name}`));
});

test("in an alert channel, a check where too few calls answered also pages that it could not judge", async () => {
  const run = await pagerAt(tuesday);
  const message = await run.mention("CW");
  run.haiku.answers("page", "fail", "fail", "fail", "fail");
  await run.checkAt(message, 5);
  expect(run.pages()).toMatchObject([{ title: "Pager could not judge a mention in #wiz-alerts" }]);
});

test("a call that answers without a verdict logs its standard error", async () => {
  const run = await pagerAt(tuesday);
  const message = await run.mention("C1");
  run.haiku.garbles("warning: schema rejected\n");
  run.haiku.garbles("warning: schema rejected\n");
  run.haiku.garbles("warning: schema rejected\n");
  run.haiku.answers("wait", "wait", "wait");
  await run.checkAt(message, 5);
  expect(run.log().filter((entry) => entry.kind === "failure").map((entry) => [entry.error, entry.stderr])).toEqual(Array(3).fill(["claude-haiku-5-5 gave no verdict", "warning: schema rejected"]));
});

test("in an incident channel, Haiku also sees how the channel started", async () => {
  const run = await pagerAt(tuesday - 5 * 3_600_000);
  for (const text of ["Declared: checkout is down", "Lead: Sam", "Customers see 500s", "Rolled back the deploy", "Still failing", "Paging payments", "Payments looks fine", "Looking at the gateway", "Gateway logs attached"]) {
    run.slack.post("CI", sam, text);
    run.clock.now += 10 * minute;
  }
  run.clock.now = tuesday;
  const message = await run.mention("CI", `<@${ownerId}> your feature flag change is in the timeline, can you check?`);
  run.haiku.answers("wait", "wait", "wait");
  await run.checkAt(message, 5);
  expect(run.haiku.prompt(1)).toContain("--- Start of this incident channel ---\n[2026-11-24 05:00 UTC] Sam Example: Declared: checkout is down\n[2026-11-24 05:10 UTC] Sam Example: Lead: Sam");
  expect(run.haiku.prompt(1)).toContain("[2026-11-24 06:10 UTC] Sam Example: Looking at the gateway\n\n--- Conversation up to and including the mention ---");
});

test("an incident opener by the owner counts as their post in the channel", async () => {
  const run = await pagerAt(tuesday - 5 * 3_600_000);
  run.slack.post("CI", ownerId, "Declared: checkout is down");
  run.clock.now += 10 * minute;
  for (const text of ["Customers see 500s", "Rolled back the deploy", "Still failing", "Paging payments", "Payments looks fine", "Looking at the gateway", "Gateway logs attached"]) {
    run.slack.post("CI", sam, text);
    run.clock.now += 10 * minute;
  }
  run.clock.now = tuesday;
  const message = await run.mention("CI", `<@${ownerId}> can you check the gateway?`);
  run.haiku.answers("wait", "wait", "wait");
  await run.checkAt(message, 5);
  expect(run.haiku.prompt(1)).toContain("--- Start of this incident channel ---\n[2026-11-24 05:00 UTC] Nora Example: Declared: checkout is down");
  expect(run.haiku.prompt(1)).toContain("Fact: the recipient last posted in this conversation 300 minutes before the mention.");
});

test("tells Haiku which PRs in view the owner wrote and merged", async () => {
  const merged = new Date(tuesday - 2 * 86_400_000).toISOString();
  const gh = fakeGh([{ repo: "octo-repo", number: 12345, title: "Speed up checkout", author: "nora-example", mergedAt: merged, readable: false }, { repo: "octo-repo", number: 23456, title: "Tune the cache", author: "sam-example", mergedAt: merged }]);
  const run = await pagerAt(tuesday, { github: { login: "nora-example", repo: "octo-org/octo-repo", gh } });
  const message = await run.mention("C1", `<@${ownerId}> did https://github.com/octo-org/octo-repo/pull/12345 break checkout? or #23456?`);
  run.haiku.answers("wait", "wait", "wait");
  await run.checkAt(message, 5);
  expect(run.haiku.prompt(1)).toEndWith('Fact: PR octo-repo#12345 ("Speed up checkout") was written by the recipient and merged 2.0 days ago.');
  const other = await run.mention("C2", `<@${ownerId}> did #23456 break invoices?`);
  run.haiku.answers("wait", "wait", "wait");
  await run.checkAt(other, 5);
  expect(run.haiku.prompt(4)).toEndWith("Fact: none of the PRs referenced above were written and merged by the recipient.");
});

test("Haiku reads a message's rich text as Slack shows it", async () => {
  const run = await pagerAt(tuesday);
  const blocks = [{ type: "rich_text", elements: [
    { type: "rich_text_section", elements: [{ type: "user", user_id: ownerId }, { type: "text", text: " the " }, { type: "text", text: "deploy", style: { bold: true } }, { type: "text", text: " failed: " }, { type: "link", url: "https://ci.example.com/run/9", text: "run 9" }] },
    { type: "rich_text_list", style: "ordered", elements: [{ type: "rich_text_section", elements: [{ type: "text", text: "roll back" }] }, { type: "rich_text_section", elements: [{ type: "text", text: "tell support" }] }] },
    { type: "rich_text_list", style: "ordered", offset: 2, elements: [{ type: "rich_text_section", elements: [{ type: "text", text: "post in status" }] }] },
  ] }];
  const message = await run.mention("C1", `<@${ownerId}> the deploy failed`, { blocks } as Partial<Posted>);
  run.haiku.answers("wait", "wait", "wait");
  await run.checkAt(message, 5);
  expect(run.haiku.prompt(1)).toContain(">>> [2026-11-24 10:00 UTC] Sam Example: @Nora Example the *deploy* failed: run 9 (https://ci.example.com/run/9)\n1. roll back\n2. tell support\n3. post in status");
});

test("withdraws a page whose send had no answer, once the owner answers", async () => {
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

test("looks up a named PR the search does not show yet, and claims nothing about a PR it cannot read", async () => {
  const merged = new Date(tuesday - 3 * 60_000).toISOString();
  const gh = fakeGh([{ repo: "octo-repo", number: 34567, title: "Move checkout to the new queue", author: "nora-example", mergedAt: merged, indexed: false }]);
  const run = await pagerAt(tuesday, { github: { login: "nora-example", repo: "octo-org/octo-repo", gh } });
  const first = await run.mention("C1", `<@${ownerId}> did #34567 just break checkout?`);
  run.haiku.answers("wait", "wait", "wait");
  await run.checkAt(first, 5);
  expect(run.haiku.prompt(1)).toEndWith('Fact: PR octo-repo#34567 ("Move checkout to the new queue") was written by the recipient and merged 0.0 days ago.');
  const second = await run.mention("C2", `<@${ownerId}> or was it #45678?`);
  run.haiku.answers("wait", "wait", "wait");
  await run.checkAt(second, 5);
  expect(run.haiku.prompt(4)).not.toContain("Fact: PR");
  expect(run.haiku.prompt(4)).not.toContain("none of the PRs");
});

test("judges without PR facts when gh is missing, and claims nothing about the PRs", async () => {
  const run = await pagerAt(tuesday, { github: { login: "nora-example", repo: "octo-org/octo-repo", gh: join(temp.make("no-gh-"), "gh") } });
  const message = await run.mention("C1", `<@${ownerId}> did #23456 break checkout?`);
  run.haiku.answers("page", "page", "wait");
  await run.checkAt(message, 5);
  expect([run.haiku.calls(), run.pages().length, run.haiku.prompt(1).includes("Fact: PR"), run.haiku.prompt(1).includes("none of the PRs")]).toEqual([3, 1, false, false]);
});

test("reads the PRs again for another GitHub login, and does not trust a link's label", async () => {
  const merged = new Date(tuesday - 86_400_000).toISOString();
  const prs = [{ repo: "octo-repo", number: 12345, title: "Speed up checkout", author: "nora-example", mergedAt: merged }, { repo: "octo-repo", number: 23456, title: "Not Nora's", author: "sam-example", mergedAt: merged }, { repo: "octo-docs", number: 12345, title: "Fix a typo", author: "sam-example", mergedAt: merged }];
  const run = await pagerAt(tuesday, { github: { login: "sam-example", repo: "octo-org/octo-repo", gh: fakeGh(prs, "sam-example") } });
  const asSam = await run.mention("C1", `<@${ownerId}> did #23456 break checkout?`);
  run.haiku.answers("wait", "wait", "wait");
  await run.checkAt(asSam, 5);
  expect(run.haiku.prompt(1)).toContain('Fact: PR octo-repo#23456 ("Not Nora\'s") was written by the recipient');
  run.restart({ login: "nora-example", repo: "octo-org/octo-repo", gh: fakeGh(prs) });
  const message = await run.mention("C2", `<@${ownerId}> did <https://github.com/octo-org/octo-docs/pull/12345|#12345> or #23456 break checkout?`);
  run.haiku.answers("wait", "wait", "wait");
  await run.checkAt(message, 5);
  expect(run.haiku.prompt(4)).toEndWith("Fact: none of the PRs referenced above were written and merged by the recipient.");
});

test("reads at most 5 named PRs, and then claims nothing about the rest", async () => {
  const merged = new Date(tuesday - 86_400_000).toISOString();
  const numbers = [23451, 23452, 23453, 23454, 23455, 23456];
  const gh = fakeGh(numbers.map((number) => ({ repo: "octo-repo", number, title: `Change ${number}`, author: "sam-example", mergedAt: merged })));
  const run = await pagerAt(tuesday, { github: { login: "nora-example", repo: "octo-org/octo-repo", gh } });
  const few = await run.mention("C1", `<@${ownerId}> was it ${numbers.slice(0, 5).map((number) => `#${number}`).join(" or ")}?`);
  run.haiku.answers("wait", "wait", "wait");
  await run.checkAt(few, 5);
  const many = await run.mention("C2", `<@${ownerId}> was it ${numbers.map((number) => `#${number}`).join(" or ")}?`);
  run.haiku.answers("wait", "wait", "wait");
  await run.checkAt(many, 5);
  expect([run.haiku.prompt(1).includes("none of the PRs"), run.haiku.prompt(4).includes("none of the PRs")]).toEqual([true, false]);
});

test("searches again after 10 minutes, and keeps the old PRs while the search fails", async () => {
  const merged = new Date(tuesday - 86_400_000).toISOString();
  const github = (author: string, gh = fakeGh([{ repo: "octo-repo", number: 23456, title: "Checkout queue", author, mergedAt: merged }])) => ({ login: "nora-example", repo: "octo-org/octo-repo", gh });
  const run = await pagerAt(tuesday, { github: github("nora-example") });
  const asked = async (minutes: number) => {
    run.clock.now = tuesday + minutes * minute;
    const message = await run.mention("C1", `<@${ownerId}> did #23456 break checkout?`);
    run.haiku.answers("wait", "wait", "wait");
    await run.checkAt(message, 5);
    return run.haiku.prompt(run.haiku.calls()).split("\n").at(-1);
  };
  const nora = 'Fact: PR octo-repo#23456 ("Checkout queue") was written by the recipient and merged';
  expect(await asked(0)).toStartWith(nora);
  run.restart(github("sam-example"));
  expect(await asked(9)).toStartWith(nora);
  run.restart(github("sam-example", join(temp.make("no-gh-"), "gh")));
  expect(await asked(11)).toStartWith(nora);
  run.restart(github("sam-example"));
  expect(await asked(12)).toBe("Fact: none of the PRs referenced above were written and merged by the recipient.");
});

test("says a PR whose author's account is gone is not the owner's", async () => {
  const run = await pagerAt(tuesday, { github: { login: "nora-example", repo: "octo-org/octo-repo", gh: fakeGh([{ repo: "octo-repo", number: 34567, title: "Old change", author: null, mergedAt: new Date(tuesday - 86_400_000).toISOString() }]) } });
  const message = await run.mention("C1", `<@${ownerId}> did #34567 break checkout?`);
  run.haiku.answers("page", "page", "wait");
  await run.checkAt(message, 5);
  expect([run.pages().length, run.haiku.prompt(1).split("\n").at(-1)]).toEqual([1, "Fact: none of the PRs referenced above were written and merged by the recipient."]);
});

test("claims nothing about a PR the owner merged after the checkpoint", async () => {
  const run = await pagerAt(tuesday, { github: { login: "nora-example", repo: "octo-org/octo-repo", gh: fakeGh([{ repo: "octo-repo", number: 34567, title: "Hotfix", author: "nora-example", mergedAt: new Date(tuesday + 7 * minute).toISOString() }]) } });
  const message = await run.mention("C1", `<@${ownerId}> did #34567 break checkout?`);
  run.haiku.answers("wait", "wait", "wait");
  run.clock.now = tuesday + 8 * minute;
  await run.pager.check();
  expect(run.haiku.prompt(1)).not.toContain("Fact: PR");
  expect(run.haiku.prompt(1)).not.toContain("none of the PRs");
});

test("leaves out the incident channel's start when it lies past the pages it reads", async () => {
  const run = await pagerAt(tuesday - 3 * 3_600_000);
  for (let post = 0; post < 2001; post++) run.slack.post("CI", sam, `update ${post}`);
  run.clock.now = tuesday;
  const message = await run.mention("CI", `<@${ownerId}> can you check the flag?`);
  run.haiku.answers("wait", "wait", "wait");
  await run.checkAt(message, 5);
  expect(run.haiku.prompt(1)).not.toContain("--- Start of this incident channel ---");
});

test("Haiku reads a card's header, fields, and text fallback", async () => {
  const run = await pagerAt(tuesday);
  const blocks = [{ type: "header", text: { type: "plain_text", text: "Checkout errors" } }, { type: "section", fields: [{ type: "mrkdwn", text: "*Severity:* high" }, { type: "mrkdwn", text: "*Owner:* payments" }] }];
  const message = await run.mention("C1", `<@${ownerId}> alert fired for checkout`, { blocks } as Partial<Posted>);
  run.haiku.answers("wait", "wait", "wait");
  await run.checkAt(message, 5);
  expect(run.haiku.prompt(1)).toContain(">>> [2026-11-24 10:00 UTC] Sam Example: @Nora Example alert fired for checkout\nCheckout errors\n*Severity:* high\n*Owner:* payments");
});

test("judges an incident channel's mention when reading the channel's start fails", async () => {
  const run = await pagerAt(tuesday);
  const message = await run.mention("CI", `<@${ownerId}> can you check the flag?`);
  run.slack.during((method, args) => {
    if (method === "conversations.history" && args.latest === message.ts && args.limit === "200") throw new Error("conversations.history: ratelimited");
  });
  run.haiku.answers("wait", "wait", "wait");
  await run.checkAt(message, 5);
  expect(run.haiku.calls()).toBe(3);
});

const recorded = recordedAnswer;
const { publicTypes, privateTypes, nextPage } = searchTypes;

function fakeSlackGateway() {
  const gateway = startSlackGateway();
  stops.push(gateway.stop);
  return gateway;
}

type Run = Awaited<ReturnType<typeof pagerAt>>;
const searchChannels = { ...defaultChannels, C0CHECKOUT: "team-checkout", C0BILLING: "team-billing", C0LAUNCHPLAN: "launch-planning", C0QUIET: "team-quiet-room", C0GROUPDM: "group-chat" };
const tuesdaySeconds = tuesday / 1000;

async function socketSaw(run: Run, channel: string, ts: string, channelType = "channel") {
  await run.pager.onEvent({ type: "message", channel, channel_type: channelType, user: sam, ts, text: `<@${ownerId}> can you look?` });
  await run.pager.onEvent({ type: "message", channel, channel_type: channelType, user: ownerId, ts: `${tuesdaySeconds}.000001`, text: "on it" });
}

const shadows = (run: Run) => run.log().filter((entry) => entry.kind === "shadow");

test("compares the mentions both searches find with the mentions Socket Mode saw, in counts only", async () => {
  const gateway = fakeSlackGateway();
  const run = await pagerAt(tuesday, { gateway, channels: searchChannels });
  await socketSaw(run, "C0CHECKOUT", "1795513920.001100");
  await socketSaw(run, "C0CHECKOUT", "1795513800.001200");
  await socketSaw(run, "D0DASHDM", "1795513900.001400", "im");
  await socketSaw(run, "C0LAUNCHPLAN", "1795513700.001600");
  await socketSaw(run, "C0QUIET", "1795513600.000200");
  await socketSaw(run, "C0QUIET", "1795513400.000300");
  await socketSaw(run, "C0QUIET", "1795514200.000400");
  await run.pager.check();
  expect(shadows(run)).toEqual([{ at: "2026-11-24T10:00:00.000Z", kind: "shadow", after: 1795513500, until: 1795514100, socket: 5, search: 5, missedBySearch: 1, extraInSearch: 1, visibilityMismatch: 1 }]);
  expect(run.logs.filter((line) => line.includes("search shadow"))).toEqual(["mention pager: search shadow from 1795513500 to 1795514100: Socket Mode 5, search 5, missed by search 1, extra in search 1, visibility mismatch 1"]);
  expect(gateway.searches.map((args) => [args.channel_types, args.cursor])).toEqual([[publicTypes, undefined], [publicTypes, nextPage], [privateTypes, undefined]]);
  expect(gateway.searches[0]).toMatchObject({ filters: `mentions:<@${ownerId}>`, after: "1795513500", include_bots: false });
});

test("leaves the mentions from ignored people out of the search's side, and counts a mention in an ignored channel as extra in search", async () => {
  const gateway = fakeSlackGateway();
  gateway.answers[privateTypes] = [recorded("search-private").replace("#launch-planning (ID: C0LAUNCHPLAN)", "#secret-room (ID: G0SECRET)")];
  const run = await pagerAt(tuesday, { gateway, channels: searchChannels, changed: { ignoredChannels: ["team-billing", "secret-room"], ignoredUsers: ["U0DASH"] } });
  await socketSaw(run, "C0CHECKOUT", "1795513920.001100");
  await socketSaw(run, "C0BILLING", "1795513850.000700");
  await run.pager.check();
  expect(shadows(run)).toMatchObject([{ socket: 1, search: 3, missedBySearch: 0, extraInSearch: 2 }]);
});

test.each([
  ["a result under a heading it does not know", "### Result 2 of 3", "### Hit 2 of 3"],
  ["a result without its heading", "### Result 3 of 3\\\\n", ""],
])("a page with %s fails and keeps its place", async (_, heading, changed) => {
  const gateway = fakeSlackGateway();
  gateway.answers[privateTypes] = [recorded("search-private").replace(heading, changed)];
  const run = await pagerAt(tuesday, { gateway });
  await run.pager.check();
  run.clock.now += 2 * minute;
  await run.pager.check();
  expect(gateway.polls().map((args) => Number(args.after) - tuesdaySeconds)).toEqual([-900, -900]);
  expect(run.log().filter((entry) => entry.kind === "shadow-failed").map((entry) => entry.error)).toEqual([unreadable, unreadable]);
});

test("a mention Socket Mode drops while a search runs is left out of both sides", async () => {
  const gateway = fakeSlackGateway();
  const kept = Math.ceil(1795513920.0011 * 1000) + 3 * 86_400_000 - minute;
  const run = await pagerAt(kept, { gateway, channels: searchChannels });
  mkdirSync(run.stateDir, { recursive: true });
  writeFileSync(join(run.stateDir, "mention-pager-search.json"), JSON.stringify({ nextFrom: 1795513910 }));
  await socketSaw(run, "C0CHECKOUT", "1795513920.001100");
  const release = gateway.hold();
  const searching = run.pager.check();
  await gateway.reached();
  run.clock.now += 2 * minute;
  await run.pager.check();
  release();
  await searching;
  expect(shadows(run)).toMatchObject([{ after: (kept + 2 * minute - 3 * 86_400_000) / 1000, socket: 0, search: 0, missedBySearch: 0, extraInSearch: 0 }]);
});

test("a group DM both sources saw matches even when neither can name it", async () => {
  const gateway = fakeSlackGateway();
  gateway.answers[privateTypes] = [recorded("search-private").replace("Channel: DM (ID: D0SAMDM)", "Channel: Group DM (ID: C0GROUPX)").replaceAll("1795512000.001500", "1795513750.001500")];
  const run = await pagerAt(tuesday, { gateway, channels: searchChannels });
  await socketSaw(run, "C0GROUPX", "1795513750.001500", "mpim");
  await run.pager.check();
  expect(shadows(run)).toMatchObject([{ socket: 1, missedBySearch: 0, extraInSearch: 5, visibilityMismatch: 0 }]);
});

test("a catch-up search reaches into the second where Socket Mode's mentions start", async () => {
  const gateway = fakeSlackGateway();
  const run = await pagerAt(1795513920000.5 + 3 * 86_400_000, { gateway, channels: searchChannels });
  mkdirSync(run.stateDir, { recursive: true });
  writeFileSync(join(run.stateDir, "mention-pager-search.json"), JSON.stringify({ nextFrom: 1795513910 }));
  await socketSaw(run, "C0CHECKOUT", "1795513920.001100");
  await run.pager.check();
  expect(shadows(run)).toMatchObject([{ socket: 1, search: 1, missedBySearch: 0 }]);
});

test("a Socket Mode mention in a channel the pager has since named as ignored still counts, so a search that misses it shows the miss", async () => {
  const gateway = fakeSlackGateway();
  gateway.failing.add(privateTypes);
  const run = await pagerAt(tuesday, { gateway, channels: searchChannels, changed: { ignoredChannels: ["team-checkout"] } });
  run.slack.infoFailsOnce("C0CHECKOUT");
  await run.pager.onEvent({ type: "message", channel: "C0CHECKOUT", channel_type: "channel", user: sam, ts: "1795513850.000100", text: `<@${ownerId}> can you look?` });
  run.clock.now += minute;
  await run.pager.check();
  gateway.failing.clear();
  gateway.answers[publicTypes] = [recorded("search-empty")];
  gateway.answers[privateTypes] = [recorded("search-empty")];
  run.clock.now += 2 * minute;
  await run.pager.check();
  expect([run.kinds().includes("ignored"), shadows(run)]).toMatchObject([true, [{ socket: 1, missedBySearch: 1 }]]);
});

const newline = "\\\\n";

test.each([
  ["a count away from its title", (page: string) => page.replace(`## Messages (3 results)${newline}`, "").replace(`### Result 3 of 3${newline}`, `### Result 3 of 3${newline}## Messages (3 results)${newline}`)],
  ["more results than its count and headings say", (page: string) => page.replace("(3 results)", "(2 results)").replace("Result 1 of 3", "Result 1 of 2").replace("Result 2 of 3", "Result 2 of 2").replace("### Result 3 of 3", "## Result 3 of 3")],
])("a page with %s fails and keeps its place", async (_, change) => {
  const gateway = fakeSlackGateway();
  gateway.answers[privateTypes] = [change(recorded("search-private"))];
  const run = await pagerAt(tuesday, { gateway });
  await run.pager.check();
  expect(run.log().filter((entry) => entry.kind.startsWith("shadow")).map((entry) => entry.error)).toEqual([unreadable]);
});

test("after a gap longer than Socket Mode keeps its mentions, the search starts where Socket Mode's mentions start", async () => {
  const gateway = fakeSlackGateway();
  const run = await pagerAt(tuesday, { gateway });
  mkdirSync(run.stateDir, { recursive: true });
  writeFileSync(join(run.stateDir, "mention-pager-search.json"), JSON.stringify({ nextFrom: tuesdaySeconds - 4 * 86_400 }));
  await run.pager.check();
  expect(gateway.polls().map((args) => Number(args.after) - tuesdaySeconds)).toEqual([-3 * 86_400]);
});

test("a comparison the log cannot keep still moves the search's place, so its window leaves a gap and never counts twice", async () => {
  const gateway = fakeSlackGateway();
  const run = await pagerAt(tuesday, { gateway });
  const logPath = join(run.stateDir, "mention-pager.jsonl");
  mkdirSync(logPath, { recursive: true });
  await run.pager.check().catch(() => {});
  rmSync(logPath, { recursive: true });
  run.clock.now += 2 * minute;
  await run.pager.check();
  expect(gateway.polls().map((args) => Number(args.after) - tuesdaySeconds)).toEqual([-900, -300]);
  expect(shadows(run)).toMatchObject([{ after: tuesdaySeconds - 300, until: tuesdaySeconds - 180 }]);
});

test("a shadow that cannot write to the log at all never fails the minute's check", async () => {
  const gateway = fakeSlackGateway();
  const run = await pagerAt(tuesday, { gateway });
  mkdirSync(join(run.stateDir, "mention-pager.jsonl"), { recursive: true });
  expect(await run.pager.check().then(() => "checked", () => "failed")).toBe("checked");
  expect(run.logs.filter((line) => line.includes("search shadow"))).toEqual([expect.stringMatching(/^mention pager: search shadow failed and could not log it: /)]);
});

test("a place the search cannot save records no comparison, so the retry counts its window once", async () => {
  const gateway = fakeSlackGateway();
  const run = await pagerAt(tuesday, { gateway });
  mkdirSync(run.stateDir, { recursive: true });
  writeFileSync(join(run.stateDir, "mention-pager-search.json"), JSON.stringify({ nextFrom: tuesdaySeconds - 900 }));
  writeFileSync(join(run.stateDir, "mention-pager.jsonl"), "");
  const release = gateway.hold();
  const checking = run.pager.check();
  await gateway.reached();
  chmodSync(run.stateDir, 0o500);
  release();
  await checking.finally(() => chmodSync(run.stateDir, 0o700));
  run.clock.now += 2 * minute;
  await run.pager.check();
  expect(gateway.polls().map((args) => Number(args.after) - tuesdaySeconds)).toEqual([-900, -900]);
  expect(run.kinds().filter((kind) => kind.startsWith("shadow"))).toEqual(["shadow-failed", "shadow"]);
});

test("a result the public search returns from a DM or from a conversation it cannot name counts as private", async () => {
  const gateway = fakeSlackGateway();
  const unnamed = recorded("search-private").replace("Channel: DM (ID: D0SAMDM)", "Channel: Group DM (ID: C0GROUPDM)").replaceAll("1795512000.001500", "1795513750.001500").replace("(ID: C0LAUNCHPLAN)", "(ID: G0LAUNCHPLAN)");
  gateway.answers[publicTypes] = [unnamed];
  gateway.answers[privateTypes] = [recorded("search-empty")];
  const run = await pagerAt(tuesday, { gateway, channels: searchChannels });
  await socketSaw(run, "D0DASHDM", "1795513900.001400", "im");
  await socketSaw(run, "C0GROUPDM", "1795513750.001500", "mpim");
  await socketSaw(run, "G0LAUNCHPLAN", "1795513700.001600", "group");
  await run.pager.check();
  expect(shadows(run)).toMatchObject([{ socket: 3, search: 3, missedBySearch: 0, extraInSearch: 0, visibilityMismatch: 0 }]);
});

test("a mention both searches return counts as private", async () => {
  const gateway = fakeSlackGateway();
  gateway.answers[publicTypes] = [recorded("search-private")];
  const run = await pagerAt(tuesday, { gateway, channels: searchChannels });
  await socketSaw(run, "C0LAUNCHPLAN", "1795513700.001600", "group");
  await run.pager.check();
  expect(shadows(run)).toMatchObject([{ socket: 1, search: 2, visibilityMismatch: 0 }]);
});

test("searches every 2 minutes within the paging hours and the 15 minutes before them, and not outside them", async () => {
  const gateway = fakeSlackGateway();
  const run = await pagerAt(Date.UTC(2026, 10, 24, 3, 44), { gateway });
  const at = async (time: number) => ((run.clock.now = time), await run.pager.check());
  await at(Date.UTC(2026, 10, 24, 3, 44));
  await at(Date.UTC(2026, 10, 24, 3, 45));
  await at(Date.UTC(2026, 10, 24, 3, 46));
  await at(Date.UTC(2026, 10, 24, 3, 47));
  await at(Date.UTC(2026, 10, 24, 19, 59));
  await at(Date.UTC(2026, 10, 24, 20, 1));
  await at(saturday);
  expect(gateway.polls().map((args) => args.after)).toEqual([String(Date.UTC(2026, 10, 24, 3, 30) / 1000), String(Date.UTC(2026, 10, 24, 3, 40) / 1000), String(Date.UTC(2026, 10, 24, 3, 42) / 1000)]);
});

test("searches 5 minutes back from the last search that worked, and keeps that place while a search fails", async () => {
  const gateway = fakeSlackGateway();
  const run = await pagerAt(tuesday, { gateway });
  await run.pager.check();
  gateway.failing.add(privateTypes);
  run.clock.now += 2 * minute;
  await run.pager.check();
  gateway.failing.clear();
  run.clock.now += 2 * minute;
  await run.pager.check();
  run.clock.now += 2 * minute;
  await run.pager.check();
  expect(gateway.polls().map((args) => Number(args.after) - tuesdaySeconds)).toEqual([-900, -300, -300, 240 - 300]);
  expect(run.kinds().filter((kind) => kind.startsWith("shadow"))).toEqual(["shadow", "shadow-failed", "shadow", "shadow"]);
  expect(run.log().find((entry) => entry.kind === "shadow-failed")).toMatchObject({ after: tuesdaySeconds - 300, error: "The mention search through the MCP gateway failed." });
  expect([JSON.stringify(run.log()), ...run.logs].filter((line) => line.includes("secret-plans"))).toEqual([]);
});

const unreadable = "Slack answered the mention search in a form the pager cannot read.";

test.each([
  ["results under headings it does not know", () => recorded("search-public-page-1").replaceAll("### Result", "## Hit")],
  ["no next page and no end of the results", () => recorded("search-public-page-2").replace("End of results - No more pages available.", "More results may exist.")],
  ["no results said beside a result it cannot read", () => recorded("search-empty").replace("No results found.", "No results found.\\\\n## Hits\\\\n#### Hit 1\\\\nMessage_ts: 1795513920.001100")],
])("an answer with %s fails and keeps its place", async (_, answer) => {
  const gateway = fakeSlackGateway();
  gateway.answers[publicTypes] = [answer()];
  const run = await pagerAt(tuesday, { gateway });
  await run.pager.check();
  run.clock.now += 2 * minute;
  await run.pager.check();
  expect(gateway.polls().map((args) => Number(args.after) - tuesdaySeconds)).toEqual([-900, -900]);
  expect(run.log().filter((entry) => entry.kind === "shadow-failed").map((entry) => entry.error)).toEqual([unreadable, unreadable]);
});

test("follows the search's pages to the end, past 10 pages", async () => {
  const gateway = fakeSlackGateway();
  const pageWith = (next: number) => recorded("search-public-page-1").replaceAll(nextPage, btoa(`CURRENT_PAGE:${next}`));
  gateway.answers[publicTypes] = [...Array.from({ length: 11 }, (_, page) => pageWith(page + 2)), recorded("search-public-page-2")];
  const run = await pagerAt(tuesday, { gateway });
  await run.pager.check();
  expect([gateway.searches.filter((args) => args.channel_types === publicTypes).length, run.kinds().filter((kind) => kind.startsWith("shadow"))]).toEqual([12, ["shadow"]]);
});

test("a search that comes back to a page it read fails and keeps its place", async () => {
  const gateway = fakeSlackGateway();
  const third = btoa("CURRENT_PAGE:3");
  gateway.answers[publicTypes] = [recorded("search-public-page-1"), recorded("search-public-page-1").replaceAll(nextPage, third), recorded("search-public-page-1")];
  const run = await pagerAt(tuesday, { gateway });
  await run.pager.check();
  run.clock.now += 2 * minute;
  await run.pager.check();
  expect(gateway.polls().map((args) => Number(args.after) - tuesdaySeconds)).toEqual([-900, -900]);
  expect(run.log().filter((entry) => entry.kind === "shadow-failed").map((entry) => entry.error)).toEqual(["Slack repeated a page of the mention search.", "Slack repeated a page of the mention search."]);
});

test("a slow search holds back the next one, and not the mention checks", async () => {
  const gateway = fakeSlackGateway();
  const run = await pagerAt(tuesday, { gateway });
  const message = await run.mention("C1");
  run.haiku.answers("page", "page", "page");
  const release = gateway.hold();
  const { promise: firing, resolve } = Promise.withResolvers<void>();
  run.whileFiring(async () => resolve());
  run.clock.now = Math.ceil(Number(message.ts) * 1000) + 5 * minute;
  const checking = run.pager.check();
  await firing;
  run.clock.now += 2 * minute;
  await run.pager.check();
  release();
  await checking;
  expect([gateway.polls().length, run.pages().map((event) => event.status)]).toEqual([1, ["firing"]]);
});

test("Socket Mode stays the only source of pages: a mention only the search finds is never tracked", async () => {
  const gateway = fakeSlackGateway();
  const run = await pagerAt(tuesday, { gateway, channels: searchChannels });
  run.haiku.answers("page", "page", "page");
  await run.pager.check();
  run.clock.now += 30 * minute;
  await run.pager.check();
  expect(shadows(run)[0]).toMatchObject({ socket: 0, extraInSearch: 5 });
  expect([run.pages(), run.haiku.calls(), run.kinds().filter((kind) => kind !== "shadow")]).toEqual([[], 0, []]);
});
