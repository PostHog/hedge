import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../cli.ts";
import { isolateGit, tempDirs } from "../testing/git.ts";
import { boxHome, engineRoot, fakeMachine, hedgeSetup, machineFile, pushedAnswers, scripted } from "./testing.ts";

isolateGit();
const temp = tempDirs();
afterEach(() => temp.cleanup());

async function hubHome() {
  const home = temp.make("home-");
  expect((await hedgeSetup(home, ["--preset", "starter", "--plan", "claude"], ["", ""])).code).toBe(0);
  const io = scripted([]);
  const hedge = (args: string[], box = fakeMachine(home, { "box:coder": 1 })) => main(args, { home, engineRoot, platform: "linux", print: io.terminal.print, terminal: io.terminal, setup: { machine: box.machine } });
  return { home, io, hedge };
}

test("hedge machine add makes a plain Linux host one of your machines, hedge machine lists it, and hedge machine remove takes it out", async () => {
  const { home, io, hedge } = await hubHome();

  expect(await hedge(["machine", "add", "node-2"])).toBe(0);
  expect(io.output()).toContain("node-2 is your devbox now.");
  expect(machineFile(home).devboxes).toEqual(["node-2"]);
  expect((await pushedAnswers(home)).devboxes).toEqual(["node-2"]);
  expect(JSON.parse(readFileSync(join(boxHome(home, "node-2"), ".config/hedge/machine.json"), "utf8"))).toMatchObject({ role: "devbox", name: "node-2", os: "linux" });

  expect(await hedge(["machine"])).toBe(0);
  expect(io.output()).toContain("Your devboxes: node-2\nAdd one with hedge machine add <ssh host>.");

  expect(await hedge(["machine", "remove", "node-2"])).toBe(0);
  expect(machineFile(home).devboxes).toEqual([]);
  expect((await pushedAnswers(home)).devboxes ?? []).toEqual([]);
});

test("hedge machine names itself in its usage, and a failed add says to run hedge machine add again", async () => {
  const { home, io, hedge } = await hubHome();

  expect(await hedge(["machine", "drop", "node-2"])).toBe(2);
  expect(io.output()).toContain("hedge machine: usage: hedge machine, hedge machine add <ssh host>, hedge machine remove <ssh host>");

  expect(await hedge(["machine", "remove", "node-3"])).toBe(1);
  expect(io.output()).toContain("node-3 is not one of your devboxes. hedge machine lists them.");

  expect(await hedge(["machine", "add", "node-2"], fakeMachine(home, {}, { failRun: true }))).toBe(1);
  expect(io.output()).toContain("Fix what it says above, then run hedge machine add node-2 again.");
});

test("hedge devbox names hedge devbox in its usage, also for --help", async () => {
  const { io, hedge } = await hubHome();
  expect(await hedge(["devbox", "drop", "node-2"])).toBe(2);
  expect(await hedge(["devbox", "--help"])).toBe(2);
  expect(io.output().split("\n").filter((line) => line.includes("usage:"))).toEqual(Array(2).fill("hedge devbox: usage: hedge devbox, hedge devbox add <ssh host>, hedge devbox remove <ssh host>, or hedge devbox address"));
});

test("hedge devbox add and hedge devbox remove keep working as the same commands", async () => {
  const { home, io, hedge } = await hubHome();
  expect(await hedge(["devbox", "add", "node-2"])).toBe(0);
  expect(machineFile(home).devboxes).toEqual(["node-2"]);
  expect(await hedge(["devbox"])).toBe(0);
  expect(io.output()).toContain("Your devboxes: node-2");
  expect(await hedge(["devbox", "remove", "node-2"])).toBe(0);
  expect(machineFile(home).devboxes).toEqual([]);
});
