import { afterAll, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDirs } from "../../../src/testing/git.ts";
import { remoteHub } from "./hub-transport.ts";

const temp = tempDirs();
afterAll(() => temp.cleanup());

function machineWith(machine: Record<string, unknown>, profile?: Record<string, unknown>) {
  const home = temp.make("transport-home-");
  mkdirSync(join(home, ".config/hedge"), { recursive: true });
  writeFileSync(join(home, ".config/hedge/machine.json"), JSON.stringify(machine));
  const env: Record<string, string> = { HEDGE_SETTINGS: JSON.stringify({ "hub.alias": profile?.hub ?? "my-hub" }) };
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
  expect(remoteHub(home, env) ?? "this machine").toBe(expected);
});
