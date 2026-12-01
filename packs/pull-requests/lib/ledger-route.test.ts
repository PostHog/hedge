import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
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

test("without the profile folder in its environment, as in a merge hook, the ledger finds the profile through the saved machine", async () => {
  const hosts = sshHosts(temp.make("ssh-"));
  const hub = machineHome("hub-1");
  hosts.up("hub-1", hub);
  const profile = temp.make("profile-");
  writeFileSync(join(profile, "hedge.json"), JSON.stringify({ schema: 1, hub: "hub-1" }));
  const node = machineHome("node-2");
  writeFileSync(join(node, ".config/hedge/machine.json"), JSON.stringify({ schema: 1, role: "devbox", name: "node-2", profileDir: profile }));

  await hubLedger(node, { HEDGE_SETTINGS: "{}" }, hosts.ssh).append(gate);

  expect(readFileSync(ledgerPath(hub), "utf8")).toBe(JSON.stringify(gate) + "\n");
  expect(existsSync(ledgerPath(node))).toBe(false);
});

test("without the Hub pack, a member whose own ledger holds decisions refuses to use the hub's ledger and names its own file", async () => {
  const hosts = sshHosts(temp.make("ssh-"));
  const hub = machineHome("hub-1");
  hosts.up("hub-1", hub);
  const profile = temp.make("profile-");
  writeFileSync(join(profile, "hedge.json"), JSON.stringify({ schema: 1, hub: "hub-1" }));
  const node = machineHome("node-2");
  mkdirSync(join(node, ".local/state/hedge"), { recursive: true });
  writeFileSync(ledgerPath(node), JSON.stringify(gate) + "\n");
  const own = `this machine's own decision ledger, ${ledgerPath(node)}, holds decisions that the ledger on hub-1, the profile's hub, lacks`;

  const ledger = hubLedger(node, { HEDGE_PROFILE_DIR: profile, HEDGE_SETTINGS: "{}" }, hosts.ssh);
  await expect(ledger.read()).rejects.toThrow(own);
  await expect(ledger.append(gate)).rejects.toThrow(own);
  expect(existsSync(ledgerPath(hub))).toBe(false);
  expect(await hubLedger(node, { HEDGE_PROFILE_DIR: profile, HEDGE_SETTINGS: JSON.stringify({ "hub.alias": "hub-1" }) }, hosts.ssh).read()).toEqual([]);
});

test("without the Hub pack, a member whose own ledger it cannot read refuses to use the hub's ledger", async () => {
  const hosts = sshHosts(temp.make("ssh-"));
  const hub = machineHome("hub-1");
  hosts.up("hub-1", hub);
  const profile = temp.make("profile-");
  writeFileSync(join(profile, "hedge.json"), JSON.stringify({ schema: 1, hub: "hub-1" }));
  const node = machineHome("node-2");
  mkdirSync(join(node, ".local/state/hedge"), { recursive: true });
  writeFileSync(ledgerPath(node), JSON.stringify(gate) + "\n");
  chmodSync(ledgerPath(node), 0);

  await expect(hubLedger(node, { HEDGE_PROFILE_DIR: profile, HEDGE_SETTINGS: "{}" }, hosts.ssh).append(gate)).rejects.toThrow(`could not read this machine's own decision ledger, ${ledgerPath(node)}`);
  expect(existsSync(ledgerPath(hub))).toBe(false);
});

test("without the Hub pack, a member whose own ledger the hub's ledger already holds, such as a former hub, uses the hub's ledger", async () => {
  const hosts = sshHosts(temp.make("ssh-"));
  const hub = machineHome("hub-2");
  hosts.up("hub-2", hub);
  mkdirSync(join(hub, ".local/state/hedge"), { recursive: true });
  writeFileSync(ledgerPath(hub), JSON.stringify(gate) + "\n");
  const profile = temp.make("profile-");
  writeFileSync(join(profile, "hedge.json"), JSON.stringify({ schema: 1, hub: "hub-2" }));
  const former = machineHome("hub-1");
  mkdirSync(join(former, ".local/state/hedge"), { recursive: true });
  writeFileSync(ledgerPath(former), JSON.stringify(gate) + "\n");

  await hubLedger(former, { HEDGE_PROFILE_DIR: profile, HEDGE_SETTINGS: "{}" }, hosts.ssh).append({ ...gate, pr: 43 });

  expect(await hubLedger(former, { HEDGE_PROFILE_DIR: profile, HEDGE_SETTINGS: "{}" }, hosts.ssh).read()).toEqual([gate, { ...gate, pr: 43 }]);
});

test("without the Hub pack, a member whose own decisions the hub holds after others uses the hub's ledger", async () => {
  const hosts = sshHosts(temp.make("ssh-"));
  const hub = machineHome("hub-1");
  hosts.up("hub-1", hub);
  const other = { ...gate, pr: 41 };
  mkdirSync(join(hub, ".local/state/hedge"), { recursive: true });
  writeFileSync(ledgerPath(hub), JSON.stringify(other) + "\n" + JSON.stringify(gate) + "\n");
  const profile = temp.make("profile-");
  writeFileSync(join(profile, "hedge.json"), JSON.stringify({ schema: 1, hub: "hub-1" }));
  const node = machineHome("node-2");
  mkdirSync(join(node, ".local/state/hedge"), { recursive: true });
  writeFileSync(ledgerPath(node), JSON.stringify(gate) + "\n");

  expect(await hubLedger(node, { HEDGE_PROFILE_DIR: profile, HEDGE_SETTINGS: "{}" }, hosts.ssh).read()).toEqual([other, gate]);
});

test("without the Hub pack, a member without a ledger of its own appends to a hub ledger that it cannot read", async () => {
  const hosts = sshHosts(temp.make("ssh-"));
  const hub = machineHome("hub-1");
  hosts.up("hub-1", hub);
  mkdirSync(join(hub, ".local/state/hedge"), { recursive: true });
  writeFileSync(ledgerPath(hub), JSON.stringify({ ...gate, pr: 41 }) + "\n");
  chmodSync(ledgerPath(hub), 0o200);
  const profile = temp.make("profile-");
  writeFileSync(join(profile, "hedge.json"), JSON.stringify({ schema: 1, hub: "hub-1" }));

  await hubLedger(machineHome("node-2"), { HEDGE_PROFILE_DIR: profile, HEDGE_SETTINGS: "{}" }, hosts.ssh).append(gate);

  chmodSync(ledgerPath(hub), 0o600);
  expect(readFileSync(ledgerPath(hub), "utf8")).toBe(JSON.stringify({ ...gate, pr: 41 }) + "\n" + JSON.stringify(gate) + "\n");
});

test("without the Hub pack, a member refuses a hub that holds its own decisions in another order", async () => {
  const hosts = sshHosts(temp.make("ssh-"));
  const hub = machineHome("hub-1");
  hosts.up("hub-1", hub);
  const later = { ...gate, pr: 41 };
  mkdirSync(join(hub, ".local/state/hedge"), { recursive: true });
  writeFileSync(ledgerPath(hub), JSON.stringify(later) + "\n" + JSON.stringify(gate) + "\n");
  const profile = temp.make("profile-");
  writeFileSync(join(profile, "hedge.json"), JSON.stringify({ schema: 1, hub: "hub-1" }));
  const node = machineHome("node-2");
  mkdirSync(join(node, ".local/state/hedge"), { recursive: true });
  writeFileSync(ledgerPath(node), JSON.stringify(gate) + "\n" + JSON.stringify(later) + "\n");

  await expect(hubLedger(node, { HEDGE_PROFILE_DIR: profile, HEDGE_SETTINGS: "{}" }, hosts.ssh).read()).rejects.toThrow(`this machine's own decision ledger, ${ledgerPath(node)}, holds decisions that the ledger on hub-1`);
});

test("without the Hub pack, a member reads a hub that holds its own decision with its fields in another order", async () => {
  const hosts = sshHosts(temp.make("ssh-"));
  const hub = machineHome("hub-1");
  hosts.up("hub-1", hub);
  const reordered = Object.fromEntries(Object.entries(gate).reverse());
  mkdirSync(join(hub, ".local/state/hedge"), { recursive: true });
  writeFileSync(ledgerPath(hub), JSON.stringify(reordered) + "\n");
  const profile = temp.make("profile-");
  writeFileSync(join(profile, "hedge.json"), JSON.stringify({ schema: 1, hub: "hub-1" }));
  const node = machineHome("node-2");
  mkdirSync(join(node, ".local/state/hedge"), { recursive: true });
  writeFileSync(ledgerPath(node), JSON.stringify(gate) + "\n");

  expect(await hubLedger(node, { HEDGE_PROFILE_DIR: profile, HEDGE_SETTINGS: "{}" }, hosts.ssh).read()).toEqual([gate]);
});

test("once the hub moved, the old hub's ledger refuses reads and appends, locally and over SSH, and names the new hub", async () => {
  const hosts = sshHosts(temp.make("ssh-"));
  const hub = machineHome("hub-1");
  hosts.up("hub-1", hub);
  mkdirSync(join(hub, ".local/state/hedge"), { recursive: true });
  writeFileSync(ledgerPath(hub), JSON.stringify(gate) + "\n");
  writeFileSync(`${ledgerPath(hub)}.moved`, "hub-2\n");
  const profile = temp.make("profile-");
  writeFileSync(join(profile, "hedge.json"), JSON.stringify({ schema: 1, hub: "hub-1" }));
  const env = { HEDGE_PROFILE_DIR: profile, HEDGE_SETTINGS: "{}" };
  const moved = "the hub moved to hub-2; run hedge update, then try again";

  for (const ledger of [hubLedger(machineHome("node-2"), env, hosts.ssh), hubLedger(hub, env)]) {
    await expect(ledger.read()).rejects.toThrow(moved);
    await expect(ledger.append(gate)).rejects.toThrow(moved);
  }
  expect(readFileSync(ledgerPath(hub), "utf8")).toBe(JSON.stringify(gate) + "\n");
});

test("without the Hub pack, a former hub whose stopped ledger stays behind reads and appends the new hub's ledger", async () => {
  const hosts = sshHosts(temp.make("ssh-"));
  const former = machineHome("hub-1");
  mkdirSync(join(former, ".local/state/hedge"), { recursive: true });
  writeFileSync(ledgerPath(former), JSON.stringify(gate) + "\n");
  writeFileSync(`${ledgerPath(former)}.moved`, "hub-2\n");
  const hub = machineHome("hub-2");
  hosts.up("hub-2", hub);
  const profile = temp.make("profile-");
  writeFileSync(join(profile, "hedge.json"), JSON.stringify({ schema: 1, hub: "hub-2" }));

  await hubLedger(former, { HEDGE_PROFILE_DIR: profile, HEDGE_SETTINGS: "{}" }, hosts.ssh).append(gate);

  expect(readFileSync(ledgerPath(hub), "utf8")).toBe(JSON.stringify(gate) + "\n");
});
