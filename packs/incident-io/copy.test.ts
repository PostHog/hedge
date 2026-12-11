import { afterEach, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { main, type CliOptions } from "../../src/cli.ts";
import type { CommandRunner } from "../../src/adapters/run.ts";
import type { MachineFile } from "../../src/pack/types.ts";
import { filesAdapter } from "../../src/reconciler/apply.ts";
import { tempDirs } from "../../src/testing/git.ts";
import { engineSteps } from "../../src/testing/packs.ts";
import { spawnAsync } from "../../src/testing/spawn.ts";
import { fakeSsh, remoteHedge, type Host } from "../../src/testing/ssh.ts";

const temp = tempDirs();
const stops: Array<() => void> = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  temp.cleanup();
});

const repoRoot = join(import.meta.dir, "../..");
const random = () => crypto.randomUUID().replaceAll("-", "");
const token = ["page", "token", random()].join("-");
const sourceId = ["01", random().toUpperCase()].join("");
const otherToken = ["page", "token", random()].join("-");
const hubMachine: MachineFile = { schema: 1, role: "linux", name: "hub-1" };
const nodeMachine: MachineFile = { schema: 1, role: "devbox", coder: true, name: "node-2" };
const fire = ["page", "--key", "rollout-errors", "--title", "Rollout: errors over the tripwire"];
const incidentUrl = `https://api.incident.io/v2/alert_events/http/${sourceId}`;
const dryRun = [...fire, "--dry-run"];

function fakeIncidentIo() {
  const received: Array<{ authorization: string | null }> = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      received.push({ authorization: request.headers.get("authorization") });
      return Response.json({ status: "accepted" }, { status: 202 });
    },
  });
  stops.push(() => server.stop(true));
  return { url: `http://127.0.0.1:${server.port}/v2/alert_events/http/${sourceId}`, received };
}

function profile(workflow: boolean) {
  const dir = temp.make("profile-");
  writeFileSync(join(dir, "hedge.json"), JSON.stringify({ schema: 1, engine: { repo: "example/engine", ref: "main", channel: "track" }, sources: [], packs: ["incident-io"], plan: "claude", settings: {}, workflows: { "page-owner": workflow }, hub: "hub-1", devboxes: ["node-2"] }));
  return dir;
}

function linkedPaging({ nodeWorkflow = true } = {}) {
  const engine = temp.make("engine-");
  for (const pack of ["base", "incident-io"]) cpSync(join(repoRoot, "packs", pack), join(engine, "packs", pack), { recursive: true });
  const hosts: Record<string, Host | "down"> = {};
  const ssh = fakeSsh(temp.make("ssh-"), hosts);
  const sshLines: string[] = [];
  const capture: CommandRunner = (command, options) => (sshLines.push(command.join(" ")), ssh(command, options));
  const machine = (saved: MachineFile, profileDir: string) => {
    const home = temp.make("home-");
    mkdirSync(join(home, ".config/hedge"), { recursive: true });
    writeFileSync(join(home, ".config/hedge/machine.json"), JSON.stringify({ ...saved, profileDir }));
    let input = "";
    const options: CliOptions = {
      home,
      engineRoot: engine,
      platform: "linux",
      env: {},
      print: () => {},
      hostname: () => saved.name!,
      capture,
      stdin: () => new Response(input).body!,
      run: engineSteps(engine, (args) => main(args, options)),
      adapters: () => [filesAdapter],
    };
    const hedge = remoteHedge(() => options);
    const typed = async (...args: string[]) => {
      const { code, stdout, stderr } = await hedge(args);
      return { code, output: (stdout + stderr).trimEnd() };
    };
    const setup = (url: string, value = token) => ((input = `${value}\n`), typed("page", "setup", url));
    return { hedge, typed, setup, home };
  };
  const hub = machine(hubMachine, profile(true));
  const node = machine(nodeMachine, profile(nodeWorkflow));
  hosts["hub-1"] = hub.hedge;
  const asksHub = () => sshLines.filter((line) => line.includes("hub-secret"));
  return { hub, node, hosts, sshLines, asksHub, down: () => (hosts["hub-1"] = "down"), up: () => (hosts["hub-1"] = hub.hedge) };
}

const storeFile = (home: string) => join(home, ".config/hedge/secrets/incident-io/source");
const writeStore = (home: string, text: string) => {
  mkdirSync(dirname(storeFile(home)), { recursive: true, mode: 0o700 });
  writeFileSync(storeFile(home), text, { mode: 0o600 });
};
const saved = (home: string) => (existsSync(storeFile(home)) ? readFileSync(storeFile(home), "utf8") : undefined);
const copyFinding = (reason: string, kept: string) => `Fix: Could not copy incident-io/source from the hub hub-1 (${reason}). ${kept}`;

test("a node's apply copies the hub's alert source, and the node then pages from it while its ssh to the hub is down", async () => {
  const { hub, node, sshLines, down } = linkedPaging();
  expect(await hub.setup(incidentUrl)).toMatchObject({ code: 0 });

  const applied = await node.typed("apply");
  expect(applied.output).not.toContain("Could not copy");
  expect(applied.output).not.toContain("incident.io alert source");
  expect(JSON.parse(saved(node.home)!)).toEqual({ url: incidentUrl, token });
  expect(sshLines.filter((line) => line.includes(token) || line.includes(sourceId))).toEqual([]);
  expect(applied.output).not.toContain(token);

  down();
  const dry = await node.typed(...dryRun);
  expect(dry.code).toBe(0);
  expect(dry.output).toStartWith("hedge page: dry run, nothing sent.");
  expect(dry.output).not.toContain(token);
});

test("a node copies no loopback source, which on the node would reach another listener", async () => {
  const incident = fakeIncidentIo();
  const { hub, node } = linkedPaging();
  expect(await hub.setup(incident.url)).toMatchObject({ code: 0 });
  expect((await node.typed("apply")).output).toContain(copyFinding("the hub's answer is not a valid incident-io/source", "Hedge tries again at the next apply."));
  expect(saved(node.home)).toBeUndefined();
  expect(incident.received).toEqual([]);
});

test("a node that holds a source keeps it, and a node whose source was deleted copies the hub's again", async () => {
  const { hub, node, asksHub } = linkedPaging();
  await hub.setup(incidentUrl);
  await node.typed("apply");
  const first = saved(node.home);

  await hub.setup(incidentUrl, otherToken);
  await node.typed("apply");
  expect(saved(node.home)).toBe(first!);
  expect(asksHub()).toHaveLength(1);

  rmSync(storeFile(node.home));
  await node.typed("apply");
  expect(JSON.parse(saved(node.home)!)).toEqual({ url: incidentUrl, token: otherToken });
});

test("a source that hedge page setup saves on the node while its apply waits for the hub stays, and the hub's answer is not written over it", async () => {
  const { hub, node, hosts } = linkedPaging();
  expect((await hub.setup(incidentUrl)).code).toBe(0);
  const ownSource = incidentUrl.replace(sourceId, `${sourceId}OWN`);
  hosts["hub-1"] = async (args) => {
    if (args.includes("hub-secret")) expect((await node.setup(ownSource, otherToken)).code).toBe(0);
    return hub.hedge(args);
  };
  expect((await node.typed("apply")).output).not.toContain("Could not copy");
  expect(JSON.parse(saved(node.home)!)).toEqual({ url: ownSource, token: otherToken });
});

test("a failed copy changes nothing on the node, and its finding names only why, never the hub's answer", async () => {
  const incident = fakeIncidentIo();
  const { hub, node, down, up } = linkedPaging();

  down();
  expect((await node.typed("apply")).output).toContain(copyFinding("ssh exited 255. Run ssh hub-1 true to see why", "Hedge tries again at the next apply."));
  expect(saved(node.home)).toBeUndefined();

  up();
  expect((await node.typed("apply")).output).toContain(copyFinding("hedge hub-secret exited 1 there", "Hedge tries again at the next apply."));
  expect(saved(node.home)).toBeUndefined();

  writeStore(hub.home, JSON.stringify({ url: `https://example.com/v2/alert_events/http/${sourceId}`, token }));
  const foreign = await node.typed("apply");
  expect(foreign.output).toContain(copyFinding("the hub's answer is not a valid incident-io/source", "Hedge tries again at the next apply."));
  expect(saved(node.home)).toBeUndefined();

  const unreadable = "not a source\n";
  writeStore(node.home, unreadable);
  const kept = await node.typed("apply");
  expect(kept.output).toContain(copyFinding("the hub's answer is not a valid incident-io/source", "Kept the one this machine has."));
  expect(saved(node.home)).toBe(unreadable);
  expect([foreign.output, kept.output].filter((output) => output.includes(token) || output.includes(sourceId) || /example\.com/.test(output))).toEqual([]);
  expect(incident.received).toEqual([]);
});

test("a node whose page-owner workflow is off copies nothing", async () => {
  const { hub, node, asksHub } = linkedPaging({ nodeWorkflow: false });
  await hub.setup(incidentUrl);
  await node.typed("apply");
  expect(asksHub()).toEqual([]);
  expect(saved(node.home)).toBeUndefined();
});

test("hedge hub-secret runs only on the hub, and only for a secret that a pack hands to its nodes", async () => {
  const incident = fakeIncidentIo();
  const { hub, node } = linkedPaging();
  await hub.setup(incident.url);
  await node.setup(incident.url);
  expect(await node.typed("hub-secret", "incident-io/source")).toEqual({ code: 1, output: "hedge: hedge hub-secret runs on the hub, hub-1." });
  expect(await hub.typed("hub-secret", "incident-io/other")).toEqual({ code: 1, output: "hedge: no pack of this machine hands incident-io/other to its nodes." });
  expect(await hub.typed("hub-secret")).toEqual({ code: 2, output: "Usage: hedge hub-secret <pack>/<name>" });
});

test("on the hub, hedge hub-secret refuses to print to a terminal", async () => {
  const incident = fakeIncidentIo();
  const { hub } = linkedPaging();
  await hub.setup(incident.url);
  const cli = join(repoRoot, "src/cli.ts");
  let shown = "";
  const ran = Bun.spawn([process.execPath, cli, "hub-secret", "incident-io/source"], {
    env: { HOME: hub.home, PATH: "/usr/bin:/bin", BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" },
    terminal: { cols: 200, rows: 10, data: (_, bytes) => void (shown += new TextDecoder().decode(bytes)) },
  });
  expect(await ran.exited).toBe(1);
  expect(shown.replace(/\x1b\[[0-9;]*m/g, "").trim()).toBe("hedge: hedge hub-secret prints a secret for a node's hedge apply, so it refuses to print to a terminal.");
  const piped = await spawnAsync([process.execPath, cli, "hub-secret", "incident-io/source"], { env: { HOME: hub.home, PATH: "/usr/bin:/bin", BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" } });
  expect(JSON.parse(piped.stdout)).toEqual({ url: incident.url, token });
});
