import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../cli.ts";
import { isolateGit, spawnGit, tempDirs } from "../testing/git.ts";
import { profileFile } from "../legacy.ts";
import { profilePath } from "./profile.ts";
import { boxHome, engineRoot, fakeMachine, hedgeSetup, machineFile, pushedAnswers, scripted } from "./testing.ts";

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
  const file = profileFile(profilePath(home));
  const answers = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ ...answers, devboxes: [host] }, null, 2) + "\n");
  await spawnGit(profilePath(home), "commit", "-q", "-am", `Another machine adds ${host}`);
  await spawnGit(profilePath(home), "push", "-q");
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

  test("hedge devbox remove forgets an add that stopped before the machine was registered", async () => {
    const { home, io, add, list } = await withHub();
    const failing = fakeMachine(home, { "box:github": 99 }, { exits: { "box:github": 1 } });
    expect(await add(failing)).toBe(1);

    expect(await main(["devbox", "remove", "node-2"], { home, engineRoot, platform: "linux", print: io.terminal.print, terminal: io.terminal, setup: { machine: failing.machine } })).toBe(0);
    const before = io.output().length;
    expect(await list(failing)).toBe(0);
    expect(io.output().slice(before)).not.toContain(unfinished);
  });

  test("hedge devbox remove of an add that stopped before the machine was registered unlinks nothing in T3 Code here", async () => {
    const { home, io, add } = await withHub();
    expect(await add(fakeMachine(home, { "box:github": 99 }, { exits: { "box:github": 1 } }))).toBe(1);
    const other = fakeMachine(home, {}, { hereLinks: [{ environmentId: "env-other", label: "node-2" }], unreachable: ["node-2"] });

    expect(await main(["devbox", "remove", "node-2"], { home, engineRoot, platform: "linux", print: io.terminal.print, terminal: io.terminal, setup: { machine: other.machine } })).toBe(0);
    expect(other.hereLinks().map((link) => link.environmentId)).toEqual(["env-other"]);
    expect(io.output()).toContain("✓ Forgot the unfinished add of node-2.");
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
    expect(io.output()).not.toContain("✓ Forgot the unfinished add of node-2.");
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

  test("hedge devbox remove run again pushes the removal its first run could not push", async () => {
    const { home, io, add } = await withHub();
    const failing = fakeMachine(home, { "box:github": 99 }, { exits: { "box:github": 1 } });
    expect(await add(failing)).toBe(1);
    const answers = JSON.parse(readFileSync(join(profilePath(home), "hedge.json"), "utf8"));
    writeFileSync(join(profilePath(home), "hedge.json"), JSON.stringify({ ...answers, devboxes: ["node-2"] }, null, 2) + "\n");
    await spawnGit(profilePath(home), "commit", "-q", "-am", "Another machine adds node-2");
    await spawnGit(profilePath(home), "push", "-q");
    const remote = await spawnGit(profilePath(home), "remote", "get-url", "origin");
    const remove = () => main(["devbox", "remove", "node-2"], { home, engineRoot, platform: "linux", print: io.terminal.print, terminal: io.terminal, setup: { machine: failing.machine } });

    await spawnGit(profilePath(home), "remote", "set-url", "--push", "origin", join(home, "gone.git"));
    expect(await remove()).toBe(1);
    await spawnGit(profilePath(home), "remote", "set-url", "--push", "origin", remote);
    expect(await remove()).toBe(0);
    expect((await pushedAnswers(home)).devboxes ?? []).not.toContain("node-2");
  });

  test("a removal whose push was rejected stays pending through a failed fetch, and the next remove publishes it", async () => {
    const { home, io } = await withHub();
    const devbox = devboxIn(home, io);
    const failing = fakeMachine(home, { "box:github": 99 }, { exits: { "box:github": 1 } });
    expect(await devbox(["add", "node-2"], failing)).toBe(1);
    await anotherMachineAdds(home, "node-2");
    const remote = await spawnGit(profilePath(home), "remote", "get-url", "origin");
    const gone = join(home, "gone.git");

    await spawnGit(profilePath(home), "remote", "set-url", "--push", "origin", gone);
    expect(await devbox(["remove", "node-2"], failing)).toBe(1);
    await spawnGit(profilePath(home), "remote", "set-url", "origin", gone);
    expect(await devbox(["remove", "node-2"], failing)).toBe(1);
    expect(io.output()).not.toContain("✓ Forgot the unfinished add of node-2.");
    await spawnGit(profilePath(home), "remote", "set-url", "origin", remote);
    await spawnGit(profilePath(home), "remote", "set-url", "--push", "origin", remote);
    expect(await devbox(["remove", "node-2"], failing)).toBe(0);
    expect((await pushedAnswers(home)).devboxes ?? []).not.toContain("node-2");
  });

  test("on a profile still named fleet.json, a removal whose push was rejected stays pending through a failed fetch, and the next remove publishes it", async () => {
    const { home, io } = await withHub();
    await spawnGit(profilePath(home), "mv", "hedge.json", "fleet.json");
    await spawnGit(profilePath(home), "commit", "-q", "-m", "Keep the profile under its Fleet name");
    await spawnGit(profilePath(home), "push", "-q");
    const devbox = devboxIn(home, io);
    const failing = fakeMachine(home, { "box:github": 99 }, { exits: { "box:github": 1 } });
    expect(await devbox(["add", "node-2"], failing)).toBe(1);
    await anotherMachineAdds(home, "node-2");
    const remote = await spawnGit(profilePath(home), "remote", "get-url", "origin");
    const gone = join(home, "gone.git");

    await spawnGit(profilePath(home), "remote", "set-url", "--push", "origin", gone);
    expect(await devbox(["remove", "node-2"], failing)).toBe(1);
    await spawnGit(profilePath(home), "remote", "set-url", "origin", gone);
    expect(await devbox(["remove", "node-2"], failing)).toBe(1);
    expect(io.output()).not.toContain("✓ Forgot the unfinished add of node-2.");
    await spawnGit(profilePath(home), "remote", "set-url", "origin", remote);
    await spawnGit(profilePath(home), "remote", "set-url", "--push", "origin", remote);
    expect(await devbox(["remove", "node-2"], failing)).toBe(0);
    expect((await pushedAnswers(home, undefined, "fleet.json")).devboxes ?? []).not.toContain("node-2");
  });

  test("hedge devbox remove run again publishes the removal of a machine only the profile listed", async () => {
    const { home, io } = await withHub();
    const devbox = devboxIn(home, io);
    await anotherMachineAdds(home, "node-2");
    const remote = await spawnGit(profilePath(home), "remote", "get-url", "origin");

    await spawnGit(profilePath(home), "remote", "set-url", "--push", "origin", join(home, "gone.git"));
    expect(await devbox(["remove", "node-2"], fakeMachine(home))).toBe(1);
    await spawnGit(profilePath(home), "remote", "set-url", "--push", "origin", remote);
    expect(await devbox(["remove", "node-2"], fakeMachine(home))).toBe(0);
    expect((await pushedAnswers(home)).devboxes ?? []).not.toContain("node-2");
  });

  test("forgetting an unfinished add publishes no other change of the profile here", async () => {
    const { home, io } = await withHub();
    const devbox = devboxIn(home, io);
    const remote = await spawnGit(profilePath(home), "remote", "get-url", "origin");
    await spawnGit(profilePath(home), "remote", "set-url", "--push", "origin", join(home, "gone.git"));
    expect(await devbox(["add", "node-3"], fakeMachine(home))).toBe(1);
    await spawnGit(profilePath(home), "remote", "set-url", "--push", "origin", remote);
    const failing = fakeMachine(home, { "box:github": 99 }, { exits: { "box:github": 1 } });
    expect(await devbox(["add", "node-2"], failing)).toBe(1);

    expect(await devbox(["remove", "node-2"], failing)).toBe(0);
    expect(io.output()).toContain("✓ Forgot the unfinished add of node-2.");
    expect((await pushedAnswers(home)).devboxes ?? []).not.toContain("node-3");
  });

  test("hedge devbox remove forgets an add that stopped before the machine was registered while the profile remote is gone", async () => {
    const { home, io, add, list } = await withHub();
    const failing = fakeMachine(home, { "box:github": 99 }, { exits: { "box:github": 1 } });
    expect(await add(failing)).toBe(1);
    await spawnGit(profilePath(home), "remote", "set-url", "origin", join(home, "gone.git"));

    expect(await main(["devbox", "remove", "node-2"], { home, engineRoot, platform: "linux", print: io.terminal.print, terminal: io.terminal, setup: { machine: failing.machine } })).toBe(0);
    const before = io.output().length;
    expect(await list(failing)).toBe(0);
    expect(io.output().slice(before)).not.toContain(unfinished);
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

  test("a second add of a finished machine whose install fails lists it as not added yet, and leaves the install for the next hedge setup", async () => {
    const { home, io, add, list } = await withHub();
    expect(await add(fakeMachine(home))).toBe(0);
    expect(await add(fakeMachine(home, {}, { failRun: true }))).toBe(1);
    const before = io.output().length;
    expect(await list(fakeMachine(home))).toBe(0);
    expect(io.output().slice(before)).toContain(unfinished);

    const again = await hedgeSetup(home, ["--preset", "starter", "--plan", "claude"], ["", ""]);

    expect(again.output).toContain("▶ Install Hedge on node-2");
  });

  test("hedge setup after an add whose hub did not answer has the hub take the machine", async () => {
    const { home, add } = await withHub();
    expect(await add(fakeMachine(home, {}, { hubDown: true }))).toBe(0);

    const again = await hedgeSetup(home, ["--preset", "starter", "--plan", "claude"], ["", ""]);

    expect(again.output).toContain(`✓ The hub, ${hub}, took node-2`);
  });

  test("hedge setup after an add whose hub did not answer and that stopped at a later sign-in has the hub take the machine and applies the profile again", async () => {
    const { home, add } = await withHub();
    expect(await add(fakeMachine(home, { "box:t3": 99 }, { hubDown: true, exits: { "box:t3": 1 } }))).toBe(1);

    const again = await hedgeSetup(home, ["--preset", "starter", "--plan", "claude"], ["", ""]);

    expect(again.output).toContain(`✓ The hub, ${hub}, took node-2`);
    expect(again.output).toContain("▶ Apply your profile on node-2");
  });

  test("hedge setup after an add whose hub took the machine but could not link it links it from the hub", async () => {
    const { home, add } = await withHub();
    const hubAnswers = { hubLinkFails: true };
    const box = fakeMachine(home, {}, hubAnswers);
    expect(await add(box)).toBe(0);
    hubAnswers.hubLinkFails = false;

    const again = await hedgeSetup(home, ["--preset", "starter", "--plan", "claude"], ["", ""], box);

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
  expect(result.output).toContain("Hedge did not install on the devbox.");
  expect((await pushedAnswers(home)).devboxes ?? []).not.toContain("node-2");
});
