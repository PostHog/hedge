import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Window } from "happy-dom";
import { homeOpened, reactionAdded } from "./fake-slack.ts";
import { arrivedAfter, connectPairedHub, createHubKeys, pairThroughSlack, startTestRouter, TestHub, testSourceHeader, type TestRouter } from "./test-hub.ts";

const folder = mkdtempSync(join(existsSync("/dev/shm") ? "/dev/shm" : tmpdir(), "slack-router-takeover-"));
let databases = 0;
afterAll(() => rmSync(folder, { recursive: true, force: true }));

const started: TestRouter[] = [];
afterEach(() => {
  for (const one of started.splice(0)) one.stop();
});

const team = "T0000000001";
const person = { team, user: "U0000000001" };
const other = { team, user: "U0000000002" };
const prober = { team, user: "U0000000003" };
const minute = 60_000;
const quiet = { mrkdwn: "false", unfurl_links: "false", unfurl_media: "false", link_names: "false", parse: "none" };

const pairedNotice = (label: string) =>
  `A hub named "${label}" just paired with your Slack account in the shared Hedge app. Hedge did not choose this name: whoever started the pairing did. If you did not pair it, remove your authorization of the shared Hedge app on your workspace's Manage apps page, then pair your own hub again.`;
const copyNotice =
  "Two hubs keep taking turns on your Slack pairing with the shared Hedge app, so a copy of your hub's pairing may be in use somewhere else. A copy also holds a Slack token. If you did not make that copy, first remove your authorization of the shared Hedge app on your workspace's Manage apps page, then pair your trusted hub again: the new pairing stops every copy of the old one.";
const copyMessage = { channel: person.user, text: copyNotice, ...quiet };
const rateLimited = { ok: false, error: "ratelimited" };

async function router(settings: Parameters<typeof startTestRouter>[0] = {}) {
  const one = await startTestRouter(settings);
  started.push(one);
  return one;
}

async function codeOn(page: Response) {
  const window = new Window();
  window.document.write(await page.text());
  const shown = { code: window.document.getElementById("code")?.textContent ?? "", text: window.document.body.textContent ?? "" };
  await window.happyDOM.close();
  return shown;
}

const signIn = (one: TestRouter, state: string, who = person, headers: Record<string, string> = {}) => {
  const approval = one.slackApi.approve(who.team, who.user);
  return fetch(new URL(`/slack/oauth/callback?${new URLSearchParams({ code: approval.code, state })}`, one.router.url), { headers });
};

const directMessages = (one: TestRouter) => one.slackApi.callsOf("chat.postMessage").map((call) => call.args);

async function takingTurns(one: TestRouter) {
  const keys = await createHubKeys();
  const first = await connectPairedHub(one, { ...person, keys });
  return async (turns: number) => {
    for (let turn = 0; turn < turns; turn += 1) {
      const copy = await TestHub.connect(one.router.url, keys);
      expect(await copy.reconnect(first.credential)).toEqual({ type: "ready", claims: true, writes: true });
      one.clock.advance(1_000);
    }
  };
}

async function connectThroughSlack(one: TestRouter, who: { team: string; user: string }) {
  const paired = await pairThroughSlack(one, who);
  const hub = await TestHub.connect(one.router.url, paired.keys);
  expect(await hub.reconnect(paired.credential)).toEqual({ type: "ready", claims: true, writes: true });
  return { hub, ...paired };
}

async function revokeWith(databaseUrl: string, user: string) {
  const command = Bun.spawn(["bun", join(import.meta.dir, "main.ts"), "revoke", user], { env: { ...process.env, DATABASE_URL: databaseUrl, HEDGE_ROUTER_ALLOWED_TEAM: team }, stdout: "pipe", stderr: "pipe" });
  return { exitCode: await command.exited, stdout: await new Response(command.stdout).text(), stderr: await new Response(command.stderr).text() };
}

async function registerFrom(one: TestRouter, source: string) {
  const hub = await TestHub.connect(one.router.url, undefined, source);
  const registered = await hub.register("laptop");
  return registered.type === "registered" ? { hub, state: new URL(registered.signInUrl).searchParams.get("state") ?? "" } : registered;
}

describe("a new pairing", () => {
  test("sends the person a direct message that names the hub's label as a name Hedge did not choose, on a first pairing and on one that takes over", async () => {
    const one = await router();
    await arrivedAfter(one, () => pairThroughSlack(one, person, "work laptop"));
    await arrivedAfter(one, () => pairThroughSlack(one, person, "your-laptop (IT re-pair) <@U0000000666> & *bold* <https://evil.example|here>"));
    expect(directMessages(one)).toEqual([
      { channel: person.user, text: pairedNotice("work laptop"), ...quiet },
      { channel: person.user, text: pairedNotice("your-laptop (IT re-pair) &lt;@U0000000666&gt; &amp; *bold* &lt;https://evil.example|here&gt;"), ...quiet },
    ]);
  });

  test.each([
    ["120", 120_000],
    ["3600", 3_600_000],
    ["0", 1_000],
    ["none", 5_000],
  ])("that Slack refuses with 429 and Retry-After %s goes again once, after %i ms, and Slack takes it", async (retryAfter, waitMs) => {
    const one = await router();
    one.slackApi.answerBot("chat.postMessage", rateLimited, 429, retryAfter === "none" ? undefined : { "retry-after": retryAfter });
    await arrivedAfter(one, () => pairThroughSlack(one, person));
    one.clock.advance(waitMs - 1);
    await new Promise((resolve) => setImmediate(resolve));
    expect(one.slackApi.callsOf("chat.postMessage")).toHaveLength(1);
    await arrivedAfter(one, async () => one.clock.advance(1));
    expect(directMessages(one)).toEqual([0, 1].map(() => ({ channel: person.user, text: pairedNotice("laptop"), ...quiet })));
    expect(one.slackApi.statusesOf("chat.postMessage")).toEqual([429, 200]);
  });

  test("that Slack refuses with 429 and a Retry-After over an hour does not go again, and counts the refusal and the failed notice", async () => {
    const one = await router();
    one.slackApi.answerBot("chat.postMessage", rateLimited, 429, { "retry-after": "3601" });
    await arrivedAfter(one, () => pairThroughSlack(one, person));
    one.clock.advance(60 * minute);
    expect(one.logs.map((line) => JSON.parse(line))).toMatchObject([{ writes: { "pairingNotice failed": 1 }, slackRateLimited: 1 }]);
    expect(one.slackApi.statusesOf("chat.postMessage")).toEqual([429]);
  });

  test.each([
    ["a quote", 'work "laptop"'],
    ["a line break", "work\nlaptop"],
    ["a bell", "work\u0007laptop"],
    ["a bidi override", "work\u202Elaptop"],
    ["a zero-width space", "work\u200Blaptop"],
    ["a line separator", "work\u2028laptop"],
    ["a paragraph separator", "work\u2029laptop"],
  ])("refuses a label with %s at register, as it refuses one over 100 characters, and starts no pairing", async (_, label) => {
    const one = await router();
    const hub = await TestHub.connect(one.router.url);
    await expect(hub.register(label)).rejects.toThrow("the router closed the hub socket (1008 protocol)");
    expect(await hub.closed).toEqual({ code: 1008, reason: "protocol" });
    one.clock.advance(60 * minute);
    expect(one.logs.map((line) => JSON.parse(line))).toMatchObject([{ pairingsStarted: 0 }]);
  });

  test("shows an accepted label in quotes on the sign-in page and in the direct message, escaped for HTML and for Slack", async () => {
    const one = await router();
    const label = "Zoë's *bold* <@U0000000999> & co <b>";
    const sent = one.slackApi.holdBot("chat.postMessage");
    const hub = await TestHub.connect(one.router.url);
    const registered = await hub.register(label);
    if (registered.type !== "registered") throw new Error("not registered");
    const page = await signIn(one, new URL(registered.signInUrl).searchParams.get("state") ?? "");
    const window = new Window();
    window.document.write(await page.text());
    const named = window.document.getElementById("hub")?.parentElement?.textContent ?? "";
    const bold = window.document.querySelectorAll("b").length;
    const code = window.document.getElementById("code")?.textContent ?? "";
    await window.happyDOM.close();
    expect(named).toStartWith(`A hub named "${label}" asked for this sign-in.`);
    expect(bold).toBe(0);
    hub.pasteCode(code);
    await hub.nextOf("paired");
    await sent.callArrived;
    sent.release();
    expect(directMessages(one)).toEqual([{ channel: person.user, text: pairedNotice("Zoë's *bold* &lt;@U0000000999&gt; &amp; co &lt;b&gt;"), ...quiet }]);
  });
});

describe("a copy of a pairing", () => {
  test("that keeps taking the route from the hub gets the person one direct message a day, again after the day, and a single reconnect gets none", async () => {
    const one = await router();
    const takeTurns = await takingTurns(one);
    await takeTurns(1);
    one.clock.advance(10 * minute);
    await arrivedAfter(one, () => takeTurns(3));
    expect(directMessages(one)).toEqual([copyMessage]);
    one.clock.advance(60 * minute);
    await takeTurns(3);
    one.clock.advance(24 * 60 * minute);
    await arrivedAfter(one, () => takeTurns(3));
    expect(directMessages(one)).toEqual([copyMessage, copyMessage]);
  });

  test("whose warning Slack refuses with 429 twice starts no daily quiet, so the next replacement warns again", async () => {
    const one = await router();
    const takeTurns = await takingTurns(one);
    for (let answer = 0; answer < 2; answer += 1) one.slackApi.answerBot("chat.postMessage", rateLimited, 429, { "retry-after": "1" });
    await arrivedAfter(one, () => takeTurns(3));
    const refused = one.slackApi.callsOf("chat.postMessage").length;
    one.clock.advance(999);
    await new Promise((resolve) => setImmediate(resolve));
    expect(one.slackApi.callsOf("chat.postMessage")).toHaveLength(refused);
    await arrivedAfter(one, async () => one.clock.advance(1));
    await arrivedAfter(one, () => takeTurns(1));
    expect(directMessages(one)).toEqual([copyMessage, copyMessage, copyMessage]);
  });

  test("keeps counting replacements during the quiet day, so the first replacement after it warns when two came just before", async () => {
    const one = await router();
    const takeTurns = await takingTurns(one);
    await arrivedAfter(one, () => takeTurns(3));
    one.clock.advance(24 * 60 * minute - 5_000);
    await takeTurns(2);
    one.clock.advance(5_000);
    await arrivedAfter(one, () => takeTurns(1));
    expect(directMessages(one)).toEqual([copyMessage, copyMessage]);
  });

  test("whose warning may have reached Slack starts the daily quiet", async () => {
    const one = await router();
    const takeTurns = await takingTurns(one);
    one.slackApi.answerBot("chat.postMessage", { ok: false, error: "fatal_error" }, 500);
    await arrivedAfter(one, () => takeTurns(3));
    await takeTurns(3);
    one.clock.advance(24 * 60 * minute);
    await arrivedAfter(one, () => takeTurns(3));
    expect(directMessages(one)).toEqual([copyMessage, copyMessage]);
  });
});

describe("the revoke command", () => {
  test("cuts a connected hub at the router's check 30 seconds after a check that finished before the revoke, refuses every credential issued before it, leaves other people alone, and the person pairs again", async () => {
    const databaseUrl = `sqlite://${join(folder, `${(databases += 1)}.db`)}`;
    const one = await router({ databaseUrl });
    const victim = await connectThroughSlack(one, person);
    const spare = await pairThroughSlack(one, person, "spare");
    const bystander = await connectThroughSlack(one, other);
    const probe = await connectThroughSlack(one, prober);
    expect((await revokeWith(databaseUrl, prober.user)).exitCode).toBe(0);
    one.clock.advance(30_000);
    expect(await probe.hub.next()).toEqual({ type: "superseded" });

    const revoked = await revokeWith(databaseUrl, person.user);
    expect({ exitCode: revoked.exitCode, stdout: revoked.stdout }).toEqual({ exitCode: 0, stdout: `revoked ${person.user}: recorded; connected hubs stop when the router next reads it, within a minute while its database answers, and they pair again to come back\n` });
    one.clock.advance(30_000);
    expect(await victim.hub.next()).toEqual({ type: "superseded" });
    for (const issued of [victim, spare]) {
      const again = await TestHub.connect(one.router.url, issued.keys);
      expect(await again.reconnect(issued.credential)).toEqual({ type: "superseded" });
    }

    const mark = reactionAdded(team, other.user);
    await one.slack.send(mark);
    expect(await bystander.hub.nextOf("event")).toMatchObject({ id: mark.event_id });

    const back = await connectThroughSlack(one, person);
    one.clock.advance(30_000);
    const after = reactionAdded(team, person.user);
    await one.slack.send(after);
    expect(await back.hub.nextOf("event")).toMatchObject({ id: after.event_id });
  });

  test("leaves the person's Home without the visible-replies button, whether the revoked pairing ever connected or not", async () => {
    const databaseUrl = `sqlite://${join(folder, `${(databases += 1)}.db`)}`;
    const one = await router({ databaseUrl, allowVisibleReplies: true });
    await pairThroughSlack(one, person);
    const connected = await connectThroughSlack(one, other);
    const home = async (who: { user: string }) => {
      await arrivedAfter(one, () => one.slack.send(homeOpened(team, who.user)), "views.publish");
      const view = JSON.parse(one.slackApi.callsOf("views.publish").at(-1)?.args.view ?? "{}") as { blocks: { text?: { text?: string }; accessory?: unknown }[] };
      return { first: view.blocks[0]?.text?.text, button: view.blocks.some((block) => block.accessory !== undefined) };
    };
    expect(await home(other)).toEqual({ first: "Your hub is connected.", button: true });
    for (const who of [person, other]) expect((await revokeWith(databaseUrl, who.user)).exitCode).toBe(0);
    one.clock.advance(30_000);
    expect(await connected.hub.next()).toEqual({ type: "superseded" });
    for (const who of [person, other]) expect(await home(who)).toEqual({ first: "Your hub is paired, but it is not connected right now.", button: false });
  });

  test("a check whose read fails counts storeFailed, and once the table returns, the next check cuts a hub revoked meanwhile", async () => {
    const databaseUrl = `sqlite://${join(folder, `${(databases += 1)}.db`)}`;
    const one = await router({ databaseUrl });
    const victim = await connectThroughSlack(one, person);
    const database = new SQL(databaseUrl);
    await database`ALTER TABLE user_settings RENAME TO user_settings_aside`;
    one.clock.advance(30_000);
    await database`ALTER TABLE user_settings_aside RENAME TO user_settings`;
    await database.close();
    expect((await revokeWith(databaseUrl, person.user)).exitCode).toBe(0);
    one.clock.advance(30_000);
    expect(await victim.hub.next()).toEqual({ type: "superseded" });
    one.clock.advance(60 * minute);
    expect(one.logs.map((line) => JSON.parse(line))[0]).toMatchObject({ hour: "2026-12-05T10:00:00.000Z", storeFailed: 1 });
  });

  test("the router's check reads the floors of connected people only, so after the only hub disconnects it reads nothing and a missing table counts no storeFailed", async () => {
    const databaseUrl = `sqlite://${join(folder, `${(databases += 1)}.db`)}`;
    const one = await router({ databaseUrl });
    const { hub } = await connectThroughSlack(one, person);
    await hub.close();
    const database = new SQL(databaseUrl);
    await database`ALTER TABLE user_settings RENAME TO user_settings_aside`;
    one.clock.advance(30_000);
    await database`ALTER TABLE user_settings_aside RENAME TO user_settings`;
    await database.close();
    expect((await one.slack.send(reactionAdded(team, person.user))).status).toBe(200);
    one.clock.advance(60 * minute);
    expect(one.logs.map((line) => JSON.parse(line))[0]).toMatchObject({ hour: "2026-12-05T10:00:00.000Z", storeFailed: 0 });
  });

  test("names a person it does not know and exits 1", async () => {
    const databaseUrl = `sqlite://${join(folder, `${(databases += 1)}.db`)}`;
    await router({ databaseUrl });
    const revoked = await revokeWith(databaseUrl, "U0000000404");
    expect({ exitCode: revoked.exitCode, stderr: revoked.stderr }).toEqual({ exitCode: 1, stderr: "slack-router: U0000000404 has no pairing with this router\n" });
  });

  test("refuses DATABASE_URL=:memory:, since revoking needs the router's persistent database", async () => {
    const revoked = await revokeWith(":memory:", person.user);
    expect({ exitCode: revoked.exitCode, stderr: revoked.stderr }).toEqual({ exitCode: 1, stderr: "slack-router: revoke needs the router's persistent database: with DATABASE_URL=:memory:, the router keeps its pairings in its own memory, so rotate HEDGE_ROUTER_CREDENTIAL_KEY instead\n" });
  });

  test("runs only its update, so on a database where no router started it makes no table and exits 1", async () => {
    const path = join(folder, `${(databases += 1)}.db`);
    const revoked = await revokeWith(`sqlite://${path}`, person.user);
    expect({ exitCode: revoked.exitCode, stderr: revoked.stderr }).toEqual({ exitCode: 1, stderr: "slack-router: the database at DATABASE_URL did not answer, or holds no router tables yet\n" });
    const database = new SQL(`sqlite://${path}`);
    expect(await database`SELECT name FROM sqlite_master`).toEqual([]);
    await database.close();
  });
});

describe("pairing registrations", () => {
  test("the 3 registrations of a source count a bare IPv4 address, and a bare IPv6 address by its first 64 bits", async () => {
    const one = await router({ clientAddressHeader: testSourceHeader });
    for (let index = 0; index < 3; index += 1) expect(await registerFrom(one, "198.51.100.7")).toMatchObject({ state: expect.any(String) });
    expect(await registerFrom(one, "198.51.100.7")).toEqual({ type: "code-refused", triesLeft: 0 });
    expect(await registerFrom(one, "::ffff:198.51.100.7")).toEqual({ type: "code-refused", triesLeft: 0 });
    for (const source of ["2001:db8:1:2::a", "2001:db8:1:2::b", "2001:db8:1:2:ffff::c"]) expect(await registerFrom(one, source)).toMatchObject({ state: expect.any(String) });
    expect(await registerFrom(one, "2001:db8:1:2:8000::d")).toEqual({ type: "code-refused", triesLeft: 0 });
    expect(await registerFrom(one, "2001:db8:1:3::a")).toMatchObject({ state: expect.any(String) });
  });

  test("the 3 registrations of a source count the key the socket limit uses: the header's last entry, an IPv6 address by its /64 in any spelling, and an IPv4 address an IPv6 address carries", async () => {
    const one = await router({ clientAddressHeader: testSourceHeader });
    for (const source of ["2001:db8:1:2::a", "2001:DB8:1:2:0:0:0:b", "203.0.113.1, 2001:db8:1:2:ffff::c"]) expect(await registerFrom(one, source)).toMatchObject({ state: expect.any(String) });
    expect(await registerFrom(one, "2001:0db8:0001:0002::d")).toEqual({ type: "code-refused", triesLeft: 0 });
    for (const source of ["198.51.100.9", "::ffff:198.51.100.9", "2001:db8:9::1, 198.51.100.9"]) expect(await registerFrom(one, source)).toMatchObject({ state: expect.any(String) });
    expect(await registerFrom(one, "::FFFF:c633:6409")).toEqual({ type: "code-refused", triesLeft: 0 });
  });

  test("a registration from a source that is no bare IP address is refused and closed, so copies of one address with ports, brackets or zones get no buckets of their own", async () => {
    const one = await router({ clientAddressHeader: testSourceHeader });
    for (const source of ['"198.51.100.7"', "198.51.100.7:1111", "198.51.100.7:2222", "unknown", "[2001:db8::1]", "[2001:db8::1]:443", "2001:db8::1%eth0", '2001:db8::1%bad"tail', "[2001:db8::1:123456]", "2001:db8::a:b:c:d:10000"]) {
      const hub = await TestHub.connect(one.router.url, undefined, source);
      expect(await hub.register("laptop")).toEqual({ type: "code-refused", triesLeft: 0 });
      expect(await hub.closed).toEqual({ code: 1000, reason: "registration ended" });
    }
    for (let index = 0; index < 3; index += 1) expect(await registerFrom(one, "198.51.100.7")).toMatchObject({ state: expect.any(String) });
    for (let index = 0; index < 3; index += 1) expect(await registerFrom(one, "2001:db8::1")).toMatchObject({ state: expect.any(String) });
  });

  test("a full router measures a registration's 2 minutes on the monotonic clock, so a wall clock jump of 3 minutes does not let a new registration end one 15 seconds old", async () => {
    const one = await router({ clientAddressHeader: testSourceHeader });
    const hub = await TestHub.connect(one.router.url, undefined, "203.0.113.19");
    const registered = await hub.register("laptop");
    if (registered.type !== "registered") throw new Error("not registered");
    const pool = await Promise.all(Array.from({ length: 99 }, (_, index) => registerFrom(one, `203.0.113.${index + 20}`)));
    expect(pool.every((registration) => "state" in registration)).toBe(true);
    one.clock.advance(15_000);
    one.clock.time = one.clock.now() + 3 * minute;
    expect(await registerFrom(one, "198.51.100.1")).toEqual({ type: "code-refused", triesLeft: 0 });
    const page = await signIn(one, new URL(registered.signInUrl).searchParams.get("state") ?? "");
    expect(page.status).toBe(200);
    hub.pasteCode((await codeOn(page)).code);
    expect(await hub.nextOf("paired")).toMatchObject(person);
  });

  test("a person who signs in on a second registration ends their first, so one member holds at most one", async () => {
    const one = await router({ clientAddressHeader: testSourceHeader });
    const first = await registerFrom(one, "203.0.113.10");
    const second = await registerFrom(one, "203.0.113.11");
    if (!("state" in first) || !("state" in second)) throw new Error("not registered");
    expect((await signIn(one, first.state)).status).toBe(200);
    expect((await signIn(one, second.state)).status).toBe(200);
    expect(await first.hub.next()).toEqual({ type: "code-refused", triesLeft: 0 });
    expect(await first.hub.closed).toMatchObject({ code: 1000 });
  });
});
