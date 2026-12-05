import { afterEach, describe, expect, test } from "bun:test";
import { openSealedToken, startTestRouter, TestHub, type TestRouter } from "./test-hub.ts";

const started: TestRouter[] = [];
const router = () => {
  const one = startTestRouter();
  started.push(one);
  return one;
};
afterEach(() => {
  for (const one of started.splice(0)) one.stop();
});

const person = { team: "T0000000001", user: "U0000000001" };

async function registeredHub(one: TestRouter, label = "laptop") {
  const hub = await TestHub.connect(one.router.url);
  const registered = await hub.register(label);
  if (registered.type !== "registered") throw new Error(`expected registered, got ${JSON.stringify(registered)}`);
  const state = new URL(registered.signInUrl).searchParams.get("state") ?? "";
  return { hub, registered, state };
}

const callback = (one: TestRouter, query: Record<string, string>) => fetch(new URL(`/slack/oauth/callback?${new URLSearchParams(query)}`, one.router.url));

async function signIn(one: TestRouter, state: string, who = person) {
  const approval = one.slackApi.approve(who.team, who.user);
  const page = await callback(one, { code: approval.code, state });
  const html = await page.text();
  const code = /<p id="code">([a-z ]+)<\/p>/.exec(html)?.[1] ?? "";
  return { page, html, code, tokenParts: approval.tokenParts };
}

describe("setup registers a hub", () => {
  test("a proved registration gets a Slack sign-in link that expires in ten minutes", async () => {
    const one = router();
    const { registered, state } = await registeredHub(one);
    const link = new URL(registered.signInUrl);
    expect(`${link.origin}${link.pathname}`).toBe("https://slack.com/oauth/v2/authorize");
    expect(link.searchParams.get("client_id")).toBe("1234.5678");
    expect(link.searchParams.get("user_scope")).toBe("reactions:read,chat:write");
    expect(link.searchParams.get("redirect_uri")).toBe("https://router.example/slack/oauth/callback");
    expect(link.searchParams.get("team")).toBe(person.team);
    expect(state).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(registered.expiresAt).toBe("2026-12-05T10:10:00.000Z");
  });

  test("a registration with a key that is not P-256 closes the socket", async () => {
    const one = router();
    const hub = await TestHub.connect(one.router.url);
    hub.send({ type: "hello", register: { signingKey: hub.keys.signingKey, encryptionKey: "AAAA", label: "laptop" } });
    expect((await hub.closed).code).toBe(1008);
  });
});

describe("registration checks", () => {
  test("a registration with a bad proof closes the socket and gets no sign-in link", async () => {
    const one = router();
    const hub = await TestHub.connect(one.router.url);
    hub.send({ type: "hello", register: { signingKey: hub.keys.signingKey, encryptionKey: hub.keys.encryptionKey, label: "laptop" } });
    await hub.nextOf("challenge");
    hub.send({ type: "proof", signature: "A".repeat(86) });
    expect((await hub.closed).code).toBe(1008);
  });

  test("a label longer than 100 characters closes the socket", async () => {
    const one = router();
    const hub = await TestHub.connect(one.router.url);
    hub.send({ type: "hello", register: { signingKey: hub.keys.signingKey, encryptionKey: hub.keys.encryptionKey, label: "x".repeat(101) } });
    expect((await hub.closed).code).toBe(1008);
  });
});

describe("the Slack callback", () => {
  test("pairs with the right code: the hub opens the token, and its credential reconnects", async () => {
    const one = router();
    const { hub, state } = await registeredHub(one, "work laptop");
    const { page, html, code, tokenParts } = await signIn(one, state);
    expect(page.status).toBe(200);
    expect(page.headers.get("cache-control")).toBe("no-store");
    expect(html).toContain("work laptop");
    expect(html).toContain("Type these only into the <code>hedge slack-trigger setup</code> you started yourself; never send them to anyone.");
    expect(code.split(" ")).toHaveLength(6);
    hub.typeCode(code);
    const paired = await hub.nextOf("paired");
    expect({ team: paired.team, user: paired.user }).toEqual(person);
    expect(openSealedToken(hub.keys, paired.token)).toBe(`xoxp-${tokenParts[0]}-${tokenParts[1]}`);
    expect((await hub.closed).code).toBe(1000);
    const again = await TestHub.connect(one.router.url, hub.keys);
    expect(await again.reconnect(paired.credential)).toEqual({ type: "ready" });
  });

  test("the code may be typed in capitals and with extra spaces", async () => {
    const one = router();
    const { hub, state } = await registeredHub(one);
    const { code } = await signIn(one, state);
    hub.typeCode(`  ${code.toUpperCase().split(" ").join("   ")} `);
    expect((await hub.next()).type).toBe("paired");
  });

  test("the router holds no plaintext token once the callback returned", async () => {
    const one = router();
    const { hub, state } = await registeredHub(one);
    const { code, tokenParts } = await signIn(one, state);
    Bun.gc(true);
    const heap = Bun.generateHeapSnapshot("v8");
    expect(heap.includes(`xoxp-${tokenParts[0]}-${tokenParts[1]}`)).toBe(false);
    hub.typeCode(code);
    expect(openSealedToken(hub.keys, (await hub.nextOf("paired")).token)).toBe(`xoxp-${tokenParts[0]}-${tokenParts[1]}`);
  });

  test("a sign-in link works once", async () => {
    const one = router();
    const { state } = await registeredHub(one);
    expect((await signIn(one, state)).page.status).toBe(200);
    expect((await signIn(one, state)).page.status).toBe(400);
  });

  test("an unknown state gets an error page and no exchange with Slack", async () => {
    const one = router();
    const approval = one.slackApi.approve(person.team, person.user);
    const page = await callback(one, { code: approval.code, state: "not-a-registration" });
    expect(page.status).toBe(400);
    expect(one.slackApi.exchanged).toEqual([]);
  });

  test("a callback after ten minutes, before the sweep, gets an error page and no exchange with Slack", async () => {
    const one = router();
    const { state } = await registeredHub(one);
    one.clock.time += 10 * 60_000;
    expect((await signIn(one, state)).page.status).toBe(400);
    expect(one.slackApi.exchanged).toEqual([]);
  });

  test("a bot token from Slack is refused and the registration ends", async () => {
    const one = router();
    const { hub, state } = await registeredHub(one);
    one.slackApi.answerNext(200, { ok: true, team: { id: person.team }, authed_user: { id: person.user, access_token: "not-a-user-token", token_type: "bot" } });
    expect((await callback(one, { code: "any", state })).status).toBe(502);
    expect(await hub.next()).toEqual({ type: "code-refused", triesLeft: 0 });
  });

  test("a person outside the allowlist is refused and the registration ends", async () => {
    const one = router();
    const { hub, state } = await registeredHub(one);
    const { page, code } = await signIn(one, state, { team: person.team, user: "U0000000077" });
    expect(page.status).toBe(403);
    expect(code).toBe("");
    expect(await hub.next()).toEqual({ type: "code-refused", triesLeft: 0 });
    expect((await hub.closed).code).toBe(1000);
  });

  test("a workspace outside the allowlist is refused", async () => {
    const one = router();
    const { hub, state } = await registeredHub(one);
    const { page } = await signIn(one, state, { team: "T0000000099", user: person.user });
    expect(page.status).toBe(403);
    expect(await hub.next()).toEqual({ type: "code-refused", triesLeft: 0 });
  });

  test("a failed exchange with Slack ends the registration", async () => {
    const one = router();
    const { hub, state } = await registeredHub(one);
    const page = await callback(one, { code: "a-code-slack-never-issued", state });
    expect(page.status).toBe(502);
    expect(await hub.next()).toEqual({ type: "code-refused", triesLeft: 0 });
  });

  test("Slack's 429 ends the registration", async () => {
    const one = router();
    const { hub, state } = await registeredHub(one);
    one.slackApi.answerNext(429, { ok: false, error: "ratelimited" });
    const page = await callback(one, { code: "any", state });
    expect(page.status).toBe(503);
    expect(await hub.next()).toEqual({ type: "code-refused", triesLeft: 0 });
  });

  test("Slack out of reach ends the registration with an error page", async () => {
    const one = router();
    const { hub, state } = await registeredHub(one);
    one.slackApi.stop();
    const page = await callback(one, { code: "any", state });
    expect(page.status).toBe(502);
    expect(await hub.next()).toEqual({ type: "code-refused", triesLeft: 0 });
  });

  test("a callback without a code ends the registration", async () => {
    const one = router();
    const { hub, state } = await registeredHub(one);
    const page = await callback(one, { error: "access_denied", state });
    expect(page.status).toBe(400);
    expect(await hub.next()).toEqual({ type: "code-refused", triesLeft: 0 });
  });

  test("the host label is shown as text, never as markup", async () => {
    const one = router();
    const { state } = await registeredHub(one, "<script>alert(1)</script>");
    const { html } = await signIn(one, state);
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  });
});

describe("the code", () => {
  test("a code typed before the callback does not count as a try", async () => {
    const one = router();
    const { hub, state } = await registeredHub(one);
    hub.typeCode("too early");
    expect(await hub.next()).toEqual({ type: "code-refused", triesLeft: 5 });
    const { code } = await signIn(one, state);
    hub.typeCode(code);
    expect((await hub.next()).type).toBe("paired");
  });

  test("five wrong codes drop the whole record", async () => {
    const one = router();
    const { hub, state } = await registeredHub(one);
    await signIn(one, state);
    for (const triesLeft of [4, 3, 2, 1]) {
      hub.typeCode("wrong words typed here by someone");
      expect(await hub.next()).toEqual({ type: "code-refused", triesLeft });
    }
    hub.typeCode("wrong words typed here by someone");
    expect(await hub.next()).toEqual({ type: "code-refused", triesLeft: 0 });
    expect((await hub.closed).code).toBe(1000);
  });

  test("a registration expires after ten minutes", async () => {
    const one = router();
    const { hub, state } = await registeredHub(one);
    one.clock.advance(10 * 60_000);
    expect(await hub.next()).toEqual({ type: "code-refused", triesLeft: 0 });
    expect((await signIn(one, state)).page.status).toBe(400);
  });

  test("a right code typed after ten minutes, before the sweep, ends the registration", async () => {
    const one = router();
    const { hub, state } = await registeredHub(one);
    const { code } = await signIn(one, state);
    one.clock.time += 10 * 60_000;
    hub.typeCode(code);
    expect(await hub.next()).toEqual({ type: "code-refused", triesLeft: 0 });
  });

  test("a registered hub waiting for its sign-in outlives the one-minute proof deadline", async () => {
    const one = router();
    const { hub, state } = await registeredHub(one);
    one.clock.advance(5 * 60_000);
    hub.typeCode("too early");
    expect(await hub.next()).toEqual({ type: "code-refused", triesLeft: 5 });
    hub.typeCode((await signIn(one, state)).code);
    expect((await hub.next()).type).toBe("paired");
  });

  test("a registered hub sends nothing but codes", async () => {
    const one = router();
    const { hub } = await registeredHub(one);
    hub.ack("Ev000000001");
    expect((await hub.closed).code).toBe(1008);
  });

  test("a registration whose socket closed is gone", async () => {
    const one = router();
    const { hub, state } = await registeredHub(one);
    await hub.close();
    expect((await signIn(one, state)).page.status).toBe(400);
  });

  test("the oldest pending registration is evicted past 100", async () => {
    const one = router();
    const oldest = await registeredHub(one);
    for (let index = 0; index < 99; index += 1) await registeredHub(one);
    expect(oldest.hub).toBeDefined();
    await registeredHub(one);
    expect(await oldest.hub.next()).toEqual({ type: "code-refused", triesLeft: 0 });
    const reconnecting = await TestHub.connect(one.router.url);
    expect((await reconnecting.register("one more")).type).toBe("registered");
    expect((await signIn(one, oldest.state)).page.status).toBe(400);
  });
});

describe("pairing again", () => {
  test("a second paired hub supersedes the first, which cannot resume", async () => {
    const one = router();
    const pair = async () => {
      const { hub, state } = await registeredHub(one);
      hub.typeCode((await signIn(one, state)).code);
      const { credential } = await hub.nextOf("paired");
      const live = await TestHub.connect(one.router.url, hub.keys);
      expect(await live.reconnect(credential)).toEqual({ type: "ready" });
      return { live, credential, keys: hub.keys };
    };
    const first = await pair();
    await pair();
    expect(await first.live.next()).toEqual({ type: "superseded" });
    const retry = await TestHub.connect(one.router.url, first.keys);
    expect(await retry.reconnect(first.credential)).toEqual({ type: "superseded" });
  });

  test("two pairings before either hub reconnects get different generations, and the later one wins", async () => {
    const one = router();
    const paired = async () => {
      const { hub, state } = await registeredHub(one);
      hub.typeCode((await signIn(one, state)).code);
      return { keys: hub.keys, credential: (await hub.nextOf("paired")).credential };
    };
    const first = await paired();
    const second = await paired();
    const secondLive = await TestHub.connect(one.router.url, second.keys);
    expect(await secondLive.reconnect(second.credential)).toEqual({ type: "ready" });
    const firstLive = await TestHub.connect(one.router.url, first.keys);
    expect(await firstLive.reconnect(first.credential)).toEqual({ type: "superseded" });
  });
});
