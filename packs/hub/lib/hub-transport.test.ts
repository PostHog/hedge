import { afterAll, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDirs } from "../../../src/testing/git.ts";
import { remoteHub } from "./hub-transport.ts";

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

test("secrets follow the hub pack's alias when the environment names no profile, even when the saved machine's profile names another hub", () => {
  const { home, env } = machineWith({ schema: 1, role: "devbox", name: "node-1" }, { hub: "new-hub" }, "old-hub");
  const machine = JSON.parse(readFileSync(join(home, ".config/hedge/machine.json"), "utf8"));
  writeFileSync(join(home, ".config/hedge/machine.json"), JSON.stringify({ ...machine, profileDir: env.HEDGE_PROFILE_DIR }));
  expect(remoteHub(home, { HEDGE_SETTINGS: env.HEDGE_SETTINGS }, "node-1")).toBe("old-hub");
});
