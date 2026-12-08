import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Window } from "happy-dom";
import { reactionAdded } from "./fake-slack.ts";
import { pingIntervalMs } from "./router.ts";
import { connectPairedHub, createHubKeys, pairThroughSlack, startTestRouter, TestHub, testSourceHeader, type TestRouter } from "./test-hub.ts";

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
const minute = 60_000;
const quiet = { mrkdwn: "false", unfurl_links: "false", unfurl_media: "false", link_names: "false", parse: "none" };

const pairedNotice = (label: string) =>
  `A hub named "${label}" just paired with your Slack account in the shared Hedge app. Hedge did not choose this name: whoever started the pairing did. If you did not pair it, remove your authorization of the shared Hedge app on your workspace's Manage apps page, then pair your own hub again.`;
const copyNotice = "Two hubs keep taking turns on your Slack pairing with the shared Hedge app, so a copy of your hub's pairing may be in use somewhere else. If you did not make that copy, pair your hub again: the new pairing stops every copy of the old one.";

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
const copyNoticesTo = (one: TestRouter, who: { user: string }) => directMessages(one).filter((message) => message.channel === who.user && message.text === copyNotice);

async function eventually(check: () => boolean) {
  for (let turn = 0; turn < 2000 && !check(); turn += 1) await new Promise((wake) => setImmediate(wake));
  return check();
}

async function afterNoticesSoFar(one: TestRouter) {
  const seen = directMessages(one).filter((message) => message.channel === other.user).length;
  await pairThroughSlack(one, other, "barrier");
  expect(await eventually(() => directMessages(one).filter((message) => message.channel === other.user).length === seen + 1)).toBe(true);
}

const revokeWith = (databaseUrl: string, user: string) => Bun.spawnSync(["bun", join(import.meta.dir, "main.ts"), "revoke", user], { env: { ...process.env, DATABASE_URL: databaseUrl, HEDGE_ROUTER_ALLOWED_TEAM: team } });

async function registerFrom(one: TestRouter, source: string) {
  const hub = await TestHub.connect(one.router.url, undefined, source);
  const registered = await hub.register("laptop");
  return registered.type === "registered" ? { hub, state: new URL(registered.signInUrl).searchParams.get("state") ?? "" } : registered;
}

describe("a new pairing", () => {
  test("sends the person a direct message that names the hub's label as a name Hedge did not choose, on a first pairing and on one that takes over", async () => {
    const one = await router();
    await pairThroughSlack(one, person, "work laptop");
    await pairThroughSlack(one, person, "your-laptop (IT re-pair) <@U0000000666> & *bold* <https://evil.example|here>");
    expect(await eventually(() => directMessages(one).length === 2)).toBe(true);
    expect(directMessages(one)).toEqual([
      { channel: person.user, text: pairedNotice("work laptop"), ...quiet },
      { channel: person.user, text: pairedNotice("your-laptop (IT re-pair) &lt;@U0000000666&gt; &amp; *bold* &lt;https://evil.example|here&gt;"), ...quiet },
    ]);
  });

  test("shows the label on the sign-in page in quotes, as a name Hedge did not choose", async () => {
    const one = await router();
    const hub = await TestHub.connect(one.router.url);
    const registered = await hub.register("IT desk");
    if (registered.type !== "registered") throw new Error("not registered");
    const shown = await codeOn(await signIn(one, new URL(registered.signInUrl).searchParams.get("state") ?? ""));
    expect(shown.text).toContain(`A hub named "IT desk" asked for this sign-in.`);
    expect(shown.text).toContain(`Hedge did not choose this name: whoever started the pairing did.`);
    expect(shown.text).toContain(`If you did not start this pairing on your own hub, close this page.`);
  });

  test("shows a label's quotes, control characters, and bidi and zero-width format characters as ? in the direct message and on the sign-in page", async () => {
    const one = await router();
    const label = 'a"b\nc‮d​e f\u0007g';
    const shownLabel = "a?b?c?d?e?f?g";
    const sent = one.slackApi.holdBot("chat.postMessage");
    const hub = await TestHub.connect(one.router.url);
    const registered = await hub.register(label);
    if (registered.type !== "registered") throw new Error("not registered");
    const page = await signIn(one, new URL(registered.signInUrl).searchParams.get("state") ?? "");
    const window = new Window();
    window.document.write(await page.text());
    const shownOnPage = window.document.getElementById("hub")?.textContent;
    const code = window.document.getElementById("code")?.textContent ?? "";
    await window.happyDOM.close();
    expect(shownOnPage).toBe(shownLabel);
    hub.pasteCode(code);
    await hub.nextOf("paired");
    await sent.callArrived;
    sent.release();
    expect(directMessages(one)).toEqual([{ channel: person.user, text: pairedNotice(shownLabel), ...quiet }]);
  });
});

describe("a copy of a pairing", () => {
  test("that keeps taking the route from the hub gets the person one direct message a day, again after the day, and a single reconnect gets none", async () => {
    const one = await router();
    const keys = await createHubKeys();
    const first = await connectPairedHub(one, { ...person, keys });
    const takeTurns = async (turns: number) => {
      for (let turn = 0; turn < turns; turn += 1) {
        const copy = await TestHub.connect(one.router.url, keys);
        expect(await copy.reconnect(first.credential)).toEqual({ type: "ready", claims: true, writes: true });
        one.clock.advance(1_000);
      }
    };
    await takeTurns(1);
    await afterNoticesSoFar(one);
    expect(copyNoticesTo(one, person)).toEqual([]);
    one.clock.advance(10 * minute);
    await takeTurns(3);
    expect(await eventually(() => copyNoticesTo(one, person).length === 1)).toBe(true);
    expect(copyNoticesTo(one, person)).toEqual([{ channel: person.user, text: copyNotice, ...quiet }]);
    one.clock.advance(60 * minute);
    await takeTurns(3);
    await afterNoticesSoFar(one);
    expect(copyNoticesTo(one, person)).toHaveLength(1);
    one.clock.advance(24 * 60 * minute);
    await takeTurns(3);
    expect(await eventually(() => copyNoticesTo(one, person).length === 2)).toBe(true);
  });
});

describe("the revoke command", () => {
  test("cuts one person's hub at the router's next check, 30 seconds after a check that came just before it, refuses its credential, leaves other people alone, and the person pairs again", async () => {
    const databaseUrl = `sqlite://${join(folder, `${(databases += 1)}.db`)}`;
    const one = await router({ databaseUrl });
    const keys = await createHubKeys();
    const victim = await connectPairedHub(one, { ...person, keys });
    const bystander = await connectPairedHub(one, other);
    one.clock.advance(pingIntervalMs);
    const revoked = revokeWith(databaseUrl, person.user);
    expect({ exitCode: revoked.exitCode, stdout: revoked.stdout.toString() }).toEqual({ exitCode: 0, stdout: `revoked ${person.user}: their hub stops within a minute, and they pair again to come back\n` });

    one.clock.advance(pingIntervalMs);
    expect(await victim.hub.next()).toEqual({ type: "superseded" });
    const again = await TestHub.connect(one.router.url, keys);
    expect(await again.reconnect(victim.credential)).toEqual({ type: "superseded" });

    const mark = reactionAdded(team, other.user);
    await one.slack.send(mark);
    expect(await bystander.hub.nextOf("event")).toMatchObject({ id: mark.event_id });

    const repaired = await pairThroughSlack(one, person);
    const back = await TestHub.connect(one.router.url, repaired.keys);
    expect(await back.reconnect(repaired.credential)).toEqual({ type: "ready", claims: true, writes: true });
  });

  test("names a person it does not know and exits 1", async () => {
    const databaseUrl = `sqlite://${join(folder, `${(databases += 1)}.db`)}`;
    await router({ databaseUrl });
    const revoked = revokeWith(databaseUrl, "U0000000404");
    expect({ exitCode: revoked.exitCode, stderr: revoked.stderr.toString() }).toEqual({ exitCode: 1, stderr: "slack-router: U0000000404 has no pairing with this router\n" });
  });

  test("refuses DATABASE_URL=:memory:, since revoking needs the router's persistent database", () => {
    const revoked = revokeWith(":memory:", person.user);
    expect({ exitCode: revoked.exitCode, stderr: revoked.stderr.toString() }).toEqual({ exitCode: 1, stderr: "slack-router: revoke needs the router's persistent database: with DATABASE_URL=:memory:, the router keeps its pairings in its own memory, so rotate HEDGE_ROUTER_CREDENTIAL_KEY instead\n" });
  });

  test("runs only its update, so on a database where no router started it makes no table and exits 1", async () => {
    const path = join(folder, `${(databases += 1)}.db`);
    const revoked = revokeWith(`sqlite://${path}`, person.user);
    expect({ exitCode: revoked.exitCode, stderr: revoked.stderr.toString() }).toEqual({ exitCode: 1, stderr: "slack-router: the database at DATABASE_URL did not answer, or holds no router tables yet\n" });
    const database = new SQL(`sqlite://${path}`);
    expect(await database`SELECT name FROM sqlite_master`).toEqual([]);
    await database.close();
  });
});

describe("pairing registrations", () => {
  test("one source holds at most 3 live registrations, and another source still registers", async () => {
    const one = await router({ clientAddressHeader: testSourceHeader });
    const held = [];
    for (let count = 0; count < 3; count += 1) held.push(await registerFrom(one, "203.0.113.10"));
    expect(held.every((registration) => "state" in registration)).toBe(true);
    expect(await registerFrom(one, "203.0.113.10")).toEqual({ type: "code-refused", triesLeft: 0 });
    expect(await registerFrom(one, "203.0.113.11")).toMatchObject({ state: expect.any(String) });
  });

  test("a full router never ends a registration younger than 2 minutes, so a person on Slack's consent page still pairs", async () => {
    const one = await router({ clientAddressHeader: testSourceHeader });
    const hub = await TestHub.connect(one.router.url);
    const registered = await hub.register("laptop");
    if (registered.type !== "registered") throw new Error("not registered");
    const flood = await Promise.all(Array.from({ length: 100 }, (_, index) => registerFrom(one, `203.0.113.${index + 20}`)));
    expect(flood.filter((registration) => "state" in registration)).toHaveLength(99);
    expect(flood.filter((registration) => !("state" in registration))).toEqual([{ type: "code-refused", triesLeft: 0 }]);
    one.clock.advance(minute);
    const page = await signIn(one, new URL(registered.signInUrl).searchParams.get("state") ?? "");
    expect(page.status).toBe(200);
    hub.pasteCode((await codeOn(page)).code);
    expect(await hub.nextOf("paired")).toMatchObject(person);
  });

  test("the 3 registrations of a source count an IPv4 address without its port, and an IPv6 address by its first 64 bits", async () => {
    const one = await router({ clientAddressHeader: testSourceHeader });
    for (const source of ["198.51.100.7:1234", "198.51.100.7:5678", "198.51.100.7"]) expect(await registerFrom(one, source)).toMatchObject({ state: expect.any(String) });
    expect(await registerFrom(one, "198.51.100.7:9012")).toEqual({ type: "code-refused", triesLeft: 0 });
    expect(await registerFrom(one, "::ffff:198.51.100.7")).toEqual({ type: "code-refused", triesLeft: 0 });
    for (const source of ["2001:db8:1:2::a", "[2001:db8:1:2::b]:443", "2001:db8:1:2:ffff::c"]) expect(await registerFrom(one, source)).toMatchObject({ state: expect.any(String) });
    expect(await registerFrom(one, "[2001:db8:1:2:8000::d]:8443")).toEqual({ type: "code-refused", triesLeft: 0 });
    expect(await registerFrom(one, "2001:db8:1:3::a")).toMatchObject({ state: expect.any(String) });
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
