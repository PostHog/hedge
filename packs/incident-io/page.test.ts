import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { saveAnswers } from "../../src/profile/profile.ts";
import { isolateGit, spawnGit, tempDirs } from "../../src/testing/git.ts";
import { spawnAsync } from "../../src/testing/spawn.ts";
import { copiedSourceProblem } from "./lib/page.ts";

isolateGit();
const temp = tempDirs();
const stops: Array<() => void> = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  temp.cleanup();
});

const cli = join(import.meta.dir, "../../src/cli.ts");
const random = () => crypto.randomUUID().replaceAll("-", "");
const token = ["page", "token", random()].join("-");
const sourceId = ["01", random().toUpperCase()].join("");
const accepted = { status: "accepted", message: "Event accepted for processing" };

type Received = { path: string; authorization: string | null; body: Record<string, unknown> };

function fakeIncidentIo() {
  const received: Received[] = [];
  const state = { refuse: false, emptyBody: false };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      received.push({ path, authorization: request.headers.get("authorization"), body: await request.json() });
      if (state.refuse) return Response.json({ type: "validation_error", status: 422, errors: [{ code: "invalid", message: `token ${token} is not valid for ${request.url}` }] }, { status: 422 });
      return state.emptyBody ? new Response("null", { status: 202 }) : Response.json(accepted, { status: 202 });
    },
  });
  stops.push(() => server.stop(true));
  return { url: `http://127.0.0.1:${server.port}/v2/alert_events/http/${sourceId}`, received, state };
}

function closedPort() {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const url = `http://127.0.0.1:${server.port}/v2/alert_events/http/${sourceId}`;
  server.stop(true);
  return url;
}

type Ran = { code: number; output: string };

async function spawnHedge(home: string, path: string, args: string[], stdin?: string): Promise<Ran> {
  const ran = await spawnAsync([process.execPath, cli, ...args], { env: { HOME: home, PATH: path, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" }, stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin) });
  return { code: ran.exitCode, output: (ran.stdout + ran.stderr).trimEnd() };
}

function profile(fields: Record<string, unknown> = {}) {
  const dir = temp.make("profile-");
  writeFileSync(join(dir, "hedge.json"), JSON.stringify({ schema: 1, engine: { repo: "example/engine", ref: "main", channel: "track" }, sources: [], packs: ["incident-io"], plan: "claude", settings: {}, workflows: { "page-owner": true }, ...fields }));
  return dir;
}

function machineHome(profileDir: string, machine: Record<string, unknown>) {
  const home = temp.make("home-");
  mkdirSync(join(home, ".config/hedge"), { recursive: true });
  writeFileSync(join(home, ".config/hedge/machine.json"), JSON.stringify({ schema: 1, ...machine, profileDir }));
  return home;
}

const storeFile = (home: string) => join(home, ".config/hedge/secrets/incident-io/source");

function bunPath() {
  const bin = temp.make("bin-");
  symlinkSync(process.execPath, join(bin, "bun"));
  return `${bin}:/usr/bin:/bin`;
}

function solo() {
  const home = machineHome(profile(), { role: "linux", name: "solo-1" });
  const path = bunPath();
  const hedge = (...args: string[]) => spawnHedge(home, path, args);
  const setup = (url: string, input = `${token}\n`) => spawnHedge(home, path, ["page", "setup", url], input);
  return { home, hedge, setup };
}

function linked(workflow = true) {
  const nodeHome = machineHome(profile({ hub: "hub-1", devboxes: ["node-2"], workflows: { "page-owner": workflow } }), { role: "devbox", coder: true, name: "node-2" });
  const bin = temp.make("bin-");
  const sshLog = join(bin, "ssh-args.log");
  const path = `${bin}:/usr/bin:/bin`;
  symlinkSync(process.execPath, join(bin, "bun"));
  writeFileSync(join(bin, "ssh"), `#!/bin/sh\necho "$@" >> "${sshLog}"\nexit 255\n`, { mode: 0o755 });
  return {
    nodeHome,
    sshCalls: () => (existsSync(sshLog) ? readFileSync(sshLog, "utf8").split("\n").filter(Boolean) : []),
    node: (...args: string[]) => spawnHedge(nodeHome, path, args),
    nodeSetup: (url: string) => spawnHedge(nodeHome, path, ["page", "setup", url], `${token}\n`),
  };
}

function filesHolding(home: string, secret: string): string[] {
  const found: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      const info = statSync(path, { throwIfNoEntry: false });
      if (info?.isDirectory()) walk(path);
      else if (info?.isFile() && readFileSync(path).includes(secret)) found.push(path);
    }
  };
  walk(home);
  return found;
}

const tellsNoSecret = (ran: Ran) => [token, sourceId].filter((secret) => ran.output.includes(secret));

const fire = ["page", "--key", "rollout-errors", "--title", "Rollout: errors over the tripwire", "--description", "Undo: switch the flag off.", "--source-url", "https://dashboards.example/rollout"];

test("setup saves the source where only the owner can read it, a page fires once, and the same key resolves it", async () => {
  const incident = fakeIncidentIo();
  const { home, hedge, setup } = solo();
  expect(await setup(incident.url)).toEqual({ code: 0, output: 'hedge page: saved the alert source. Check it with: hedge page --key setup-check --title "Setup check" --dry-run' });
  expect(statSync(storeFile(home)).mode & 0o777).toBe(0o600);

  const fired = await hedge(...fire);
  expect(fired).toEqual({ code: 0, output: "hedge page: sent rollout-errors. HTTP 202: accepted: Event accepted for processing" });
  const resolved = await hedge("page", "--key", "rollout-errors", "--resolve");
  expect(resolved).toEqual({ code: 0, output: "hedge page: resolved rollout-errors. HTTP 202: accepted: Event accepted for processing" });

  expect(incident.received).toEqual([
    {
      path: `/v2/alert_events/http/${sourceId}`,
      authorization: `Bearer ${token}`,
      body: { title: "Rollout: errors over the tripwire", status: "firing", deduplication_key: "rollout-errors", description: "Undo: switch the flag off.", source_url: "https://dashboards.example/rollout", metadata: { sent_by: "hedge page" } },
    },
    { path: `/v2/alert_events/http/${sourceId}`, authorization: `Bearer ${token}`, body: { title: "Resolved: rollout-errors", status: "resolved", deduplication_key: "rollout-errors", metadata: { sent_by: "hedge page" } } },
  ]);
  expect(filesHolding(home, token)).toEqual([storeFile(home)]);
});

test("a refused event exits 1 with incident.io's own words, and hides the token and the source in them", async () => {
  const incident = fakeIncidentIo();
  incident.state.refuse = true;
  const { hedge, setup } = solo();
  await setup(incident.url);
  const refused = await hedge(...fire);
  expect(refused).toEqual({ code: 1, output: "hedge page: incident.io did not accept the event. HTTP 422: 422: token [redacted] is not valid for [redacted]. Send it again with the same --key: it never pages twice." });
  expect(tellsNoSecret(refused)).toEqual([]);
});

test("an alert source that does not answer exits 1, and the error names neither the URL nor the source", async () => {
  const { hedge, setup } = solo();
  await setup(closedPort());
  const ran = await hedge(...fire);
  expect(ran.code).toBe(1);
  expect(ran.output).toStartWith("hedge page: not sent: ");
  expect(ran.output).toEndWith("Send it again with the same --key: it never pages twice.");
  expect(tellsNoSecret(ran)).toEqual([]);
  expect(ran.output).not.toContain("127.0.0.1");
});

test("doctor names the setup as a to-do until the source is saved", async () => {
  const todo = 'To do: Save your incident.io alert source for the page-owner workflow. When one is saved and this stays, hedge page --key setup-check --title "Setup check" --dry-run says what is wrong with it. Follow packs/incident-io/SETUP.md, which ends with: hedge page setup <alert source URL> < <token file>';
  const { hedge, setup } = solo();
  expect((await hedge("doctor")).output).toContain(todo);
  await setup(closedPort());
  expect((await hedge("doctor")).output).not.toContain("incident.io");
});

test("without a saved source, a page exits 1 and says how to set one up", async () => {
  expect(await solo().hedge(...fire)).toEqual({ code: 1, output: "hedge page: no incident.io alert source is saved. Set it up: hedge page setup <alert source URL> < <token file>" });
});

test("a saved source with a URL outside incident.io sends nothing", async () => {
  const foreign = Bun.serve({ hostname: "127.0.0.2", port: 0, fetch: () => new Response() });
  stops.push(() => foreign.stop(true));
  const { home, hedge, setup } = solo();
  await setup(closedPort());
  for (const url of [`https://example.com/v2/alert_events/http/${sourceId}`, `http://127.0.0.2:${foreign.port}/v2/alert_events/http/${sourceId}`, `https://api.incident.io/v2/alerts/${sourceId}`, `https://api.incident.io:8443/v2/alert_events/http/${sourceId}`]) {
    writeFileSync(storeFile(home), JSON.stringify({ url, token }), { mode: 0o600 });
    const ran = await hedge(...fire);
    expect([url, ran.code, ran.output.replace(/ URL .*?\. Save/, " URL <problem>. Save")]).toEqual([url, 1, "hedge page: the saved alert source URL <problem>. Save it again: hedge page setup <alert source URL> < <token file>"]);
  }
});

test("setup refuses a URL outside incident.io and a token that is not one line, and saves nothing", async () => {
  const { home, setup } = solo();
  expect(await setup(`https://example.com/v2/alert_events/http/${sourceId}`)).toEqual({ code: 2, output: "hedge page: the alert source URL is not an https://api.incident.io URL\nRun hedge page --help for the flags." });
  expect(await setup(`https://api.incident.io/v2/alert_events/http/${sourceId}?x=1`)).toEqual({ code: 2, output: "hedge page: the alert source URL has more than a path\nRun hedge page --help for the flags." });
  expect(await setup(`https://api.incident.io/v2/alert_events/http/${sourceId}`, `${token}\nsecond line\n`)).toEqual({ code: 2, output: "hedge page: standard input must hold the alert source token alone, on one line\nRun hedge page --help for the flags." });
  expect(await setup(`https://api.incident.io/v2/alert_events/http/${sourceId}`, "")).toEqual({ code: 2, output: "hedge page: standard input must hold the alert source token alone, on one line\nRun hedge page --help for the flags." });
  expect(existsSync(storeFile(home))).toBe(false);
});

test("a dry run checks the input and the saved source, shows the event without the token, and sends nothing", async () => {
  const incident = fakeIncidentIo();
  const { hedge, setup } = solo();
  await setup(incident.url);
  const dry = await hedge(...fire, "--dry-run");
  expect(dry.code).toBe(0);
  expect(dry.output).toStartWith("hedge page: dry run, nothing sent. It would POST this to the saved alert source:\nAuthorization: Bearer [redacted]\n");
  expect(JSON.parse(dry.output.slice(dry.output.indexOf("{")))).toMatchObject({ status: "firing", deduplication_key: "rollout-errors", description: "Undo: switch the flag off." });
  expect(tellsNoSecret(dry)).toEqual([]);
  expect(incident.received).toEqual([]);
});

test("--help and -h print the usage and exit 0, and no flags at all print it and exit 2", async () => {
  const { hedge } = solo();
  for (const help of ["--help", "-h"]) {
    const ran = await hedge("page", help);
    expect([help, ran.code, ran.output.split("\n")[0]]).toEqual([help, 0, "Usage: hedge page --key <key> --title <title> [--description <text>] [--source-url <url>] [--dry-run]"]);
  }
  expect(await hedge("page")).toMatchObject({ code: 2, output: expect.stringMatching(/^Usage: hedge page/) });
  const usage = (await hedge("page", "--help")).output;
  expect(usage).toContain("Each machine sends from its own saved source. With a hub, save it on the hub:\nthe next hedge apply on each other machine copies it.");
  expect(usage).toEndWith("Exit 0: incident.io accepted the event. 1: it did not, the source is not set up,\nor the page-owner workflow is off. 2: wrong input.");
});

test("a saved source that is not JSON, has no token, or has a token with whitespace in it sends nothing and says what is wrong", async () => {
  const { home, hedge, setup } = solo();
  await setup(closedPort());
  const url = `https://api.incident.io/v2/alert_events/http/${sourceId}`;
  const cases = [["not a source", "is not readable"], [JSON.stringify({ url }), "has no URL or no token"], [JSON.stringify({ url, token: "" }), "has no URL or no token"], [JSON.stringify({ url, token: `${token} x` }), "has no URL or no token"]];
  for (const [saved, problem] of cases) {
    writeFileSync(storeFile(home), saved!, { mode: 0o600 });
    expect(await hedge(...fire)).toEqual({ code: 1, output: `hedge page: the saved alert source ${problem}. Save it again: hedge page setup <alert source URL> < <token file>` });
  }
});

test("the copy's check names why it refuses a hub answer, and accepts only an https source", async () => {
  const path = `/v2/alert_events/http/${sourceId}`;
  expect(await copiedSourceProblem("not a source")).toBe("the alert source is not readable");
  expect(await copiedSourceProblem(JSON.stringify({ url: `https://api.incident.io${path}` }))).toBe("the alert source has no URL or no token");
  expect(await copiedSourceProblem(JSON.stringify({ url: `http://127.0.0.1:9${path}`, token }))).toBe("the alert source is a loopback URL, which on another machine reaches another listener");
  expect(await copiedSourceProblem(JSON.stringify({ url: `https://api.incident.io${path}`, token }))).toBeUndefined();
});

test("wrong input exits 2 before it reads the source", async () => {
  const { hedge } = solo();
  expect(await hedge("page", "--title", "No key")).toEqual({ code: 2, output: "hedge page: --key is required, so a retry never pages twice\nRun hedge page --help for the flags." });
  expect(await hedge("page", "--key", "k")).toEqual({ code: 2, output: "hedge page: --title is required\nRun hedge page --help for the flags." });
  expect(await hedge("page", "--key", "k", "--title", "t", "--to", "someone")).toMatchObject({ code: 2, output: expect.stringContaining("Unknown option '--to'") });
  expect(await hedge("page", "--key", "k", "--title", "t", "--priority", "P1")).toMatchObject({ code: 2, output: expect.stringContaining("Unknown option '--priority'") });
});

test("a flag that takes a value never takes the next flag as its value, so --dry-run after it cannot send", async () => {
  const incident = fakeIncidentIo();
  const { hedge, setup } = solo();
  await setup(incident.url);
  for (const eaten of ["--dry-run", "--resolve", "-h", "--help"]) {
    const ran = await hedge("page", "--key", "k", "--title", "t", "--description", eaten);
    expect([eaten, ran.code, ran.output]).toEqual([eaten, 2, expect.stringContaining("Option '--description' argument is ambiguous.")]);
  }
  expect(incident.received).toEqual([]);
  const literal = await hedge("page", "--key", "k", "--title", "t", "--description=--dry-run", "--dry-run");
  expect(literal.code).toBe(0);
  expect(JSON.parse(literal.output.slice(literal.output.indexOf("{")))).toMatchObject({ description: "--dry-run" });
  expect(incident.received).toEqual([]);
});

test("an accepted event with an empty answer still exits 0", async () => {
  const incident = fakeIncidentIo();
  incident.state.emptyBody = true;
  const { hedge, setup } = solo();
  await setup(incident.url);
  expect(await hedge(...fire)).toEqual({ code: 0, output: "hedge page: sent rollout-errors. HTTP 202" });
});

test("on a node, its own copy of the profile decides whether a page goes out", async () => {
  const incident = fakeIncidentIo();
  const off = linked(false);
  expect(await off.node(...fire)).toEqual({ code: 1, output: "hedge: hedge page belongs to the page-owner workflow, which is off. Turn it on with hedge packs --workflows page-owner=on." });
  expect(incident.received).toEqual([]);
  expect(off.sshCalls()).toEqual([]);
});

test("picking the pack turns paging on, with no workflow to switch on", async () => {
  const incident = fakeIncidentIo();
  const picked = temp.make("profile-");
  await spawnGit(picked, "init", "-q", "-b", "main");
  await saveAnswers(picked, { schema: 1, engine: { repo: "example/engine", ref: "main", channel: "track" }, sources: [], packs: ["incident-io"], plan: "claude", settings: {}, workflows: {} });
  const home = machineHome(picked, { role: "linux", name: "solo-1" });
  const path = bunPath();
  await spawnHedge(home, path, ["page", "setup", incident.url], `${token}\n`);
  expect(await spawnHedge(home, path, fire)).toMatchObject({ code: 0 });
  expect(incident.received).toHaveLength(1);
});

test("on a node whose ssh to the hub fails, setup saves the source on the node, and a page goes out from it without a call to the hub", async () => {
  const incident = fakeIncidentIo();
  const { node, nodeSetup, nodeHome, sshCalls } = linked();
  expect(await nodeSetup(incident.url)).toMatchObject({ code: 0 });
  expect(await node(...fire)).toEqual({ code: 0, output: "hedge page: sent rollout-errors. HTTP 202: accepted: Event accepted for processing" });
  expect(incident.received).toHaveLength(1);
  expect(sshCalls()).toEqual([]);
  expect(filesHolding(nodeHome, token)).toEqual([storeFile(nodeHome)]);
});
