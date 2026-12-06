import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AvailableSource } from "../pack/types.ts";
import { loadProfile, thisMachine } from "../profile/profile.ts";
import { resolve } from "../reconciler/resolve.ts";
import { isolateGit, spawnGit, tempDirs } from "../testing/git.ts";
import { engineSource, skillSources } from "../testing/packs.ts";
import { keyHelper } from "../adapters/provider-config/proxy-route.ts";
import { bindHub, hubToJoin, joinStep, nameProblem } from "./mac-join.ts";
import { profilePath } from "./profile.ts";
import { main } from "../cli.ts";
import { clientSettings, engineRoot, existingHub, fakeMachine, fakeProxyKey, githubRepo, githubRewrite, hedgeSetup, machineFile, newMac, setupOnMac as onMac, profileWithHub, pushedAnswers, remote, scripted, t3Weights as weights, type Existing } from "./testing.ts";

isolateGit();
const temp = tempDirs();
afterEach(() => temp.cleanup());

let sources: AvailableSource[];
const sourceDirs = tempDirs();
beforeAll(async () => {
  const engine = await engineSource();
  sources = [engine, ...skillSources(sourceDirs.make("skills-"), engine)];
});
afterAll(() => sourceDirs.cleanup());

const hub = existingHub;

const existingProfile = (options: Existing = {}) => profileWithHub(temp.make("home-"), options);

async function macPlan(home: string) {
  const machine = thisMachine(machineFile(home), "darwin", {}, "unused");
  return resolve(await loadProfile(profilePath(home)), machine, sources);
}

async function withGitConfig<T>(config: Record<string, string>, run: () => Promise<T>) {
  const entries = Object.entries(config);
  const keys = ["GIT_CONFIG_COUNT", ...entries.flatMap((_, index) => [`GIT_CONFIG_KEY_${index}`, `GIT_CONFIG_VALUE_${index}`])];
  Object.assign(process.env, { GIT_CONFIG_COUNT: String(entries.length) }, ...entries.map(([key, value], index) => ({ [`GIT_CONFIG_KEY_${index}`]: key, [`GIT_CONFIG_VALUE_${index}`]: value })));
  try {
    return await run();
  } finally {
    for (const key of keys) delete process.env[key];
  }
}

async function changeElsewhere(home: string, change: (answers: Record<string, unknown>) => Record<string, unknown>) {
  const elsewhere = join(home, "elsewhere");
  if (!existsSync(elsewhere)) await spawnGit(home, "clone", "-q", githubRepo(home, "nora/nora-hedge"), elsewhere);
  await spawnGit(elsewhere, "pull", "-q");
  const answers = JSON.parse(readFileSync(join(elsewhere, "hedge.json"), "utf8"));
  writeFileSync(join(elsewhere, "hedge.json"), JSON.stringify(change(answers), null, 2) + "\n");
  await spawnGit(elsewhere, "commit", "-q", "-am", "Change the profile on another machine");
  await spawnGit(elsewhere, "push", "-q");
}

const planned = (plan: Awaited<ReturnType<typeof macPlan>>) => ({
  tunnel: plan.steps.some((step) => step.pack === "hub" && step.id === "hub-tunnel"),
  proxyCheck: plan.checks.some((check) => check.id === "cli-proxy-mac"),
  proxyRoute: plan.config.some((entry) => entry.provider === "claude" && entry.key === "env.ANTHROPIC_BASE_URL"),
  pullsFromHub: plan.pullsFromHub === true,
});

describe("hedge setup on a Mac with an existing profile", () => {
  test("with a hub that runs the model proxy, asks nothing the profile answers, enrolls the Mac beside the hub, plans its forward and proxy route, signs in to no model, and leaves T3 Code's thread weights alone", async () => {
    const home = await existingProfile();
    const before = statSync(clientSettings(home));

    const result = await onMac(home);

    expect(result.code).toBe(0);
    expect(result.prompts).toEqual([]);
    expect(result.output).not.toContain("? ");
    expect(result.output).toContain("  ✓ This Mac, nora-mac, is a member beside your hub, coder.hedge-hub, in your profile");
    expect(result.output).toContain("and asks for no Claude or ChatGPT sign-in on this Mac");
    const took = result.output.indexOf("✓ The hub, coder.hedge-hub, took nora-mac: it lists this Mac beside it now.");
    const keyed = result.output.indexOf("  ✓ This Mac holds the model proxy key of your hub, coder.hedge-hub, and Claude Code here reaches the hub's model proxy");
    expect(took).toBeGreaterThan(-1);
    expect(keyed).toBeGreaterThan(took);
    expect(result.proxyKey()).toBe(`${fakeProxyKey}\n`);
    expect(statSync(join(home, ".config/hedge/cli-proxy.key")).mode & 0o777).toBe(0o600);
    expect(result.output).not.toContain(fakeProxyKey);
    for (const ssh of result.sshCalls) expect(ssh.slice(0, -2)).toEqual(expect.arrayContaining(["-x", "ClearAllForwardings=yes"]));
    expect(result.sshCalls.map((ssh) => ssh.at(-2))).toEqual([hub, hub, hub]);
    expect(result.output).not.toContain("Sign in to Claude");
    expect(result.output).not.toContain("Sign in to ChatGPT");
    expect(result.output).not.toContain("No devbox for now");
    expect(result.output).toContain("✓ Ready to use. Start a new thread in T3 Code now. Setup goes on with: Trust the hub's private certificate");
    expect(result.hubUpdated).toEqual([hub]);
    expect(await pushedAnswers(home)).toMatchObject({ hub, devboxes: ["coder.hedge-node-1", "nora-mac"], systems: { "nora-mac": "darwin" }, plan: "claude" });
    expect(machineFile(home)).toMatchObject({ name: "nora-mac", role: "mac", profileDir: profilePath(home) });
    expect(planned(await macPlan(home))).toEqual({ tunnel: true, proxyCheck: true, proxyRoute: true, pullsFromHub: true });
    expect(readFileSync(clientSettings(home), "utf8")).toBe(weights);
    expect(statSync(clientSettings(home)).mtimeMs).toBe(before.mtimeMs);
  });

  test("with a hub that runs no model proxy, enrolls the Mac and plans its forward, but no proxy route, and keeps the Claude sign-in", async () => {
    const home = await existingProfile({ balancing: false });

    const result = await onMac(home, ["--non-interactive"]);

    expect(result.output).toContain("  ✓ This Mac, nora-mac, is a member beside your hub, coder.hedge-hub, in your profile");
    expect(result.output).not.toContain("model proxy");
    expect(result.proxyKey()).toBeUndefined();
    expect(result.output).toContain("Setup goes on with: Have the hub take this Mac");
    expect(result.output).toContain("Sign in to Claude");
    expect((await pushedAnswers(home)).systems).toEqual({ "nora-mac": "darwin" });
    expect(planned(await macPlan(home))).toEqual({ tunnel: true, proxyCheck: false, proxyRoute: false, pullsFromHub: true });
  });

  test("with Hub links off, keeps no tunnel to send the hub's key through, so it stops before Ready to use, fetches no key and asks for no sign-in", async () => {
    const home = await existingProfile();

    const result = await onMac(home, ["--non-interactive", "--workflows", "linked-hub=off"]);

    expect(result.code).toBe(1);
    expect(result.output).toContain("  ✓ This Mac, nora-mac, is a member beside your hub, coder.hedge-hub, in your profile");
    expect(result.output).toContain("Hub links is off, so this Mac keeps no tunnel to the hub, and Claude Code and Codex here, which use only the hub's model proxy, stop. Turn Hub links on with hedge packs --workflows linked-hub=on, then run hedge setup again.");
    expect(result.output).not.toContain("Ready to use");
    expect(result.proxyKey()).toBeUndefined();
    expect(result.sshCalls.map((ssh) => ssh.at(-1)!.split(" ").at(-1))).toEqual(["status", "update"]);
    expect(result.output).not.toContain("Sign in to Claude");
  });

  test("without a hub, asks nothing the profile answers, still offers a devbox, joins nothing, and keeps the Claude sign-in", async () => {
    const home = await existingProfile({ members: {} });

    const result = await onMac(home);

    expect(result.code).toBe(0);
    expect(result.prompts).toEqual([]);
    expect(result.output).toContain("No devbox for now");
    expect(result.output).toContain("Sign in to Claude");
    expect(result.hubUpdates).toBe(0);
    const pushed = await pushedAnswers(home);
    expect(pushed.devboxes).toBeUndefined();
    expect(pushed.systems).toBeUndefined();
    expect(readFileSync(clientSettings(home), "utf8")).toBe(weights);
  });

  test("asks a setting the profile has no answer for, and only that one", async () => {
    const home = await existingProfile({ without: ["hub.alias"] });

    const result = await onMac(home, [], [hub]);

    expect(result.prompts).toEqual(["Type a value: "]);
    expect(result.output).toContain("? What is the SSH name of your hub");
    const pushed = await pushedAnswers(home);
    expect(pushed.settings["hub.alias"]).toBe(hub);
    expect(pushed.devboxes).toContain("nora-mac");
  });

  test("takes the plan, setting and packs given as flags over the profile's answers", async () => {
    const home = await existingProfile();

    const result = await onMac(home, ["--plan", "both", "--add", "communication", "--set", "hub.relayPort=8400"]);

    const pushed = await pushedAnswers(home);
    expect(pushed.plan).toBe("both");
    expect(pushed.packs).toContain("communication");
    expect(pushed.settings["hub.relayPort"]).toBe(8400);
    expect(pushed.systems).toEqual({ "nora-mac": "darwin" });
    expect(result.output).not.toContain("Sign in to ChatGPT");
    expect(result.skipped[0]).toEqual([]);
  });

  test("a second run, and a run after the Mac lost its Hedge files, lists the Mac once and asks nothing", async () => {
    const home = await existingProfile();
    expect((await onMac(home)).code).toBe(0);

    const again = await onMac(home);
    expect(again.code).toBe(0);
    expect(again.prompts).toEqual([]);
    expect(again.applied).toEqual([]);
    expect(again.hubUpdates).toBe(0);
    expect(again.output).not.toContain("model proxy key");

    rmSync(join(home, ".config/hedge"), { recursive: true });
    rmSync(profilePath(home), { recursive: true });
    newMac(home, "nora-mac");
    const fresh = await onMac(home);

    expect(fresh.code).toBe(0);
    expect(fresh.prompts).toEqual([]);
    expect(fresh.output).toContain("  ✓ This Mac, nora-mac, is a member beside your hub");
    expect((await pushedAnswers(home)).devboxes).toEqual(["coder.hedge-node-1", "nora-mac"]);

    const { setup: _, ...applied } = machineFile(home);
    writeFileSync(join(home, ".config/hedge/machine.json"), JSON.stringify(applied));
    const fromApply = await onMac(home);
    expect(fromApply.code).toBe(0);
    expect(fromApply.prompts).toEqual([]);
  });

  test.each([
    ["the hub's name", { hub: "nora-mac", devboxes: ["coder.hedge-node-1"] }, "nora-mac is the name of your hub"],
    ["a Linux member's name", { hub, devboxes: ["nora-mac"] }, "nora-mac is a Linux machine in your profile"],
    ["a name recorded as Linux", { hub, devboxes: ["coder.hedge-node-1"], systems: { "nora-mac": "linux" as const } }, "nora-mac is a Linux machine in your profile"],
  ])("refuses to join under %s, changes nothing in the profile, and joins under the name given with --name", async (_, members, said) => {
    const home = await existingProfile({ members });
    const before = await pushedAnswers(home);

    const refused = await onMac(home);

    expect(refused.code).toBe(1);
    expect(refused.output).toContain(said);
    expect(refused.output).toContain("hedge setup --name <name>");
    expect(await pushedAnswers(home)).toEqual(before);

    const named = await onMac(home, ["--name", "nora-laptop"]);
    expect(named.code).toBe(0);
    const pushed = await pushedAnswers(home);
    expect(pushed.devboxes).toEqual([...(before.devboxes ?? []), "nora-laptop"]);
    expect(pushed.systems).toEqual({ ...before.systems, "nora-laptop": "darwin" });
    expect(machineFile(home).name).toBe("nora-laptop");
  });

  test("a Mac set up before its profile named a hub joins the hub on its next setup, and applies again", async () => {
    const home = await existingProfile({ members: {} });
    expect((await onMac(home)).code).toBe(0);
    const elsewhere = join(home, "elsewhere");
    await spawnGit(home, "clone", "-q", githubRepo(home, "nora/nora-hedge"), elsewhere);
    const answers = JSON.parse(readFileSync(join(elsewhere, "hedge.json"), "utf8"));
    writeFileSync(join(elsewhere, "hedge.json"), JSON.stringify({ ...answers, hub, devboxes: ["coder.hedge-node-1"] }, null, 2) + "\n");
    await spawnGit(elsewhere, "commit", "-q", "-am", "Name the hub");
    await spawnGit(elsewhere, "push", "-q");

    const rerun = await onMac(home);

    expect(rerun.code).toBe(0);
    expect(rerun.prompts).toEqual([]);
    expect(rerun.applied).toHaveLength(1);
    expect(rerun.doctored).toHaveLength(1);
    expect(rerun.output).not.toContain("Saved your answers");
    expect((await pushedAnswers(home)).systems).toEqual({ "nora-mac": "darwin" });
    expect(readFileSync(clientSettings(home), "utf8")).toBe(weights);
  });

  test("with a hub, still answers the devbox question that --devbox answers", async () => {
    const home = await existingProfile();

    const result = await onMac(home, ["--non-interactive", "--devbox", "skip"]);

    expect(result.output).toContain("No devbox for now");
    expect((await pushedAnswers(home)).systems).toEqual({ "nora-mac": "darwin" });
  });

  test("lists the Mac nowhere while it cannot reach the hub over SSH, or reaches a machine that is not the hub", async () => {
    const home = await existingProfile();
    const before = await pushedAnswers(home);

    const down = await onMac(home, [], [], { hubDown: true });
    expect(down.code).toBe(1);
    expect(down.output).toContain("this Mac cannot reach your hub, coder.hedge-hub, over SSH, so setup does not list it in your profile yet");
    expect(await pushedAnswers(home)).toEqual(before);

    for (const hubStatus of ["This machine: coder.hedge-node-1, a devbox.\nThe hub: coder.hedge-hub.\n", "This machine: other-hub, the hub.\nThe hub: other-hub.\n"]) {
      const elsewhere = await onMac(home, [], [], { hubStatus });
      expect(elsewhere.code).toBe(1);
      expect(elsewhere.output).toContain("ssh coder.hedge-hub does not reach the hub of your profile");
      expect(elsewhere.hubUpdates).toBe(0);
      expect(await pushedAnswers(home)).toEqual(before);
    }

    expect((await onMac(home)).code).toBe(0);
    expect((await pushedAnswers(home)).systems).toEqual({ "nora-mac": "darwin" });
  });

  test("when the hub's update fails, lists the Mac, says why, and asks the hub again on the next run", async () => {
    const home = await existingProfile();

    const failed = await onMac(home, [], [], { hubUpdateFails: "disk full" });

    expect(failed.code).toBe(1);
    expect(failed.output).not.toContain("Ready to use");
    expect(failed.output).toContain("· The hub, coder.hedge-hub, could not update: disk full");
    expect(failed.output).toContain("the hub, coder.hedge-hub, has not taken this Mac yet. Run hedge setup again to ask it once more.");
    expect((await pushedAnswers(home)).systems).toEqual({ "nora-mac": "darwin" });
    expect(failed.proxyKey()).toBeUndefined();

    const again = await onMac(home);
    expect(again.code).toBe(0);
    expect(again.hubUpdates).toBe(1);
    expect(again.output).toContain("✓ The hub, coder.hedge-hub, took nora-mac: it lists this Mac beside it now.");
    expect(again.proxyKey()).toBe(`${fakeProxyKey}\n`);
  });

  const fetchByHand = `Run ssh -x -o ForwardAgent=no -o ClearAllForwardings=yes coder.hedge-hub 'cat "$HOME/.config/hedge/cli-proxy.key"' | hedge cli-proxy connect here, then run hedge setup again.`;
  test.each([
    ["it cannot read the hub's key", [], { proxyKeyUnread: true }, `this Mac could not read the model proxy key from your hub, coder.hedge-hub, over SSH. ${fetchByHand}`, false],
    ["the hub's proxy refuses the key", [], { proxyRefuses: true }, `hedge cli-proxy connect did not take the hub's key: The proxy at http://127.0.0.1:8317 refuses this machine's key (HTTP 401). Nothing changed.. ${fetchByHand}`, false],
    ["the tunnel to the hub is down", [], { tunnelDown: true }, "the tunnel to your hub, coder.hedge-hub, is not up, so this Mac does not send for the hub's model proxy key yet: The tunnel to the hub is not running.. Run hedge hub-tunnel doctor here to see why, then run hedge setup again.", false],
    ["the hub's proxy serves no model for Codex on the both plan", ["--plan", "both"], { proxyUnserved: "codex" as const }, "The hub's model proxy lists no Codex model yet. Then run hedge setup again.", true],
  ])("stops before Ready to use when %s, says what to do, and gets there on the next run", async (_, args, options, said, keySaved) => {
    const home = await existingProfile();

    const stopped = await onMac(home, args, [], options);

    expect(stopped.code).toBe(1);
    expect(stopped.output).toContain(said);
    expect(stopped.output).not.toContain("Ready to use");
    expect(stopped.output).not.toContain(fakeProxyKey);
    expect(stopped.proxyKey()).toBe(keySaved ? `${fakeProxyKey}\n` : undefined);
    expect(stopped.hubUpdates).toBe(1);

    const again = await onMac(home);
    expect(again.code).toBe(0);
    expect(again.proxyKey()).toBe(`${fakeProxyKey}\n`);
    expect(again.hubUpdates).toBe(0);
  });

  test("sends for the key only after the hub took the Mac, so a hub that turns on its proxy with this Mac's answers makes the key first", async () => {
    const home = await existingProfile({ balancing: false });

    const result = await onMac(home, ["--workflows", "own-account-balancing=on"], [], { proxyKeyAfterUpdate: true });

    expect(result.code).toBe(0);
    expect(result.sshCalls.map((ssh) => ssh.at(-1)!.split(" ").at(-1))).toEqual(["status", "update", `"$HOME/.config/hedge/cli-proxy.key"`]);
    expect(result.proxyKey()).toBe(`${fakeProxyKey}\n`);
  });

  test("a Mac set up before its profile had a hub lists itself nowhere once the profile repository is public", async () => {
    const home = await existingProfile({ members: {} });
    expect((await onMac(home)).code).toBe(0);
    await changeElsewhere(home, (answers) => ({ ...answers, hub, devboxes: ["coder.hedge-node-1"] }));

    const result = await onMac(home, [], [], { publicRepos: ["nora/nora-hedge"] });

    expect(result.code).toBe(1);
    expect(result.output).toContain("nora/nora-hedge is not private. Make it private, then run hedge setup again.");
    expect(result.hubUpdates).toBe(0);
    expect((await pushedAnswers(home)).systems).toBeUndefined();
  });

  test("a Mac set up before its profile had a hub lists itself nowhere while its clone pushes to another repo", async () => {
    const home = await existingProfile({ members: {} });
    expect((await onMac(home)).code).toBe(0);
    await changeElsewhere(home, (answers) => ({ ...answers, hub, devboxes: ["coder.hedge-node-1"] }));
    await spawnGit(profilePath(home), "config", "remote.origin.pushurl", "https://github.com/nora/public-mirror");

    const result = await onMac(home);

    expect(result.code).toBe(1);
    expect(result.output).toContain("fetches from nora/nora-hedge but pushes to another remote. Point its push URL at nora/nora-hedge, then run hedge setup again.");
    expect(result.hubUpdates).toBe(0);
    expect((await pushedAnswers(home)).systems).toBeUndefined();
  });

  test("a listing whose push failed is pushed on the next run before the hub takes the Mac", async () => {
    const home = await existingProfile();
    const marker = join(home, "refused-once");
    writeFileSync(join(githubRepo(home, "nora/nora-hedge"), "hooks/pre-receive"), `#!/bin/sh\n[ -e '${marker}' ] && exit 0\ntouch '${marker}'\necho 'GitHub is down' >&2\nexit 1\n`, { mode: 0o755 });

    const failed = await onMac(home);
    expect(failed.code).toBe(1);
    expect(failed.hubUpdates).toBe(0);
    expect((await pushedAnswers(home)).systems).toBeUndefined();
    expect(JSON.parse(readFileSync(join(profilePath(home), "hedge.json"), "utf8")).systems).toEqual({ "nora-mac": "darwin" });

    const again = await onMac(home);
    expect(again.code).toBe(0);
    expect(await pushedAnswers(home)).toMatchObject({ devboxes: ["coder.hedge-node-1", "nora-mac"], systems: { "nora-mac": "darwin" } });
    expect(again.hubUpdated).toEqual([hub]);
  });

  test("a Mac whose profile moves to another hub joins that hub on its next run, and fetches its key", async () => {
    const home = await existingProfile();
    expect((await onMac(home)).code).toBe(0);
    await changeElsewhere(home, (answers) => ({ ...answers, hub: `${hub}-2` }));

    const moved = await onMac(home);

    expect(moved.code).toBe(0);
    expect(moved.output).toContain(`  ✓ This Mac, nora-mac, is a member beside your hub, ${hub}-2, in your profile`);
    expect(moved.applied).toHaveLength(1);
    expect(moved.hubUpdated).toEqual([`${hub}-2`]);
    expect(moved.sshCalls.map((ssh) => ssh.at(-2))).toEqual([`${hub}-2`, `${hub}-2`, `${hub}-2`]);
    expect((await loadProfile(profilePath(home))).hub).toBe(`${hub}-2`);
    expect(planned(await macPlan(home)).tunnel).toBe(true);

    await changeElsewhere(home, (answers) => ({ ...answers, hub }));
    const back = await onMac(home);

    expect(back.code).toBe(0);
    expect(back.output).toContain(`  ✓ This Mac, nora-mac, is a member beside your hub, ${hub}, in your profile`);
    expect(back.applied).toHaveLength(1);
    expect(back.hubUpdated).toEqual([hub]);
    expect(back.sshCalls.map((ssh) => ssh.at(-2))).toEqual([hub, hub, hub]);
  });

  test("a Mac set up with Hub links that turns them off with hedge packs stops its next setup before Ready to use, and says to turn them on", async () => {
    const home = await existingProfile();
    expect((await onMac(home)).code).toBe(0);
    const io = scripted([]);
    expect(await main(["packs", "--workflows", "linked-hub=off"], { home, engineRoot, platform: "darwin", print: io.terminal.print, terminal: io.terminal, apply: async () => 0, setup: { machine: fakeMachine(home).machine } })).toBe(0);

    const again = await onMac(home);

    expect(again.code).toBe(1);
    expect(again.output).toContain("Hub links is off, so this Mac keeps no tunnel to the hub, and Claude Code and Codex here, which use only the hub's model proxy, stop. Turn Hub links on with hedge packs --workflows linked-hub=on, then run hedge setup again.");
    expect(again.output).not.toContain("Ready to use");
  });

  test("a changed answer has the hub take the Mac again and checks the proxy for the agents the plan names now", async () => {
    const home = await existingProfile();
    expect((await onMac(home)).code).toBe(0);

    const changed = await onMac(home, ["--plan", "both"]);

    expect(changed.code).toBe(0);
    expect(changed.hubUpdated).toEqual([hub]);
    expect(changed.output).toContain("and Claude Code and Codex here reach the hub's model proxy");
  });

  test("a Mac that was the hub and whose name a Linux member took now joins under the name --name gives", async () => {
    const home = await existingProfile({ members: { hub, devboxes: ["coder.hedge-node-1", "nora-mac"], systems: { "nora-mac": "linux" } } });
    writeFileSync(join(home, ".config/hedge/machine.json"), JSON.stringify({ ...machineFile(home), role: "hub" }));
    const refused = await onMac(home);
    expect(refused.code).toBe(1);
    expect(refused.output).toContain("nora-mac is a Linux machine in your profile");

    const renamed = await onMac(home, ["--name", "nora-laptop"]);

    expect(renamed.code).toBe(0);
    expect(renamed.output).toContain(`  ✓ This Mac, nora-laptop, is a member beside your hub, ${hub}, in your profile`);
    expect(machineFile(home)).toMatchObject({ name: "nora-laptop", role: "mac" });
    expect((await pushedAnswers(home)).systems).toEqual({ "nora-mac": "linux", "nora-laptop": "darwin" });
  });

  test("a Mac that was the hub joins the hub its profile names now, and stops being the hub", async () => {
    const home = await existingProfile();
    writeFileSync(join(home, ".config/hedge/machine.json"), JSON.stringify({ ...machineFile(home), role: "hub" }));

    const result = await onMac(home);

    expect(result.code).toBe(0);
    expect(result.output).toContain(`  ✓ This Mac, nora-mac, is a member beside your hub, ${hub}, in your profile`);
    expect(result.hubUpdated).toEqual([hub]);
    expect(machineFile(home)).toMatchObject({ name: "nora-mac", role: "mac" });
  });

  test("a run stopped at a question goes on later, asks no later setting the profile answers, and still enrolls the Mac", async () => {
    const home = await existingProfile({ without: ["hub.alias"] });
    await changeElsewhere(home, (answers) => ({ ...answers, packs: [...(answers.packs as string[]), "memory"], settings: { ...(answers.settings as object), "memory.repo": "nora/nora-hedge" } }));
    const stopped = await onMac(home);
    expect(stopped.code).toBe(130);
    expect((await pushedAnswers(home)).systems).toBeUndefined();

    const resumed = await onMac(home, [], [hub]);

    expect(resumed.code).toBe(0);
    expect(resumed.prompts).toEqual(["Type a value: "]);
    expect((await pushedAnswers(home)).systems).toEqual({ "nora-mac": "darwin" });
  });

  test("a Mac that another machine took out of the profile joins again under a new name given with --name", async () => {
    const home = await existingProfile();
    expect((await onMac(home)).code).toBe(0);
    const elsewhere = join(home, "elsewhere");
    await spawnGit(home, "clone", "-q", githubRepo(home, "nora/nora-hedge"), elsewhere);
    const answers = JSON.parse(readFileSync(join(elsewhere, "hedge.json"), "utf8"));
    writeFileSync(join(elsewhere, "hedge.json"), JSON.stringify({ ...answers, devboxes: ["coder.hedge-node-1"], systems: {} }, null, 2) + "\n");
    await spawnGit(elsewhere, "commit", "-q", "-am", "Take the Mac out");
    await spawnGit(elsewhere, "push", "-q");

    const again = await onMac(home);
    expect(again.code).toBe(0);
    expect((await pushedAnswers(home)).devboxes).toEqual(["coder.hedge-node-1"]);

    const renamed = await onMac(home, ["--name", "nora-laptop"]);
    expect(renamed.code).toBe(0);
    expect(renamed.hubUpdates).toBe(1);
    expect(await pushedAnswers(home)).toMatchObject({ devboxes: ["coder.hedge-node-1", "nora-laptop"], systems: { "nora-laptop": "darwin" } });
  });

  test("on Linux, a machine that finds an existing profile still asks to keep its packs and plan", async () => {
    const home = await existingProfile();
    rmSync(join(home, ".config/hedge"), { recursive: true });

    const result = await onMac(home, ["--devbox", "skip"], ["", "", ""], {}, "linux");

    expect(result.prompts.slice(0, 2)).toEqual(["Press ↵ to keep them, or e to change them: ", "Press ↵ for Claude, or type a number: "]);
    expect(result.output).not.toContain("Join your hub");
  });

  test("--name is for a Mac, and does not rename a Mac that is a member already", async () => {
    const home = await existingProfile();
    expect((await onMac(home)).code).toBe(0);

    expect((await onMac(home, ["--name", "nora-mac"])).code).toBe(0);
    const renamed = await onMac(home, ["--name", "nora-laptop"]);
    expect(renamed.code).toBe(2);
    expect(renamed.output).toContain("this Mac is in your profile as nora-mac already");
    expect(machineFile(home).name).toBe("nora-mac");

    const hubless = await existingProfile({ members: {} });
    expect((await onMac(hubless)).code).toBe(0);
    const unjoined = await onMac(hubless, ["--name", "nora-laptop"]);
    expect(unjoined.code).toBe(2);
    expect(unjoined.output).toContain("your profile names no hub, so this Mac joins none and keeps its name");

    const linux = await hedgeSetup(temp.make("linux-"), ["--name", "nora-box"]);
    expect(linux.code).toBe(2);
    expect(linux.output).toContain("--name names a Mac that joins your hub");

    const unusable = await onMac(temp.make("mac-"), ["--name", "nora mac"]);
    expect(unusable.code).toBe(2);
    expect(unusable.output).toContain("--name takes a machine name");
  });

  test("joins through a profile that another machine still keeps as fleet.json, and makes no hedge.json", async () => {
    const home = await existingProfile({ legacyFile: true });

    const result = await onMac(home);

    expect(result.code).toBe(0);
    expect(result.prompts).toEqual([]);
    const bare = githubRepo(home, "nora/nora-hedge");
    const files = await spawnGit(home, "--git-dir", bare, "ls-tree", "--name-only", "main");
    expect(files.split("\n")).toContain("fleet.json");
    expect(files.split("\n")).not.toContain("hedge.json");
    const pushed = JSON.parse(await spawnGit(home, "--git-dir", bare, "show", "main:fleet.json"));
    expect(pushed.devboxes).toEqual(["coder.hedge-node-1", "nora-mac"]);
    expect(pushed.systems).toEqual({ "nora-mac": "darwin" });
    expect(planned(await macPlan(home))).toEqual({ tunnel: true, proxyCheck: true, proxyRoute: true, pullsFromHub: true });
  });

  test("leaves the profile another machine pushed first as it is, and says why it stopped", async () => {
    const home = await existingProfile();
    const elsewhere = join(home, "elsewhere");
    await spawnGit(home, "clone", "-q", githubRepo(home, "nora/nora-hedge"), elsewhere);
    const hook = `#!/bin/sh\ngit show HEAD:hedge.json | grep -q nora-mac || exit 0\n[ -e '${elsewhere}.done' ] && exit 0\ntouch '${elsewhere}.done'\nunset GIT_DIR GIT_INDEX_FILE GIT_WORK_TREE GIT_PREFIX\ncd '${elsewhere}' && perl -pi -e 's/"coder.hedge-node-1"/"coder.hedge-node-1", "coder.hedge-node-2"/' hedge.json && git commit -q -am 'Another member' && git push -q\n`;
    const hooks = join(home, "hooks");
    mkdirSync(hooks);
    writeFileSync(join(hooks, "post-commit"), hook, { mode: 0o755 });
    const result = await withGitConfig({ "core.hooksPath": hooks }, () => onMac(home));

    expect(result.code).toBe(1);
    expect(result.output).toContain("another machine pushed to your profile before setup could.");
    const pushed = await pushedAnswers(home);
    expect(pushed.devboxes).toEqual(["coder.hedge-node-1", "coder.hedge-node-2"]);
    expect(pushed.systems).toBeUndefined();
  });

  test("pushes the Mac's listing to the origin the profile came from, not to a push remote set elsewhere", async () => {
    const home = await existingProfile();
    const mirror = join(home, "mirror.git");
    await spawnGit(home, "clone", "-q", "--bare", githubRepo(home, "nora/nora-hedge"), mirror);

    const result = await withGitConfig({ "remote.pushDefault": "mirror", "remote.mirror.url": mirror }, () => onMac(home));

    expect(result.code).toBe(0);
    expect((await pushedAnswers(home)).systems).toEqual({ "nora-mac": "darwin" });
    expect(await spawnGit(home, "--git-dir", mirror, "show", "main:hedge.json")).not.toContain("nora-mac");
  });

  test("lists nothing when another machine moves the hub while the Mac checks it over SSH", async () => {
    const home = await existingProfile();
    const elsewhere = join(home, "elsewhere");
    await spawnGit(home, "clone", "-q", githubRepo(home, "nora/nora-hedge"), elsewhere);
    const moveHub = async () => {
      const answers = JSON.parse(readFileSync(join(elsewhere, "hedge.json"), "utf8"));
      if (answers.hub !== hub) return;
      writeFileSync(join(elsewhere, "hedge.json"), JSON.stringify({ ...answers, hub: `${hub}-2` }, null, 2) + "\n");
      await spawnGit(elsewhere, "commit", "-q", "-am", "Move the hub");
      await spawnGit(elsewhere, "push", "-q");
    };

    const result = await onMac(home, [], [], { onHubStatus: moveHub });

    expect(result.code).toBe(1);
    expect(result.output).toContain("your profile's hub changed from coder.hedge-hub while setup ran. Run hedge setup again to join the hub it names now.");
    expect(result.hubUpdates).toBe(0);
    const pushed = await pushedAnswers(home);
    expect(pushed.hub).toBe(`${hub}-2`);
    expect(pushed.systems).toBeUndefined();
  });

  test.each([
    ["while hedge apply installs the tunnel", "apply"],
    ["while the key step checks the tunnel", "hub-tunnel doctor"],
  ])("a profile that moves to another hub %s, with this Mac listed already, stops setup before this Mac sends a key to either hub", async (_, during) => {
    const home = await existingProfile({ members: { hub, devboxes: ["coder.hedge-node-1", "nora-mac"], systems: { "nora-mac": "darwin" } } });
    let moves = 1;
    const moveHub = async () => {
      if (!moves--) return;
      await changeElsewhere(home, (answers) => ({ ...answers, hub: `${hub}-2` }));
      await spawnGit(profilePath(home), "pull", "-q", "--ff-only");
    };

    const result = await onMac(home, [], [], {}, "darwin", during === "apply" ? { onApply: moveHub } : { onExec: async (command) => void (command.slice(-2).join(" ") === during && (await moveHub())) });

    expect(result.code).toBe(1);
    expect(result.output).toContain(`your profile changed while setup ran, so setup stopped here and sends nothing to your hub, ${hub}. Run hedge setup again.`);
    expect(result.output).not.toContain("holds the model proxy key");
    expect(result.proxyKey()).toBeUndefined();
    expect(result.sshCalls.map((ssh) => ssh.at(-2))).not.toContain(`${hub}-2`);
    if (during === "apply") expect(result.sshCalls.map((ssh) => ssh.at(-1))).not.toContain(keyHelper);
    expect((await loadProfile(profilePath(home))).hub).toBe(`${hub}-2`);
    expect(await pushedAnswers(home)).toMatchObject({ hub: `${hub}-2`, devboxes: ["coder.hedge-node-1", "nora-mac"], systems: { "nora-mac": "darwin" } });
  });

  test("a Mac that hedge hub here made the hub joins nothing, and a Mac that only has the hub's name is refused on every run", async () => {
    const members = { hub: "nora-mac", devboxes: ["coder.hedge-node-1"], systems: { "nora-mac": "darwin" as const } };
    const sameName = await existingProfile({ members });
    for (const run of [1, 2]) {
      const refused = await onMac(sameName);
      expect([run, refused.code]).toEqual([run, 1]);
      expect(refused.output).toContain("nora-mac is the name of your hub, so this Mac cannot join under it. When this Mac is your hub, run hedge apply here, which saves its hub role, then run hedge setup again.");
      expect(refused.hubUpdates).toBe(0);
      expect((await pushedAnswers(sameName)).devboxes).toEqual(["coder.hedge-node-1"]);
    }

    const placed = await existingProfile({ members: { hub: "nora-mac", devboxes: ["coder.hedge-node-1"] } });
    writeFileSync(join(placed, ".config/hedge/machine.json"), JSON.stringify({ ...machineFile(placed), role: "hub" }));
    const placedHub = await onMac(placed);
    expect(placedHub.output).not.toContain("is the name of your hub");
    expect(placedHub.hubUpdates).toBe(0);
    expect((await pushedAnswers(placed)).systems).toBeUndefined();
    const renamed = await onMac(placed, ["--name", "nora-laptop"]);
    expect(renamed.code).not.toBe(0);
    expect(renamed.output).toContain("this Mac is your hub, and Hedge does not rename the hub. Run hedge setup without --name.");
    expect(machineFile(placed)).toMatchObject({ name: "nora-mac", role: "hub" });

    const fresh = await existingProfile({ members, name: "" });
    const claimed = await onMac(fresh, ["--name", "nora-mac"]);
    expect(claimed.code).toBe(1);
    expect(claimed.output).toContain("nora-mac is the name of your hub");
    expect(machineFile(fresh).name).not.toBe("nora-mac");
  });

  test("does not write this Mac through a profile file that is a symbolic link", async () => {
    const home = await existingProfile({ members: { hub: "nora-mac", devboxes: ["coder.hedge-node-1"] } });
    expect((await onMac(home)).code).toBe(1);
    const profile = profilePath(home);
    const outside = join(temp.make("outside-"), "hedge.json");
    renameSync(join(profile, "hedge.json"), outside);
    symlinkSync(outside, join(profile, "hedge.json"));
    await spawnGit(profile, "commit", "-q", "-am", "Link the profile file");
    const kept = readFileSync(outside, "utf8");

    const result = await onMac(home, ["--name", "nora-laptop"]);

    expect(result.code).toBe(1);
    expect(result.output).toContain("is a symbolic link, so Hedge does not write your answers into it");
    expect(readFileSync(outside, "utf8")).toBe(kept);
    expect(existsSync(join(profile, "hedge.json"))).toBe(true);
  });
});

const joiner = { os: "darwin" as const, role: "mac" as const, name: "nora-mac" };

test.each([
  ["names no hub any more", ({ hub: _, ...answers }: Record<string, unknown>) => answers],
  ["names another hub than the one setup planned the join with", (answers: Record<string, unknown>) => ({ ...answers, hub: `${hub}-2` })],
])("stops and lists nothing when the profile it pulls %s", async (_, change) => {
  const home = await existingProfile();
  const dir = profilePath(home);
  await spawnGit(home, "clone", "-q", githubRepo(home, "nora/nora-hedge"), dir);
  await changeElsewhere(home, change);
  const fake = fakeMachine(home);
  const io = scripted([]);

  const joined = joinStep({ terminal: io.terminal, machine: fake.machine, bound: bindHub(fake.machine, hub, () => joiner, () => dir), self: () => joiner, named: async () => {}, profileDir: () => dir, servesModels: () => true }).run();

  await expect(joined).rejects.toThrow("your profile's hub changed from coder.hedge-hub while setup ran. Run hedge setup again to join the hub it names now.");
  expect(io.output()).toBe("");
  expect(remote(fake)).toEqual([]);
  expect((await pushedAnswers(home)).systems).toBeUndefined();
});

test.each([
  ["a Linux member under this Mac's name", (answers: Record<string, unknown>) => ({ ...answers, devboxes: [...(answers.devboxes as string[]), "nora-mac"], systems: { "nora-mac": "linux" } }), "nora-mac is a Linux machine in your profile, and Hedge leaves it as it is."],
  ["another hub", (answers: Record<string, unknown>) => ({ ...answers, hub: `${hub}-2` }), "your profile's hub changed from coder.hedge-hub while setup ran."],
])("checks the profile file it writes, so %s written after the check stops the join and keeps the file", async (_, change, stop) => {
  const home = await existingProfile();
  const dir = profilePath(home);
  await spawnGit(home, "-c", githubRewrite(home), "clone", "-q", "https://github.com/nora/nora-hedge.git", dir);
  const [rewriteKey, rewriteValue] = githubRewrite(home).split("=");
  await spawnGit(dir, "config", rewriteKey!, rewriteValue!);
  const fake = fakeMachine(home);
  const listedMeanwhile = { ...fake.machine, exec: async (command: string[], run?: Parameters<typeof fake.machine.exec>[1]) => {
    if (command.includes("show") && command.some((arg) => arg.startsWith("@{upstream}"))) {
      writeFileSync(join(dir, "hedge.json"), JSON.stringify(change(JSON.parse(readFileSync(join(dir, "hedge.json"), "utf8"))), null, 2) + "\n");
    }
    return fake.machine.exec(command, run);
  } };
  const io = scripted([]);

  const joined = joinStep({ terminal: io.terminal, machine: listedMeanwhile, bound: bindHub(listedMeanwhile, hub, () => joiner, () => dir), self: () => joiner, named: async () => {}, profileDir: () => dir, servesModels: () => true }).run();

  await expect(joined).rejects.toThrow(stop);
  expect(readFileSync(join(dir, "hedge.json"), "utf8")).not.toContain('"nora-mac": "darwin"');
  expect((await pushedAnswers(home)).systems).toBeUndefined();
});

test("asks for a name when the Mac's host name gives none", () => {
  expect(nameProblem({ hub }, undefined)).toBe("Hedge cannot tell this Mac's name from its host name. Give this Mac its own name with hedge setup --name <name>, such as your-name-mac, then run it again.");
});

test("a Mac that was the hub joins the hub its profile names now, and the hub itself joins nothing", () => {
  expect(hubToJoin({ hub: `${hub}-2` }, { os: "darwin", role: "hub", name: hub })).toBe(`${hub}-2`);
  expect(hubToJoin({ hub }, { os: "darwin", role: "hub", name: hub })).toBeUndefined();
});
