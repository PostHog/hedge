import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { fakeSlack, startFakeSlackApi } from "./fake-slack.ts";
import { TestHub, testBotToken } from "./test-hub.ts";

const signingSecret = ["test", "signing", "secret"].join("-");
const clientSecret = ["test", "client", "secret"].join("-");
const credentialKey = ["a", "credential", "key", "of", "at", "least", "thirty", "two"].join("-");
const slackApi = startFakeSlackApi({ clientId: "1234.5678", clientSecret, redirectUri: "https://router.example/slack/oauth/callback" }, { token: testBotToken, team: "T0000000001" });
afterAll(() => slackApi.stop());
const settings = {
  SLACK_SIGNING_SECRET: signingSecret,
  SLACK_CLIENT_ID: "1234.5678",
  SLACK_CLIENT_SECRET: clientSecret,
  SLACK_REDIRECT_URI: "https://router.example/slack/oauth/callback",
  HEDGE_ROUTER_CREDENTIAL_KEY: credentialKey,
  HEDGE_ROUTER_ALLOWED_TEAM: "T0000000001",
  DATABASE_URL: ":memory:",
  SLACK_BOT_TOKEN: testBotToken,
  HEDGE_ROUTER_SLACK_API_URL: slackApi.apiBase.href,
};

const running: Bun.Subprocess[] = [];
afterEach(() => {
  for (const child of running.splice(0)) child.kill();
});

function start(env: Record<string, string>) {
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "main.ts")], { env: { PATH: process.env.PATH ?? "", HOST: "127.0.0.1", PORT: "0", ...env }, stdout: "pipe", stderr: "pipe" });
  running.push(child);
  return child;
}

async function refusal(env: Record<string, string>) {
  const child = start(env);
  expect(await child.exited).toBe(1);
  expect(await new Response(child.stdout).text()).toBe("");
  return new Response(child.stderr).text();
}

async function listening(env: Record<string, string>) {
  const child = start(env);
  const url = await listeningOn(child);
  return url;
}

async function listeningOn(child: Bun.Subprocess<"ignore", "pipe", "pipe">) {
  let text = "";
  for await (const chunk of child.stdout.pipeThrough(new TextDecoderStream())) {
    text += chunk;
    if (text.includes("\n")) break;
  }
  const line = text.split("\n")[0] ?? "";
  expect(line).toMatch(/^slack-router listening on 127\.0\.0\.1:\d+$/);
  return new URL(`http://${line.split(" ").at(-1)}/`);
}

describe("the start command", () => {
  test("names every missing setting and prints no value", async () => {
    const { SLACK_CLIENT_SECRET: _secret, HEDGE_ROUTER_ALLOWED_TEAM: _team, ...partial } = settings;
    expect(await refusal(partial)).toBe("slack-router: missing: SLACK_CLIENT_SECRET, HEDGE_ROUTER_ALLOWED_TEAM\n");
  });

  test("names a missing database", async () => {
    const { DATABASE_URL: _database, ...partial } = settings;
    expect(await refusal(partial)).toBe("slack-router: missing: DATABASE_URL\n");
  });

  test("refuses a database of another kind, and prints only the setting's name", async () => {
    for (const url of [`mysql://router:${crypto.randomUUID()}@db.example/router`, "router.db", "file:router.db"]) expect(await refusal({ ...settings, DATABASE_URL: url })).toBe("slack-router: DATABASE_URL must start with postgres://, postgresql:// or sqlite://, or be :memory:\n");
  });

  test("refuses a database that does not open, and prints only the setting's name", async () => {
    expect(await refusal({ ...settings, DATABASE_URL: "sqlite:///nowhere/router.db" })).toBe("slack-router: the database at DATABASE_URL did not answer\n");
  });

  test("counts a setting of only spaces as missing", async () => {
    expect(await refusal({ ...settings, SLACK_SIGNING_SECRET: "   " })).toBe("slack-router: missing: SLACK_SIGNING_SECRET\n");
  });

  test("refuses a credential key shorter than 32 characters", async () => {
    expect(await refusal({ ...settings, HEDGE_ROUTER_CREDENTIAL_KEY: "short" })).toBe("slack-router: HEDGE_ROUTER_CREDENTIAL_KEY needs at least 32 characters\n");
  });

  test("starts without HEDGE_ROUTER_ALLOWED_USERS, and ignores it when an older deployment still sets it, also with an empty entry", async () => {
    for (const users of [undefined, "U0000000001,", "U0000000098,U0000000099", ","]) {
      const url = await listening(users === undefined ? settings : { ...settings, HEDGE_ROUTER_ALLOWED_USERS: users });
      const hub = await TestHub.connect(url);
      expect((await hub.register("laptop")).type).toBe("registered");
      await hub.close();
    }
  });

  test("refuses a redirect URL that is not https", async () => {
    expect(await refusal({ ...settings, SLACK_REDIRECT_URI: "http://router.example/slack/oauth/callback" })).toBe("slack-router: SLACK_REDIRECT_URI must be an https URL\n");
    expect(await refusal({ ...settings, SLACK_REDIRECT_URI: "router.example" })).toBe("slack-router: SLACK_REDIRECT_URI must be an https URL\n");
  });

  test("refuses a client address header that is not a header name, and prints only the setting's name", async () => {
    for (const header of ["x-forwarded-for: secret", "x-\u212a"]) expect(await refusal({ ...settings, HEDGE_ROUTER_CLIENT_ADDRESS_HEADER: header })).toBe("slack-router: HEDGE_ROUTER_CLIENT_ADDRESS_HEADER must be a header name\n");
  });

  test("refuses a port that is not a number", async () => {
    expect(await refusal({ ...settings, PORT: "http" })).toBe("slack-router: PORT must be a port number\n");
  });

  test("refuses a bot token that is not a bot token, and prints only the setting's name", async () => {
    const userToken = ["xoxp", crypto.randomUUID()].join("-");
    const answer = await refusal({ ...settings, SLACK_BOT_TOKEN: userToken });
    expect(answer).toBe("slack-router: SLACK_BOT_TOKEN must be a bot token that starts with xoxb-\n");
  });

  test("refuses a bot token Slack does not confirm, or one of another workspace, before it listens", async () => {
    const unknown = ["xoxb", crypto.randomUUID()].join("-");
    expect(await refusal({ ...settings, SLACK_BOT_TOKEN: unknown })).toBe("slack-router: Slack did not confirm SLACK_BOT_TOKEN\n");
    expect(await refusal({ ...settings, HEDGE_ROUTER_ALLOWED_TEAM: "T0000000002" })).toBe("slack-router: SLACK_BOT_TOKEN belongs to another Slack workspace than HEDGE_ROUTER_ALLOWED_TEAM\n");
  });

  test("refuses a visible-replies switch other than true or false, and link hosts that are not DNS host names", async () => {
    expect(await refusal({ ...settings, HEDGE_ROUTER_ALLOW_VISIBLE_REPLIES: "yes" })).toBe("slack-router: HEDGE_ROUTER_ALLOW_VISIBLE_REPLIES must be true or false\n");
    for (const hosts of ["hedge.example,https://evil.example", "hedge.example/path", "user@hedge.example", "hedge_box.example", "-hedge.example", "hedge..example", "hedge.example:443", `${"a".repeat(64)}.example`]) expect(await refusal({ ...settings, HEDGE_ROUTER_ALLOWED_LINK_HOSTS: hosts })).toBe("slack-router: HEDGE_ROUTER_ALLOWED_LINK_HOSTS must list DNS host names, separated by commas\n");
  });

  test("sends the bot token to another API URL only over http to a loopback address that no proxy stands in front of", async () => {
    for (const url of ["https://slack.example/api/", "https://slack.com.evil.example/api/", "https://127.0.0.1/api/", "http://slack.example/api/", "ftp://127.0.0.1/api/", "http://8.8.8.8/api/", "http://10.0.0.5/api/", "http://192.168.1.2/api/", "http://172.17.0.1/api/"]) expect(await refusal({ ...settings, HEDGE_ROUTER_SLACK_API_URL: url })).toBe("slack-router: HEDGE_ROUTER_SLACK_API_URL is for tests only and must be http to a loopback address; leave it unset to call slack.com\n");
    for (const proxy of ["HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"]) expect(await refusal({ ...settings, [proxy]: "http://127.0.0.1:9/" })).toBe("slack-router: HEDGE_ROUTER_SLACK_API_URL cannot go through a proxy: unset HTTP_PROXY and ALL_PROXY\n");
    await listening({ ...settings, HEDGE_ROUTER_SLACK_API_URL: slackApi.apiBase.href.replace("127.0.0.1", "localhost") });
  });

  test("keeps the sign-in exchange on slack.com while the bot calls the configured API URL", async () => {
    const tunnels: string[] = [];
    const proxy = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data(socket, data) { tunnels.push(data.toString().split("\r\n")[0] ?? ""); socket.end(); } } });
    try {
      const proxyUrl = `http://127.0.0.1:${proxy.port}`;
      const url = await listening({ ...settings, HTTPS_PROXY: proxyUrl, https_proxy: proxyUrl, NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost" });
      const hub = await TestHub.connect(url);
      const registered = await hub.register("laptop");
      if (registered.type !== "registered") throw new Error(`expected registered, got ${JSON.stringify(registered)}`);
      const { code } = slackApi.approve("T0000000001", "U0000000001");
      const callback = new URL("/slack/oauth/callback", url);
      callback.search = new URLSearchParams({ code, state: new URL(registered.signInUrl).searchParams.get("state") ?? "" }).toString();
      await (await fetch(callback)).text();
      expect([tunnels, slackApi.exchanged.filter((exchange) => exchange.code === code)]).toEqual([["CONNECT slack.com:443 HTTP/1.1"], []]);
      await hub.close();
    } finally {
      proxy.stop(true);
    }
  });

  test("serves Slack's events with the configured signing secret", async () => {
    const url = await listening(settings);
    const response = await fakeSlack(url, signingSecret, { now: Date.now }).send({ type: "url_verification", challenge: "from-slack" });
    expect(await response.json()).toEqual({ challenge: "from-slack" });
  });

  test("stops cleanly on SIGTERM, as a container stop sends it, and writes the hour's counts first", async () => {
    const child = start(settings);
    const output = child.stdout.pipeThrough(new TextDecoderStream()).getReader();
    let text = "";
    while (!text.includes("\n")) {
      const read = await output.read();
      if (read.done) throw new Error(`the router exited before it listened: ${await new Response(child.stderr).text()}`);
      text += read.value;
    }
    child.kill("SIGTERM");
    for (let read = await output.read(); !read.done; read = await output.read()) text += read.value;
    expect(await child.exited).toBe(0);
    const lines = text.trim().split("\n");
    expect(lines[0]).toMatch(/^slack-router listening on /);
    expect(JSON.parse(lines.at(-1) ?? "{}")).toMatchObject({ received: {}, partial: true });
  });

  test("takes the source of each request from the header the host's proxy sets, when HEDGE_ROUTER_CLIENT_ADDRESS_HEADER names one", async () => {
    const url = await listening({ ...settings, HEDGE_ROUTER_CLIENT_ADDRESS_HEADER: " X-Forwarded-For " });
    const open = (address: string) => fetch(new URL("/hub", url), { headers: { "x-forwarded-for": address } });
    const fromOne: number[] = [];
    for (let index = 0; index < 121; index += 1) fromOne.push((await open("203.0.113.7")).status);
    expect([fromOne.includes(429), (await open("203.0.113.8")).status]).toEqual([true, 404]);
  });

  test("trims each setting before the sign-in link uses it, which asks only for reactions:read as the person", async () => {
    const url = await listening({ ...settings, SLACK_CLIENT_ID: " 1234.5678 ", HEDGE_ROUTER_ALLOWED_TEAM: " T0000000001\n" });
    const hub = await TestHub.connect(url);
    const registered = await hub.register("laptop");
    if (registered.type !== "registered") throw new Error(`expected registered, got ${JSON.stringify(registered)}`);
    const query = new URL(registered.signInUrl).searchParams;
    expect([query.get("client_id"), query.get("user_scope"), query.get("team"), query.get("redirect_uri")]).toEqual(["1234.5678", "reactions:read", "T0000000001", settings.SLACK_REDIRECT_URI]);
    await hub.close();
  });
});
