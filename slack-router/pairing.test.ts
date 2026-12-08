import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { Window } from "happy-dom";
import { startFakeSlackApi } from "./fake-slack.ts";
import { connectPairedHub, createHubKeys, openSealedToken, signNonce, startTestRouter, TestHub, testBotToken, testSourceHeader, type TestRouter } from "./test-hub.ts";
import { fromBase64Url, toBase64Url } from "./wire.ts";

const started: TestRouter[] = [];
const router = async () => {
  const one = await startTestRouter({ clientAddressHeader: testSourceHeader });
  started.push(one);
  return one;
};
afterEach(() => {
  for (const one of started.splice(0)) one.stop();
});

const person = { team: "T0000000001", user: "U0000000001" };

let sources = 0;
const nextSource = () => `198.51.100.${(sources = (sources % 250) + 1)}`;
const memberNumber = (index: number) => ({ team: person.team, user: `U${String(index + 1).padStart(10, "0")}` });
const registrationSparedMs = 2 * 60_000;

async function registeredHub(one: TestRouter, label = "laptop") {
  const hub = await TestHub.connect(one.router.url, undefined, nextSource());
  const registered = await hub.register(label);
  if (registered.type !== "registered") throw new Error(`expected registered, got ${JSON.stringify(registered)}`);
  const state = new URL(registered.signInUrl).searchParams.get("state") ?? "";
  return { hub, registered, state };
}

const callback = (one: TestRouter, query: Record<string, string>) => fetch(new URL(`/slack/oauth/callback?${new URLSearchParams(query)}`, one.router.url));

async function readPage(html: string) {
  const window = new Window();
  window.document.write(html);
  const { document } = window;
  const page = { code: document.getElementById("code")?.textContent ?? "", codeParts: document.getElementById("code")?.children.length ?? -1, label: document.getElementById("hub")?.textContent ?? "", text: document.body.textContent ?? "", next: document.querySelector(".next")?.textContent ?? "", scripts: document.querySelectorAll("script").length, styles: [...document.querySelectorAll("style")].map((style) => style.textContent ?? ""), mark: document.querySelector("header svg")?.getAttribute("aria-label") ?? "" };
  await window.happyDOM.close();
  return page;
}

async function signIn(one: TestRouter, state: string, who = person) {
  const approval = one.slackApi.approve(who.team, who.user);
  const page = await callback(one, { code: approval.code, state });
  const shown = await readPage(await page.text());
  return { page, shown, code: shown.code, tokenParts: approval.tokenParts };
}

const p384Key = async () => toBase64Url(await crypto.subtle.exportKey("spki", (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-384" }, true, ["deriveBits"])).publicKey));

describe("setup registers a hub", () => {
  test("a proved registration gets a Slack sign-in link that expires in ten minutes", async () => {
    const one = await router();
    const { registered, state } = await registeredHub(one);
    const link = new URL(registered.signInUrl);
    expect(`${link.origin}${link.pathname}`).toBe("https://slack.com/oauth/v2/authorize");
    expect(link.searchParams.get("client_id")).toBe("1234.5678");
    expect(link.searchParams.get("user_scope")).toBe("reactions:read");
    expect(link.searchParams.get("redirect_uri")).toBe("https://router.example/slack/oauth/callback");
    expect(link.searchParams.get("team")).toBe(person.team);
    expect(registered.expiresAt).toBe("2026-12-05T10:10:00.000Z");
  });

  test("a registration with an encryption key on another curve closes the socket", async () => {
    const one = await router();
    const hub = await TestHub.connect(one.router.url);
    hub.send({ type: "hello", register: { signingKey: hub.keys.signingKey, encryptionKey: await p384Key(), label: "laptop" } });
    expect((await hub.closed).code).toBe(1008);
  });
});

describe("registration checks", () => {
  test("a registration with a bad proof closes the socket and gets no sign-in link", async () => {
    const one = await router();
    const hub = await TestHub.connect(one.router.url);
    hub.send({ type: "hello", register: { signingKey: hub.keys.signingKey, encryptionKey: hub.keys.encryptionKey, label: "laptop" } });
    await hub.nextOf("challenge");
    hub.send({ type: "proof", signature: "A".repeat(86) });
    expect((await hub.closed).code).toBe(1008);
  });

  test("a label longer than 100 characters closes the socket", async () => {
    const one = await router();
    const hub = await TestHub.connect(one.router.url);
    hub.send({ type: "hello", register: { signingKey: hub.keys.signingKey, encryptionKey: hub.keys.encryptionKey, label: "x".repeat(101) } });
    expect((await hub.closed).code).toBe(1008);
  });
});

describe("the Slack callback", () => {
  test("pairs from the answer Slack documents for oauth.v2.access on an install with a bot and a user token", async () => {
    const one = await router();
    const userToken = ["xoxp", crypto.randomUUID()].join("-");
    const documented = {
      ok: true,
      access_token: ["xoxb", crypto.randomUUID()].join("-"),
      token_type: "bot",
      scope: "commands,incoming-webhook",
      bot_user_id: "U0000000002",
      app_id: "A0000000001",
      team: { name: "Test team", id: person.team },
      enterprise: { name: "Test grid", id: "E0000000001" },
      authed_user: { id: person.user, scope: "reactions:read", access_token: userToken, token_type: "user" },
    };
    const { hub, state } = await registeredHub(one);
    one.slackApi.answerNext(200, documented);
    const page = await callback(one, { code: "a-code", state });
    expect(page.status).toBe(200);
    hub.pasteCode((await readPage(await page.text())).code);
    const paired = await hub.nextOf("paired");
    expect({ team: paired.team, user: paired.user }).toEqual(person);
    expect(await openSealedToken(hub.keys, paired.token)).toBe(userToken);
  });

  test("pairs with the right code: the hub opens the token, and its credential reconnects", async () => {
    const one = await router();
    const { hub, state } = await registeredHub(one, "work laptop");
    const { page, shown, code, tokenParts } = await signIn(one, state);
    expect(page.status).toBe(200);
    expect(page.headers.get("cache-control")).toBe("no-store");
    expect(shown.label).toBe("work laptop");
    expect(shown.text).toContain('A hub named "work laptop" asked for this sign-in. Hedge did not choose this name: whoever started the pairing did.');
    expect(shown.text).toContain("Copy this pairing code and paste it where it asked for it: into the card your agent opened, or at the hedge slack-trigger pair prompt in your terminal.");
    expect(shown.text).toContain("If you did not start this pairing on your own hub, close this page. Never send this code to anyone: it pairs your Slack with that hub.");
    expect(shown.next).toBe("If your hub asks for six words, run hedge update on it first, then pair again.");
    expect([shown.codeParts, code]).toEqual([0, expect.stringMatching(/^hsp_[A-Za-z0-9_-]{32}$/)]);
    hub.pasteCode(code);
    const paired = await hub.nextOf("paired");
    expect({ team: paired.team, user: paired.user }).toEqual(person);
    expect(await openSealedToken(hub.keys, paired.token)).toBe(`xoxp-${tokenParts[0]}-${tokenParts[1]}`);
    expect((await hub.closed).code).toBe(1000);
    const again = await TestHub.connect(one.router.url, hub.keys);
    expect(await again.reconnect(paired.credential)).toEqual({ type: "ready", claims: true, writes: true });
  });

  test("the code pairs when pasted with spaces and line breaks around it", async () => {
    const one = await router();
    const { hub, state } = await registeredHub(one);
    const { code } = await signIn(one, state);
    hub.pasteCode(`  ${code}\r\n`);
    expect((await hub.next()).type).toBe("paired");
  });

  test("the code keeps its case: the code with its case changed costs a try, and the code as shown still pairs", async () => {
    const one = await router();
    const { hub, state } = await registeredHub(one);
    const { code } = await signIn(one, state);
    const otherCase = [...code].map((char) => (char === char.toLowerCase() ? char.toUpperCase() : char.toLowerCase())).join("");
    hub.pasteCode(otherCase === code ? `${code.slice(1)}A` : otherCase);
    expect(await hub.next()).toEqual({ type: "code-refused", triesLeft: 4 });
    hub.pasteCode(code);
    expect((await hub.next()).type).toBe("paired");
  });

  test("a sign-in link works once", async () => {
    const one = await router();
    const { state } = await registeredHub(one);
    expect((await signIn(one, state)).page.status).toBe(200);
    expect((await signIn(one, state)).page.status).toBe(400);
  });

  test("a second callback while the first one's exchange runs is refused, and the first still finishes", async () => {
    const one = await router();
    const { state } = await registeredHub(one);
    const held = one.slackApi.holdNext();
    const approval = one.slackApi.approve(person.team, person.user);
    const first = callback(one, { code: approval.code, state });
    await held.exchangeArrived;
    expect((await callback(one, { code: approval.code, state })).status).toBe(400);
    held.release();
    expect((await first).status).toBe(200);
  });

  test("a used link opened again after ten minutes, before the sweep, ends its registration at once", async () => {
    const one = await router();
    const { hub, state } = await registeredHub(one);
    expect((await signIn(one, state)).page.status).toBe(200);
    one.clock.time += 10 * 60_000;
    expect((await callback(one, { code: "any", state })).status).toBe(400);
    expect(await hub.next()).toEqual({ type: "code-refused", triesLeft: 0 });
  });

  test("an unknown state gets an error page and no exchange with Slack", async () => {
    const one = await router();
    const approval = one.slackApi.approve(person.team, person.user);
    const page = await callback(one, { code: approval.code, state: "not-a-registration" });
    expect(page.status).toBe(400);
    expect(one.slackApi.exchanged).toEqual([]);
  });

  test("a callback after ten minutes, before the sweep, gets an error page, no exchange with Slack, and ends the registration", async () => {
    const one = await router();
    const { hub, state } = await registeredHub(one);
    one.clock.time += 10 * 60_000;
    expect((await signIn(one, state)).page.status).toBe(400);
    expect(one.slackApi.exchanged).toEqual([]);
    expect(await hub.next()).toEqual({ type: "code-refused", triesLeft: 0 });
    one.clock.time -= 60_000;
    expect((await signIn(one, state)).page.status).toBe(400);
    expect(one.slackApi.exchanged).toEqual([]);
  });

  test("a hub that closes while Slack confirms its sign-in gets no code on the page", async () => {
    const one = await router();
    const { hub, state } = await registeredHub(one);
    const held = one.slackApi.holdNext();
    const approval = one.slackApi.approve(person.team, person.user);
    const pending = callback(one, { code: approval.code, state });
    await held.exchangeArrived;
    await hub.close();
    held.release();
    const page = await pending;
    expect(page.status).toBe(400);
    expect((await readPage(await page.text())).code).toBe("");
  });

  test("a bot token from Slack is refused and the registration ends", async () => {
    const one = await router();
    const { hub, state } = await registeredHub(one);
    one.slackApi.answerNext(200, { ok: true, team: { id: person.team }, authed_user: { id: person.user, access_token: "not-a-user-token", token_type: "bot" } });
    expect((await callback(one, { code: "any", state })).status).toBe(502);
    expect(await hub.next()).toEqual({ type: "code-refused", triesLeft: 0, ended: "slackUnconfirmed" });
  });

  test("a sign-in that Slack confirms after ten minutes, before the sweep, shows no code and ends the registration", async () => {
    const one = await router();
    const { hub, state } = await registeredHub(one);
    const held = one.slackApi.holdNext();
    const approval = one.slackApi.approve(person.team, person.user);
    const pending = callback(one, { code: approval.code, state });
    await held.exchangeArrived;
    one.clock.time += 10 * 60_000;
    held.release();
    const page = await pending;
    expect(page.status).toBe(400);
    expect((await readPage(await page.text())).code).toBe("");
    expect(await hub.next()).toEqual({ type: "code-refused", triesLeft: 0 });
  });

  test("any member of the workspace pairs, with no list of Slack users to join first", async () => {
    const one = await router();
    const member = { team: person.team, user: "U0000000077" };
    const { hub, state } = await registeredHub(one);
    const { page, code } = await signIn(one, state, member);
    expect([page.status, code.length]).toEqual([200, 36]);
    hub.pasteCode(code);
    const { credential } = await hub.nextOf("paired");
    const live = await TestHub.connect(one.router.url, hub.keys);
    expect(await live.reconnect(credential)).toEqual({ type: "ready", claims: true, writes: true });
  });

  test("a person from another workspace is refused, the registration ends, and the page says to sign in with the shared app's workspace", async () => {
    const one = await router();
    const { hub, state } = await registeredHub(one);
    const { page, code, shown } = await signIn(one, state, { team: "T0000000002", user: person.user });
    expect(page.status).toBe(403);
    expect(code).toBe("");
    expect(shown.text).toContain("The Slack account you signed in with belongs to another Slack workspace than the shared Hedge app.");
    expect(shown.next).toBe("Next: Sign in with your account in the workspace that has the shared Hedge app. Pair again: ask your agent to pair your hub, or run hedge slack-trigger pair.");
    expect(await hub.next()).toEqual({ type: "code-refused", triesLeft: 0, ended: "notAllowed" });
    expect((await hub.closed).code).toBe(1000);
  });

  test("a person from another workspace hears so, whatever scopes Slack granted", async () => {
    const one = await router();
    const { state } = await registeredHub(one);
    const approval = one.slackApi.approve("T0000000002", person.user, ["reactions:read", "users:read", "files:read"]);
    const page = await callback(one, { code: approval.code, state });
    expect(page.status).toBe(403);
    expect((await readPage(await page.text())).text).toContain("belongs to another Slack workspace than the shared Hedge app.");
  });

  test("a failed exchange with Slack ends the registration", async () => {
    const one = await router();
    const { hub, state } = await registeredHub(one);
    const page = await callback(one, { code: "a-code-slack-never-issued", state });
    expect(page.status).toBe(502);
    expect(await hub.next()).toEqual({ type: "code-refused", triesLeft: 0, ended: "slackUnconfirmed" });
  });

  test("Slack's 429 ends the registration", async () => {
    const one = await router();
    const { hub, state } = await registeredHub(one);
    one.slackApi.answerNext(429, { ok: false, error: "ratelimited" });
    const page = await callback(one, { code: "any", state });
    expect(page.status).toBe(503);
    expect(await hub.next()).toEqual({ type: "code-refused", triesLeft: 0, ended: "slackBusy" });
  });

  test("Slack out of reach ends the registration with an error page", async () => {
    const one = await router();
    const { hub, state } = await registeredHub(one);
    one.slackApi.stop();
    const page = await callback(one, { code: "any", state });
    expect(page.status).toBe(502);
    expect(await hub.next()).toEqual({ type: "code-refused", triesLeft: 0, ended: "slackUnconfirmed" });
  });

  test("a callback without a code ends the registration", async () => {
    const one = await router();
    const { hub, state } = await registeredHub(one);
    const page = await callback(one, { error: "access_denied", state });
    expect(page.status).toBe(400);
    expect(await hub.next()).toEqual({ type: "code-refused", triesLeft: 0, ended: "declined" });
  });

  test("the sign-in page wears Hedge's mark and runs only the one inline style its policy allows, and no script", async () => {
    const one = await router();
    const { state } = await registeredHub(one);
    const { page, shown } = await signIn(one, state);
    const policy = page.headers.get("content-security-policy") ?? "";
    const hashes = shown.styles.map((style) => `'sha256-${new Bun.CryptoHasher("sha256").update(style).digest("base64")}'`);
    expect(shown.mark).toBe("Hedge");
    expect(shown.styles).toHaveLength(1);
    expect(policy).toBe(`default-src 'none'; style-src ${hashes[0]}; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`);
    expect(shown.scripts).toBe(0);
  });

  test("a failed sign-in shows its cause and the one next step on a page that looks like Hedge", async () => {
    const one = await router();
    const { state } = await registeredHub(one);
    const page = await callback(one, { error: "access_denied", state });
    const shown = await readPage(await page.text());
    expect(shown.mark).toBe("Hedge");
    expect(shown.text).toContain("Sign-in failed");
    expect(shown.text).toContain("Slack did not sign you in: the sign-in was cancelled.");
    expect(shown.next).toBe("Next: Choose Allow on Slack's page this time. Pair again: ask your agent to pair your hub, or run hedge slack-trigger pair.");
  });

  test("the host label is shown as text, never as markup", async () => {
    const one = await router();
    const { state } = await registeredHub(one, "<script>alert(1)</script>");
    const { shown } = await signIn(one, state);
    expect(shown.label).toBe("<script>alert(1)</script>");
    expect(shown.scripts).toBe(0);
  });
});

describe("a router in its own process", () => {
  test("pairs a hub with a sealed token that only the hub opens, and writes the token to neither stdout nor stderr", async () => {
    const app = { clientId: "1234.5678", clientSecret: ["test", "client", "secret"].join("-"), redirectUri: "https://router.example/slack/oauth/callback" };
    const slackApi = startFakeSlackApi(app, { token: testBotToken, team: "T0000000001" });
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "test-router-process.ts"), JSON.stringify({ ...app, apiBase: slackApi.apiBase.href })], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    const lines = child.stdout.pipeThrough(new TextDecoderStream()).getReader();
    let buffered = "";
    const nextLine = async (): Promise<string> => {
      while (!buffered.includes("\n")) {
        const { value, done } = await lines.read();
        if (done) throw new Error("the router process ended");
        buffered += value;
      }
      const [line = "", ...rest] = buffered.split("\n");
      buffered = rest.join("\n");
      return line;
    };
    try {
      const url = new URL(await nextLine());
      const hub = await TestHub.connect(url);
      const label = `label-${crypto.randomUUID()}`;
      const registered = await hub.register(label);
      if (registered.type !== "registered") throw new Error(`expected registered, got ${JSON.stringify(registered)}`);
      const state = new URL(registered.signInUrl).searchParams.get("state") ?? "";
      const approval = slackApi.approve(person.team, person.user);
      const shown = await readPage(await (await fetch(new URL(`/slack/oauth/callback?${new URLSearchParams({ code: approval.code, state })}`, url))).text());
      const token = () => ["xoxp", ...approval.tokenParts].join("-");
      hub.pasteCode(shown.code);
      expect(await openSealedToken(hub.keys, (await hub.nextOf("paired")).token)).toBe(token());
      child.stdin.write("stop\n");
      await child.stdin.flush();
      let rest = buffered;
      for (let read = await lines.read(); !read.done; read = await lines.read()) rest += read.value;
      expect(await child.exited).toBe(0);
      expect(rest + (await new Response(child.stderr).text())).not.toContain(approval.tokenParts[0]);
    } finally {
      child.kill();
      slackApi.stop();
    }
  });
});

describe("the exchange with Slack", () => {
  test("an exchange that takes eight seconds is cancelled, gets an error page, and ends the registration", async () => {
    const one = await router();
    const { hub, state } = await registeredHub(one);
    const held = one.slackApi.holdNext();
    const approval = one.slackApi.approve(person.team, person.user);
    const pending = callback(one, { code: approval.code, state });
    await held.exchangeArrived;
    one.clock.advance(7_999);
    one.clock.advance(1);
    await held.exchangeAborted;
    const page = await pending;
    expect(page.status).toBe(504);
    expect((await readPage(await page.text())).code).toBe("");
    expect(await hub.next()).toEqual({ type: "code-refused", triesLeft: 0, ended: "slackSlow" });
    held.release();
  });

  test("an exchange that Slack answers after 7,999 milliseconds still signs the person in", async () => {
    const one = await router();
    const { hub, state } = await registeredHub(one);
    const held = one.slackApi.holdNext();
    const approval = one.slackApi.approve(person.team, person.user);
    const pending = callback(one, { code: approval.code, state });
    await held.exchangeArrived;
    one.clock.advance(7_999);
    held.release();
    const page = await pending;
    expect(page.status).toBe(200);
    hub.pasteCode((await readPage(await page.text())).code);
    expect((await hub.next()).type).toBe("paired");
  });

  test("a wall clock stepped forward eight seconds during the exchange does not cut it short", async () => {
    const one = await router();
    const { hub, state } = await registeredHub(one);
    const held = one.slackApi.holdNext();
    const pending = callback(one, { code: one.slackApi.approve(person.team, person.user).code, state });
    await held.exchangeArrived;
    one.clock.time += 8_000;
    one.clock.advance(1);
    held.release();
    const page = await pending;
    expect(page.status).toBe(200);
    hub.pasteCode((await readPage(await page.text())).code);
    expect((await hub.next()).type).toBe("paired");
  });

  const slowSlack = async (one: TestRouter) => {
    const { state } = await registeredHub(one);
    const held = one.slackApi.holdNext();
    const pending = callback(one, { code: one.slackApi.approve(person.team, person.user).code, state });
    await held.exchangeArrived;
    one.clock.advance(8_000);
    await held.exchangeAborted;
    const page = await pending;
    held.release();
    return page;
  };
  const busySlack = async (one: TestRouter) => {
    const { state } = await registeredHub(one);
    one.slackApi.answerNext(429, { ok: false, error: "ratelimited" });
    return callback(one, { code: "any", state });
  };
  const outcomes: [string, string, number, (one: TestRouter) => Promise<Response>][] = [
    ["a declined sign-in", "declined", 400, async (one) => callback(one, { error: "access_denied", state: (await registeredHub(one)).state })],
    ["a code Slack did not confirm", "slackUnconfirmed", 502, async (one) => callback(one, { code: "a-code-slack-never-issued", state: (await registeredHub(one)).state })],
    ["a grant of other scopes", "otherScopes", 403, async (one) => callback(one, { code: one.slackApi.approve(person.team, person.user, ["reactions:read", "users:read", "files:read"]).code, state: (await registeredHub(one)).state })],
    ["Slack's 429", "slackBusy", 503, busySlack],
    ["a Slack that answers too late", "slackSlow", 504, slowSlack],
    ["an account from another workspace", "notAllowed", 403, async (one) => (await signIn(one, (await registeredHub(one)).state, { team: "T0000000002", user: "U0000000099" })).page],
  ];

  test.each(outcomes)("the hourly counts name %s as %s, and never who signed in", async (_, outcome, status, attempt) => {
    const one = await router();
    expect((await attempt(one)).status).toBe(status);
    one.clock.advance(60 * 60_000);
    expect(JSON.parse(one.logs[0] ?? "{}").signIns).toEqual({ [outcome]: 1 });
    expect(one.logs.join("\n")).not.toContain("U00000000");
  });

  test("a sign-in that pairs counts signedIn and paired, and never who signed in", async () => {
    const one = await router();
    const { hub, state } = await registeredHub(one);
    const { code } = await signIn(one, state);
    hub.pasteCode(code);
    expect((await hub.next()).type).toBe("paired");
    one.clock.advance(60 * 60_000);
    expect(JSON.parse(one.logs[0] ?? "{}").signIns).toEqual({ signedIn: 1, paired: 1 });
    expect(one.logs.join("\n")).not.toContain("U00000000");
  });

  test("a sign-in counts signedIn in the hour its page showed the code, and paired in the hour the hub sent it back", async () => {
    const one = await router();
    one.clock.advance(60 * 60_000 - 5_000);
    const { hub, state } = await registeredHub(one);
    const { code } = await signIn(one, state);
    one.clock.advance(10_000);
    hub.pasteCode(code);
    expect((await hub.next()).type).toBe("paired");
    one.clock.advance(60 * 60_000);
    expect(one.logs.map((line) => JSON.parse(line).signIns)).toEqual([{ signedIn: 1 }, { paired: 1 }]);
  });


  test("an encryption key the router cannot seal to never pairs, whichever step refuses it", async () => {
    const one = await router();
    const keys = await createHubKeys();
    const hub = await TestHub.connect(one.router.url, { ...keys, encryptionKey: toBase64Url(new Uint8Array([...fromBase64Url(keys.encryptionKey), 0])) });
    const frameOrClose = () => hub.next().then((frame) => ({ frame }), async () => ({ closed: await hub.closed }));
    hub.send({ type: "hello", register: { signingKey: hub.keys.signingKey, encryptionKey: hub.keys.encryptionKey, label: "laptop" } });
    const first = await frameOrClose();
    if ("frame" in first && first.frame.type === "challenge") hub.send({ type: "proof", signature: await signNonce(hub.keys, first.frame.nonce) });
    const registered = "frame" in first && first.frame.type === "challenge" ? await frameOrClose() : first;
    const signInOutcome = async (signInUrl: string) => {
      const { page, code } = await signIn(one, new URL(signInUrl).searchParams.get("state") ?? "");
      const frame = await hub.next();
      one.clock.advance(60 * 60_000);
      return { refusedAt: "sign-in", status: page.status, code, frame, signIns: JSON.parse(one.logs[0] ?? "{}").signIns };
    };
    const outcome = "frame" in registered && registered.frame.type === "registered" ? await signInOutcome(registered.frame.signInUrl) : { refusedAt: "registration", ...registered };
    const refusals: unknown[] = [{ refusedAt: "registration", closed: { code: 1008, reason: "protocol" } }, { refusedAt: "sign-in", status: 400, code: "", frame: { type: "code-refused", triesLeft: 0, ended: "unsealable" }, signIns: { unsealable: 1 } }];
    expect(refusals).toContainEqual(outcome);
  });

  test("a sign-in that Slack confirms after its registration expired counts as no outcome", async () => {
    const one = await router();
    const { state } = await registeredHub(one);
    const held = one.slackApi.holdNext();
    const pending = callback(one, { code: one.slackApi.approve(person.team, person.user).code, state });
    await held.exchangeArrived;
    one.clock.time += 10 * 60_000;
    held.release();
    expect((await pending).status).toBe(400);
    one.clock.advance(60 * 60_000);
    expect(JSON.parse(one.logs[0] ?? "{}").signIns).toEqual({});
  });

  test("an exchange cancelled because its hub closed counts as no outcome", async () => {
    const one = await router();
    const { hub, state } = await registeredHub(one);
    const held = one.slackApi.holdNext();
    const pending = callback(one, { code: one.slackApi.approve(person.team, person.user).code, state });
    await held.exchangeArrived;
    await hub.close();
    await held.exchangeAborted;
    expect((await pending).status).toBe(400);
    held.release();
    one.clock.advance(60 * 60_000);
    expect(JSON.parse(one.logs[0] ?? "{}").signIns).toEqual({});
  });

  test("an answer whose body stalls past eight seconds gets the same error page as a slow answer", async () => {
    const one = await router();
    const { hub, state } = await registeredHub(one);
    const stalled = one.slackApi.stallBodyNext();
    const approval = one.slackApi.approve(person.team, person.user);
    const pending = callback(one, { code: approval.code, state });
    await stalled.headersSent;
    one.clock.advance(8_000);
    await stalled.exchangeAborted;
    const page = await pending;
    expect(page.status).toBe(504);
    expect(await hub.next()).toEqual({ type: "code-refused", triesLeft: 0, ended: "slackSlow" });
  });

  test("an exchange that answers in time keeps its sign-in after the eight seconds pass", async () => {
    const one = await router();
    const { hub, state } = await registeredHub(one);
    const { code } = await signIn(one, state);
    one.clock.advance(8_000);
    hub.pasteCode(code);
    expect((await hub.next()).type).toBe("paired");
  });

  test("a hub that closes during the exchange cancels it", async () => {
    const one = await router();
    const { hub, state } = await registeredHub(one);
    const held = one.slackApi.holdNext();
    const approval = one.slackApi.approve(person.team, person.user);
    const pending = callback(one, { code: approval.code, state });
    await held.exchangeArrived;
    await hub.close();
    await held.exchangeAborted;
    expect((await pending).status).toBe(400);
    held.release();
  });

  test("eviction spares a registration whose exchange runs, and it still pairs", async () => {
    const one = await router();
    const exchanging = await registeredHub(one);
    const oldestWaiting = await registeredHub(one);
    for (let index = 0; index < 98; index += 1) await registeredHub(one);
    one.clock.advance(registrationSparedMs);
    const held = one.slackApi.holdNext();
    const approval = one.slackApi.approve(person.team, person.user);
    const pending = callback(one, { code: approval.code, state: exchanging.state });
    await held.exchangeArrived;
    await registeredHub(one);
    expect(await oldestWaiting.hub.next()).toEqual({ type: "code-refused", triesLeft: 0 });
    held.release();
    const shown = await readPage(await (await pending).text());
    exchanging.hub.pasteCode(shown.code);
    expect((await exchanging.hub.next()).type).toBe("paired");
  });

  for (const [name, scopes] of [
    ["an extra scope", ["reactions:read", "files:read"]],
    ["a scope swapped for another", ["files:read"]],
    ["a missing scope", []],
  ] as const) {
    test(`a grant with ${name} is refused, shows no code, and ends the registration`, async () => {
      const one = await router();
      const { hub, state } = await registeredHub(one);
      const approval = one.slackApi.approve(person.team, person.user, [...scopes]);
      const page = await callback(one, { code: approval.code, state });
      expect(page.status).toBe(403);
      const shown = await readPage(await page.text());
      expect([shown.code, shown.text.includes("other permissions than reading your reactions alone")]).toEqual(["", true]);
      expect(await hub.next()).toEqual({ type: "code-refused", triesLeft: 0, ended: "otherScopes" });
    });
  }

  test("a grant whose scope is missing is refused", async () => {
    const one = await router();
    const { hub, state } = await registeredHub(one);
    one.slackApi.answerNext(200, { ok: true, team: { id: person.team }, authed_user: { id: person.user, access_token: "xoxp-no-scope", token_type: "user" } });
    const page = await callback(one, { code: "any", state });
    expect(page.status).toBe(403);
    expect(await hub.next()).toEqual({ type: "code-refused", triesLeft: 0, ended: "otherScopes" });
  });

  test("a registration that the sweep ends during its exchange cancels the exchange", async () => {
    const one = await router();
    const { hub, state } = await registeredHub(one);
    one.clock.advance(10 * 60_000 - 1_000);
    const held = one.slackApi.holdNext();
    const approval = one.slackApi.approve(person.team, person.user);
    const pending = callback(one, { code: approval.code, state });
    await held.exchangeArrived;
    one.clock.advance(1_000);
    await held.exchangeAborted;
    expect(await hub.next()).toEqual({ type: "code-refused", triesLeft: 0 });
    expect((await pending).status).toBe(400);
    held.release();
  });
});

describe("the code", () => {
  test("a code typed before the callback does not count as a try", async () => {
    const one = await router();
    const { hub, state } = await registeredHub(one);
    hub.pasteCode("too early");
    expect(await hub.next()).toEqual({ type: "code-refused", triesLeft: 5, pending: true });
    const { code } = await signIn(one, state);
    hub.pasteCode(code);
    expect((await hub.next()).type).toBe("paired");
  });

  test("five wrong codes drop the whole record", async () => {
    const one = await router();
    const { hub, state } = await registeredHub(one);
    const { code } = await signIn(one, state);
    for (const [triesLeft, pasted] of [[4, `hsp_${"A".repeat(32)}`], [3, ""], [2, `${code} ${code}`], [1, code.slice(1)]] as const) {
      hub.pasteCode(pasted);
      expect(await hub.next()).toEqual({ type: "code-refused", triesLeft });
    }
    hub.pasteCode(code.toLowerCase() === code ? code.toUpperCase() : code.toLowerCase());
    expect(await hub.next()).toEqual({ type: "code-refused", triesLeft: 0 });
    expect((await hub.closed).code).toBe(1000);
  });

  test("a registration expires after ten minutes", async () => {
    const one = await router();
    const { hub, state } = await registeredHub(one);
    one.clock.advance(10 * 60_000);
    expect(await hub.next()).toEqual({ type: "code-refused", triesLeft: 0 });
    expect((await signIn(one, state)).page.status).toBe(400);
  });

  test("a right code typed after ten minutes, before the sweep, ends the registration", async () => {
    const one = await router();
    const { hub, state } = await registeredHub(one);
    const { code } = await signIn(one, state);
    one.clock.time += 10 * 60_000;
    hub.pasteCode(code);
    expect(await hub.next()).toEqual({ type: "code-refused", triesLeft: 0 });
  });

  test("a registered hub waiting for its sign-in outlives the one-minute proof deadline", async () => {
    const one = await router();
    const { hub, state } = await registeredHub(one);
    one.clock.advance(5 * 60_000);
    hub.pasteCode("too early");
    expect(await hub.next()).toEqual({ type: "code-refused", triesLeft: 5, pending: true });
    hub.pasteCode((await signIn(one, state)).code);
    expect((await hub.next()).type).toBe("paired");
  });

  test("an empty code before the sign-in does not count and keeps the socket", async () => {
    const one = await router();
    const { hub } = await registeredHub(one);
    hub.pasteCode("");
    expect(await hub.next()).toEqual({ type: "code-refused", triesLeft: 5, pending: true });
  });

  test("a registered hub sends nothing but codes", async () => {
    const one = await router();
    const { hub } = await registeredHub(one);
    hub.ack("Ev000000001");
    expect((await hub.closed).code).toBe(1008);
  });

  test("a registration whose socket closed is gone", async () => {
    const one = await router();
    const { hub, state } = await registeredHub(one);
    await hub.close();
    expect((await signIn(one, state)).page.status).toBe(400);
  });

  test("the oldest pending registration is evicted past 100", async () => {
    const one = await router();
    const oldest = await registeredHub(one);
    for (let index = 0; index < 99; index += 1) await registeredHub(one);
    oldest.hub.pasteCode("still here");
    expect(await oldest.hub.next()).toEqual({ type: "code-refused", triesLeft: 5, pending: true });
    one.clock.advance(registrationSparedMs);
    await registeredHub(one);
    expect(await oldest.hub.next()).toEqual({ type: "code-refused", triesLeft: 0 });
    const reconnecting = await TestHub.connect(one.router.url);
    expect((await reconnecting.register("one more")).type).toBe("registered");
    expect((await signIn(one, oldest.state)).page.status).toBe(400);
  });
});

describe("eviction spares a finished sign-in", () => {
  test("past 100, the oldest registration without a sign-in goes, and a signed-in one still pairs", async () => {
    const one = await router();
    const signedIn = await registeredHub(one);
    const { code } = await signIn(one, signedIn.state);
    const oldestWaiting = await registeredHub(one);
    for (let index = 0; index < 98; index += 1) await registeredHub(one);
    one.clock.advance(registrationSparedMs);
    await registeredHub(one);
    expect(await oldestWaiting.hub.next()).toEqual({ type: "code-refused", triesLeft: 0 });
    signedIn.hub.pasteCode(code);
    expect((await signedIn.hub.next()).type).toBe("paired");
  });
});

describe("a pool of finished sign-ins", () => {
  test("when every registration has a finished sign-in, a new one is refused and the others still pair", async () => {
    const one = await router();
    const pool = [];
    for (let index = 0; index < 100; index += 1) {
      const registered = await registeredHub(one);
      pool.push({ ...registered, code: (await signIn(one, registered.state, memberNumber(index))).code });
    }
    expect(pool.every(({ code }) => code.startsWith("hsp_"))).toBe(true);
    one.clock.advance(registrationSparedMs);
    const late = await TestHub.connect(one.router.url);
    expect(await late.register("late")).toEqual({ type: "code-refused", triesLeft: 0 });
    const first = pool[0];
    first?.hub.pasteCode(first.code);
    expect((await first?.hub.next())?.type).toBe("paired");
  });

  test("registrations past their ten minutes make room before the sweep removes them", async () => {
    const one = await router();
    for (let index = 0; index < 100; index += 1) {
      const registered = await registeredHub(one);
      await signIn(one, registered.state, memberNumber(index));
    }
    one.clock.time += 10 * 60_000;
    const late = await TestHub.connect(one.router.url);
    expect((await late.register("late")).type).toBe("registered");
  });
});

describe("the workspace on reconnect", () => {
  test("a hub of any member of the workspace reconnects, and a hub whose credential names another workspace gets re-pair", async () => {
    const one = await router();
    expect((await connectPairedHub(one, { team: person.team, user: "U0000000077" })).first).toEqual({ type: "ready", claims: true, writes: true });
    expect((await connectPairedHub(one, { team: "T0000000002", user: person.user })).first).toEqual({ type: "re-pair" });
  });
});

describe("pairing again", () => {
  test("a pairing after a restart beats a credential from a host whose clock ran ahead", async () => {
    const one = await router();
    const ahead = await connectPairedHub(one, { ...person, generation: one.clock.now() + 60_000 });
    expect(ahead.first).toEqual({ type: "ready", claims: true, writes: true });
    const { hub, state } = await registeredHub(one);
    hub.pasteCode((await signIn(one, state)).code);
    const { credential } = await hub.nextOf("paired");
    const fresh = await TestHub.connect(one.router.url, hub.keys);
    expect(await fresh.reconnect(credential)).toEqual({ type: "ready", claims: true, writes: true });
    expect(await ahead.hub.next()).toEqual({ type: "superseded" });
  });

  test("a second paired hub supersedes the first, which cannot resume", async () => {
    const one = await router();
    const pair = async () => {
      const { hub, state } = await registeredHub(one);
      hub.pasteCode((await signIn(one, state)).code);
      const { credential } = await hub.nextOf("paired");
      const live = await TestHub.connect(one.router.url, hub.keys);
      expect(await live.reconnect(credential)).toEqual({ type: "ready", claims: true, writes: true });
      return { live, credential, keys: hub.keys };
    };
    const first = await pair();
    await pair();
    expect(await first.live.next()).toEqual({ type: "superseded" });
    const retry = await TestHub.connect(one.router.url, first.keys);
    expect(await retry.reconnect(first.credential)).toEqual({ type: "superseded" });
  });

  test("two pairings before either hub reconnects get different generations, and the later one wins", async () => {
    const one = await router();
    const paired = async () => {
      const { hub, state } = await registeredHub(one);
      hub.pasteCode((await signIn(one, state)).code);
      return { keys: hub.keys, credential: (await hub.nextOf("paired")).credential };
    };
    const first = await paired();
    const second = await paired();
    const secondLive = await TestHub.connect(one.router.url, second.keys);
    expect(await secondLive.reconnect(second.credential)).toEqual({ type: "ready", claims: true, writes: true });
    const firstLive = await TestHub.connect(one.router.url, first.keys);
    expect(await firstLive.reconnect(first.credential)).toEqual({ type: "superseded" });
  });
});
