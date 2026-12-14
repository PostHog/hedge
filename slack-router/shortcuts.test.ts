import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SQL } from "bun";
import { homeClick, messageShortcut, reactionAdded, threadSuggestion, viewSubmission } from "./fake-slack.ts";
import { t3PairLink } from "./home.ts";
import { threadQueryLimits, threadQueryMs } from "./hub-connection.ts";
import { graceMs } from "./routes.ts";
import { connectPairedHub, startTestRouter, TestHub, type TestRouter } from "./test-hub.ts";

const folder = mkdtempSync(join(existsSync("/dev/shm") ? "/dev/shm" : tmpdir(), "slack-router-shortcuts-"));
let databases = 0;
afterAll(() => rmSync(folder, { recursive: true, force: true }));

const started: TestRouter[] = [];
const opened: SQL[] = [];
afterEach(async () => {
  for (const one of started.splice(0)) one.stop();
  for (const sql of opened.splice(0)) await sql.close();
});

const team = "T0000000001";
const person = { team, user: "U0000000001" };
const other = { team, user: "U0000000002" };
const stranger = { team, user: "U0000000003" };
const userOf = (index: number) => ({ team, user: `U${String(index).padStart(10, "0")}` });
const enterprise = "E0000000001";
const gridMember = { enterprise: { id: enterprise, name: "Grid" }, team: { id: team, domain: "test-team", enterprise_id: enterprise }, user: { id: person.user, team_id: enterprise } };
const gridRefusals: [string, Record<string, unknown>][] = [
  ["a Grid member whose org the payload does not name", { ...gridMember, enterprise: null }],
  ["a Grid member of another org", { ...gridMember, enterprise: { id: "E0000000009", name: "Other" } }],
  ["a workspace of another org than the payload's", { ...gridMember, team: { id: team, domain: "test-team", enterprise_id: "E0000000009" } }],
  ["a malformed org id", { ...gridMember, enterprise: { id: "e-1", name: "Grid" }, user: { id: person.user, team_id: "e-1" }, team: { id: team, domain: "test-team" } }],
];

const text = {
  offline: "Your Hedge hub is offline. Start your hub and try again.",
  older: "Update your Hedge hub with `hedge update` and set `slack.shortcuts` to this router's address, then try again.",
  unpaired: `Your hub is not paired yet. Run \`hedge slack-trigger pair\` on your Hedge hub to pair it, or <${t3PairLink}|pair it from T3 Code> in one click.`,
  expired: "This dialog expired. Close it and choose Send to Hedge thread again.",
  pairedAgain: "Your Hedge hub was paired again. Close this dialog and choose Send to Hedge thread again.",
};
const infoView = (title: string, body: string) => ({ type: "modal", title: { type: "plain_text", text: title }, close: { type: "plain_text", text: "Close" }, blocks: [{ type: "section", text: { type: "mrkdwn", text: body, verbatim: true } }] });

async function setup(settings: Parameters<typeof startTestRouter>[0] = {}) {
  const databaseUrl = `sqlite://${join(folder, `${(databases += 1)}.db`)}`;
  const one = await startTestRouter({ databaseUrl, ...settings });
  started.push(one);
  const database = new SQL(databaseUrl);
  opened.push(database);
  return { one, database };
}

const shortcutHub = async (one: TestRouter, who = person) => (await connectPairedHub(one, { ...who, writes: true, shortcuts: true })).hub;

type View = Record<string, unknown> & { title: Record<string, unknown> & { text: string }; private_metadata?: string; blocks: Record<string, unknown>[] };
const viewsOpened = (one: TestRouter) => one.slackApi.callsOf("views.open").map((call) => ({ trigger: call.args.trigger_id, view: JSON.parse(call.args.view ?? "{}") as View }));

let triggers = 0;
const freshTrigger = () => `${1_000_000_100_000 + (triggers += 1)}.1000000000001.0123456789abcdef0123456789abcdef`;

async function openShortcut(one: TestRouter, who = person, message: Record<string, unknown> = {}, secondsLater = 0) {
  const trigger = freshTrigger();
  expect((await one.slack.secondsLater(secondsLater).interact(messageShortcut(team, who.user, message, { trigger_id: trigger }))).status).toBe(200);
  const view = viewsOpened(one).at(-1)?.view;
  return { view, nonce: view?.private_metadata ?? "", trigger };
}

async function suggest(one: TestRouter, hub: TestHub, who: { user: string }, nonce: string, value: string, options: Record<string, unknown>[]) {
  const reply = one.slack.interact(threadSuggestion(team, who.user, nonce, value));
  const query = await hub.nextOf("list-threads");
  hub.send({ type: "threads-list", requestId: query.requestId, options });
  return { query, answer: await (await reply).json() };
}

async function submit(one: TestRouter, who: { user: string }, nonce: string, fields: Parameters<typeof viewSubmission>[3] = {}) {
  const response = await one.slack.interact(viewSubmission(team, who.user, nonce, fields));
  const body = await response.text();
  return { status: response.status, body: body === "" ? undefined : JSON.parse(body) };
}

const nextIsEventFor = async (one: TestRouter, hub: TestHub, who: { user: string }) => {
  const event = reactionAdded(team, who.user);
  await one.slack.send(event);
  expect((await hub.nextOf("event")).id).toBe(event.event_id);
};

let requests = 0;
async function write(hub: TestHub, id: string, action: Record<string, unknown>) {
  const requestId = `request-${(requests += 1)}`;
  hub.send({ type: "write", requestId, id, ...action });
  const { type: _type, requestId: answered, ...written } = await hub.nextOf("written");
  expect(answered).toBe(requestId);
  return written;
}

describe("the hub's shortcut ability", () => {
  test("ready names shortcuts only for a hub that offered both writes and shortcuts", async () => {
    const { one } = await setup();
    expect((await connectPairedHub(one, { ...person, writes: true, shortcuts: true })).first).toEqual({ type: "ready", claims: true, writes: true, agentReactions: true, status: true, shortcuts: true });
    expect((await connectPairedHub(one, { ...other, writes: true })).first).toEqual({ type: "ready", claims: true, writes: true, agentReactions: true, status: true });
    expect((await connectPairedHub(one, { ...stranger, shortcuts: true })).first).toEqual({ type: "ready", claims: true, writes: true });
  });

  test("a hub without shortcuts that sends a thread list is closed, like any frame it may not send", async () => {
    const { one } = await setup();
    const hub = (await connectPairedHub(one, { ...person, writes: true })).hub;
    hub.send({ type: "threads-list", requestId: "request-1", options: [] });
    expect((await hub.closed).code).toBe(1008);
  });

  test.each([
    ["more than 100 options", Array.from({ length: 101 }, (_, index) => ({ value: `env-1/thread-${index}`, label: `Thread ${index}` }))],
    ["a label over 75 characters", [{ value: "env-1/thread-1", label: "x".repeat(76) }]],
    ["a value over 150 characters", [{ value: "x".repeat(151), label: "Thread" }]],
    ["an empty value", [{ value: "", label: "Thread" }]],
    ["an empty label", [{ value: "env-1/thread-1", label: "" }]],
    ["a control character in a label", [{ value: "env-1/thread-1", label: "Fix\nthe build" }]],
    ["a control character in a value", [{ value: "env-1/\u0085thread-1", label: "Thread" }]],
    ["an extra key", [{ value: "env-1/thread-1", label: "Thread", description: "more" }]],
    ["a label that is not text", [{ value: "env-1/thread-1", label: 3 }]],
    ["a lone surrogate in a value", [{ value: "env-1/\ud83dthread-1", label: "Thread" }]],
    ["a lone surrogate in a label", [{ value: "env-1/thread-1", label: "Fix \ude80" }]],
    ["two options with the same value", [{ value: "env-1/thread-1", label: "One" }, { value: "env-1/thread-1", label: "Two" }]],
    ["options that are not a list", { value: "env-1/thread-1", label: "Thread" }],
  ])("a thread list with %s closes the socket", async (_case, options) => {
    const { one } = await setup();
    const hub = await shortcutHub(one);
    hub.send({ type: "threads-list", requestId: "request-1", options });
    expect((await hub.closed).code).toBe(1008);
  });

  test.each([
    ["three-byte", (index: number) => ({ value: `${String(index).padStart(3, "0")}${"漢".repeat(147)}`, label: "漢".repeat(75) }), 64 * 1024],
    ["four-byte", (index: number) => ({ value: `${String(index).padStart(2, "0")}${"🚀".repeat(74)}`, label: `${"🚀".repeat(37)}x` }), 40 * 1024],
  ])("a thread list of 100 options at their longest in %s characters fits one frame and reaches Slack whole", async (_case, optionOf, leastBytes) => {
    const { one } = await setup();
    const hub = await shortcutHub(one);
    const { nonce } = await openShortcut(one);
    const options = Array.from({ length: 100 }, (_, index) => optionOf(index));
    expect(options.every((option) => option.value.length === 150 && option.label.length === 75)).toBe(true);
    expect(Buffer.byteLength(JSON.stringify({ type: "threads-list", requestId: "x".repeat(36), options }))).toBeGreaterThan(leastBytes);
    const { answer } = await suggest(one, hub, person, nonce, "", options);
    expect((answer as { options: { value: string }[] }).options.map((option) => option.value)).toEqual(options.map((option) => option.value));
    await nextIsEventFor(one, hub, person);
  });

  test("a thread list with a malformed request id closes the socket", async () => {
    const { one } = await setup();
    const hub = await shortcutHub(one);
    hub.send({ type: "threads-list", requestId: "bad id", options: [] });
    expect((await hub.closed).code).toBe(1008);
  });
});

describe("the Send to Hedge thread shortcut", () => {
  test("an unsigned request gets 401, and a payload that is not JSON gets 400, before any modal opens", async () => {
    const { one } = await setup();
    await shortcutHub(one);
    expect((await one.slack.interactUnsigned(messageShortcut(team, person.user))).status).toBe(401);
    expect((await one.slack.interact("{not json")).status).toBe(400);
    expect(viewsOpened(one)).toEqual([]);
  });

  test("tells an unpaired person, a person whose hub is offline and a person whose hub is too old what to do, in a modal that cannot submit", async () => {
    const { one } = await setup();
    const offline = await shortcutHub(one, other);
    await offline.close();
    await connectPairedHub(one, { ...stranger, writes: true });
    for (const who of [person, other, stranger]) await openShortcut(one, who);
    expect(viewsOpened(one).map(({ view }) => view)).toEqual([infoView("Hedge", text.unpaired), infoView("Hedge", text.offline), infoView("Hedge", text.older)]);
  });

  test("opens the thread picker for a hub that takes shortcuts, with the message as plain text and a random key in place of the message", async () => {
    const { one } = await setup();
    await shortcutHub(one);
    const message = "*Deploy* is red <!channel>\n\n<@U0000000099> see `make test` and <https://evil.example|this>";
    const { view, nonce, trigger } = await openShortcut(one, person, { text: message });
    expect(viewsOpened(one)[0]?.trigger).toBe(trigger);
    expect(nonce).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(view).toEqual({
      type: "modal",
      callback_id: "hedge_route_to_thread",
      private_metadata: nonce,
      title: { type: "plain_text", text: "Send to Hedge thread" },
      submit: { type: "plain_text", text: "Send" },
      close: { type: "plain_text", text: "Cancel" },
      blocks: [
        { type: "context", elements: [{ type: "plain_text", text: "*Deploy* is red <!channel> <@U0000000099> see `make test` and <https://evil.example|this>", emoji: false }] },
        { type: "input", block_id: "hedge_target_block", label: { type: "plain_text", text: "Open T3 Code thread" }, element: { type: "external_select", action_id: "hedge_target_thread", min_query_length: 0, placeholder: { type: "plain_text", text: "Search open threads..." } } },
        {
          type: "input",
          block_id: "hedge_instruction_block",
          optional: true,
          label: { type: "plain_text", text: "Instructions" },
          element: { type: "plain_text_input", action_id: "hedge_instruction", multiline: true, max_length: 3000, placeholder: { type: "plain_text", text: "Optional: what should this thread do with the message?" } },
        },
      ],
    });
    expect(view?.title.text.length).toBeLessThanOrEqual(24);
    expect(JSON.stringify(view)).not.toContain("mrkdwn");
  });

  test("previews a long message in at most 140 characters, and a message without text as such", async () => {
    const { one } = await setup();
    await shortcutHub(one);
    const preview = async (message: Record<string, unknown>) => ((await openShortcut(one, person, message)).view?.blocks[0]?.elements as { text: string }[])[0]?.text;
    expect(await preview({ text: "y".repeat(500) })).toBe(`${"y".repeat(137)}...`);
    expect(await preview({ text: "" })).toBe("Selected message (no text)");
    expect(await preview({ text: undefined })).toBe("Selected message (no text)");
    expect(await preview({ text: " \n\t " })).toBe("Selected message (no text)");
  });

  test.each([
    ["another workspace", { team: { id: "T0000000009", domain: "other" } }],
    ["an enterprise install", { is_enterprise_install: true }],
    ["a Slack Connect member", { user: { id: person.user, team_id: "T0000000009" } }],
    ["no user", { user: { team_id: team } }],
    ["no trigger", { trigger_id: "" }],
    ["a channel that is no channel id", { channel: { id: "X0000000001" } }],
    ["a channel id with a space", { channel: { id: "C000 0001" } }],
    ["no channel", { channel: undefined }],
    ["no message", { message: undefined }],
    ["a malformed message ts", { message: { text: "hi", ts: "1700000000" } }],
    ["a thread after its reply", { message: { text: "hi", ts: "1700000000.000100", thread_ts: "1700000001.000100" } }],
    ["a malformed thread ts", { message: { text: "hi", ts: "1700000000.000100", thread_ts: "yesterday" } }],
    ...gridRefusals,
  ])("refuses a shortcut from %s with 400 and opens nothing", async (_case, overrides) => {
    const { one } = await setup();
    await shortcutHub(one);
    expect((await one.slack.interact(messageShortcut(team, person.user, {}, overrides))).status).toBe(400);
    expect(viewsOpened(one)).toEqual([]);
  });

  test("answers Slack within its budget when views.open hangs, and keeps the key, since Slack may still open the modal", async () => {
    const { one } = await setup();
    const hub = await shortcutHub(one);
    const held = one.slackApi.holdBot("views.open");
    const answer = one.slack.interact(messageShortcut(team, person.user));
    await held.callArrived;
    one.clock.advance(2_500);
    expect((await answer).status).toBe(200);
    held.release();
    const nonce = viewsOpened(one)[0]?.view.private_metadata ?? "";
    expect((await suggest(one, hub, person, nonce, "", [{ value: "env-1/thread-1", label: "One" }])).answer).toEqual({ options: [{ text: { type: "plain_text", text: "One", emoji: true }, value: "env-1/thread-1" }] });
    expect((await submit(one, person, nonce)).status).toBe(200);
    expect((await hub.nextOf("event")).id).toBe("shortcut:V0000000002");
  });

  test.each([
    ["a server error", { ok: false, error: "internal_error" }, 500],
    ["an internal error", { ok: false, error: "internal_error" }, 200],
    ["a fatal error", { ok: false, error: "fatal_error" }, 200],
  ])("keeps the key after %s from views.open, since Slack may have opened the modal", async (_case, body, status) => {
    const { one } = await setup();
    const hub = await shortcutHub(one);
    one.slackApi.answerBot("views.open", body, status);
    const { nonce } = await openShortcut(one);
    expect((await suggest(one, hub, person, nonce, "", [])).answer).toEqual({ options: [] });
    expect((await submit(one, person, nonce)).status).toBe(200);
    expect((await hub.nextOf("event")).id).toBe("shortcut:V0000000002");
  });

  test.each([
    ["an expired trigger", { ok: false, error: "expired_trigger_id" }, 200, undefined],
    ["Slack's rate limit", { ok: false, error: "ratelimited" }, 429, { "retry-after": "1" }],
  ])("forgets the key after %s, since Slack opened no modal", async (_case, body, status, headers) => {
    const { one } = await setup();
    const hub = await shortcutHub(one);
    one.slackApi.answerBot("views.open", body, status, headers);
    const { nonce } = await openShortcut(one);
    expect(await (await one.slack.interact(threadSuggestion(team, person.user, nonce, ""))).json()).toEqual({ options: [] });
    expect((await submit(one, person, nonce)).body).toEqual({ response_action: "update", view: infoView("Expired", text.expired) });
    await nextIsEventFor(one, hub, person);
  });

  test("opens at most 12 modals a minute for one person, paired or not, and leaves others their own", async () => {
    const { one } = await setup();
    await shortcutHub(one, other);
    for (let count = 0; count < 13; count += 1) await openShortcut(one, person, {}, count);
    expect(viewsOpened(one)).toHaveLength(12);
    await openShortcut(one, other);
    expect(viewsOpened(one)).toHaveLength(13);
    one.clock.advance(60_000);
    await openShortcut(one, person);
    expect(viewsOpened(one)).toHaveLength(14);
  });

  test.each([
    ["the seconds it names", "7", 7_000],
    ["at most 2 minutes", "9999", 120_000],
    ["at most 2 minutes for seven digits", "1000000", 120_000],
    ["at most 2 minutes for huge retry values", "9".repeat(400), 120_000],
    ["5 seconds when it names none", undefined, 5_000],
    ["5 seconds when it names no whole seconds", "soon", 5_000],
  ])("after Slack's rate limit, opens no modal for anyone for %s", async (_case, retryAfter, waitMs) => {
    const { one } = await setup();
    one.slackApi.answerBot("views.open", { ok: false, error: "ratelimited" }, 429, retryAfter === undefined ? undefined : { "retry-after": retryAfter });
    await openShortcut(one, person);
    expect(viewsOpened(one)).toHaveLength(1);
    await openShortcut(one, other);
    one.clock.advance(waitMs - 1);
    await openShortcut(one, stranger);
    expect(viewsOpened(one)).toHaveLength(1);
    one.clock.advance(1);
    await openShortcut(one, other);
    expect(viewsOpened(one)).toHaveLength(2);
  });

  test("takes a shortcut from a member of the workspace's Enterprise Grid org, whose team is the org", async () => {
    const { one } = await setup();
    const hub = await shortcutHub(one);
    expect((await one.slack.interact(messageShortcut(team, person.user, {}, gridMember))).status).toBe(200);
    const nonce = viewsOpened(one)[0]?.view.private_metadata ?? "";
    expect(nonce).toMatch(/^[A-Za-z0-9_-]{32}$/);
    const reply = one.slack.interact(threadSuggestion(team, person.user, nonce, "", gridMember));
    const query = await hub.nextOf("list-threads");
    hub.send({ type: "threads-list", requestId: query.requestId, options: [{ value: "env-1/thread-1", label: "One" }] });
    expect(((await (await reply).json()) as { options: unknown[] }).options).toHaveLength(1);
    expect((await one.slack.interact(viewSubmission(team, person.user, nonce, {}, gridMember))).status).toBe(200);
    expect((await hub.nextOf("event")).id).toBe("shortcut:V0000000002");
  });
});

describe("the thread picker's search", () => {
  test("asks only the person's own hub, with the query cleaned, and gives Slack the hub's threads as options", async () => {
    const { one } = await setup();
    const hub = await shortcutHub(one);
    const theirs = await shortcutHub(one, other);
    const { nonce } = await openShortcut(one);
    const { query, answer } = await suggest(one, hub, person, nonce, "  fix\nthe\u0000build  ", [
      { value: "env-1/thread-1", label: "Fix the build" },
      { value: "env-1/thread-2", label: "Release notes :tada:" },
    ]);
    expect(query).toEqual({ type: "list-threads", requestId: expect.stringMatching(/^[A-Za-z0-9_.:-]{1,64}$/), query: "fix the build" });
    expect(answer).toEqual({
      options: [
        { text: { type: "plain_text", text: "Fix the build", emoji: true }, value: "env-1/thread-1" },
        { text: { type: "plain_text", text: "Release notes :tada:", emoji: true }, value: "env-1/thread-2" },
      ],
    });
    await nextIsEventFor(one, theirs, other);
    expect((await suggest(one, hub, person, nonce, "x".repeat(500), [])).query.query).toBe("x".repeat(200));
  });

  test("fails closed with no options for another person's key, an unknown key, another field, another workspace or an enterprise install, and asks no hub", async () => {
    const { one } = await setup();
    const hub = await shortcutHub(one);
    const theirs = await shortcutHub(one, other);
    const { nonce } = await openShortcut(one);
    const refused = [
      threadSuggestion(team, other.user, nonce, ""),
      threadSuggestion(team, person.user, "unknown-key", ""),
      threadSuggestion(team, person.user, nonce, "", { action_id: "another_field" }),
      threadSuggestion(team, person.user, nonce, "", { team: { id: "T0000000009" } }),
      threadSuggestion(team, person.user, nonce, "", { is_enterprise_install: true }),
      threadSuggestion(team, person.user, nonce, "", { user: { id: person.user, team_id: "T0000000009" } }),
      threadSuggestion(team, person.user, nonce, "", { view: { type: "home", callback_id: "hedge_route_to_thread", private_metadata: nonce } }),
      ...gridRefusals.map(([, overrides]) => threadSuggestion(team, person.user, nonce, "", overrides)),
    ];
    for (const payload of refused) expect(await (await one.slack.interact(payload)).json()).toEqual({ options: [] });
    await nextIsEventFor(one, hub, person);
    await nextIsEventFor(one, theirs, other);
  });

  test("gives no options when the hub does not answer in time, and ignores its late answer without closing it", async () => {
    const { one } = await setup();
    const hub = await shortcutHub(one);
    const { nonce } = await openShortcut(one);
    const reply = one.slack.interact(threadSuggestion(team, person.user, nonce, "build"));
    const late = await hub.nextOf("list-threads");
    one.clock.advance(threadQueryMs);
    expect(await (await reply).json()).toEqual({ options: [] });
    hub.send({ type: "threads-list", requestId: late.requestId, options: [{ value: "env-1/thread-1", label: "Fix the build" }] });
    hub.send({ type: "threads-list", requestId: "never-asked", options: [] });
    expect((await suggest(one, hub, person, nonce, "", [{ value: "env-1/thread-2", label: "Another" }])).answer).toEqual({ options: [{ text: { type: "plain_text", text: "Another", emoji: true }, value: "env-1/thread-2" }] });
  });

  test("gives no options when the hub disconnects during a search, or is not connected", async () => {
    const { one } = await setup();
    const hub = await shortcutHub(one);
    const { nonce } = await openShortcut(one);
    const reply = one.slack.interact(threadSuggestion(team, person.user, nonce, "build"));
    await hub.nextOf("list-threads");
    await hub.close();
    expect(await (await reply).json()).toEqual({ options: [] });
    expect(await (await one.slack.interact(threadSuggestion(team, person.user, nonce, "build"))).json()).toEqual({ options: [] });
  });

  test("keeps two searches per hub and twenty across the router, answers one more at once with no options and asks no hub, and takes a new search once one ends", async () => {
    const { one } = await setup();
    const people = Array.from({ length: threadQueryLimits.app / threadQueryLimits.perSocket + 1 }, (_, index) => userOf(index + 10));
    const hubs: TestHub[] = [];
    const nonces: string[] = [];
    for (const who of people) {
      hubs.push(await shortcutHub(one, who));
      nonces.push((await openShortcut(one, who)).nonce);
    }
    const ask = (index: number, value: string) => one.slack.interact(threadSuggestion(team, people[index]?.user ?? "", nonces[index] ?? "", value));
    const first = hubs[0] as TestHub;
    const oldestReply = ask(0, "a");
    const oldest = await first.nextOf("list-threads");
    const replies = [ask(0, "b")];
    await first.nextOf("list-threads");
    expect(await (await ask(0, "c")).json()).toEqual({ options: [] });
    await nextIsEventFor(one, first, people[0] ?? person);
    for (const [index, hub] of hubs.slice(1, -1).entries()) {
      for (const value of ["a", "b"]) {
        replies.push(ask(index + 1, value));
        await hub.nextOf("list-threads");
      }
    }
    const lastIndex = people.length - 1;
    const last = hubs[lastIndex] as TestHub;
    expect(await (await ask(lastIndex, "a")).json()).toEqual({ options: [] });
    await nextIsEventFor(one, last, people[lastIndex] ?? person);
    first.send({ type: "threads-list", requestId: oldest.requestId, options: [{ value: "env-1/thread-1", label: "One" }] });
    expect(await (await oldestReply).json()).toEqual({ options: [{ text: { type: "plain_text", text: "One", emoji: true }, value: "env-1/thread-1" }] });
    const newestReply = ask(0, "d");
    const newest = await first.nextOf("list-threads");
    expect(newest.query).toBe("d");
    first.send({ type: "threads-list", requestId: newest.requestId, options: [] });
    expect(await (await newestReply).json()).toEqual({ options: [] });
    one.clock.advance(threadQueryMs);
    const answers = await Promise.all(replies.map(async (reply) => (await (await reply).json()) as { options: unknown[] }));
    expect(answers.map((answer) => answer.options.length)).toEqual(Array.from({ length: 19 }, () => 0));
  });

  test("cuts a search before a character it would split in two", async () => {
    const { one } = await setup();
    const hub = await shortcutHub(one);
    const { nonce } = await openShortcut(one);
    expect((await suggest(one, hub, person, nonce, `${"x".repeat(199)}🚀`, [])).query.query).toBe("x".repeat(199));
  });

  test("asks no hub of a newer pairing for a modal that an earlier pairing opened", async () => {
    const { one } = await setup();
    await shortcutHub(one);
    const { nonce } = await openShortcut(one);
    const newer = (await connectPairedHub(one, { ...person, generation: 2, writes: true, shortcuts: true })).hub;
    expect(await (await one.slack.interact(threadSuggestion(team, person.user, nonce, ""))).json()).toEqual({ options: [] });
    await nextIsEventFor(one, newer, person);
  });
});

describe("pending shortcuts", () => {
  test("keep ten open modals per person and forget the oldest after that", async () => {
    const { one } = await setup();
    const hub = await shortcutHub(one);
    const nonces: string[] = [];
    for (let count = 0; count < 11; count += 1) nonces.push((await openShortcut(one, person, {}, count)).nonce);
    expect(await (await one.slack.interact(threadSuggestion(team, person.user, nonces[0] ?? "", ""))).json()).toEqual({ options: [] });
    expect((await suggest(one, hub, person, nonces[1] ?? "", "", [])).answer).toEqual({ options: [] });
    expect((await submit(one, person, nonces[0] ?? "")).body).toEqual({ response_action: "update", view: infoView("Expired", text.expired) });
    expect((await submit(one, person, nonces[10] ?? "", { viewId: "V0000000010" })).status).toBe(200);
  });

  test("keep at most 4,000,000 characters of messages across the router and forget the oldest after that", async () => {
    const { one } = await setup();
    const people = Array.from({ length: 11 }, (_, index) => userOf(index + 200));
    const nonces: string[] = [];
    for (const who of people) {
      await shortcutHub(one, who);
      for (let count = 0; count < (who === people.at(-1) ? 1 : 10); count += 1) nonces.push((await openShortcut(one, who, { text: "m".repeat(40_000) }, count)).nonce);
    }
    expect((await submit(one, people[0] ?? person, nonces[0] ?? "", { viewId: "V0000000200" })).body).toEqual({ response_action: "update", view: infoView("Expired", text.expired) });
    expect((await submit(one, people[0] ?? person, nonces[1] ?? "", { viewId: "V0000000201" })).status).toBe(200);
  });

  test("keep 500 open modals across the router and forget the oldest after that", async () => {
    const { one } = await setup();
    const people = Array.from({ length: 51 }, (_, index) => userOf(index + 100));
    const nonces: string[] = [];
    for (const who of people) {
      await shortcutHub(one, who);
      for (let count = 0; count < (who === people.at(-1) ? 1 : 10); count += 1) nonces.push((await openShortcut(one, who, {}, count)).nonce);
    }
    expect((await submit(one, people[0] ?? person, nonces[0] ?? "", { viewId: "V0000000100" })).body).toEqual({ response_action: "update", view: infoView("Expired", text.expired) });
    expect((await submit(one, people[0] ?? person, nonces[1] ?? "", { viewId: "V0000000101" })).status).toBe(200);
  });

  test("expire after 30 minutes", async () => {
    const { one } = await setup();
    const hub = await shortcutHub(one);
    const { nonce } = await openShortcut(one);
    one.clock.advance(30 * 60_000 - 1);
    expect((await suggest(one, hub, person, nonce, "", [])).answer).toEqual({ options: [] });
    one.clock.advance(1);
    expect(await (await one.slack.interact(threadSuggestion(team, person.user, nonce, ""))).json()).toEqual({ options: [] });
    expect((await submit(one, person, nonce)).body).toEqual({ response_action: "update", view: infoView("Expired", text.expired) });
  });
});

describe("sending the message to a thread", () => {
  test("delivers the message verbatim with the chosen thread and instructions, and closes the modal", async () => {
    const { one } = await setup();
    const hub = await shortcutHub(one);
    const message = `${"```ts\nconst a = `x`;\n```\n> *quote* <@U0000000099> _it_ ~no~\n".repeat(100)}end`;
    expect(message.length).toBeGreaterThan(3_000);
    const { nonce } = await openShortcut(one, person, { text: message, thread_ts: "1699999999.000100" });
    expect(nonce.length).toBeLessThan(3_000);
    expect(await submit(one, person, nonce, { viewId: "V0000000002", target: "env-1/thread-1", instruction: "  Fix this  " })).toEqual({ status: 200, body: undefined });
    expect(await hub.nextOf("event")).toEqual({
      type: "event",
      id: "shortcut:V0000000002",
      team,
      event: {
        type: "hedge_route_to_thread",
        team,
        user: person.user,
        channel: "C0000000001",
        ts: "1700000000.000100",
        thread_ts: "1699999999.000100",
        message: { text: message, user: "U0000000099" },
        target: "env-1/thread-1",
        instruction: "Fix this",
        submitted_at: Math.floor(one.clock.now() / 1000),
      },
    });
  });

  test("cuts a message over 40,000 characters and says so, and keeps a bot's id and no instruction when it is blank", async () => {
    const { one } = await setup();
    const hub = await shortcutHub(one);
    const { nonce } = await openShortcut(one, person, { text: "z".repeat(45_000), user: undefined, bot_id: "B0000000001" });
    expect((await submit(one, person, nonce, { instruction: " \n " })).status).toBe(200);
    const { event } = await hub.nextOf("event");
    expect(event).toMatchObject({ message: { text: "z".repeat(40_000), bot_id: "B0000000001", truncated: true } });
    expect(Object.keys(event.message as object).sort()).toEqual(["bot_id", "text", "truncated"]);
    expect(event.instruction).toBeUndefined();
    expect(event.thread_ts).toBeUndefined();
  });

  test("cuts a long message before a character it would split in two", async () => {
    const { one } = await setup();
    const hub = await shortcutHub(one);
    const { nonce } = await openShortcut(one, person, { text: `${"a".repeat(39_999)}🚀b` });
    expect((await submit(one, person, nonce)).status).toBe(200);
    expect((await hub.nextOf("event")).event).toMatchObject({ message: { text: "a".repeat(39_999), truncated: true } });
  });

  test("takes Slack's retry of a submission once", async () => {
    const { one } = await setup();
    const hub = await shortcutHub(one);
    const { nonce } = await openShortcut(one);
    expect((await submit(one, person, nonce)).status).toBe(200);
    one.clock.advance(1_000);
    expect(await submit(one, person, nonce)).toEqual({ status: 200, body: undefined });
    expect((await hub.nextOf("event")).id).toBe("shortcut:V0000000002");
    await nextIsEventFor(one, hub, person);
  });

  test("refuses another person's key and leaves it for its owner", async () => {
    const { one } = await setup();
    const hub = await shortcutHub(one);
    const theirs = await shortcutHub(one, other);
    const { nonce } = await openShortcut(one);
    expect((await submit(one, other, nonce)).body).toEqual({ response_action: "update", view: infoView("Expired", text.expired) });
    await nextIsEventFor(one, theirs, other);
    expect((await submit(one, person, nonce)).status).toBe(200);
    expect((await hub.nextOf("event")).id).toBe("shortcut:V0000000002");
  });

  test("asks for a thread when none is picked, and for shorter instructions past 3000 characters", async () => {
    const { one } = await setup();
    const hub = await shortcutHub(one);
    const { nonce } = await openShortcut(one);
    for (const target of [null, "", "env-1/\nthread", "x".repeat(151)]) expect((await submit(one, person, nonce, { target })).body).toEqual({ response_action: "errors", errors: { hedge_target_block: "Pick an open thread." } });
    expect((await submit(one, person, nonce, { instruction: "x".repeat(3_001) })).body).toEqual({ response_action: "errors", errors: { hedge_instruction_block: "Keep the instructions to 3000 characters." } });
    expect((await submit(one, person, nonce, { instruction: "x".repeat(3_000) })).status).toBe(200);
    expect((await hub.nextOf("event")).event).toMatchObject({ instruction: "x".repeat(3_000) });
  });

  test.each([
    ["another workspace", { team: { id: "T0000000009" } }],
    ["an enterprise install", { is_enterprise_install: true }],
    ["a Slack Connect member", { user: { id: person.user, team_id: "T0000000009" } }],
    ["a malformed view id", { view: { ...viewSubmission(team, person.user, "").view, id: "V 1" } }],
    ["another modal", { view: { ...viewSubmission(team, person.user, "").view, callback_id: "another" } }],
  ])("refuses a submission from %s with 400", async (_case, overrides) => {
    const { one } = await setup();
    const hub = await shortcutHub(one);
    const { nonce } = await openShortcut(one);
    const payload = viewSubmission(team, person.user, nonce, {}, overrides);
    if ("view" in overrides) payload.view.private_metadata = nonce;
    expect((await one.slack.interact(payload)).status).toBe(400);
    await nextIsEventFor(one, hub, person);
  });

  test("buffers a submission while the hub is briefly away, and says the hub is offline after the grace period", async () => {
    const { one } = await setup();
    const hub = await shortcutHub(one);
    const first = await openShortcut(one);
    const second = await openShortcut(one, person, {}, 1);
    await hub.close();
    expect((await submit(one, person, first.nonce, { viewId: "V0000000011" })).status).toBe(200);
    const back = await shortcutHub(one);
    expect((await back.nextOf("event")).id).toBe("shortcut:V0000000011");
    await back.close();
    one.clock.advance(graceMs);
    expect((await submit(one, person, second.nonce, { viewId: "V0000000012" })).body).toEqual({ response_action: "update", view: infoView("Hedge", text.offline) });
  });

  test("says to update the hub when an older hub of the same pairing took over since the modal opened", async () => {
    const { one } = await setup();
    await shortcutHub(one);
    const { nonce } = await openShortcut(one);
    await connectPairedHub(one, { ...person, writes: true });
    expect((await submit(one, person, nonce)).body).toEqual({ response_action: "update", view: infoView("Hedge", text.older) });
  });

  test.each([
    ["a newer hub", true],
    ["an older hub", false],
  ])("says the hub was paired again when %s of a newer pairing took over since the modal opened, and sends it nothing", async (_case, shortcuts) => {
    const { one } = await setup();
    await shortcutHub(one);
    const { nonce } = await openShortcut(one);
    const newer = (await connectPairedHub(one, { ...person, generation: 2, writes: true, shortcuts })).hub;
    expect((await submit(one, person, nonce)).body).toEqual({ response_action: "update", view: infoView("Hub paired again", text.pairedAgain) });
    expect((await submit(one, person, nonce, { viewId: "V0000000003" })).body).toEqual({ response_action: "update", view: infoView("Expired", text.expired) });
    await nextIsEventFor(one, newer, person);
  });

  test("drops a buffered submission when a newer pairing connects, so its hub never gets the message", async () => {
    const { one } = await setup();
    const hub = await shortcutHub(one);
    const { nonce } = await openShortcut(one);
    await hub.close();
    expect((await submit(one, person, nonce)).status).toBe(200);
    const newer = (await connectPairedHub(one, { ...person, generation: 2, writes: true, shortcuts: true })).hub;
    await nextIsEventFor(one, newer, person);
  });

  test("keeps a buffered submission from an older hub of the same pairing, which can neither get nor ack it, for the next hub that takes shortcuts", async () => {
    const { one } = await setup();
    const hub = await shortcutHub(one);
    const { nonce } = await openShortcut(one);
    await hub.close();
    expect((await submit(one, person, nonce)).status).toBe(200);
    const older = (await connectPairedHub(one, { ...person, writes: true })).hub;
    older.ack("shortcut:V0000000002");
    await nextIsEventFor(one, older, person);
    await older.close();
    const back = await shortcutHub(one);
    expect((await back.nextOf("event")).id).toBe("shortcut:V0000000002");
  });
});

describe("writes for a sent message", () => {
  const sent = async () => {
    const ready = await setup({ allowVisibleReplies: true });
    const hub = await shortcutHub(ready.one);
    await ready.database`UPDATE user_settings SET visible_replies = 1`;
    const { nonce } = await openShortcut(ready.one, person, { thread_ts: "1699999999.000100" });
    await submit(ready.one, person, nonce);
    const { id } = await hub.nextOf("event");
    hub.claim(id);
    expect(await hub.nextOf("claimed")).toEqual({ type: "claimed", id, granted: true });
    return { ...ready, hub, id };
  };

  test("may only be private: an ephemeral note goes in the message's thread, and every other write is denied without asking Slack", async () => {
    const { one, hub, id, database } = await sent();
    expect(await database`SELECT id FROM marks`).toEqual([]);
    expect(await database`SELECT id FROM shortcut_marks`).toEqual([{ id }]);
    for (const action of [{ action: "post", text: "hi" }, { action: "status", statusKey: "a".repeat(32), text: "hi" }, { action: "react", emoji: "eyes" }, { action: "unreact", emoji: "eyes" }, { action: "agent-react", emoji: "rocket" }]) expect(await write(hub, id, action)).toEqual({ ok: false, code: "denied" });
    expect(one.slackApi.botCalls.filter((call) => !["auth.test", "views.open"].includes(call.method))).toEqual([]);
    expect(await write(hub, id, { action: "ephemeral", parts: [{ text: "Sent to your thread" }] })).toEqual({ ok: true });
    expect(one.slackApi.callsOf("chat.postEphemeral").map((call) => call.args)).toEqual([{ channel: "C0000000001", user: person.user, text: "Sent to your thread", thread_ts: "1699999999.000100", unfurl_links: "false", unfurl_media: "false", link_names: "false", parse: "none" }]);
  });

  test("takes neither a Mute button on its private note nor an unmute, and asks Slack nothing for them", async () => {
    const { one, hub, id } = await sent();
    expect(await write(hub, id, { action: "ephemeral", parts: [{ text: "Sent to your thread" }], muteButton: true })).toEqual({ ok: false, code: "denied" });
    expect(await write(hub, id, { action: "unmute", unmuteKey: "b".repeat(32) })).toEqual({ ok: false, code: "denied" });
    expect(one.slackApi.botCalls.filter((call) => !["auth.test", "views.open"].includes(call.method))).toEqual([]);
  });

  test("falls back to a direct message when the bot is not in the channel", async () => {
    const { one, hub, id } = await sent();
    one.slackApi.answerBot("chat.postEphemeral", { ok: false, error: "not_in_channel" });
    expect(await write(hub, id, { action: "ephemeral", parts: [{ text: "Sent to your thread" }] })).toEqual({ ok: true });
    expect(one.slackApi.callsOf("chat.postMessage").map((call) => [call.args.channel, call.args.text])).toEqual([[person.user, "Sent to your thread\n_Invite Hedge to that channel for in-channel feedback._"]]);
  });

  test("counts opened pickers and sent messages, and logs no message text or search", async () => {
    const { one } = await setup();
    const reach = await shortcutHub(one);
    const { nonce } = await openShortcut(one, person, { text: "a private message" });
    await suggest(one, reach, person, nonce, "private search", [{ value: "env-1/private-thread", label: "Private thread" }]);
    await submit(one, person, nonce, { instruction: "private instruction" });
    await reach.nextOf("event");
    one.clock.advance(60 * 60_000);
    const [hour] = one.logs.map((line) => JSON.parse(line) as { received: Record<string, number>; writes: Record<string, number> });
    expect([hour?.received.hedge_route_to_thread, hour?.writes["shortcut picker"]]).toEqual([1, 1]);
    expect(one.logs.join("\n")).not.toMatch(/private/);
  });

  test("refuses shortcut claims from a replacement pairing and refuses claims and writes from a hub without shortcut support", async () => {
    const { one } = await setup();
    const first = await connectPairedHub(one, { ...person, generation: 1, writes: true, shortcuts: true });
    const { nonce } = await openShortcut(one);
    expect((await submit(one, person, nonce, { viewId: "V0000000091" })).status).toBe(200);
    await first.hub.nextOf("event");
    await first.hub.close();
    const olderSamePairing = await connectPairedHub(one, { ...person, generation: 1, writes: true });
    olderSamePairing.hub.send({ type: "claim", id: "shortcut:V0000000091" });
    expect(await olderSamePairing.hub.nextOf("claimed")).toEqual({ type: "claimed", id: "shortcut:V0000000091", granted: false });
    expect(await write(olderSamePairing.hub, "shortcut:V0000000091", { action: "ephemeral", parts: [{ text: "no" }] })).toEqual({ ok: false, code: "denied" });
    await olderSamePairing.hub.close();
    const replaced = await connectPairedHub(one, { ...person, generation: 2, writes: true, shortcuts: true });
    replaced.hub.send({ type: "claim", id: "shortcut:V0000000091" });
    expect(await replaced.hub.nextOf("claimed")).toEqual({ type: "claimed", id: "shortcut:V0000000091", granted: false });
  });

  test("after re-pairing, reports the replacement and drops the key before checking missing fields", async () => {
    const { one } = await setup();
    await shortcutHub(one);
    const { nonce } = await openShortcut(one);
    await connectPairedHub(one, { ...person, generation: 2, writes: true, shortcuts: true });
    expect((await submit(one, person, nonce, { target: "" })).body).toEqual({ response_action: "update", view: infoView("Hub paired again", text.pairedAgain) });
    expect((await submit(one, person, nonce, { target: "env-1/thread-1" })).body).toEqual({ response_action: "update", view: infoView("Expired", text.expired) });
  });

  test("keeps timed-out search slots held until the hub answers, then allows a new search", async () => {
    const { one } = await setup();
    const hub = await shortcutHub(one);
    const { nonce } = await openShortcut(one);
    const first = one.slack.interact(threadSuggestion(team, person.user, nonce, "one"));
    const second = one.slack.interact(threadSuggestion(team, person.user, nonce, "two"));
    const firstAsked = await hub.nextOf("list-threads");
    const secondAsked = await hub.nextOf("list-threads");
    one.clock.advance(2_200);
    expect(await (await first).json()).toEqual({ options: [] });
    expect(await (await second).json()).toEqual({ options: [] });
    expect(await (await one.slack.interact(threadSuggestion(team, person.user, nonce, "three"))).json()).toEqual({ options: [] });
    hub.send({ type: "threads-list", requestId: firstAsked.requestId, options: [] });
    hub.send({ type: "claim", id: "barrier" });
    await hub.nextOf("claimed");
    const fourth = await suggest(one, hub, person, nonce, "four", [{ value: "env-1/t4", label: "Four" }]);
    expect(fourth.query.query).toBe("four");
    expect(fourth.answer).toEqual({ options: [{ text: { type: "plain_text", text: "Four", emoji: true }, value: "env-1/t4" }] });
    hub.send({ type: "threads-list", requestId: secondAsked.requestId, options: [] });
  });

  test("releases abandoned timed-out search slots after 30 seconds and flags replacement even after the grace window", async () => {
    const { one } = await setup();
    const hub = await shortcutHub(one);
    const { nonce } = await openShortcut(one);
    const first = one.slack.interact(threadSuggestion(team, person.user, nonce, "one"));
    const second = one.slack.interact(threadSuggestion(team, person.user, nonce, "two"));
    await hub.nextOf("list-threads");
    await hub.nextOf("list-threads");
    one.clock.advance(2_200);
    await first;
    await second;
    expect(await (await one.slack.interact(threadSuggestion(team, person.user, nonce, "blocked"))).json()).toEqual({ options: [] });
    one.clock.advance(30_000);
    const recovered = await suggest(one, hub, person, nonce, "after", [{ value: "env-1/ok", label: "Ok" }]);
    expect(recovered.query.query).toBe("after");
    const newer = await connectPairedHub(one, { ...person, generation: 2, writes: true, shortcuts: true });
    await newer.hub.close();
    one.clock.advance(graceMs + 1);
    expect((await submit(one, person, nonce, { target: "" })).body).toEqual({ response_action: "update", view: infoView("Hub paired again", text.pairedAgain) });
    expect((await submit(one, person, nonce, { target: "env-1/ok" })).body).toEqual({ response_action: "update", view: infoView("Expired", text.expired) });
  });
});

describe("the interactivity endpoint", () => {
  test("still takes the App Home button after one signature check", async () => {
    const { one } = await setup({ allowVisibleReplies: true });
    await connectPairedHub(one, { ...person, writes: true });
    expect((await one.slack.interact(homeClick(team, person.user, "on", "1700000001.000001"))).status).toBe(200);
    expect((await one.slack.interactUnsigned(homeClick(team, person.user, "on", "1700000002.000001"))).status).toBe(401);
    expect((await one.slack.interact({ type: "view_closed" })).status).toBe(400);
  });
});
