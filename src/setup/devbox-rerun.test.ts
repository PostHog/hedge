import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../cli.ts";
import { isolateGit, spawnGit, tempDirs } from "../testing/git.ts";
import { profilePath } from "./profile.ts";
import { boxHome, engineRoot, fakeMachine, hedgeSetup, machineFile, pushedAnswers, scripted, type Target } from "./testing.ts";

isolateGit();
const temp = tempDirs();
afterEach(() => temp.cleanup());

const hub = "coder.hedge-hub";

async function withHub() {
  const home = temp.make("home-");
  expect((await hedgeSetup(home, ["--preset", "starter", "--plan", "claude"], ["", ""])).code).toBe(0);
  const profile = profilePath(home);
  const answers = JSON.parse(readFileSync(join(profile, "hedge.json"), "utf8"));
  writeFileSync(join(profile, "hedge.json"), JSON.stringify({ ...answers, hub }, null, 2) + "\n");
  await spawnGit(profile, "commit", "-q", "-am", "Name the hub");
  await spawnGit(profile, "push", "-q");
  const io = scripted([]);
  const options = { home, engineRoot, platform: "linux" as const, print: io.terminal.print, terminal: io.terminal };
  const run = (args: string[], box: ReturnType<typeof fakeMachine>) => main(["devbox", ...args], { ...options, setup: { machine: box.machine } });
  return { home, io, add: (box: ReturnType<typeof fakeMachine>) => run(["add", "node-2"], box), list: (box: ReturnType<typeof fakeMachine>) => run([], box) };
}

async function expectRegisteredNowhere(home: string, box: ReturnType<typeof fakeMachine>) {
  expect(machineFile(home).devboxes ?? []).not.toContain("node-2");
  expect((await pushedAnswers(home)).devboxes ?? []).not.toContain("node-2");
  expect(box.hubUpdates).toEqual([]);
}

function devboxIn(home: string, io: ReturnType<typeof scripted>) {
  return (args: string[], box: ReturnType<typeof fakeMachine>) => main(["devbox", ...args], { home, engineRoot, platform: "linux", print: io.terminal.print, terminal: io.terminal, setup: { machine: box.machine } });
}

async function anotherMachineAdds(home: string, host: string) {
  const answers = JSON.parse(readFileSync(join(profilePath(home), "hedge.json"), "utf8"));
  writeFileSync(join(profilePath(home), "hedge.json"), JSON.stringify({ ...answers, devboxes: [host] }, null, 2) + "\n");
  await spawnGit(profilePath(home), "commit", "-q", "-am", `Another machine adds ${host}`);
  await spawnGit(profilePath(home), "push", "-q");
}

const rolePath = (home: string) => join(boxHome(home, "node-2"), ".config/hedge/machine.json");
const roleOfNode2 = (home: string) => JSON.parse(readFileSync(rolePath(home), "utf8"));

function callItself(home: string, name: string) {
  mkdirSync(join(boxHome(home, "node-2"), ".config/hedge"), { recursive: true });
  writeFileSync(rolePath(home), JSON.stringify({ schema: 1, role: "devbox", name, os: "linux" }) + "\n");
}

const unfinished = "node-2 is not added yet. Run hedge machine add node-2 to finish adding it.";

describe("hedge devbox add is safe to run again", () => {
  test("a failed install registers the machine nowhere, lists it as not added yet, and running it again adds it", async () => {
    const { home, io, add, list } = await withHub();
    const failing = fakeMachine(home, {}, { failRun: true });

    expect(await add(failing)).toBe(1);
    expect(io.output()).toContain("hedge: Hedge did not install on the devbox. Fix what it says above, then run hedge machine add node-2 again.");
    await expectRegisteredNowhere(home, failing);
    expect(await list(failing)).toBe(0);
    expect(io.output()).toContain(unfinished);

    const box = fakeMachine(home);
    expect(await add(box)).toBe(0);
    expect(io.output()).toContain("▶ List node-2 in your profile\n");
    expect(io.output()).toContain("  ✓ List node-2 in your profile: done");
    expect(machineFile(home).devboxes).toEqual(["node-2"]);
    expect((await pushedAnswers(home)).devboxes).toContain("node-2");
    expect(box.hubUpdates).toEqual([hub]);
  });

  test("a GitHub sign-in that fails on the machine registers it nowhere", async () => {
    const { home, add } = await withHub();
    const failing = fakeMachine(home, { "box:github": 99 }, { exits: { "box:github": 1 } });

    expect(await add(failing)).toBe(1);
    await expectRegisteredNowhere(home, failing);
  });

  test("an add that stops after the machine is registered lists it as not added yet, and running it again finishes it", async () => {
    const { home, io, add, list } = await withHub();
    const stopping = fakeMachine(home, { "box:t3": 99 }, { exits: { "box:t3": 1 } });

    expect(await add(stopping)).toBe(1);
    expect(machineFile(home).devboxes).toEqual(["node-2"]);
    expect(stopping.hubUpdates).toEqual([hub]);
    expect(await list(stopping)).toBe(0);
    expect(io.output()).toContain(unfinished);

    const box = fakeMachine(home);
    expect(await add(box)).toBe(0);
    const before = io.output().length;
    expect(await list(box)).toBe(0);
    expect(io.output().slice(before)).toContain("Your devboxes: node-2");
    expect(io.output().slice(before)).not.toContain(unfinished);
  });

  test("a second add, after the machine was reset, installs Hedge there again", async () => {
    const { home, io, add } = await withHub();
    expect(await add(fakeMachine(home))).toBe(0);
    rmSync(boxHome(home, "node-2"), { recursive: true, force: true });
    const before = io.output().length;

    expect(await add(fakeMachine(home))).toBe(0);
    expect(io.output().slice(before)).toContain("▶ Install Hedge on node-2");
    expect(existsSync(join(boxHome(home, "node-2"), ".config/hedge/machine.json"))).toBe(true);
    expect(machineFile(home).devboxes).toEqual(["node-2"]);
  });

  test("an add that leaves a sign-in open lists the machine as not added yet", async () => {
    const { home, io, list } = await withHub();
    const answers = JSON.parse(readFileSync(join(profilePath(home), "hedge.json"), "utf8"));
    writeFileSync(join(profilePath(home), "hedge.json"), JSON.stringify({ ...answers, plan: "codex" }, null, 2) + "\n");
    await spawnGit(profilePath(home), "commit", "-q", "-am", "Use Codex");
    await spawnGit(profilePath(home), "push", "-q");
    const box = fakeMachine(home, { "box:chatgpt": 1 }, { exits: { "box:chatgpt": 0 }, boxCodexAfterSignIn: "ERROR: You hit your spend cap.\n" });

    expect(await main(["devbox", "add", "node-2"], { home, engineRoot, platform: "linux", print: io.terminal.print, terminal: io.terminal, setup: { machine: box.machine } })).toBe(2);
    expect(io.output()).toEndWith(`\n${unfinished}`);
    expect(io.output()).not.toContain("node-2 is your devbox now");
    expect(await list(box)).toBe(0);
    expect(io.output()).toEndWith(`${unfinished}\nAdd one with hedge machine add <ssh host>.`);
  });

  test("hedge devbox remove of an add that stopped before the machine was registered changes nothing, and once the add ran again it removes the machine", async () => {
    const { home, io, add, list } = await withHub();
    const devbox = devboxIn(home, io);
    const failing = fakeMachine(home, { "box:github": 99 }, { exits: { "box:github": 1 } });
    expect(await add(failing)).toBe(1);
    const other = fakeMachine(home, {}, { hereLinks: [{ environmentId: "env-other", label: "node-2" }], unreachable: ["node-2"] });

    expect(await devbox(["remove", "node-2"], other)).toBe(1);
    expect(io.output()).toContain("node-2 is not one of your devboxes.");
    expect(other.hereLinks().map((link) => link.environmentId)).toEqual(["env-other"]);
    expect(await list(failing)).toBe(0);
    expect(io.output()).toContain(unfinished);

    const box = fakeMachine(home);
    expect(await add(box)).toBe(0);
    expect(await devbox(["remove", "node-2"], box)).toBe(0);
    expect((await pushedAnswers(home)).devboxes ?? []).not.toContain("node-2");
    const before = io.output().length;
    expect(await list(box)).toBe(0);
    expect(io.output().slice(before)).not.toContain("node-2");
  });

  test("a remove run again after its push was rejected exits 1 and keeps the unfinished add of a machine another machine registered", async () => {
    const { home, io, list } = await withHub();
    const devbox = devboxIn(home, io);
    const failing = fakeMachine(home, { "box:github": 99 }, { exits: { "box:github": 1 } });
    expect(await devbox(["add", "node-2"], failing)).toBe(1);
    await anotherMachineAdds(home, "node-2");
    const remote = await spawnGit(profilePath(home), "remote", "get-url", "origin");

    await spawnGit(profilePath(home), "remote", "set-url", "--push", "origin", join(home, "gone.git"));
    expect(await devbox(["remove", "node-2"], failing)).toBe(1);
    expect(io.output()).toContain("could not push answers");
    await spawnGit(profilePath(home), "remote", "set-url", "--push", "origin", remote);
    const retry = io.output().length;
    expect(await devbox(["remove", "node-2"], failing)).toBe(1);
    expect(io.output().slice(retry)).toContain("hedge: node-2 is not one of your devboxes. hedge machine lists them.");
    expect((await pushedAnswers(home)).devboxes).toContain("node-2");

    const listed = io.output().length;
    expect(await list(failing)).toBe(0);
    expect(io.output().slice(listed)).toContain(unfinished);
  });

  test("a remove on a profile branch without upstream that predates another machine's registration keeps the unfinished add", async () => {
    const { home, io, list } = await withHub();
    const devbox = devboxIn(home, io);
    const failing = fakeMachine(home, { "box:github": 99 }, { exits: { "box:github": 1 } });
    expect(await devbox(["add", "node-2"], failing)).toBe(1);
    await anotherMachineAdds(home, "node-2");
    await spawnGit(profilePath(home), "checkout", "-q", "-b", "local", "HEAD~1");

    const removed = io.output().length;
    expect(await devbox(["remove", "node-2"], failing)).toBe(1);
    expect(io.output().slice(removed)).toContain("hedge: node-2 is not one of your devboxes. hedge machine lists them.");
    expect((await pushedAnswers(home)).devboxes).toContain("node-2");

    const listed = io.output().length;
    expect(await list(failing)).toBe(0);
    expect(io.output().slice(listed)).toContain(unfinished);
  });

  test("an add run again after its profile push was rejected signs in to GitHub again on a fresh machine behind the same name, and registers nothing when that fails", async () => {
    const { home, io, add } = await withHub();
    const remote = await spawnGit(profilePath(home), "remote", "get-url", "origin");
    await spawnGit(profilePath(home), "remote", "set-url", "--push", "origin", join(home, "gone.git"));
    expect(await add(fakeMachine(home))).toBe(1);
    expect(io.output()).toContain("could not push answers");
    await spawnGit(profilePath(home), "remote", "set-url", "--push", "origin", remote);
    rmSync(boxHome(home, "node-2"), { recursive: true, force: true });

    const retry = io.output().length;
    const signedOut = fakeMachine(home, { "box:github": 99 }, { exits: { "box:github": 1 } });
    expect(await add(signedOut)).toBe(1);
    expect(io.output().slice(retry)).toContain("▶ Install Hedge on node-2");
    expect(io.output().slice(retry)).not.toContain("Welcome back");
    await expectRegisteredNowhere(home, signedOut);
  });

  test("an add whose machine stops answering for its user manager during the GitHub sign-in registers it nowhere", async () => {
    const { home, io, add } = await withHub();
    const target: Target = {};
    const box = fakeMachine(home, {}, { target });
    let broken = false;
    const exec: typeof box.machine.exec = async (command, options) => {
      const result = await box.machine.exec(command, options);
      if (!broken && command.join(" ").includes("gh auth")) {
        broken = true;
        target.manager = false;
      }
      return result;
    };

    expect(await add({ ...box, machine: { ...box.machine, exec } })).toBe(1);
    expect(io.output()).toContain("systemd's user manager for nora on node-2");
    await expectRegisteredNowhere(home, box);
  });

  const stops: Array<[string, (home: string) => ReturnType<typeof fakeMachine>]> = [
    ["the GitHub sign-in", (home) => fakeMachine(home, { "box:github": 99 }, { exits: { "box:github": 1 } })],
    ["T3 Connect, after the registration", (home) => fakeMachine(home, { "box:t3": 99 }, { exits: { "box:t3": 1 } })],
  ];

  test.each(stops)("an add run again after it stopped at %s checks the machine and installs Hedge again", async (_, stopping) => {
    const { home, io, add } = await withHub();
    expect(await add(stopping(home))).not.toBe(0);

    const refused = io.output().length;
    expect(await add(fakeMachine(home, {}, { target: { uid: 0 } }))).toBe(1);
    expect(io.output().slice(refused)).toContain("Hedge logs in to node-2 as root");

    const retry = io.output().length;
    expect(await add(fakeMachine(home))).toBe(0);
    expect(io.output().slice(retry)).toContain("▶ Install Hedge on node-2");
    expect(io.output().slice(retry)).not.toContain("Welcome back");
  });

  test("hedge setup --devbox run again after its profile push was rejected installs Hedge again on a fresh machine behind the same name, and registers nothing when that fails", async () => {
    const home = temp.make("home-");
    const args = ["--preset", "starter", "--plan", "claude", "--devbox", "node-2"];
    expect((await hedgeSetup(home, args, ["", ""], fakeMachine(home, { "box:github": 99 }, { exits: { "box:github": 1 } }))).code).not.toBe(0);
    const remote = await spawnGit(profilePath(home), "remote", "get-url", "origin");
    await spawnGit(profilePath(home), "remote", "set-url", "--push", "origin", join(home, "gone.git"));
    const rejected = await hedgeSetup(home, args, ["", ""]);
    expect(rejected.code).not.toBe(0);
    expect(rejected.output).toContain("could not push answers");
    await spawnGit(profilePath(home), "remote", "set-url", "--push", "origin", remote);
    rmSync(boxHome(home, "node-2"), { recursive: true, force: true });

    const again = await hedgeSetup(home, args, ["", ""], fakeMachine(home, {}, { failRun: true }));
    expect(again.code).not.toBe(0);
    expect(again.output).toContain("Hedge did not install on the devbox.");
    expect((await pushedAnswers(home)).devboxes ?? []).not.toContain("node-2");
  });

  test("hedge setup --devbox checks the machine although an older engine saved its registration as done", async () => {
    const home = temp.make("home-");
    const args = ["--preset", "starter", "--plan", "claude", "--devbox", "node-2"];
    expect((await hedgeSetup(home, args, ["", ""], fakeMachine(home, { "box:github": 99 }, { exits: { "box:github": 1 } }))).code).not.toBe(0);
    const saved = machineFile(home);
    writeFileSync(join(home, ".config/hedge/machine.json"), JSON.stringify({ ...saved, setup: { ...saved.setup, done: [...saved.setup.done, "devbox:node-2:register"] } }, null, 2) + "\n");

    const again = await hedgeSetup(home, args, ["", ""], fakeMachine(home, {}, { target: { uid: 0 } }));
    expect(again.code).not.toBe(0);
    expect(again.output).toContain("Hedge logs in to node-2 as root");
  });

  test("hedge setup --devbox run again after it stopped at the GitHub sign-in checks the machine before it registers it", async () => {
    const home = temp.make("home-");
    const args = ["--preset", "starter", "--plan", "claude", "--devbox", "node-2"];
    expect((await hedgeSetup(home, args, ["", ""], fakeMachine(home, { "box:github": 99 }, { exits: { "box:github": 1 } }))).code).not.toBe(0);

    const again = await hedgeSetup(home, args, ["", ""], fakeMachine(home, {}, { target: { uid: 0 } }));
    expect(again.code).not.toBe(0);
    expect(again.output).toContain("Hedge logs in to node-2 as root");
    expect((await pushedAnswers(home)).devboxes ?? []).not.toContain("node-2");
  });

  test("hedge setup --devbox run again after the GitHub sign-in failed refuses a machine that now applies another profile before it installs or signs in there", async () => {
    const home = temp.make("home-");
    const args = ["--preset", "starter", "--plan", "claude", "--devbox", "node-2"];
    expect((await hedgeSetup(home, args, ["", ""], fakeMachine(home, { "box:github": 99 }, { exits: { "box:github": 1 } }))).code).not.toBe(0);
    const theirs = join(boxHome(home, "node-2"), ".local/share/hedge/profile");
    rmSync(theirs, { recursive: true, force: true });
    mkdirSync(theirs, { recursive: true });
    await spawnGit(theirs, "init", "-q");
    await spawnGit(theirs, "remote", "add", "origin", "git@github.com:someone/their-hedge.git");

    const again = await hedgeSetup(home, args, ["", ""]);

    expect(again.code).not.toBe(0);
    expect(again.output).toContain("node-2 already applies another profile, someone/their-hedge");
    expect(again.output).not.toContain("▶ Install Hedge on node-2");
    expect(again.output).not.toContain("Sign in to GitHub on node-2");
  });

  test("plain hedge setup on a profile without a hub runs no SSH command to the devbox, and lists it in no profile again after another machine removed it", async () => {
    const home = temp.make("home-");
    const args = ["--preset", "starter", "--plan", "claude"];
    expect((await hedgeSetup(home, [...args, "--devbox", "node-2"], ["", ""])).code).toBe(0);
    await anotherMachineAdds(home, "node-3");
    const box = fakeMachine(home);

    const plain = await hedgeSetup(home, args, ["", ""], box);

    expect(plain.code).toBe(0);
    expect([...box.calls, ...box.runs].filter((call) => call.command.some((word) => word.includes("node-2")))).toEqual([]);
    expect((await pushedAnswers(home)).devboxes).toEqual(["node-3"]);
  });

  test("hedge setup --devbox run again after a reinstall failed installs Hedge there again", async () => {
    const home = temp.make("home-");
    const args = ["--preset", "starter", "--plan", "claude", "--devbox", "node-2"];
    expect((await hedgeSetup(home, args, ["", ""])).code).toBe(0);
    expect((await hedgeSetup(home, args, ["", ""], fakeMachine(home, {}, { failRun: true }))).code).not.toBe(0);

    const again = await hedgeSetup(home, args, ["", ""]);

    expect(again.code).toBe(0);
    expect(again.output).toContain("▶ Install Hedge on node-2");
  });

  test("a resumed add refuses a machine that now calls itself by another name, and registers it nowhere", async () => {
    const { home, io, add } = await withHub();
    expect(await add(fakeMachine(home, { "box:github": 99 }, { exits: { "box:github": 1 } }))).toBe(1);
    callItself(home, "other-node");

    const box = fakeMachine(home);
    expect(await add(box)).toBe(1);
    expect(io.output()).toContain("node-2 already calls itself other-node in ~/.config/hedge/machine.json.");
    await expectRegisteredNowhere(home, box);
    expect(roleOfNode2(home).name).toBe("other-node");
  });

  test("hedge setup --devbox run again refuses a machine that now calls itself by another name, and registers it nowhere", async () => {
    const home = temp.make("home-");
    const failing = fakeMachine(home, { "box:github": 99 }, { exits: { "box:github": 1 } });
    expect((await hedgeSetup(home, ["--preset", "starter", "--plan", "claude", "--devbox", "node-2"], ["", ""], failing)).code).not.toBe(0);
    callItself(home, "other-node");

    const again = await hedgeSetup(home, ["--preset", "starter", "--plan", "claude", "--devbox", "node-2"], ["", ""], fakeMachine(home));
    expect(again.code).not.toBe(0);
    expect(again.output).toContain("node-2 already calls itself other-node in ~/.config/hedge/machine.json.");
    expect((await pushedAnswers(home)).devboxes ?? []).not.toContain("node-2");
    expect(roleOfNode2(home).name).toBe("other-node");
  });

  test("hedge devbox remove of an add that stopped here takes the machine out of the profile when another machine registered it", async () => {
    const { home, io, add } = await withHub();
    const failing = fakeMachine(home, { "box:github": 99 }, { exits: { "box:github": 1 } });
    expect(await add(failing)).toBe(1);
    const answers = JSON.parse(readFileSync(join(profilePath(home), "hedge.json"), "utf8"));
    writeFileSync(join(profilePath(home), "hedge.json"), JSON.stringify({ ...answers, devboxes: ["node-2"] }, null, 2) + "\n");
    await spawnGit(profilePath(home), "commit", "-q", "-am", "Another machine adds node-2");
    await spawnGit(profilePath(home), "push", "-q");

    expect(await main(["devbox", "remove", "node-2"], { home, engineRoot, platform: "linux", print: io.terminal.print, terminal: io.terminal, setup: { machine: failing.machine } })).toBe(0);
    expect((await pushedAnswers(home)).devboxes ?? []).not.toContain("node-2");
  });

  test("hedge devbox remove keeps an add that stopped here when the profile remote is gone and the profile here lists the machine", async () => {
    const { home, io, add, list } = await withHub();
    const failing = fakeMachine(home, { "box:github": 99 }, { exits: { "box:github": 1 } });
    expect(await add(failing)).toBe(1);
    const answers = JSON.parse(readFileSync(join(profilePath(home), "hedge.json"), "utf8"));
    writeFileSync(join(profilePath(home), "hedge.json"), JSON.stringify({ ...answers, devboxes: ["node-2"] }, null, 2) + "\n");
    await spawnGit(profilePath(home), "commit", "-q", "-am", "Another machine adds node-2");
    await spawnGit(profilePath(home), "remote", "set-url", "origin", join(home, "gone.git"));

    expect(await main(["devbox", "remove", "node-2"], { home, engineRoot, platform: "linux", print: io.terminal.print, terminal: io.terminal, setup: { machine: failing.machine } })).toBe(1);
    const before = io.output().length;
    expect(await list(failing)).toBe(0);
    expect(io.output().slice(before)).toContain(unfinished);
  });

  test("hedge devbox remove refuses an add that stopped here when the profile names the machine as its hub", async () => {
    const { home, io, add } = await withHub();
    const failing = fakeMachine(home, { "box:github": 99 }, { exits: { "box:github": 1 } });
    expect(await add(failing)).toBe(1);
    const answers = JSON.parse(readFileSync(join(profilePath(home), "hedge.json"), "utf8"));
    writeFileSync(join(profilePath(home), "hedge.json"), JSON.stringify({ ...answers, hub: "node-2" }, null, 2) + "\n");
    await spawnGit(profilePath(home), "commit", "-q", "-am", "Another machine makes node-2 the hub");
    await spawnGit(profilePath(home), "push", "-q");

    expect(await main(["devbox", "remove", "node-2"], { home, engineRoot, platform: "linux", print: io.terminal.print, terminal: io.terminal, setup: { machine: failing.machine } })).toBe(1);
    expect(io.output()).toContain("node-2 is your hub.");
  });

  test("a remove whose fetch fails exits 1 and keeps the unfinished add, also after its push was rejected and the profile was renamed to fleet.json", async () => {
    const { home, io } = await withHub();
    const devbox = devboxIn(home, io);
    const failing = fakeMachine(home, { "box:github": 99 }, { exits: { "box:github": 1 } });
    expect(await devbox(["add", "node-2"], failing)).toBe(1);
    await anotherMachineAdds(home, "node-2");
    const gone = join(home, "gone.git");

    await spawnGit(profilePath(home), "remote", "set-url", "--push", "origin", gone);
    expect(await devbox(["remove", "node-2"], failing)).toBe(1);
    await spawnGit(profilePath(home), "mv", "hedge.json", "fleet.json");
    await spawnGit(profilePath(home), "commit", "-q", "-m", "Keep the profile under its Fleet name");
    await spawnGit(profilePath(home), "remote", "set-url", "origin", gone);
    expect(await devbox(["remove", "node-2"], failing)).toBe(1);

    const before = io.output().length;
    expect(await devbox([], failing)).toBe(0);
    expect(io.output().slice(before)).toContain(unfinished);
  });

});

describe("hedge devbox add and hedge setup share what is done", () => {
  test("a second add of a machine that hedge setup --devbox set up installs Hedge there again", async () => {
    const home = temp.make("home-");
    expect((await hedgeSetup(home, ["--preset", "starter", "--plan", "claude", "--devbox", "node-2"], ["", ""])).code).toBe(0);
    rmSync(boxHome(home, "node-2"), { recursive: true, force: true });
    const io = scripted([]);

    expect(await main(["devbox", "add", "node-2"], { home, engineRoot, platform: "linux", print: io.terminal.print, terminal: io.terminal, setup: { machine: fakeMachine(home).machine } })).toBe(0);
    expect(io.output()).toContain("▶ Install Hedge on node-2");
    expect(existsSync(join(boxHome(home, "node-2"), ".config/hedge/machine.json"))).toBe(true);
  });

  test("a second add of a finished machine whose install fails lists it as not added yet, and leaves the install for hedge setup --devbox", async () => {
    const { home, io, add, list } = await withHub();
    expect(await add(fakeMachine(home))).toBe(0);
    expect(await add(fakeMachine(home, {}, { failRun: true }))).toBe(1);
    const before = io.output().length;
    expect(await list(fakeMachine(home))).toBe(0);
    expect(io.output().slice(before)).toContain(unfinished);

    const again = await hedgeSetup(home, ["--preset", "starter", "--plan", "claude", "--devbox", "node-2"], ["", ""]);

    expect(again.output).toContain("▶ Install Hedge on node-2");
  });

  test("hedge setup --devbox after an add whose hub did not answer has the hub take the machine", async () => {
    const { home, add } = await withHub();
    expect(await add(fakeMachine(home, {}, { hubDown: true }))).toBe(0);

    const again = await hedgeSetup(home, ["--preset", "starter", "--plan", "claude", "--devbox", "node-2"], ["", ""]);

    expect(again.output).toContain(`✓ The hub, ${hub}, took node-2`);
  });

  test("hedge setup --devbox after an add whose hub did not answer and that stopped at a later sign-in has the hub take the machine and applies the profile again", async () => {
    const { home, add } = await withHub();
    expect(await add(fakeMachine(home, { "box:t3": 99 }, { hubDown: true, exits: { "box:t3": 1 } }))).toBe(1);

    const again = await hedgeSetup(home, ["--preset", "starter", "--plan", "claude", "--devbox", "node-2"], ["", ""]);

    expect(again.output).toContain(`✓ The hub, ${hub}, took node-2`);
    expect(again.output).toContain("▶ Apply your profile on node-2");
  });

  test("hedge setup --devbox after an add whose hub took the machine but could not link it links it from the hub", async () => {
    const { home, add } = await withHub();
    const hubAnswers = { hubLinkFails: true };
    const box = fakeMachine(home, {}, hubAnswers);
    expect(await add(box)).toBe(0);
    hubAnswers.hubLinkFails = false;

    const again = await hedgeSetup(home, ["--preset", "starter", "--plan", "claude", "--devbox", "node-2"], ["", ""], box);

    expect(again.output).toContain(`✓ The hub, ${hub}, linked node-2 in T3 Code.`);
  });

  test("hedge setup --devbox run again after the profile names a hub has the hub take the machine and link it", async () => {
    const home = temp.make("home-");
    const args = ["--preset", "starter", "--plan", "claude", "--devbox", "node-2"];
    expect((await hedgeSetup(home, args, ["", ""])).code).toBe(0);
    const answers = JSON.parse(readFileSync(join(profilePath(home), "hedge.json"), "utf8"));
    writeFileSync(join(profilePath(home), "hedge.json"), JSON.stringify({ ...answers, hub }, null, 2) + "\n");
    await spawnGit(profilePath(home), "commit", "-q", "-am", "Name the hub");
    await spawnGit(profilePath(home), "push", "-q");

    const again = await hedgeSetup(home, args, ["", ""]);

    expect(again.code).toBe(0);
    expect(again.output).toContain(`✓ The hub, ${hub}, took node-2`);
    expect(again.output).toContain(`✓ The hub, ${hub}, linked node-2 in T3 Code.`);
  });

  test("hedge setup after a finished add does not set the machine up again", async () => {
    const { home, add } = await withHub();
    expect(await add(fakeMachine(home))).toBe(0);

    const again = await hedgeSetup(home, ["--preset", "starter", "--plan", "claude"], ["", ""]);

    expect(again.code).toBe(0);
    expect(again.output).not.toContain("Install Hedge on node-2");
  });
});

test("hedge setup --devbox lists the machine in no profile when its install fails", async () => {
  const home = temp.make("home-");
  const failing = fakeMachine(home, {}, { failRun: true });

  const result = await hedgeSetup(home, ["--preset", "starter", "--plan", "claude", "--devbox", "node-2"], ["", ""], failing);

  expect(result.code).toBe(1);
  expect(result.output).toContain("Hedge did not install on the devbox. Fix what it says above, then run hedge setup --devbox node-2 again.");
  expect((await pushedAnswers(home)).devboxes ?? []).not.toContain("node-2");
});
