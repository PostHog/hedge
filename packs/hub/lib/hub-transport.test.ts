import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDirs } from "../../../src/testing/git.ts";
import { macNode, remoteHub, withoutMacNodes } from "./hub-transport.ts";

const temp = tempDirs();
afterAll(() => temp.cleanup());

function machineWith(machine: Record<string, unknown>, profile?: Record<string, unknown>, alias = profile?.hub ?? "my-hub") {
  const home = temp.make("transport-home-");
  mkdirSync(join(home, ".config/hedge"), { recursive: true });
  writeFileSync(join(home, ".config/hedge/machine.json"), JSON.stringify(machine));
  const env: Record<string, string> = { HEDGE_SETTINGS: JSON.stringify({ "hub.alias": alias }) };
  if (profile) {
    const dir = temp.make("transport-profile-");
    writeFileSync(join(dir, "hedge.json"), JSON.stringify(profile));
    env.HEDGE_PROFILE_DIR = dir;
  }
  return { home, env };
}

test.each([
  ["an old hub whose machine file still says hub once the profile names another hub", "new-hub", { role: "hub", name: "old-hub" }, { hub: "new-hub" }],
  ["the machine the profile names as the hub, before an apply writes its role", "this machine", { role: "devbox", name: "new-hub" }, { hub: "new-hub" }],
  ["the hub that is also a member", "this machine", { role: "hub", name: "my-hub" }, { hub: "my-hub", devboxes: ["my-hub", "node-1"] }],
  ["a member that is not the hub", "my-hub", { role: "devbox", name: "node-1" }, { hub: "my-hub", devboxes: ["my-hub", "node-1"] }],
  ["a machine saved as the hub while the profile names no hub", "this machine", { role: "hub", name: "my-hub" }, undefined],
  ["a devbox while the profile names no hub", "my-hub", { role: "devbox", name: "node-1" }, undefined],
] as const)("%s reaches the hub at %s", (_, expected, machine, profile) => {
  const { home, env } = machineWith(machine, profile);
  expect(remoteHub(home, env, "some-host") ?? "this machine").toBe(expected);
});

test("a hub whose machine file saves no name is the hub when the profile names it by its host name, as the resolver places it", () => {
  const byHost = machineWith({ schema: 1, role: "hub" }, { hub: "hub-host" });
  expect(remoteHub(byHost.home, byHost.env, "hub-host")).toBeUndefined();
});

test.if(process.platform === "linux")("a hub whose machine file saves no name is the hub when the profile names it by its Coder SSH name, which only a Linux workspace has", () => {
  const byCoder = machineWith({ schema: 1, role: "hub" }, { hub: "coder.hub-box" });
  expect(remoteHub(byCoder.home, { ...byCoder.env, CODER_AGENT_URL: "https://coder.example.com", CODER_WORKSPACE_NAME: "hub-box" }, "some-host")).toBeUndefined();
});

test("the place and the destination come from one read of the profile, so a hub alias from before a profile change never sends a call back to this machine", () => {
  const { home, env } = machineWith({ schema: 1, role: "hub", name: "old-hub" }, { hub: "new-hub" }, "old-hub");
  expect(remoteHub(home, env, "old-hub")).toBe("new-hub");
});

test("without the hub pack's alias setting every call stays on this machine", () => {
  const { home, env } = machineWith({ schema: 1, role: "devbox", name: "node-1" }, { hub: "my-hub" });
  expect(remoteHub(home, { ...env, HEDGE_SETTINGS: "{}" }, "node-1")).toBeUndefined();
});

test("a profile hub that is not an SSH name never becomes an SSH destination", () => {
  const { home, env } = machineWith({ schema: 1, role: "devbox", name: "node-1" }, { hub: "-oProxyCommand=x" }, "my-hub");
  expect(() => remoteHub(home, env, "node-1")).toThrow("The profile's hub must be the SSH name of a machine.");
});

test("a profile file caught mid-write falls back to the hub alias and the saved role", () => {
  const { home, env } = machineWith({ schema: 1, role: "devbox", name: "node-1" }, { hub: "my-hub" });
  writeFileSync(join(env.HEDGE_PROFILE_DIR!, "hedge.json"), '{"hub": "my-');
  expect(remoteHub(home, env, "node-1")).toBe("my-hub");
  const hub = machineWith({ schema: 1, role: "hub", name: "my-hub" }, { hub: "my-hub" });
  writeFileSync(join(hub.env.HEDGE_PROFILE_DIR!, "hedge.json"), "");
  expect(remoteHub(hub.home, hub.env, "my-hub")).toBeUndefined();
});

const macBesideHub = { hub: "hub-1", devboxes: ["laptop", "node-1", "hub-1"], systems: { laptop: "darwin", "hub-1": "linux" } };

test.each([
  ["a Mac the profile lists and records as darwin beside its hub", "laptop", macBesideHub, "hub-1"],
  ["a Mac the profile lists without a record, as profiles from before the record do", "laptop", { ...macBesideHub, systems: {} }, undefined],
  ["a Mac the profile records but does not list", "laptop", { ...macBesideHub, devboxes: ["node-1"] }, undefined],
  ["a Mac member of a profile that names no hub", "laptop", { devboxes: ["laptop"], systems: { laptop: "darwin" } }, undefined],
  ["a Mac that is the hub", "hub-1", { hub: "hub-1", devboxes: ["hub-1"], systems: { "hub-1": "darwin" } }, undefined],
  ["a Linux node", "node-1", macBesideHub, undefined],
] as const)("%s is a Mac node of %p", (_, name, profile, hub) => {
  const { home, env } = machineWith({ schema: 1, role: "mac", name }, profile);
  expect(macNode(home, env, "some-host")).toBe(hub);
});

async function hubCommand(command: string, mode: string, profile: string, home = temp.make("transport-cmd-home-"), machine: Record<string, unknown> = { schema: 1, role: "hub", name: "hub-1" }) {
  mkdirSync(join(home, ".config/hedge"), { recursive: true });
  writeFileSync(join(home, ".config/hedge/machine.json"), JSON.stringify(machine));
  const dir = temp.make("transport-cmd-profile-");
  writeFileSync(join(dir, "hedge.json"), profile);
  const shims = temp.make("transport-cmd-shims-");
  for (const tool of ["ssh", "sudo", "systemctl", "launchctl", "coder"]) {
    writeFileSync(join(shims, tool), `#!/bin/sh\necho "refused ${tool}" >&2\nexit 97\n`);
    chmodSync(join(shims, tool), 0o755);
  }
  const child = Bun.spawn(["bun", join(import.meta.dir, `../commands/${command}.ts`), mode], {
    env: { PATH: `${shims}:${join(process.execPath, "..")}:/usr/bin:/bin`, HOME: home, HEDGE_PROFILE_DIR: dir, HEDGE_SETTINGS: JSON.stringify({ "hub.alias": "hub-1", "hub.relayPort": 60002 }) },
    stdout: "pipe", stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return `${stdout}${stderr}exit ${code}`;
}

test("hedge peers plan and hedge ssh-tunnels plan on the hub leave out a member recorded as darwin, and keep it while the profile has no record", async () => {
  const recorded = JSON.stringify({ schema: 1, packs: ["hub"], hub: "hub-1", devboxes: ["laptop", "node-1"], systems: { laptop: "darwin", "hub-1": "linux" } });
  const unrecorded = JSON.stringify({ schema: 1, packs: ["hub"], hub: "hub-1", devboxes: ["laptop", "node-1"] });
  expect(await hubCommand("peers", "plan", recorded)).toBe("Peer access plan: node-1\nexit 0");
  expect(await hubCommand("ssh-tunnels", "plan", recorded)).toBe("node-1: SSH tunnel planned\nexit 0");
  expect(await hubCommand("peers", "plan", unrecorded)).toBe("Peer access plan: laptop, node-1\nexit 0");
  expect(await hubCommand("ssh-tunnels", "plan", unrecorded)).toBe("laptop: SSH tunnel planned\nnode-1: SSH tunnel planned\nexit 0");
});

test("hedge peers plan keeps a hub recorded as darwin on a member's plan while it leaves out a Mac member, and both plans keep every member of a profile with no hub and no records", async () => {
  const macHub = JSON.stringify({ schema: 1, packs: ["hub"], hub: "hub-1", devboxes: ["hub-1", "node-1", "node-2", "laptop"], systems: { "hub-1": "darwin", laptop: "darwin" } });
  const bare = JSON.stringify({ schema: 1, packs: ["hub"], devboxes: ["laptop", "node-1"] });
  expect(await hubCommand("peers", "plan", macHub, undefined, { schema: 1, role: "devbox", name: "node-1" })).toBe("Peer access plan: hub-1, node-2\nexit 0");
  expect(await hubCommand("peers", "plan", bare)).toBe("Peer access plan: laptop, node-1\nexit 0");
  expect(await hubCommand("ssh-tunnels", "plan", bare)).toBe("laptop: SSH tunnel planned\nnode-1: SSH tunnel planned\nexit 0");
});

test("a Mac member whose profile is caught half-written gets an error from the transport choice, never no hub, which would keep the Coder tunnel", () => {
  const { home, env } = machineWith({ schema: 1, role: "mac", name: "laptop" }, macBesideHub);
  expect(macNode(home, env, "some-host")).toBe("hub-1");
  writeFileSync(join(env.HEDGE_PROFILE_DIR!, "hedge.json"), JSON.stringify(macBesideHub).slice(0, 30));
  expect(() => macNode(home, env, "some-host")).toThrow("JSON Parse error");
  expect(() => withoutMacNodes(["laptop", "node-1"], env)).toThrow("JSON Parse error");
});

test("a profile caught half-written stops hedge hub-tunnel before it touches the agent, and stops the hub's plans as on the base", async () => {
  const home = temp.make("transport-torn-home-");
  const agent = join(home, "Library/LaunchAgents/com.hedge.hub-tunnel.plist");
  mkdirSync(join(home, "Library/LaunchAgents"), { recursive: true });
  writeFileSync(agent, "<!-- Managed by Hedge hub tunnel. --> a working agent");
  const torn = '{"schema":1,"packs":["hub"],"hub":"hub-1","devb';
  expect(await hubCommand("hub-tunnel", "install", torn, home)).toMatch(/JSON Parse error[\s\S]*exit 1$/);
  expect(readFileSync(agent, "utf8")).toBe("<!-- Managed by Hedge hub tunnel. --> a working agent");
  expect(await hubCommand("peers", "plan", torn)).toMatch(/^hedge peers: JSON Parse error.*\nexit 1$/);
  expect(await hubCommand("ssh-tunnels", "plan", torn)).toMatch(/^hedge ssh-tunnels: JSON Parse error.*\nexit 1$/);
});
