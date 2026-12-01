import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDirs } from "../../../src/testing/git.ts";
import { sshHosts } from "../../../src/testing/ssh-hosts.ts";
import { hubLedger, ledgerPath, type LedgerEvent } from "./decision-ledger.ts";

const temp = tempDirs();
afterEach(() => temp.cleanup());

const gate: LedgerEvent = { type: "gate", repository: "example/product", pr: 42, commit: "a".repeat(40), passed: true, machine: "node-2", at: "2026-11-30T12:00:00.000Z" };

function machineHome(name: string) {
  const home = temp.make(`${name}-`);
  mkdirSync(join(home, ".config/hedge"), { recursive: true });
  writeFileSync(join(home, ".config/hedge/machine.json"), JSON.stringify({ schema: 1, role: "devbox", name }));
  return home;
}

test("without the Hub pack, a machine that the profile does not name as the hub reads and appends the ledger on the profile's hub", async () => {
  const hosts = sshHosts(temp.make("ssh-"));
  const hub = machineHome("hub-1");
  hosts.up("hub-1", hub);
  const profile = temp.make("profile-");
  writeFileSync(join(profile, "hedge.json"), JSON.stringify({ schema: 1, hub: "hub-1" }));
  const node = machineHome("node-2");
  const env = { HEDGE_PROFILE_DIR: profile, HEDGE_SETTINGS: "{}" };

  await hubLedger(node, env, hosts.ssh).append(gate);

  expect(readFileSync(ledgerPath(hub), "utf8")).toBe(JSON.stringify(gate) + "\n");
  expect(existsSync(ledgerPath(node))).toBe(false);
  expect(await hubLedger(node, env, hosts.ssh).read()).toEqual([gate]);
  expect(await hubLedger(hub, env, async () => ({ code: 255, stdout: "", stderr: "not over SSH" })).read()).toEqual([gate]);
});
