import { afterEach, expect, test } from "bun:test";
import { tempDirs } from "../../src/testing/git.ts";
import { mentionSearch } from "./lib/pager-poll.ts";
import { NoGatewayKey, SearchFailure, searchMentions, type Found } from "./lib/pager-search.ts";
import { slackReads } from "./lib/slack-read.ts";
import { recordedAnswer, recordedText, slackWorkspace, type SlackWorkspace } from "./testing.ts";

const ownerId = "U0OWNER";
const temp = tempDirs();
afterEach(() => temp.cleanup());
const fields = ["channel_id", "message_ts", "cursor", "user_id", "channel_types", "filters"];
const keyOf = (tool: string, args: Record<string, unknown>) => JSON.stringify([tool, ...fields.map((field) => args[field])]);
type Change = (body: string) => string;

function recorded(names: string[], changes: Record<string, Change> = {}) {
  const answers = new Map(names.map((name) => {
    const { request } = recordedAnswer(name);
    const result = recordedText(name);
    let text = result.content.map((part) => part.text).join("");
    const change = changes[name];
    if (change) {
      const said = JSON.parse(text) as Record<string, string>;
      const field = "messages" in said ? "messages" : "results" in said ? "results" : "result";
      text = JSON.stringify({ ...said, [field]: change(said[field]!) });
    }
    return [keyOf(request.tool, request.args), { text, isError: result.isError }] as const;
  }));
  const calls: Array<Record<string, unknown>> = [];
  return {
    calls,
    async call(tool: string, args: Record<string, unknown>) {
      calls.push({ tool, ...args });
      const found = answers.get(keyOf(tool, args));
      if (!found) throw new Error(`no recording for ${tool} ${JSON.stringify(args)}`);
      if (found.isError) throw new Error(`slack ${tool}: ${found.text.slice(0, 300)}`);
      return { text: found.text };
    },
  };
}

const unreadable = (what: string) => new SearchFailure(`Slack answered ${what} in a form the pager cannot read.`);

test("reads a thread across its pages, oldest first, with each author's name and ID", async () => {
  const thread = await slackReads(recorded(["thread-page-1", "thread-page-2", "thread-page-3"])).thread("C0INCIDENT", "1795513600.565209");
  expect(thread.map((said) => said.ts)).toEqual(["1795513600.565209", "1795513687.625129", "1795513788.460319", "1795513853.566399", "1795513990.425659", "1795514014.205229", "1795514102.958619", "1795514137.009979"]);
  expect(thread[2]).toEqual({ user: "U0DEPLOYBOT", author: "Deploy Bot", ts: "1795513788.460319", text: "<@U0OWNER|Nora Example> can you look at the failed checkout run?" });
  expect(thread[0]!.text).toBe("line 1 of the conversation\n\nline 2 of the conversation");
});

test("reads a thread without replies as its parent alone", async () => {
  expect(await slackReads(recorded(["thread-single"])).thread("D0SAMDM", "1795513900.333409")).toMatchObject([{ user: "U0KIM", author: "Kim Example", ts: "1795513900.333409" }]);
});

test("reads the thread answers Slack gives today, which name the channel and count replies as shown of all", async () => {
  const paged = await slackReads(recorded(["thread-of-page-1", "thread-of-page-2"])).thread("C0RELEASE", "1795600000.000100");
  const whole = await slackReads(recorded(["thread-of-replies"])).thread("C0RELEASE", "1795600000.000100");
  expect(paged).toEqual(whole);
  expect(whole.map((said) => [said.user, said.ts])).toEqual([["U0TESS", "1795600000.000100"], ["U0KIM", "1795600100.000100"], ["U0OWNER", "1795600200.000200"], ["U0TESS", "1795600300.000300"]]);
  expect(whole[3]!.text).toBe("a few clarifications:\n\n• item 1 is done\n• <@U0KIM|Kim Example> did the notice go out?");
  expect(await slackReads(recorded(["thread-of-none"])).thread("D0SAMDM", "1795600600.000600")).toMatchObject([{ user: "U0KIM", author: "Kim Example", ts: "1795600600.000600" }]);
});

test.each<[string, string, Change]>([
  ["fewer replies than it counts", "thread-of-replies", (body) => body.replace("(3 of 3 replies)", "(4 of 4 replies)")],
  ["a channel line after the parent", "thread-of-none", (body) => `${body}Channel: DM (D0SAMDM)\n`],
  ["a participants line without a channel line", "thread-of-none", (body) => body.replace(/^Channel: .*\n/, "")],
])("a thread answer of today with %s fails", async (_, name, change) => {
  const { channel_id, message_ts } = recordedAnswer(name).request.args as { channel_id: string; message_ts: string };
  expect(await slackReads(recorded([name], { [name]: change })).thread(channel_id, message_ts).catch((error) => error)).toEqual(unreadable("a thread read"));
});

test("reads a channel newest page first, and says whether it read to the start", async () => {
  const reads = slackReads(recorded(["channel-page-1", "channel-page-2", "channel-page-3"]));
  const read = await reads.channel("C0INCIDENT", "1795512403", "1795513788.460319", { most: 3 });
  expect([read.complete, read.messages.map((said) => said.ts)]).toEqual([false, ["1795513092.483709", "1795513119.194579", "1795513392.325379", "1795513600.565209", "1795513679.587069", "1795513698.917039"]]);
  const history = await slackReads(recorded(["channel-history"])).channel("C0INCIDENT", "1795423403", "1795513788.460319");
  expect([history.complete, history.messages.length, history.messages[0]!.ts < history.messages[1]!.ts]).toEqual([true, 19, true]);
});

test("reads a direct message channel and an empty channel", async () => {
  const dm = await slackReads(recorded(["channel-dm"])).channel("D0SAMDM", "1795510300", "1795517500");
  expect(dm.messages.map((said) => [said.user, said.author])).toEqual([["U0KIM", "Kim Example"], ["U0OWNER", "Nora Example"]]);
  expect((await slackReads(recorded(["channel-empty"])).channel("C0CHECKOUT", "1795513700.605859", "1795515500")).messages).toEqual([]);
});

test("reads a profile's name and title, and fails on a person Slack does not know", async () => {
  expect(await slackReads(recorded(["profile"])).profile("U0SAM")).toEqual({ id: "U0SAM", name: "Sam Example", title: "Payments Engineer" });
  expect(await slackReads(recorded(["profile-missing"])).profile("U0SAM").catch((error: Error) => error.message)).toBe("slack slack_read_user_profile: execution_failed: user_not_found");
});

test("reads the ID of the account the Slack bridge is signed in as from a profile read without a user", async () => {
  expect(await slackReads(recorded(["profile-self"])).caller()).toBe("U0OWNER");
  expect(await slackReads(recorded(["profile-self"], { "profile-self": (said) => said.replace(/^User ID: .*$/m, "User ID: ") })).caller().catch((error: Error) => error.message)).toBe("Slack answered a profile read in a form the pager cannot read.");
});

test.each<[string, string, Change]>([
  ["a reply count its replies do not match", "thread-page-1", (body) => body.replace("THREAD REPLIES (3 total)", "THREAD REPLIES (4 total)")],
  ["a reply heading out of order", "thread-page-1", (body) => body.replace("--- Reply 2 of 3 ---", "--- Reply 3 of 3 ---")],
  ["a line it does not know", "thread-page-1", (body) => body.replace("Message TS: 1795514014.205229", "Message TS: 1795514014.205229\nEdited: yes")],
  ["a stamp under another label", "thread-page-1", (body) => body.replace("Message TS: 1795514014.205229", "Message ts: 1795514014.205229")],
  ["a second parent", "thread-single", (body) => `${body}=== THREAD PARENT MESSAGE ===\n`],
  ["an author without an ID", "thread-single", (body) => body.replace("(U0KIM)", "")],
  ["quoted text outside a message", "thread-single", (body) => `> stray\n${body}`],
  ["a last reply heading without its message", "thread-page-1", (body) => body.replace(/--- Reply 3 of 3 ---[\s\S]*$/, "--- Reply 3 of 3 ---\n")],
])("a thread page with %s fails", async (_, name, change) => {
  const read = slackReads(recorded(["thread-page-1", "thread-page-2", "thread-page-3", "thread-single"], { [name]: change }));
  const ts = name === "thread-single" ? "1795513900.333409" : "1795513600.565209";
  expect(await read.thread(name === "thread-single" ? "D0SAMDM" : "C0INCIDENT", ts).catch((error) => error)).toEqual(unreadable("a thread read"));
});

test.each<[string, Change]>([
  ["a message heading without its time", (body) => body.replace(/ at 2026-11-24 10:48:18 CET ===/, " ===")],
  ["a message without its stamp", (body) => body.replace("Message TS: 1795513698.917039\n", "")],
  ["a heading it does not know", (body) => body.replace("=== Message from", "=== Post from")],
  ["no channel line", (body) => body.replace(/^Channel: .*\n/, "")],
])("a channel page with %s fails", async (_, change) => {
  const read = slackReads(recorded(["channel-history"], { "channel-history": change }));
  expect(await read.channel("C0INCIDENT", "1795423403", "1795513788.460319").catch((error) => error)).toEqual(unreadable("a channel read"));
});

test("a page without its paging line, or a profile without its ID, fails", async () => {
  const pages = recorded(["channel-empty"]);
  const lost = { call: async (tool: string, args: Record<string, unknown>) => ({ text: JSON.stringify({ ...JSON.parse((await pages.call(tool, args)).text), pagination_info: "More may exist." }) }) };
  expect(await slackReads(lost).channel("C0CHECKOUT", "1", "2").catch((error) => error)).toEqual(unreadable("a channel read"));
  expect(await slackReads(recorded(["profile"], { profile: (body) => body.replace("User ID: U0SAM\n", "") })).profile("U0SAM").catch((error) => error)).toEqual(unreadable("a profile read"));
});

test("a read that comes back to a page it read fails", async () => {
  const again = recorded(["thread-page-1", "thread-page-2", "thread-page-3"]);
  const looping = { call: async (tool: string, args: Record<string, unknown>) => again.call(tool, args.cursor === "bmV4dF90czoxNzk1NTEzNjg3NjI1MTI5" ? { ...args, cursor: undefined } : args) };
  expect(await slackReads(looping).thread("C0INCIDENT", "1795513600.565209").catch((error) => error)).toEqual(new SearchFailure("Slack repeated a page of slack_read_thread."));
});

const searchUnreadable = unreadable("the mention search");
const allSearches = ["search-public-page-1", "search-public-page-2", "search-private"];

test("finds the mentions on every page of both searches, without bots, the owner, or ignored people", async () => {
  const found = await searchMentions(recorded(allSearches), ownerId, 1795513500, ["U0DASH"]);
  expect([...found.values()].map((hit) => [hit.channel, hit.ts, hit.private, hit.author, hit.label])).toEqual([
    ["C0CHECKOUT", "1795513920.001100", false, "U0SAM", "team-checkout"],
    ["C0BILLING", "1795513650.001300", false, "U0SAM", "team-billing"],
    ["C0LAUNCHPLAN", "1795513700.001600", true, "U0SAM", "launch-planning"],
    ["D0SAMDM", "1795512000.001500", true, "U0SAM", ""],
  ]);
  expect(found.get("C0CHECKOUT:1795513920.001100")).toMatchObject({ threadTs: "1795513800.000900", permalink: "https://example.slack.com/archives/C0CHECKOUT/p1795513920001100?thread_ts=1795513800.000900&cid=C0CHECKOUT" });
});

test("counts a mention as private when the private search finds it, or when it sits in a DM, an unnamed conversation, or a channel whose ID is not public", async () => {
  const text = (name: string) => recordedText(name).content[0]!.text;
  const lists = (publicList: string, privateList: string) => ({ call: async (_tool: string, args: Record<string, unknown>) => ({ text: args.channel_types === "public_channel" ? publicList : privateList }) });
  const unnamed = text("search-private").replace("#launch-planning (ID: C0LAUNCHPLAN)", "Group DM (ID: C0LAUNCHPLAN)").replace("DM (ID: D0SAMDM)", "#old-room (ID: G0OLDROOM)");
  const visibility = async (publicList: string, privateList: string) => [...(await searchMentions(lists(publicList, privateList), ownerId, 1795513500, [])).values()].map((hit) => [hit.channel, hit.private]);
  expect(await visibility(unnamed, text("search-empty"))).toEqual([["D0DASHDM", true], ["C0LAUNCHPLAN", true], ["G0OLDROOM", true]]);
  expect(await visibility(text("search-private"), text("search-private"))).toEqual([["D0DASHDM", true], ["C0LAUNCHPLAN", true], ["D0SAMDM", true]]);
  expect(await visibility(text("search-private").replace("DM (ID: D0DASHDM)", "#team-checkout (ID: C0CHECKOUT)"), text("search-empty"))).toEqual([["C0CHECKOUT", false], ["C0LAUNCHPLAN", false], ["D0SAMDM", true]]);
});

const newline = "\n";

test.each<[string, string, Change]>([
  ["results under headings it does not know", "search-public-page-1", (body) => body.replaceAll("### Result", "## Hit")],
  ["a result without its heading", "search-private", (body) => body.replace(`### Result 3 of 3${newline}`, "")],
  ["a count away from its title", "search-private", (body) => body.replace(`## Messages (3 results)${newline}`, "").replace(`### Result 3 of 3${newline}`, `### Result 3 of 3${newline}## Messages (3 results)${newline}`)],
  ["more results than its count and headings say", "search-private", (body) => body.replace("(3 results)", "(2 results)").replace("Result 1 of 3", "Result 1 of 2").replace("Result 2 of 3", "Result 2 of 2").replace("### Result 3 of 3", "## Result 3 of 3")],
  ["a field out of order", "search-private", (body) => body.replace(/(Time: [^\n]+)\n(Message_ts: [^\n]+)/, "$2\n$1")],
  ["no results said beside a result it cannot read", "search-private", () => `# Search Results for: ${newline}${newline}No results found.${newline}## Hits${newline}#### Hit 1${newline}Message_ts: 1795513920.001100`],
])("a search page with %s fails", async (_, name, change) => {
  expect(await searchMentions(recorded(allSearches, { [name]: change }), ownerId, 1795513500, []).catch((error) => error)).toEqual(searchUnreadable);
});

test("follows the search's pages to the end, past 10 pages, and fails on a page it read", async () => {
  const pages = recorded(allSearches);
  const long = {
    async call(tool: string, args: Record<string, unknown>) {
      if (args.channel_types !== "public_channel") return pages.call(tool, args);
      const at = args.cursor === undefined ? 1 : Number(/^CURRENT_PAGE:(\d+)$/.exec(atob(String(args.cursor)))?.[1]);
      if (!(at >= 1 && at <= 12)) throw new Error(`no page for cursor ${String(args.cursor)}`);
      const text = (await pages.call(tool, { ...args, cursor: at === 12 ? "Q1VSUkVOVF9QQUdFOjI=" : undefined })).text;
      return { text: at === 12 ? text : text.replaceAll("Q1VSUkVOVF9QQUdFOjI=", btoa(`CURRENT_PAGE:${at + 1}`)) };
    },
  };
  const found = [...(await searchMentions(long, ownerId, 1795513500, [])).values()].map((hit) => hit.ts);
  const lastPage = [...recordedText("search-public-page-2").content[0]!.text.matchAll(/Message_ts: ([\d.]+)/g)].map((match) => match[1]!);
  expect(found.some((ts) => lastPage.includes(ts))).toBe(true);
  const looping = { call: (tool: string, args: Record<string, unknown>) => pages.call(tool, { ...args, cursor: undefined }) };
  expect(await searchMentions(looping, ownerId, 1795513500, []).catch((error) => error)).toEqual(new SearchFailure("Slack repeated a page of the mention search."));
});

function load(workspace: SlackWorkspace, text: string) {
  const said = JSON.parse(text) as Record<string, string>;
  const body = said.messages ?? said.results ?? "";
  for (const [, name, email, id] of body.matchAll(/(?:From: |=== Message from )(.+?) <([^<>]+)> \((?:ID: )?([UW][A-Z0-9]+)\)/g)) workspace.person(id!, { name: name!, email: email! });
  for (const [, name, id] of body.matchAll(/^From: (.+?) \(ID: ([UW][A-Z0-9]+)\) {2}\[BOT\]$/gm)) workspace.person(id!, { name: name!, bot: true });
  for (const [, id, name] of body.matchAll(/<@([UW][A-Z0-9]+)\|([^>]+)>/g)) workspace.people[id!] ??= { name: name! };
  const channel = /^Channel: (#[^ ]+|DM) \(([A-Z0-9]+)\)$/m.exec(body);
  if (channel) workspace.channel(channel[2]!, channel[1] === "DM" ? { kind: "im" } : { kind: "public", name: channel[1]!.slice(1) });
}

const unquote = (lines: string) => lines.split("\n").map((line) => line.slice(2)).join("\n").replace(/<@([UW][A-Z0-9]+)\|[^>]+>/g, "<@$1>");

function loadReads(workspace: SlackWorkspace, names: string[]) {
  const answers = names.map((name) => ({ request: recordedAnswer(name).request, said: JSON.parse(recordedText(name).content[0]!.text) as { messages: string; pagination_info: string } }));
  for (const { request, said } of answers) {
    load(workspace, JSON.stringify(said));
    const parent = request.tool === "slack_read_thread" ? String(request.args.message_ts) : undefined;
    for (const [, id, ts, quote] of said.messages.matchAll(/\(([UW][A-Z0-9]+)\)(?: at [^\n]+)?\n(?:Time: [^\n]+\n)?Message TS: (\d+\.\d+)\n((?:>(?: [^\n]*)?(?:\n|$))*)/g)) {
      if (workspace.posts.some((post) => post.ts === ts)) continue;
      workspace.post({ channel: String(request.args.channel_id), user: id!, ts: ts!, text: unquote(quote!.replace(/\n$/, "")), ...(parent && parent !== ts ? { threadTs: parent } : {}) });
    }
  }
  for (const { request, said } of answers) {
    const next = /cursor: `([^`]+)`/.exec(said.pagination_info)?.[1];
    const older = next && atob(next).replace(/^next_ts:(\d+)(\d{6})$/, "$1.$2");
    const parent = request.tool === "slack_read_thread" ? String(request.args.message_ts) : undefined;
    if (older && !workspace.posts.some((post) => post.ts === older)) workspace.post({ channel: String(request.args.channel_id), user: "U0PERSON1", ts: older, text: "older", ...(parent ? { threadTs: parent } : {}) });
  }
}

test.each([["thread-replies"], ["thread-single"], ["thread-page-1", "thread-page-2", "thread-page-3"], ["channel-history"], ["channel-dm"], ["channel-empty"], ["channel-page-1", "channel-page-2", "channel-page-3"]].map((names) => [names.join(", "), names] as const))("the fake workspace answers %s as Slack did", (_, names) => {
  const workspace = slackWorkspace();
  loadReads(workspace, names);
  for (const name of names) {
    const { request } = recordedAnswer(name);
    expect(workspace.answer(request.tool, request.args).content[0]!.text).toBe(recordedText(name).content[0]!.text);
  }
});

test.each([["profile"], ["profile-missing"], ["thread-missing"], ["search-empty"]])("the fake workspace answers %s as Slack did", (name) => {
  const workspace = slackWorkspace();
  if (name === "profile") workspace.person("U0SAM", { name: "Sam Example", title: "Payments Engineer" });
  const { request } = recordedAnswer(name);
  const answer = workspace.answer(request.tool, request.args);
  expect([answer.content[0]!.text, !!answer.isError]).toEqual([recordedText(name).content[0]!.text, !!recordedText(name).isError]);
});

test.each([["search-public-page-1", ["search-public-page-1", "search-public-page-2"]], ["search-private", ["search-private"]]] as const)("the fake workspace answers %s as Slack did", (name, sources) => {
  const workspace = slackWorkspace();
  for (const source of sources) {
    const text = recordedText(source).content[0]!.text;
    load(workspace, text);
    const kinds = recordedAnswer(source).request.args.channel_types === "public_channel" ? "public" : "private";
    for (const block of (JSON.parse(text).results as string).split("### Result ").slice(1)) {
      const [, label, channel] = /^Channel: (#[^ ]+|DM) \(ID: ([A-Z0-9]+)\)$/m.exec(block)!;
      const members = /^Participants: (.*)$/m.exec(block)?.[1]?.match(/U[A-Z0-9]+/g);
      workspace.channel(channel!, label === "DM" ? { kind: "im", members: members! } : { kind: kinds, name: label!.slice(1) });
      const user = /^From: .*\(ID: ([UW][A-Z0-9]+)\)/m.exec(block)![1]!;
      const ts = /^Message_ts: (\S+)$/m.exec(block)![1]!;
      const threadTs = /thread_ts=([\d.]+)/.exec(block)?.[1];
      if (threadTs && threadTs !== ts) workspace.post({ channel: channel!, user: "U0PERSON1", ts: threadTs, text: "thread start" });
      workspace.post({ channel: channel!, user, ts, text: unquote(/^Text: \n((?:>.*\n)+)/m.exec(block)![1]!.replace(/\n$/, "")), ...(threadTs && threadTs !== ts ? { threadTs } : {}) });
      for (let reply = 1; reply <= Number(/^Reply count: (\d+)$/m.exec(block)?.[1] ?? 0); reply++) workspace.post({ channel: channel!, user: "U0PERSON1", ts: `${Number(ts.split(".")[0]) + reply}.000000`, text: "a reply", threadTs: ts });
    }
  }
  const { request } = recordedAnswer(name);
  const { after: _, ...args } = request.args;
  expect(JSON.parse(workspace.answer(request.tool, name === "search-private" ? args : request.args).content[0]!.text)).toEqual(JSON.parse(recordedText(name).content[0]!.text));
});

test("a channel without messages but also without its channel line fails", async () => {
  const read = slackReads(recorded(["channel-empty"], { "channel-empty": () => "" }));
  expect(await read.channel("C0CHECKOUT", "1", "2").catch((error) => error)).toEqual(unreadable("a channel read"));
});

test.each(["-03", "+0530", "ChST", "CET"])("reads times in a zone Slack writes as %s", async (zone) => {
  const history = await slackReads(recorded(["channel-history"], { "channel-history": (body) => body.replaceAll(" CET ===", ` ${zone} ===`) })).channel("C0INCIDENT", "1795423403", "1795513788.460319");
  expect(history.messages).toHaveLength(19);
  const thread = await slackReads(recorded(["thread-replies"], { "thread-replies": (body) => body.replace(/^Time: (.*) [A-Z]+$/gm, `Time: $1 ${zone}`) })).thread(recordedAnswer("thread-replies").request.args.channel_id as string, recordedAnswer("thread-replies").request.args.message_ts as string);
  expect(thread.length).toBeGreaterThan(1);
});

function searchAt(now: number, tracked: string[] = [], stateDir = temp.make("search-")) {
  return { stateDir, poll: mentionSearch({ ownerId, ignoredUsers: [], stateDir, now: () => now, keptFor: 3 * 86_400_000, polling: () => true, track: (found) => tracked.push(...found.map((hit) => hit.ts)) }) };
}

const privateSearch = { "private_channel,im,mpim": recordedText("search-private"), public_channel: recordedText("search-empty") };
const answersPrivate = { ready: async () => undefined, intact: () => true, call: async (_: string, args: Record<string, unknown>) => ({ text: privateSearch[args.channel_types as keyof typeof privateSearch].content.map((part) => part.text).join("") }) };

test.each([
  ["resumes from its first minute once the gateway works", new Error("Cannot reach the MCP gateway at http://127.0.0.1:9: refused"), ["1795513900.001400"]],
  ["starts from its own minute once a missing gateway key arrives", new NoGatewayKey("This machine has no MCP gateway key."), []],
] as const)("a first search that cannot open the gateway %s", async (_, error, expected) => {
  const first = searchAt(1_795_514_700_000);
  expect(await first.poll({ ready: () => Promise.reject(error), intact: () => true, call: () => Promise.reject(new Error("no call")) }).catch((failed) => failed)).toBe(error);
  const tracked: string[] = [];
  await searchAt(1_795_515_300_000, tracked, first.stateDir).poll(answersPrivate);
  expect(tracked).toEqual([...expected]);
});

test("the search tracks no hit older than its place, even when Slack returns one", async () => {
  const tracked: string[] = [];
  await searchAt(1_795_514_400_000, tracked).poll(answersPrivate);
  expect(tracked).toEqual(["1795513900.001400", "1795513700.001600"]);
});

const pagedPrivate = (failing: Error) => {
  const firstPage = JSON.parse(recordedText("search-private").content[0]!.text);
  const withMore = JSON.stringify({ ...firstPage, pagination_info: JSON.parse(recordedText("search-public-page-1").content[0]!.text).pagination_info });
  return {
    ready: async () => undefined,
    intact: () => true,
    call: async (_: string, args: Record<string, unknown>) => {
      if (args.channel_types === "public_channel") return { text: recordedText("search-empty").content[0]!.text };
      if (args.cursor) throw failing;
      return { text: withMore };
    },
  };
};

test("the search tracks nothing when a later page fails", async () => {
  const failing = new Error("slack slack_search_public_and_private: execution_failed: ratelimited");
  const tracked: string[] = [];
  expect(await searchAt(1_795_514_400_000, tracked).poll(pagedPrivate(failing)).catch((error) => error)).toBe(failing);
  expect(tracked).toEqual([]);
});

test("a public mention waits while the private search fails, and is tracked once it works", async () => {
  const failing = new Error("slack slack_search_public_and_private: execution_failed: ratelimited");
  let privateWorks = false;
  const slack = {
    ready: async () => undefined,
    intact: () => true,
    call: async (_: string, args: Record<string, unknown>) => {
      if (args.channel_types === "public_channel" && args.cursor === undefined) return { text: recordedText("search-public-page-1").content[0]!.text };
      if (args.channel_types === "public_channel" && args.cursor === recordedAnswer("search-public-page-2").request.args.cursor) return { text: recordedText("search-public-page-2").content[0]!.text };
      if (args.channel_types === "public_channel") throw new Error(`unexpected cursor ${String(args.cursor)}`);
      if (!privateWorks) throw failing;
      return { text: recordedText("search-empty").content[0]!.text };
    },
  };
  const stateDir = temp.make("search-");
  const tracked: string[] = [];
  expect(await searchAt(1_795_514_400_000, tracked, stateDir).poll(slack).catch((error) => error)).toBe(failing);
  expect(tracked).toEqual([]);
  privateWorks = true;
  await searchAt(1_795_514_520_000, tracked, stateDir).poll(slack);
  expect(tracked).toEqual(["1795513920.001100", "1795513800.001200", "1795513650.001300"]);
});
