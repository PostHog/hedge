import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { fakeSlack } from "./fake-slack.ts";
import { TestHub } from "./test-hub.ts";

const signingSecret = ["test", "signing", "secret"].join("-");
const clientSecret = ["test", "client", "secret"].join("-");
const credentialKey = ["a", "credential", "key", "of", "at", "least", "thirty", "two"].join("-");
const settings = {
  SLACK_SIGNING_SECRET: signingSecret,
  SLACK_CLIENT_ID: "1234.5678",
  SLACK_CLIENT_SECRET: clientSecret,
  SLACK_REDIRECT_URI: "https://router.example/slack/oauth/callback",
  SLACK_USER_SCOPES: "reactions:read,chat:write",
  HEDGE_ROUTER_CREDENTIAL_KEY: credentialKey,
  HEDGE_ROUTER_ALLOWED_TEAM: "T0000000001",
  HEDGE_ROUTER_ALLOWED_USERS: "U0000000001,U0000000002",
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

async function importedBy(file: string, seen = new Set<string>()) {
  if (seen.has(file)) return seen;
  seen.add(file);
  const imports = new Bun.Transpiler({ loader: "ts" }).scanImports(await Bun.file(join(import.meta.dir, file)).text());
  for (const { path } of imports) if (path.startsWith("./")) await importedBy(path.slice(2), seen);
  return seen;
}

describe("the image", () => {
  test("copies the start command and every module it imports, and no test file, to the folder its command starts from", async () => {
    const dockerfile = await Bun.file(join(import.meta.dir, "Dockerfile")).text();
    const instructions = dockerfile.split("\n").map((line) => line.trim().split(/\s+/));
    const copies = instructions.filter(([instruction = ""]) => ["COPY", "ADD"].includes(instruction.toUpperCase()));
    expect(copies.map((words) => words.at(-1))).toEqual(["./slack-router/"]);
    expect(copies.flatMap((words) => words.slice(1, -1)).sort()).toEqual([...(await importedBy("main.ts"))].map((file) => `slack-router/${file}`).sort());
    expect(instructions.filter(([instruction = ""]) => instruction.toUpperCase() === "CMD").map((words) => words.slice(1).join(" "))).toEqual(['["bun", "slack-router/main.ts"]']);
  });
});

describe("the start command", () => {
  test("names every missing setting and prints no value", async () => {
    const { SLACK_CLIENT_SECRET: _secret, HEDGE_ROUTER_ALLOWED_USERS: _users, ...partial } = settings;
    expect(await refusal(partial)).toBe("slack-router: missing: SLACK_CLIENT_SECRET, HEDGE_ROUTER_ALLOWED_USERS\n");
  });

  test("counts a setting of only spaces as missing", async () => {
    expect(await refusal({ ...settings, SLACK_SIGNING_SECRET: "   " })).toBe("slack-router: missing: SLACK_SIGNING_SECRET\n");
  });

  test("refuses a credential key shorter than 32 characters", async () => {
    expect(await refusal({ ...settings, HEDGE_ROUTER_CREDENTIAL_KEY: "short" })).toBe("slack-router: HEDGE_ROUTER_CREDENTIAL_KEY needs at least 32 characters\n");
  });

  test("refuses an empty entry in a list", async () => {
    expect(await refusal({ ...settings, SLACK_USER_SCOPES: "reactions:read, ,chat:write" })).toBe("slack-router: SLACK_USER_SCOPES has an empty entry\n");
    expect(await refusal({ ...settings, HEDGE_ROUTER_ALLOWED_USERS: "U0000000001," })).toBe("slack-router: HEDGE_ROUTER_ALLOWED_USERS has an empty entry\n");
  });

  test("refuses a redirect URL that is not https", async () => {
    expect(await refusal({ ...settings, SLACK_REDIRECT_URI: "http://router.example/slack/oauth/callback" })).toBe("slack-router: SLACK_REDIRECT_URI must be an https URL\n");
    expect(await refusal({ ...settings, SLACK_REDIRECT_URI: "router.example" })).toBe("slack-router: SLACK_REDIRECT_URI must be an https URL\n");
  });

  test("refuses a client address header that is not a header name, and prints only the setting's name", async () => {
    expect(await refusal({ ...settings, HEDGE_ROUTER_CLIENT_ADDRESS_HEADER: "x-forwarded-for: secret" })).toBe("slack-router: HEDGE_ROUTER_CLIENT_ADDRESS_HEADER must be a header name\n");
  });

  test("refuses a port that is not a number", async () => {
    expect(await refusal({ ...settings, PORT: "http" })).toBe("slack-router: PORT must be a port number\n");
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

  test("trims each setting and list entry before the sign-in link uses it", async () => {
    const url = await listening({ ...settings, SLACK_CLIENT_ID: " 1234.5678 ", SLACK_USER_SCOPES: " reactions:read , chat:write ", HEDGE_ROUTER_ALLOWED_TEAM: " T0000000001\n" });
    const hub = await TestHub.connect(url);
    const registered = await hub.register("laptop");
    if (registered.type !== "registered") throw new Error(`expected registered, got ${JSON.stringify(registered)}`);
    const query = new URL(registered.signInUrl).searchParams;
    expect([query.get("client_id"), query.get("user_scope"), query.get("team"), query.get("redirect_uri")]).toEqual(["1234.5678", "reactions:read,chat:write", "T0000000001", settings.SLACK_REDIRECT_URI]);
    await hub.close();
  });
});
