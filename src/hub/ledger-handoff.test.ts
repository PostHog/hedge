import { afterEach, expect, test } from "bun:test";
import type { CommandRunner } from "../adapters/run.ts";
import { tempDirs } from "../testing/git.ts";
import { sshHosts } from "../testing/ssh-hosts.ts";
import { checkLedger } from "./ledger-handoff.ts";

const temp = tempDirs();
afterEach(() => temp.cleanup());

test("an SSH call that never ends, even after its signal, fails the check at the deadline", async () => {
  const expiry = new AbortController();
  const ssh = () => (expiry.abort(), new Promise<never>(() => {}));
  const move = { home: temp.make("hub-1-"), candidate: "hub-1", probers: ["node-2"], timeout: () => expiry.signal, ssh, print: () => {} };
  await expect(checkLedger(move)).rejects.toThrow("node-2 could not read the decision ledger through hub-1: no answer within 20 s");
});

test("a probe that lands late from an attempt that ran out of time never passes a later attempt", async () => {
  const hosts = sshHosts(temp.make("ssh-"));
  const home = temp.make("hub-1-");
  hosts.up("hub-1", home);
  hosts.up("node-2", temp.make("node-2-"));
  let lateWrite: (() => ReturnType<CommandRunner>) | undefined;
  const expiry = new AbortController();
  const stalls: CommandRunner = async (command, options) => {
    if (options?.input === undefined) return hosts.runner(command, options);
    lateWrite = () => hosts.runner(command, { input: options?.input });
    expiry.abort();
    return new Promise<never>(() => {});
  };
  const firstTry = { home, candidate: "hub-1", probers: ["node-2"], timeout: () => expiry.signal, ssh: stalls, print: () => {} };
  await expect(checkLedger(firstTry)).rejects.toThrow("node-2 could not write a probe through hub-1: no answer within 20 s");

  const reachesAnotherMachine: CommandRunner = async (command, options) => {
    if (options?.input === undefined) return hosts.runner(command, options);
    await lateWrite!();
    hosts.down("hub-1");
    hosts.up("hub-1", temp.make("another-machine-"));
    return hosts.runner(command, options);
  };
  const retry = { home, candidate: "hub-1", probers: ["node-2"], ssh: reachesAnotherMachine, print: () => {} };
  await expect(checkLedger(retry)).rejects.toThrow("the probe that node-2 wrote through hub-1 did not arrive");
});

test("a probe that lands late from an earlier attempt while a later attempt runs leaves the later attempt's probe whole", async () => {
  const hosts = sshHosts(temp.make("ssh-"));
  const home = temp.make("hub-1-");
  hosts.up("hub-1", home);
  hosts.up("node-2", temp.make("node-2-"));
  let lateWrite: (() => ReturnType<CommandRunner>) | undefined;
  const expiry = new AbortController();
  const stalls: CommandRunner = async (command, options) => {
    if (options?.input === undefined) return hosts.runner(command, options);
    lateWrite = () => hosts.runner(command, { input: options?.input });
    expiry.abort();
    return new Promise<never>(() => {});
  };
  await expect(checkLedger({ home, candidate: "hub-1", probers: ["node-2"], timeout: () => expiry.signal, ssh: stalls, print: () => {} })).rejects.toThrow("no answer within 20 s");

  const landsLate: CommandRunner = async (command, options) => {
    if (options?.input !== undefined) await lateWrite!();
    return hosts.runner(command, options);
  };
  const said: string[] = [];
  await checkLedger({ home, candidate: "hub-1", probers: ["node-2"], ssh: landsLate, print: (line) => said.push(line) });
  expect(said).toEqual(["✓ node-2 read the decision ledger and wrote a probe through hub-1."]);
});
