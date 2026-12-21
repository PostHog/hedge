import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { directMessageIn, dmForwardClick, mentionIn, messageShortcut, reactionAdded, threadSuggestion, viewSubmission } from "./fake-slack.ts";
import { homeText, introText } from "./home.ts";
import { graceMs } from "./routes.ts";
import { arrivedAfter, connectPairedHub, pairThroughSlack, startTestRouter, type TestHub, type TestRouter } from "./test-hub.ts";
import type { ThreadOption } from "./wire.ts";

const folder = mkdtempSync(join(existsSync("/dev/shm") ? "/dev/shm" : tmpdir(), "slack-router-dm-forward-"));
let databases = 0;
afterAll(() => rmSync(folder, { recursive: true, force: true }));

const started: TestRouter[] = [];
afterEach(() => {
  for (const one of started.splice(0)) one.stop();
});

const team = "T0000000001";
const person = { team, user: "U0000000001" };
const other = { team, user: "U0000000002" };
const dmChannel = "D0000000001";
const sourceChannel = "C0000000009";
const sourceTs = "1700000000.000100";
const sharedAttachment = (overrides: Record<string, unknown> = {}) => ({
  is_share: true,
  channel_id: sourceChannel,
  ts: sourceTs,
  text: "  Deploy stopped on step 2  ",
  ...overrides,
});

async function setup(settings: Parameters<typeof startTestRouter>[0] = {}) {
  const one = await startTestRouter({ databaseUrl: `sqlite://${join(folder, `${(databases += 1)}.db`)}`, ...settings });
  started.push(one);
  return one;
}

const shortcutHub = async (one: TestRouter, who = person, generation = 1) => (await connectPairedHub(one, { ...who, generation, writes: true, shortcuts: true })).hub;

type Block = { type: string; text?: { text: string }; elements?: { type: string; action_id?: string; value?: string; text?: unknown; emoji?: boolean }[]; element?: { initial_value?: string } };
type View = { title: { text: string }; private_metadata?: string; blocks: Block[] };

const postsOf = (one: TestRouter) => one.slackApi.callsOf("chat.postMessage").map((call) => call.args);
const threadPostsOf = (one: TestRouter, channel: string, threadTs: string) => postsOf(one).filter((post) => post.channel === channel && post.thread_ts === threadTs);
const updatesOf = (one: TestRouter) => one.slackApi.callsOf("chat.update").map((call) => call.args);
const viewsOf = (one: TestRouter) => one.slackApi.callsOf("views.open").map((call) => JSON.parse(call.args.view ?? "{}") as View);
const buttonValueOf = (post: Record<string, string>) => {
  const blocks = JSON.parse(post.blocks ?? "[]") as Block[];
  return blocks.find((block) => block.type === "actions")?.elements?.[0]?.value ?? "";
};

let triggers = 0;
const freshTrigger = () => `${1_000_000_200_000 + (triggers += 1)}.1000000000001.0123456789abcdef0123456789abcdef`;

async function waitForThreadPost(one: TestRouter, channel: string, threadTs: string, send: () => Promise<Response>) {
  const response = await arrivedAfter(one, send, "chat.postMessage");
  expect(response.status).toBe(200);
  const post = threadPostsOf(one, channel, threadTs).at(-1);
  expect(post).toBeDefined();
  return post!;
}

async function answerThreadList(hub: TestHub, options: ThreadOption[]) {
  const query = await hub.nextOf("list-threads");
  expect(query.query).toBe("");
  hub.send({ type: "threads-list", requestId: query.requestId, options });
}

type OpenThreads = { hub: TestHub; options: ThreadOption[] };

async function forward(one: TestRouter, event: Record<string, unknown> = {}, who = person, envelope?: Record<string, unknown>, openThreads?: OpenThreads) {
  const channel = typeof event.channel === "string" ? event.channel : dmChannel;
  const payload = directMessageIn(team, who.user, { channel, attachments: [sharedAttachment()], ...event }, envelope);
  const dmTs = typeof event.ts === "string" ? event.ts : payload.event.event_ts;
  const listed = openThreads && answerThreadList(openThreads.hub, openThreads.options);
  const post = await waitForThreadPost(one, channel, dmTs, () => one.slack.send(payload));
  await listed;
  return { dmTs, post, buttonValue: buttonValueOf(post) };
}

const buttonsOf = (post: Record<string, string>) => (JSON.parse(post.blocks ?? "[]") as Block[]).find((block) => block.type === "actions")?.elements ?? [];

const sendClick = (who: string, nonce: string, index: number, triggerId = freshTrigger()) =>
  dmForwardClick(team, who, nonce, { trigger_id: triggerId, actions: [{ type: "button", action_id: `hedge_dm_forward_send_${index}`, block_id: "b1", value: nonce, action_ts: "1700000011.000001", text: { type: "plain_text", text: "Fix deploy" } }] });

async function openPicker(one: TestRouter, buttonValue: string, overrides: Record<string, unknown> = {}, who = person) {
  const triggerId = typeof overrides.trigger_id === "string" ? overrides.trigger_id : freshTrigger();
  const response = await one.slack.interact(dmForwardClick(team, who.user, buttonValue, { ...overrides, trigger_id: triggerId }));
  expect(response.status).toBe(200);
  const call = one.slackApi.callsOf("views.open").find((entry) => entry.args.trigger_id === triggerId);
  expect(call).toBeDefined();
  return JSON.parse(call!.args.view ?? "{}") as View;
}

const flush = async (one: TestRouter, hub: TestHub, who = person) => {
  const marker = reactionAdded(team, who.user);
  await one.slack.send(marker);
  expect((await hub.nextOf("event")).id).toBe(marker.event_id);
};

let writes = 0;
async function writeEphemeral(hub: TestHub, id: string, text: string) {
  const requestId = `req-${(writes += 1)}`;
  hub.send({ type: "write", requestId, id, action: "ephemeral", parts: [{ text }] });
  const answer = await hub.nextOf("written");
  expect(answer.requestId).toBe(requestId);
  return answer;
}

describe("forwarding a Slack message via direct message to Hedge", () => {
  test("replies in the DM thread with a button, opens the modal with prefilled instructions and thread note, delivers a valid hub shortcut event preserving source text verbatim, clears the button, and writes a persistent DM thread receipt", async () => {
    const one = await setup();
    const hub = await shortcutHub(one);
    const target = "ABCDEFGHIJKLMNOPQRSTUVWX";
    const { dmTs, post, buttonValue } = await forward(one, { text: "  Check <https://x.io> &amp; <https://x.io/doc?a=1&amp;b=2|runbook> &lt;now&gt; &amp;lt;lit&amp;gt;  " }, person, {});
    expect(post).toMatchObject({ channel: dmChannel, thread_ts: dmTs, parse: "none", link_names: "false" });
    expect(buttonValue).not.toBe("");
    await flush(one, hub);

    const view = await openPicker(one, buttonValue);
    const modalToken = view.private_metadata ?? "";
    expect(modalToken).not.toBe("");
    expect(view.blocks[0]?.elements?.[1]).toEqual({ type: "plain_text", text: "Sending also includes replies from the original Slack thread when readable.", emoji: false });
    const decodedNote = "Check https://x.io & runbook (https://x.io/doc?a=1&b=2) <now> &lt;lit&gt;";
    expect(view.blocks[2]?.element?.initial_value).toBe(decodedNote);

    const suggestion = one.slack.interact(threadSuggestion(team, person.user, modalToken, "deploy"));
    const query = await hub.nextOf("list-threads");
    expect(query.query).toBe("deploy");
    hub.send({ type: "threads-list", requestId: query.requestId, options: [{ value: target, label: "Fix deploy" }] });
    expect(await (await suggestion).json()).toEqual({ options: [{ text: { type: "plain_text", text: "Fix deploy", emoji: true }, value: target }] });

    const submitted = await arrivedAfter(one, () => one.slack.interact(viewSubmission(team, person.user, modalToken, { target, instruction: decodedNote })), "chat.update");
    expect(submitted.status).toBe(200);
    expect(await submitted.text()).toBe("");
    expect(updatesOf(one).at(-1)).toMatchObject({ channel: dmChannel, ts: "1700000001.000200", blocks: "[]", text: "Queued for Hedge. The delivery confirmation appears in this thread." });

    const delivered = await hub.nextOf("event");
    expect(delivered.id).toMatch(/^shortcut:dm_[A-Za-z0-9_-]{1,61}$/);
    expect(delivered.event).toEqual({
      type: "hedge_route_to_thread",
      team,
      user: person.user,
      channel: sourceChannel,
      ts: sourceTs,
      message: { text: "  Deploy stopped on step 2  " },
      target,
      instruction: decodedNote,
      submitted_at: Math.floor(one.clock.now() / 1000),
    });

    hub.claim(delivered.id);
    expect(await hub.nextOf("claimed")).toEqual({ type: "claimed", id: delivered.id, granted: true });
    expect(await writeEphemeral(hub, delivered.id, "Sent to Fix deploy.")).toMatchObject({ ok: true });
    expect(one.slackApi.callsOf("chat.postEphemeral")).toHaveLength(0);
    expect(threadPostsOf(one, dmChannel, dmTs).at(-1)).toMatchObject({ channel: dmChannel, thread_ts: dmTs, text: "Sent to Fix deploy.", parse: "none", link_names: "false" });
  });

  test("returns an unknown write outcome when the persistent DM confirmation is ambiguous, and rejects non-ephemeral writes on DM shortcut marks", async () => {
    const one = await setup({ allowVisibleReplies: true });
    const hub = await shortcutHub(one);
    const { buttonValue } = await forward(one);
    const view = await openPicker(one, buttonValue);
    await arrivedAfter(one, () => one.slack.interact(viewSubmission(team, person.user, view.private_metadata!)), "chat.update");
    const delivered = await hub.nextOf("event");
    hub.claim(delivered.id);
    expect(await hub.nextOf("claimed")).toEqual({ type: "claimed", id: delivered.id, granted: true });

    one.slackApi.answerBot("chat.postMessage", {}, 500);
    expect(await writeEphemeral(hub, delivered.id, "Sent.")).toMatchObject({ ok: false, code: "unavailable", unknown: true });

    const requestId = `req-${(writes += 1)}`;
    hub.send({ type: "write", requestId, id: delivered.id, action: "post", text: "nope" });
    expect(await hub.nextOf("written")).toEqual({ type: "written", requestId, ok: false, code: "denied" });
  });

  test("keeps a colleague-DM message shortcut off the dm_ prefix and sends its receipt as ephemeral", async () => {
    const one = await setup();
    const hub = await shortcutHub(one);
    expect((await one.slack.interact(messageShortcut(team, person.user, { ts: "1700000000.000200", thread_ts: sourceTs }, { channel: { id: "D0000000099", name: "directmessage" }, trigger_id: freshTrigger() }))).status).toBe(200);
    const modalToken = viewsOf(one).at(-1)?.private_metadata ?? "";
    expect((await one.slack.interact(viewSubmission(team, person.user, modalToken, { viewId: "dm_forged" }))).status).toBe(400);
    const crossSurface = await one.slack.interact(viewSubmission(team, person.user, `dm:${modalToken}`));
    expect(await crossSurface.json()).toMatchObject({ response_action: "update", view: { title: { text: "Expired" } } });
    expect((await one.slack.interact(viewSubmission(team, person.user, modalToken, { viewId: "V0000000099" }))).status).toBe(200);
    const delivered = await hub.nextOf("event");
    hub.claim(delivered.id);
    expect(await hub.nextOf("claimed")).toEqual({ type: "claimed", id: delivered.id, granted: true });
    expect(await writeEphemeral(hub, delivered.id, "Sent privately.")).toMatchObject({ ok: true });
    expect(one.slackApi.callsOf("chat.postEphemeral")).toHaveLength(1);
    expect(one.slackApi.callsOf("chat.postEphemeral")[0]?.args).toMatchObject({ channel: "D0000000099", user: person.user, thread_ts: sourceTs, text: "Sent privately." });
    expect(postsOf(one)).toHaveLength(0);
  });

  test("keeps a DM button usable across modal-open failure and a temporary disconnect, blocks double submission across two open modals, and drops on re-pairing", async () => {
    const one = await setup();
    const hub = await shortcutHub(one, person, 1);
    const { buttonValue } = await forward(one);

    one.slackApi.answerBot("views.open", { ok: false, error: "expired_trigger_id" });
    await openPicker(one, buttonValue);

    await hub.close();
    const offlineView = await openPicker(one, buttonValue);
    expect(offlineView.blocks[0]).toMatchObject({ text: { text: "Your Hedge hub is offline. Start your hub and try again." } });

    const reconnected = await shortcutHub(one, person, 1);
    const firstModal = await openPicker(one, buttonValue);
    const secondModal = await openPicker(one, buttonValue);

    await reconnected.close();
    one.clock.advance(graceMs);
    const offlineSubmit = await one.slack.interact(viewSubmission(team, person.user, firstModal.private_metadata!, { viewId: "V0000000010" }));
    expect(await offlineSubmit.json()).toMatchObject({ response_action: "update", view: { blocks: [{ text: { text: "Your Hedge hub is offline. Start your hub and try again." } }] } });

    const back = await shortcutHub(one, person, 1);
    const firstSubmit = await arrivedAfter(one, () => one.slack.interact(viewSubmission(team, person.user, firstModal.private_metadata!, { viewId: "V0000000011" })), "chat.update");
    expect(firstSubmit.status).toBe(200);
    await back.nextOf("event");

    one.clock.advance(1_000);
    const retrySameView = await one.slack.interact(viewSubmission(team, person.user, firstModal.private_metadata!, { viewId: "V0000000011" }));
    expect(retrySameView.status).toBe(200);
    expect(await retrySameView.text()).toBe("");
    await flush(one, back);
    const secondSubmit = await one.slack.interact(viewSubmission(team, person.user, secondModal.private_metadata!, { viewId: "V0000000012" }));
    expect(await secondSubmit.json()).toMatchObject({ response_action: "update", view: { title: { text: "Expired" }, blocks: [{ text: { text: "This request expired. Forward the message to Hedge again." } }] } });

    const { buttonValue: secondButton } = await forward(one, {}, person, undefined, { hub: back, options: [] });
    await shortcutHub(one, person, 2);
    const repairedView = await openPicker(one, secondButton);
    expect(repairedView.blocks[0]).toMatchObject({ text: { text: "Your Hedge hub was paired again. Forward the message to Hedge again." } });
  });

  test("rejects another user, a bot click, a wrong container, or an unknown token with the right response", async () => {
    const one = await setup();
    await shortcutHub(one);
    const { buttonValue } = await forward(one);
    expect((await one.slack.interact(dmForwardClick(team, person.user, buttonValue, { trigger_id: freshTrigger(), user: { id: person.user, team_id: team, is_bot: true } }))).status).toBe(400);
    expect((await one.slack.interact(dmForwardClick(team, person.user, buttonValue, { trigger_id: freshTrigger(), container: { type: "view", view_id: "V1" } }))).status).toBe(400);

    for (const [who, overrides] of [
      [other, {}],
      [person, { container: { type: "message", channel_id: sourceChannel, message_ts: "1700000001.000200" } }],
      [person, { container: { type: "message", channel_id: "D0000000002", message_ts: "1700000001.000200" } }],
    ] as const) {
      const view = await openPicker(one, buttonValue, overrides, who);
      expect(view.blocks[0]).toMatchObject({ text: { text: "This request expired. Forward the message to Hedge again." } });
    }
    expect((await openPicker(one, "missing-token")).blocks[0]).toMatchObject({ text: { text: "This request expired. Forward the message to Hedge again." } });
  });

  test("rejects malformed, multi-share, missing-text, overlong source text, and overlong instruction forwards without posting a button", async () => {
    const one = await setup();
    await shortcutHub(one);
    const cases: [string, Record<string, unknown>, string][] = [
      ["two shared attachments", { attachments: [sharedAttachment(), sharedAttachment({ ts: "1700000000.000101" })] }, "Forward one Slack message at a time."],
      ["missing source coordinates", { attachments: [{ is_share: true, text: "hello" }] }, "Hedge could not read that forwarded message. Use Send to Hedge thread on the original message instead."],
      ["omitted source text", { attachments: [{ is_share: true, channel_id: sourceChannel, ts: sourceTs }] }, "Slack did not include the forwarded message's text, so Hedge could not check it. Use Send to Hedge thread on the original message instead."],
      ["overlong source text", { attachments: [sharedAttachment({ text: "a".repeat(40_001) })] }, "Hedge could not read that forwarded message. Use Send to Hedge thread on the original message instead."],
      ["overlong instruction", { text: "b".repeat(3_001) }, "Keep the instructions to 3000 characters."],
    ];
    for (const [, event, expected] of cases) {
      const { post, buttonValue } = await forward(one, event);
      expect(post.text).toBe(expected);
      expect(buttonValue).toBe("");
    }
  });

  test("tells unpaired, offline, and older hubs why a forward cannot be routed instead of posting a picker button", async () => {
    const one = await setup();
    expect((await forward(one)).post.text).toBe(homeText.unpaired);
    await arrivedAfter(one, () => pairThroughSlack(one, other));
    expect((await forward(one, { channel: "D0000000002" }, other)).post.text).toBe("Your Hedge hub is offline. Start your hub and try again.");
    const olderUser = { team, user: "U0000000003" };
    await connectPairedHub(one, { ...olderUser, writes: true });
    expect((await forward(one, { channel: "D0000000003" }, olderUser)).post.text).toBe("Update your Hedge hub with `hedge update` and set `slack.shortcuts` to this router's address, then try again.");
  });

  test("sends plain top-level human DMs an independent once-a-day hint and ignores replies, subtypes, apps, non-IM channels, and explicit external actors", async () => {
    const one = await setup();
    const hub = await shortcutHub(one);
    const first = directMessageIn(team, person.user, { channel: dmChannel, text: "hello" });
    expect(await waitForThreadPost(one, dmChannel, first.event.event_ts, () => one.slack.send(first))).toMatchObject({ channel: dmChannel, thread_ts: first.event.event_ts, text: "Forward a Slack message here to send it to an open T3 Code thread." });

    const unpaired = directMessageIn(team, other.user, { channel: "D0000000002", text: "hello" }, {});
    expect((await waitForThreadPost(one, "D0000000002", unpaired.event.event_ts, () => one.slack.send(unpaired))).text).toBe(homeText.unpaired);
    await arrivedAfter(one, () => one.slack.send(mentionIn(team, other.user)), "chat.postEphemeral");
    expect(one.slackApi.callsOf("chat.postEphemeral").at(-1)?.args.text).toBe(introText.unpaired);

    const ignored = [
      directMessageIn(team, person.user, { channel: dmChannel, text: "again today" }),
      directMessageIn(team, person.user, { channel: dmChannel, thread_ts: "1700000000.000001", attachments: [sharedAttachment()] }),
      directMessageIn(team, person.user, { channel: dmChannel, subtype: "message_changed", attachments: [sharedAttachment()] }),
      directMessageIn(team, person.user, { channel: dmChannel, app_id: "A0000000009", attachments: [sharedAttachment()] }),
      directMessageIn(team, person.user, { channel: sourceChannel, channel_type: "channel", attachments: [sharedAttachment()] }),
      directMessageIn(team, person.user, { channel: dmChannel, user_team: "T0000000002", attachments: [sharedAttachment()] }),
      directMessageIn(team, person.user, { channel: dmChannel, attachments: [sharedAttachment()] }, { is_ext_shared_channel: true }),
    ];
    for (const event of ignored) expect((await one.slack.send(event)).status).toBe(200);
    await flush(one, hub);
    expect(postsOf(one)).toHaveLength(2);

    const parentTs = "1700000099.000001";
    expect((await forward(one, { ts: parentTs, thread_ts: parentTs })).buttonValue).not.toBe("");
  });

  test("keeps prompt limits separate from modal opens and isolates 429 backoff per Slack method", async () => {
    const one = await setup();
    const hub = await shortcutHub(one);
    const tokens: string[] = [];
    for (let index = 0; index < 7; index += 1) tokens.push((await forward(one)).buttonValue);
    for (const token of tokens) await openPicker(one, token);
    expect(viewsOf(one)).toHaveLength(7);

    one.slackApi.answerBot("chat.update", {}, 429, { "retry-after": "30" });
    await arrivedAfter(one, () => one.slack.interact(viewSubmission(team, person.user, viewsOf(one)[0]!.private_metadata!, { viewId: "V0000000099" })), "chat.update");
    await hub.nextOf("event");
    const openThreads = { hub, options: [] };
    expect((await forward(one, {}, person, undefined, openThreads)).buttonValue).not.toBe("");

    one.slackApi.answerBot("chat.postMessage", { ok: false, error: "channel_not_found" });
    const { buttonValue: dropped } = await forward(one, {}, person, undefined, openThreads);
    expect((await openPicker(one, dropped)).blocks[0]).toMatchObject({ text: { text: "This request expired. Forward the message to Hedge again." } });

    const beforeRateLimit = postsOf(one).length;
    one.slackApi.answerBot("chat.postMessage", {}, 429, { "retry-after": "30" });
    await forward(one, {}, person, undefined, openThreads);
    expect((await one.slack.send(directMessageIn(team, person.user, { channel: dmChannel, attachments: [sharedAttachment()] }))).status).toBe(200);
    expect(postsOf(one)).toHaveLength(beforeRateLimit + 1);
    const viewsBefore = viewsOf(one).length;
    expect((await one.slack.interact(messageShortcut(team, person.user, {}, { trigger_id: freshTrigger() }))).status).toBe(200);
    expect(viewsOf(one)).toHaveLength(viewsBefore + 1);

    one.clock.advance(31_000);
    expect((await forward(one, {}, person, undefined, openThreads)).buttonValue).not.toBe("");
    const atLimit = postsOf(one).length;
    expect((await one.slack.send(directMessageIn(team, person.user, { channel: dmChannel, attachments: [sharedAttachment()] }))).status).toBe(200);
    expect(postsOf(one)).toHaveLength(atLimit);
  });

  test("returns the DM expiry modal after a forwarded message is evicted by newer shortcuts", async () => {
    const one = await setup();
    await shortcutHub(one);
    const { buttonValue } = await forward(one, { text: "x".repeat(3_000) });
    for (let index = 0; index < 10; index += 1) {
      expect((await one.slack.interact(messageShortcut(team, person.user, {}, { trigger_id: freshTrigger() }))).status).toBe(200);
    }
    expect((await openPicker(one, buttonValue)).blocks[0]).toMatchObject({ text: { text: "This request expired. Forward the message to Hedge again." } });

    one.clock.advance(61_000);
    const maxBody = "m".repeat(40_000);
    const { buttonValue: oldest } = await forward(one, { text: "n".repeat(3_000), attachments: [sharedAttachment({ text: maxBody })] });
    for (let u = 0; u < 10; u += 1) {
      const who = u === 0 ? person : { team, user: `U000000010${u}` };
      if (u > 0) await shortcutHub(one, who);
      for (let index = u === 0 ? 1 : 0; index < 10; index += 1) {
        expect((await one.slack.interact(messageShortcut(team, who.user, { text: maxBody }, { trigger_id: freshTrigger() }))).status).toBe(200);
      }
    }
    expect((await openPicker(one, oldest)).blocks[0]).toMatchObject({ text: { text: "This request expired. Forward the message to Hedge again." } });
  });

  test("offers a start beside recent threads but never takes it from the picker", async () => {
    const one = await setup();
    const { hub } = await connectPairedHub(one, { ...person, writes: true, shortcuts: true, forwardStarts: true });
    const first = await forward(one);
    const picked = await openPicker(one, first.buttonValue);
    const submit = (target: string) => one.slack.interact(viewSubmission(team, person.user, picked.private_metadata!, { target }));
    expect(await (await submit("new")).json()).toMatchObject({ response_action: "errors" });
    const recent = { value: "ABCDEFGHIJKLMNOPQRSTUVWX", label: "Fix deploy" };
    await arrivedAfter(one, () => submit(recent.value), "chat.update");
    expect((await hub.nextOf("event")).event).toMatchObject({ target: recent.value });
    const next = await forward(one, {}, person, undefined, { hub, options: [recent] });
    expect(next.post.text).toBe("Click a recent thread to send immediately, choose another thread, or start a new one.");
    expect(buttonsOf(next.post).map((button) => button.action_id)).toEqual(["hedge_dm_forward_send_0", "hedge_dm_forward_open", "hedge_dm_forward_start"]);
  });

  test("a buffered start waits for a hub that understands starts, even if now disabled, and stays out of recent targets", async () => {
    const one = await setup();
    const settings = { ...person, generation: 1, writes: true, shortcuts: true, forwardStarts: true };
    const { hub } = await connectPairedHub(one, settings);
    const { post, buttonValue } = await forward(one);
    const start = buttonsOf(post).find((button) => button.action_id === "hedge_dm_forward_start");
    expect(start?.value).toBe(buttonValue);
    await hub.close();
    const click = dmForwardClick(team, person.user, buttonValue, { actions: [start] });
    await arrivedAfter(one, () => one.slack.interact(click), "chat.update");

    expect(updatesOf(one).at(-1)).toMatchObject({ channel: dmChannel, ts: "1700000001.000200", blocks: "[]", text: "Queued for Hedge. Check T3 Code for the new thread." });
    const older = await shortcutHub(one);
    await flush(one, older);
    await older.close();
    const back = await connectPairedHub(one, { ...settings, forwardStarts: false });
    const request = await back.hub.nextOf("event");
    expect(request.event).toMatchObject({ channel: sourceChannel, ts: sourceTs, target: "new" });
    const again = await forward(one);
    expect(buttonsOf(again.post).map((button) => button.action_id)).toEqual(["hedge_dm_forward_open"]);
  });

  test("a rate-limited start retries only the same picker edit after Retry-After", async () => {
    const one = await setup();
    const { hub } = await connectPairedHub(one, { ...person, writes: true, shortcuts: true, forwardStarts: true });
    const { post, buttonValue } = await forward(one);
    const actions = buttonsOf(post).filter((button) => button.action_id === "hedge_dm_forward_start");
    one.slackApi.answerBot("chat.update", {}, 429, { "retry-after": "3" });
    await arrivedAfter(one, () => one.slack.interact(dmForwardClick(team, person.user, buttonValue, { actions })), "chat.update");
    expect((await hub.nextOf("event")).event).toMatchObject({ target: "new" });
    one.clock.advance(2_999);
    await flush(one, hub);
    expect(updatesOf(one)).toHaveLength(1);
    await arrivedAfter(one, async () => one.clock.advance(1), "chat.update");
    expect(one.slackApi.statusesOf("chat.update")).toEqual([429, 200]);
    expect(updatesOf(one)[1]).toEqual(updatesOf(one)[0]);
    expect(updatesOf(one)[1]).toMatchObject({ channel: dmChannel, ts: "1700000001.000200", blocks: "[]", text: "Queued for Hedge. Check T3 Code for the new thread." });
    expect(postsOf(one)).toHaveLength(1);
    expect(one.slackApi.callsOf("chat.postEphemeral")).toEqual([]);
    await flush(one, hub);
  });

  test.each([300, 2_100])("later picker edits respect a %i second cooldown after a retry", async (seconds) => {
    const one = await setup();
    const settings = { ...person, writes: true, shortcuts: true, forwardStarts: true };
    const { hub } = await connectPairedHub(one, settings);
    const start = async (ts: string) => {
      const { post, buttonValue } = await forward(one);
      const actions = buttonsOf(post).filter((button) => button.action_id === "hedge_dm_forward_start");
      const container = { type: "message", message_ts: ts, channel_id: dmChannel };
      return () => one.slack.interact(dmForwardClick(team, person.user, buttonValue, { trigger_id: freshTrigger(), actions, container }));
    };
    const first = await start("1700000001.000200");
    one.slackApi.answerBot("chat.update", {}, 429, { "retry-after": "3" });
    one.slackApi.answerBot("chat.update", {}, 429, { "retry-after": String(seconds) });
    await arrivedAfter(one, first, "chat.update");
    expect((await hub.nextOf("event")).event).toMatchObject({ target: "new" });
    await arrivedAfter(one, async () => one.clock.advance(3_000), "chat.update");
    expect(one.slackApi.statusesOf("chat.update")).toEqual([429, 429]);

    const second = await start("1700000002.000200");
    await second();
    expect((await hub.nextOf("event")).event).toMatchObject({ target: "new" });
    await flush(one, hub);
    await hub.close();
    const refusedAt = one.clock.monotonic();
    const expectNoEditAt = async (ms: number) => {
      one.clock.advance(refusedAt + ms - one.clock.monotonic());
      await first();
      expect(updatesOf(one)).toHaveLength(2);
    };
    await expectNoEditAt(120_000);
    if (seconds > 1_800) {
      await expectNoEditAt(1_800_000);
      await expectNoEditAt(seconds * 1000);
    } else {
      await expectNoEditAt(seconds * 1000 - 1);
      await arrivedAfter(one, async () => one.clock.advance(1), "chat.update");
      expect(updatesOf(one).map((edit) => edit.ts)).toEqual(["1700000001.000200", "1700000001.000200", "1700000002.000200"]);
    }
    expect(postsOf(one)).toHaveLength(2);
  });

  test.each([false, true])("a second rate limit leaves the private start notice and no third edit (expired delivery: %p)", async (expired) => {
    const one = await setup();
    const settings = { ...person, generation: 1, writes: true, shortcuts: true, forwardStarts: true };
    const { hub } = await connectPairedHub(one, settings);
    const { post, buttonValue } = await forward(one);
    const actions = buttonsOf(post).filter((button) => button.action_id === "hedge_dm_forward_start");
    if (expired) await hub.close();
    const delay = expired ? 150 : 3;
    one.slackApi.answerBot("chat.update", {}, 429, { "retry-after": String(delay) });
    one.slackApi.answerBot("chat.update", {}, 429, { "retry-after": "1" });
    await arrivedAfter(one, () => one.slack.interact(dmForwardClick(team, person.user, buttonValue, { actions })), "chat.update");
    if (!expired) expect((await hub.nextOf("event")).event).toMatchObject({ target: "new" });
    one.clock.advance(delay * 1000 - 1);
    const beforeRetry = await openPicker(one, buttonValue, { actions });
    expect(beforeRetry.title.text).toBe("Start requested");
    expect(updatesOf(one)).toHaveLength(1);
    await arrivedAfter(one, async () => one.clock.advance(1), "chat.update");
    one.clock.advance(expired ? graceMs : 2_000);

    const stale = await openPicker(one, buttonValue, { actions });
    expect(stale.title.text).toBe("Start requested");
    expect(stale.blocks[0]).toMatchObject({ text: { text: "If your hub stayed offline, delivery may have expired. Check T3 Code before forwarding again." } });
    expect(postsOf(one)).toHaveLength(1);
    await flush(one, expired ? (await connectPairedHub(one, settings)).hub : hub);
    expect(one.slackApi.statusesOf("chat.update")).toEqual([429, 429]);
    expect(one.slackApi.callsOf("chat.postEphemeral")).toEqual([]);
  });

  test("offers one-click buttons for the last two open targets of either surface, sends with the DM note and no modal, also while modal opens back off, and refuses a stale, closed, foreign, or offline click with the modal", async () => {
    const one = await setup();
    const hub = await shortcutHub(one);
    const deployThread = "ABCDEFGHIJKLMNOPQRSTUVWX";
    const buildThread = "BCDEFGHIJKLMNOPQRSTUVWXY";
    const deploy = { value: deployThread, label: "Fix deploy" };
    const build = { value: buildThread, label: "Fix build" };

    const first = await forward(one);
    expect(buttonsOf(first.post).map((button) => button.action_id)).toEqual(["hedge_dm_forward_open"]);
    await flush(one, hub);
    const picked = await openPicker(one, first.buttonValue);
    await arrivedAfter(one, () => one.slack.interact(viewSubmission(team, person.user, picked.private_metadata!, { target: deployThread })), "chat.update");
    expect((await hub.nextOf("event")).event).toMatchObject({ target: deployThread });

    expect((await one.slack.interact(messageShortcut(team, person.user, {}, { trigger_id: freshTrigger() }))).status).toBe(200);
    expect((await one.slack.interact(viewSubmission(team, person.user, viewsOf(one).at(-1)!.private_metadata!, { viewId: "V0000000031", target: buildThread }))).status).toBe(200);
    expect((await hub.nextOf("event")).event).toMatchObject({ target: buildThread });

    const offered = await forward(one, { text: "please look" }, person, undefined, { hub, options: [{ value: "CDEFGHIJKLMNOPQRSTUVWXYZ", label: "Other" }, deploy, build] });
    const recentBlocks = JSON.parse(offered.post.blocks ?? "[]") as Block[];
    expect(recentBlocks[0]?.text?.text).toBe("Send this forwarded message to a recent T3 Code thread, or choose another.");
    expect(buttonsOf(offered.post)).toEqual([
      { type: "button", action_id: "hedge_dm_forward_send_0", value: offered.buttonValue, text: { type: "plain_text", text: "Fix build" } },
      { type: "button", action_id: "hedge_dm_forward_send_1", value: offered.buttonValue, text: { type: "plain_text", text: "Fix deploy" } },
      { type: "button", action_id: "hedge_dm_forward_open", value: offered.buttonValue, text: { type: "plain_text", text: "Choose another thread" } },
    ]);

    const expiredText = { text: { text: "This request expired. Forward the message to Hedge again." } };
    const modalOf = async (click: ReturnType<typeof sendClick>) => {
      expect((await one.slack.interact(click)).status).toBe(200);
      return JSON.parse(one.slackApi.callsOf("views.open").find((call) => call.args.trigger_id === click.trigger_id)?.args.view ?? "{}") as View;
    };
    expect((await modalOf(sendClick(other.user, offered.buttonValue, 1))).blocks[0]).toMatchObject(expiredText);

    await hub.close();
    one.clock.advance(graceMs);
    expect((await modalOf(sendClick(person.user, offered.buttonValue, 1))).blocks[0]).toMatchObject({ text: { text: "Your Hedge hub is offline. Start your hub and try again." } });
    const back = await shortcutHub(one);

    one.slackApi.answerBot("views.open", {}, 429, { "retry-after": "30" });
    expect((await one.slack.interact(messageShortcut(team, person.user, {}, { trigger_id: freshTrigger() }))).status).toBe(200);
    const viewsBefore = viewsOf(one).length;
    const sent = await arrivedAfter(one, () => one.slack.interact(sendClick(person.user, offered.buttonValue, 1)), "chat.update");
    expect(sent.status).toBe(200);
    expect(await sent.text()).toBe("");
    expect(viewsOf(one)).toHaveLength(viewsBefore);
    expect(updatesOf(one).at(-1)).toMatchObject({ channel: dmChannel, ts: "1700000001.000200", blocks: "[]", text: "Queued for Hedge. The delivery confirmation appears in this thread." });
    const delivered = await back.nextOf("event");
    expect(delivered.id).toBe(`shortcut:dm_${offered.buttonValue}`);
    expect(delivered.event).toMatchObject({ type: "hedge_route_to_thread", channel: sourceChannel, ts: sourceTs, target: deployThread, instruction: "please look" });
    one.clock.advance(31_000);
    expect((await modalOf(sendClick(person.user, offered.buttonValue, 1))).blocks[0]).toMatchObject(expiredText);

    const closedOne = await forward(one, {}, person, undefined, { hub: back, options: [deploy] });
    expect(buttonsOf(closedOne.post).map((button) => [button.action_id, button.text])).toEqual([
      ["hedge_dm_forward_send_0", { type: "plain_text", text: "Fix deploy" }],
      ["hedge_dm_forward_open", { type: "plain_text", text: "Choose another thread" }],
    ]);
    expect((await modalOf(sendClick(person.user, closedOne.buttonValue, 1))).blocks[0]).toMatchObject(expiredText);

    const allClosed = await forward(one, {}, person, undefined, { hub: back, options: [] });
    expect(allClosed.post.text).toBe("Choose a T3 Code thread for this forwarded message.");
    expect(buttonsOf(allClosed.post).map((button) => button.action_id)).toEqual(["hedge_dm_forward_open"]);
  });
});
