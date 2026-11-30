import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../cli.ts";
import { git, isolateGit, tempDirs } from "../testing/git.ts";
import { boxHome, boxMachineFile, engineRoot, fakeMachine, hedgeSetup, lingerFile, machineFile, pushedAnswers, scripted, type Target } from "./testing.ts";

isolateGit();
const temp = tempDirs();
afterEach(() => temp.cleanup());

async function setUp() {
  const home = temp.make("home-");
  expect((await hedgeSetup(home, ["--preset", "starter", "--plan", "claude"], ["", ""])).code).toBe(0);
  return home;
}

async function add(home: string, target: Target = {}, host = "node-2") {
  const io = scripted([]);
  const box = fakeMachine(home, {}, { target });
  const code = await main(["devbox", "add", host], { home, engineRoot, platform: "linux", print: io.terminal.print, terminal: io.terminal, setup: { machine: box.machine } });
  return { code, output: io.output(), box };
}

async function expectNothingRegistered(home: string, host = "node-2") {
  expect(machineFile(home).devboxes ?? []).not.toContain(host);
  expect((await pushedAnswers(home)).devboxes ?? []).not.toContain(host);
  expect(existsSync(join(boxHome(home, host), ".config/hedge/machine.json"))).toBe(false);
}

function profileOnBox(home: string, origin: string, host = "node-2") {
  const dir = join(boxHome(home, host), ".local/share/hedge/profile");
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q");
  git(dir, "remote", "add", "origin", origin);
}

describe("hedge devbox add checks the machine before it registers it", () => {
  test("a fresh Linux machine is added, and its machine file says it runs Linux", async () => {
    const home = await setUp();

    const result = await add(home);

    expect(result.code).toBe(0);
    expect(boxMachineFile(home, "node-2")).toMatchObject({ name: "node-2", role: "devbox", os: "linux" });
    expect(machineFile(home).devboxes).toEqual(["node-2"]);
  });

  test("a machine that already runs this profile is added again", async () => {
    const home = await setUp();
    profileOnBox(home, "https://github.com/Nora/nora-hedge.git");

    expect((await add(home)).code).toBe(0);
    expect(machineFile(home).devboxes).toEqual(["node-2"]);
    expect(boxMachineFile(home, "node-2")).toMatchObject({ name: "node-2", os: "linux" });
  });

  test("a machine whose name already matches gets the system it runs, not the one its file says", async () => {
    const home = await setUp();
    mkdirSync(join(boxHome(home, "node-2"), ".config/hedge"), { recursive: true });
    writeFileSync(join(boxHome(home, "node-2"), ".config/hedge/machine.json"), JSON.stringify({ schema: 1, role: "devbox", name: "node-2", os: "darwin" }));

    expect((await add(home)).code).toBe(0);
    expect(boxMachineFile(home, "node-2")).toMatchObject({ name: "node-2", os: "linux" });
  });

  test("a machine without lingering is added when sudo turns lingering on without a password", async () => {
    const home = await setUp();

    expect((await add(home, { linger: "no", manager: false, sudo: true })).code).toBe(0);
    expect(machineFile(home).devboxes).toEqual(["node-2"]);
    expect(existsSync(lingerFile(home, "node-2"))).toBe(true);
    expect(boxMachineFile(home, "node-2")).toMatchObject({ name: "node-2", os: "linux" });
  });

  test("a machine without lingering is added when sudo may turn lingering on and nothing else", async () => {
    const home = await setUp();

    expect((await add(home, { linger: "no", manager: false, sudo: "enable-linger" })).code).toBe(0);
    expect(machineFile(home).devboxes).toEqual(["node-2"]);
  });

  test("a machine whose user manager does not start once sudo turns lingering on is refused, and nothing is registered", async () => {
    const home = await setUp();

    const result = await add(home, { linger: "no", manager: "never", sudo: true });

    expect(result.code).toBe(1);
    expect(result.output.split("\n").at(-1)).toBe("hedge: systemd's user manager for nora on node-2 does not answer (systemctl --user), so T3 Code cannot run as a service there. Install your system's systemd user-session support on node-2. Then run hedge devbox add node-2 again.");
    await expectNothingRegistered(home);
    expect(existsSync(lingerFile(home, "node-2"))).toBe(false);
  });

  test("a machine whose user manager answers 10 seconds after lingering is turned on is added", async () => {
    const home = await setUp();

    expect((await add(home, { linger: "no", manager: 12, sudo: true })).code).toBe(0);
    expect(machineFile(home).devboxes).toEqual(["node-2"]);
  });

  test("a machine where sudo runs loginctl but turning lingering on fails says why, and nothing is registered", async () => {
    const home = await setUp();

    const result = await add(home, { linger: "no", manager: false, sudo: true, lingerFails: "Failed to enable linger: Could not activate remote peer." });

    expect(result.code).toBe(1);
    expect(result.output.split("\n").at(-1)).toBe("hedge: Hedge could not turn on lingering for nora on node-2, so T3 Code there would stop when you log out: Failed to enable linger: Could not activate remote peer. Fix that on node-2. Then run hedge devbox add node-2 again.");
    await expectNothingRegistered(home);
  });

  test.each<[string, Target]>([
    ["its processor", { arch: "armv7l" }],
    ["its tools", { missing: ["python3"] }],
  ])("a machine refused for %s keeps lingering off, also when sudo could turn it on", async (_, target) => {
    const home = await setUp();

    expect((await add(home, { ...target, linger: "no", manager: false, sudo: true })).code).toBe(1);
    expect(existsSync(lingerFile(home, "node-2"))).toBe(false);
  });

  test.each<[string, Target, string]>([
    ["a machine whose processor Hedge cannot install on", { arch: "armv7l" }, "hedge: node-2 runs on armv7l, and Hedge installs only on x86_64 and arm64 machines. Then run hedge devbox add node-2 again."],
    ["a Mac", { system: "Darwin" }, "hedge: node-2 runs macOS. Adding a Mac is not built yet."],
    ["a system that is neither Linux nor macOS", { system: "FreeBSD" }, "hedge: node-2 runs FreeBSD. Hedge adds only Linux machines."],
    ["a system whose name is not a plain word", { system: "Linux\u001b[2J" }, "hedge: node-2 runs a system Hedge does not know. Hedge adds only Linux machines."],
    ["a login as root", { uid: 0 }, "hedge: Hedge logs in to node-2 as root, and Hedge runs as a person's own user. Give node-2 an SSH name that logs in as your user. Then run hedge devbox add node-2 again."],
    ["a machine without the tools the install needs", { missing: ["sha256sum", "python3"] }, "hedge: node-2 has no sha256sum or python3, which Hedge needs to install. Install them on node-2. Then run hedge devbox add node-2 again."],
    ["a machine without systemd", { systemd: "none" }, "hedge: node-2 does not run systemd, which T3 Code needs to run as a service there. Then run hedge devbox add node-2 again."],
    ["a machine whose systemd did not boot", { systemd: "offline" }, "hedge: node-2 does not run systemd, which T3 Code needs to run as a service there. Then run hedge devbox add node-2 again."],
    ["a machine without lingering and without sudo", { linger: "no", manager: false }, "hedge: Lingering is off for nora on node-2, so T3 Code there stops when you log out, and Hedge cannot turn it on without a password. Run on node-2: sudo loginctl enable-linger nora. Then run hedge devbox add node-2 again."],
    ["a machine without lingering where sudo lists commands without a password but asks one to turn lingering on", { linger: "no", manager: false, sudo: "lists" }, "hedge: Lingering is off for nora on node-2, so T3 Code there stops when you log out, and Hedge cannot turn it on without a password. Run on node-2: sudo loginctl enable-linger nora. Then run hedge devbox add node-2 again."],
    ["a machine whose login manager does not know the user", { linger: "unknown user", manager: false }, "hedge: Lingering is off for nora on node-2, so T3 Code there stops when you log out, and Hedge cannot turn it on without a password. Run on node-2: sudo loginctl enable-linger nora. Then run hedge devbox add node-2 again."],
    ["a machine whose user manager does not answer although lingering is on", { manager: false, sudo: true }, "hedge: systemd's user manager for nora on node-2 does not answer (systemctl --user), so T3 Code cannot run as a service there. Install your system's systemd user-session support on node-2. Then run hedge devbox add node-2 again."],
  ])("%s is refused, and nothing is registered", async (_, target, line) => {
    const home = await setUp();

    const result = await add(home, target);

    expect(result.code).toBe(1);
    expect(result.output.split("\n").at(-1)).toBe(line);
    await expectNothingRegistered(home);
  });

  test("a machine that applies another profile is refused, and nothing is registered", async () => {
    const home = await setUp();
    profileOnBox(home, "git@github.com:someone/their-hedge.git");

    const result = await add(home);

    expect(result.code).toBe(1);
    expect(result.output).toEndWith("hedge: node-2 already applies another profile, someone/their-hedge, and Hedge does not replace it. Move ~/.local/share/hedge/profile on node-2 aside to add it to this Hedge. Then run hedge devbox add node-2 again.");
    await expectNothingRegistered(home);
  });

  test("hedge setup --devbox refuses a Mac before it records it as this machine's devbox", async () => {
    const home = temp.make("home-");

    const result = await hedgeSetup(home, ["--preset", "starter", "--plan", "claude", "--devbox", "node-2"], ["", ""], fakeMachine(home, {}, { target: { system: "Darwin" } }), undefined, 0, "darwin");

    expect(result.code).toBe(1);
    expect(result.output).toContain("node-2 runs macOS. Adding a Mac is not built yet.");
    expect(machineFile(home).devboxes ?? []).not.toContain("node-2");
    expect(existsSync(join(boxHome(home, "node-2"), ".config/hedge/machine.json"))).toBe(false);
  });

  test.each<[string, Parameters<typeof fakeMachine>[2], string]>([
    ["refused", { target: { system: "Darwin" } }, "  ✗ node-2 runs macOS. Adding a Mac is not built yet.\n"],
    ["unreachable", { unreachable: ["node-2"] }, "  ✗ Hedge could not reach node-2 over SSH: ssh: Could not resolve hostname node-2"],
  ])("hedge setup says why a picked host is %s, and asks again", async (_, options, line) => {
    const home = temp.make("home-");
    mkdirSync(join(home, ".ssh"), { recursive: true });
    writeFileSync(join(home, ".ssh/config"), "Host node-2\n");

    const result = await hedgeSetup(home, ["--preset", "starter", "--plan", "claude"], ["", "", "1", ""], fakeMachine(home, {}, options));

    expect(result.code).toBe(0);
    expect(result.output).toContain(line);
    expect(result.output).toContain("  ✓ No devbox for now.");
    expect(machineFile(home).devboxes ?? []).not.toContain("node-2");
  });
});
