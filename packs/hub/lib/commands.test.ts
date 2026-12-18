import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../../../src/cli.ts";
import { jobsAdapter } from "../../../src/adapters/jobs/adapter.ts";
import { teamSources } from "../../../src/setup/signins.ts";
import { cachedCheckout, sealCheckout, tempDirs } from "../../../src/testing/git.ts";
import { hedgeMachine, runHedge } from "../../orchestration/lib/testing.ts";

const temp = tempDirs();
afterEach(() => temp.cleanup());

const answered = { "hub.alias": "my-hub", "hub.coderUrl": "https://coder.example.com", "hub.boxTemplate": "linux-box" };

async function hubProfile(workflows: Record<string, boolean> = { boxes: true }, settings: Record<string, string> = answered, packs = ["hub", "coder"]) {
  const home = temp.make("hedge-hub-cli-");
  const profile = await hedgeMachine(home, settings);
  const hedge = JSON.parse(readFileSync(join(profile, "hedge.json"), "utf8"));
  const team = join(home, ".local/share/hedge/sources/team");
  const ref = { ...teamSources[0]!.source, name: "team" };
  await cachedCheckout(team, ref);
  mkdirSync(join(team, "packs/posthog"), { recursive: true });
  writeFileSync(join(team, "packs/posthog/pack.json"), JSON.stringify({ schema: 1, name: "posthog", summary: "A team pack that brings Coder." }));
  await sealCheckout(team);
  const sources = [...hedge.sources, ref];
  writeFileSync(join(profile, "hedge.json"), JSON.stringify({ ...hedge, sources, packs, workflows, devboxes: ["devbox-2"] }));
  return home;
}

function oldPool() {
  const home = temp.make("hub-migration-");
  const dir = join(home, ".config/hedge");
  const engineRoot = join(home, "engine");
  const packs = ["base", "hub", "posthog"];
  for (const name of packs) {
    const pack = join(engineRoot, "packs", name);
    mkdirSync(join(pack, "commands"), { recursive: true });
    const settings = name === "hub" ? [{ key: "hub.coderUrl", question: "Coder address?", type: "string" }] : [];
    writeFileSync(join(pack, "pack.json"), JSON.stringify({ schema: 1, name, summary: name, settings }));
  }
  writeFileSync(join(engineRoot, "packs/hub/commands/box.ts"), "");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "machine.json"), JSON.stringify({ schema: 1, role: "hub", name: "my-hub", profileDir: home }));
  writeFileSync(join(home, "hedge.json"), JSON.stringify({ schema: 1, engine: { repo: "acme/engine", ref: "main", channel: "track" }, packs, plan: "both", sources: [], workflows: {}, settings: { "hub.coderUrl": answered["hub.coderUrl"] } }));
  const file = join(dir, "box-pool.json");
  const original = JSON.stringify({ free: ["box-free"], boxes: { "box-free": { id: "free" }, "box-active": { id: "active", claim: "held" } } });
  writeFileSync(file, original);
  const bin = join(home, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "coder"), '#!/bin/sh\n[ "$*" = "list -o json" ] || exit 2\necho list >> "$HOME/queries"\ncat "$HOME/workspaces"\n', { mode: 0o755 });
  const lines: string[] = [];
  const cron = { text: "old # hedge:box-sweep\nold # hedge:box-nightly\nold # hedge:other\n", fail: false, beforeWrite: () => {} };
  const adapter = jobsAdapter({ run: async (command, options) => {
    if (command.join(" ") === "crontab -l") return { code: 0, stdout: cron.text };
    if (command.join(" ") !== "crontab -" || cron.fail) return { code: 1, stdout: "" };
    cron.beforeWrite();
    cron.text = options!.input!;
    return { code: 0, stdout: "" };
  } });
  const run = (...args: string[]) => main(args, {
    home, engineRoot, platform: "linux",
    env: { HOME: home, PATH: bin + ":" + Bun.env.PATH }, adapters: () => [adapter],
    print: (line) => lines.push(line), run: async () => 0,
  });
  return { run, lines, cron, file, original, state: () => readFileSync(file, "utf8"), queries: join(home, "queries"), list: (boxes: object[]) => writeFileSync(join(home, "workspaces"), JSON.stringify(boxes)) };
}

test("a Coder outage preserves only existing pool cleanup jobs and still reports unrelated drift", async () => {
  const hub = oldPool();
  await hub.run("doctor");
  expect(hub.lines.join("\n")).toContain("could not verify pool retirement");
  expect(hub.lines.join("\n")).toContain("other");
  expect(await hub.run("apply"), hub.lines.join("\n")).toBe(0);
  expect(hub.cron.text).toContain("# hedge:box-sweep");
  expect(hub.cron.text).toContain("# hedge:box-nightly");
  expect(hub.cron.text).not.toContain("# hedge:other");
  expect(hub.state()).toBe(hub.original);
});

test("a renamed, stopped or unidentified workspace keeps the cleanup jobs", async () => {
  for (const workspace of [{ name: "renamed", id: "active" }, { name: "box-free", id: "free", latest_build: { status: "stopped" } }, { name: "box-free" }]) {
    const hub = oldPool();
    hub.list([workspace]);
    expect(await hub.run("apply"), hub.lines.join("\n")).toBe(0);
    expect(hub.cron.text).toContain("# hedge:box-sweep");
    expect(hub.state()).toBe(hub.original);
    expect(hub.lines.join("\n")).toContain(workspace.id ? workspace.name : "could not verify");
  }
});

test("only a successful apply retires missing IDs and subsequent applies need no Coder listing", async () => {
  const hub = oldPool();
  hub.list([{ name: "box-active", id: "replacement" }]);
  await hub.run("doctor");
  expect(hub.state()).toBe(hub.original);
  expect(await hub.run("apply", "--dry-run")).toBe(0);
  expect(hub.state()).toBe(hub.original);
  hub.cron.fail = true;
  expect(await hub.run("apply")).toBe(1);
  expect(hub.state()).toBe(hub.original);
  hub.cron.fail = false;
  expect(await hub.run("apply"), hub.lines.join("\n")).toBe(0);
  expect(JSON.parse(hub.state())).toEqual({ free: [], boxes: {} });
  expect(hub.cron.text).not.toContain("# hedge:box-");
  const queries = readFileSync(hub.queries, "utf8");
  expect(await hub.run("apply"), hub.lines.join("\n")).toBe(0);
  expect(readFileSync(hub.queries, "utf8")).toBe(queries);
});

test("an absent pool needs no listing and an incomplete record keeps the jobs", async () => {
  const hub = oldPool();
  writeFileSync(hub.file, JSON.stringify({ free: [], boxes: { "box-free": {} } }));
  expect(await hub.run("apply")).toBe(0);
  expect(hub.cron.text).toContain("# hedge:box-nightly");
  expect(existsSync(hub.queries)).toBe(false);
  unlinkSync(hub.file);
  expect(await hub.run("apply")).toBe(0);
  expect(hub.cron.text).not.toContain("# hedge:box-nightly");
  expect(existsSync(hub.queries)).toBe(false);
  expect(existsSync(hub.file)).toBe(false);
});

test("retirement leaves a concurrent replacement and a new claim alone", async () => {
  const hub = oldPool();
  hub.list([]);
  const changed = { free: ["box-free"], boxes: { "box-free": { id: "replacement" }, "box-new": { id: "new", claim: "taken" } } };
  hub.cron.beforeWrite = () => writeFileSync(hub.file, JSON.stringify(changed));
  expect(await hub.run("apply"), hub.lines.join("\n")).toBe(0);
  expect(JSON.parse(hub.state())).toEqual(changed);
});

test("PostHog owns box management even when the profile lists Coder and turns on Boxes", async () => {
  for (const packs of [["hub", "posthog"], ["hub", "coder", "posthog"], ["hub", "posthog", "coder"]]) {
    const home = await hubProfile({ boxes: true }, answered, packs);
    const refused = await runHedge(["box", "start", "box-1"], { HOME: home });
    expect(refused.code).toBe(1);
    expect(refused.stdout).toContain("hogli devbox:start");
    const grant = await runHedge(["box", "grant", "coder.devbox-1"], { HOME: home });
    expect(grant.code).toBe(1);
    expect(grant.stdout).toContain("token renewal are disabled");
  }
});

test("box keeps the PostHog grant restriction if the profile disappears during dispatch", async () => {
  const home = await hubProfile({}, answered, ["hub", "coder", "posthog"]);
  let output = "";
  const code = await main(["box", "grants"], {
    home, engineRoot: join(import.meta.dir, "../../.."), platform: "linux", print: (line) => { output += line; },
    become: async (argv, env) => {
      unlinkSync(join(home, "profile/hedge.json"));
      const result = Bun.spawnSync(argv, { env: { ...env, HOME: home } });
      output += result.stdout.toString();
      return result.exitCode;
    },
  });
  expect(code).toBe(1);
  expect(output).toContain("token renewal are disabled");
});

test("a PostHog profile can remove a box link after the Boxes workflow turns off", async () => {
  const home = await hubProfile({}, { "hub.alias": "my-hub" }, ["hub", "posthog"]);
  const bin = join(home, ".local/bin");
  const dir = join(home, ".config/hedge/boxes");
  mkdirSync(bin, { recursive: true });
  mkdirSync(dir, { recursive: true });
  const record = join(dir, "box-old.json");
  writeFileSync(record, JSON.stringify({ environmentId: "old", port: 5000 }));
  for (const name of ["t3", "systemctl"]) writeFileSync(join(bin, name), '#!/bin/sh\necho "$*" >> "$HOME/actions"\n', { mode: 0o755 });
  const result = await runHedge(["box", "unlink", "box-old"], { HOME: home, PATH: bin + ":" + Bun.env.PATH });
  expect(result).toMatchObject({ code: 0 });
  expect(existsSync(record)).toBe(false);
  expect(readFileSync(join(home, "actions"), "utf8")).toContain("environment unlink old");
});

test("through hedge, sweep refuses on a machine that is not the hub", async () => {
  const home = await hubProfile();
  const refused = await runHedge(["box", "sweep"], { HOME: home });
  expect(refused.code).toBe(1);
  expect(refused.stderr).toContain("hedge box sweep runs only on the hub. This machine's role is linux. Run hedge hub here on the hub");
});

test("through hedge, box says how to turn Boxes on to use or release boxes while the workflow is off", async () => {
  const home = await hubProfile({});
  const refused = await runHedge(["box", "release", "box-1", "--delete"], { HOME: home });
  expect(refused).toMatchObject({ code: 1, stderr: "hedge box: Boxes is off. To use boxes, or to release boxes that still run, turn it on with hedge packs --workflows boxes=on, then run hedge apply.\n" });
});

const notReady = "hedge box: Boxes is on, but not ready here. It needs the Coder pack, and its settings answered: hedge apply names each unanswered setting.\n";

test("through hedge, box says Boxes is not ready, not off, while the workflow is on and its box template is unanswered", async () => {
  const { "hub.boxTemplate": _, ...unanswered } = answered;
  const home = await hubProfile({ boxes: true }, unanswered);
  const refused = await runHedge(["box", "list"], { HOME: home });
  expect(refused).toMatchObject({ code: 1, stderr: notReady });
});

test("through hedge, box says Boxes needs a pack that brings Coder while the workflow is on and no pack brings it", async () => {
  const home = await hubProfile({ boxes: true }, answered, ["hub"]);
  const refused = await runHedge(["box", "list"], { HOME: home });
  expect(refused).toMatchObject({ code: 1, stderr: notReady });
});

test("through hedge, dream refuses without the Memory pack, and dream digest prints this machine's sessions without their tokens", async () => {
  const refused = await runHedge(["dream", "budget"], { HOME: await hubProfile() });
  expect(refused).toMatchObject({ code: 2, stdout: "hedge dream comes from the memory pack, which is off. Turn it on with hedge packs.\n" });
  const home = await hubProfile({ boxes: true }, { ...answered, "memory.repo": "me/memory" }, ["hub", "posthog", "memory"]);
  const token = `ghp_${"a1".repeat(18)}`;
  const project = join(home, ".claude/projects/-dev-app");
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, "s-1.jsonl"), JSON.stringify({ type: "user", sessionId: "s-1", cwd: join(home, "dev/app"), timestamp: new Date().toISOString(), message: { role: "user", content: `Use this token: ${token}` } }));
  const digest = await runHedge(["dream", "digest", "--since", "1d"], { HOME: home, XDG_STATE_HOME: join(home, ".local/state") });
  expect(digest.code).toBe(0);
  expect(digest.stdout).toContain("[redacted GitHub token]");
  expect(digest.stdout).not.toContain(token);
  expect(JSON.parse(digest.stdout).repo).toBe("app");
});

test("through hedge, disk-watch refuses off the hub, and disk-sweep checks its arguments", async () => {
  const home = await hubProfile();
  const watch = await runHedge(["disk-watch"], { HOME: home });
  expect([watch.code, watch.stderr]).toEqual([1, "hedge disk-watch: hedge disk-watch runs only on the hub. This machine's role is linux. Run hedge hub here on the hub, or run this there.\n"]);
  const sweep = await runHedge(["disk-sweep", "--all"], { HOME: home });
  expect([sweep.code, sweep.stderr]).toEqual([1, "hedge disk-sweep: Usage: hedge disk-sweep [--dry-run] [--floor <gigabytes>] [--alert-floor <gigabytes>]\n"]);
});

test("through hedge, the hub pack's undo probe runs after the pack leaves the profile, for the step the ledger names, without its settings", async () => {
  const home = temp.make("hedge-hub-undo-");
  await hedgeMachine(home, {});
  mkdirSync(join(home, ".local/state/hedge"), { recursive: true });
  const origin = { trustClass: "engine", repoKey: "github:acme/fleet-engine", commitSha: "" };
  const step = { pack: "hub", id: "hub-https", check: ["hedge", "hub-https", "left"], undo: ["hedge", "hub-https", "remove"], origin };
  const peers = { pack: "hub", id: "peers", check: ["hedge", "peers", "left"], undo: ["hedge", "peers", "remove"], origin };
  writeFileSync(join(home, ".local/state/hedge/steps.json"), JSON.stringify({ version: 1, steps: [step, peers] }));
  expect((await runHedge(["hub-https", "left"], { HOME: home })).code).toBe(2);
  expect((await runHedge(["hub-https", "left"], { HOME: home, HEDGE_UNDO: "hub/hub-https" })).code).toBe(1);
  mkdirSync(join(home, ".config/systemd/user"), { recursive: true });
  writeFileSync(join(home, ".config/systemd/user/hedge-hub-https.service"), "# Managed by Hedge hub HTTPS.\n[Unit]\n");
  expect((await runHedge(["hub-https", "left"], { HOME: home, HEDGE_UNDO: "hub/hub-https" })).code).toBe(0);
  writeFileSync(join(home, ".config/systemd/user/hedge-hub-https.service"), "[Unit]\n");
  expect((await runHedge(["hub-https", "left"], { HOME: home, HEDGE_UNDO: "hub/hub-https" })).code).toBe(3);
  expect((await runHedge(["peers", "left"], { HOME: home, HEDGE_UNDO: "hub/peers" })).code).toBe(1);
  mkdirSync(join(home, ".ssh"), { recursive: true });
  writeFileSync(join(home, ".ssh/hedge-peers.conf"), "# Managed by Hedge peer access.\n");
  expect((await runHedge(["peers", "left"], { HOME: home, HEDGE_UNDO: "hub/peers" })).code).toBe(0);
  expect((await runHedge(["peers", "remove"], { HOME: home, HEDGE_UNDO: "hub/peers" })).code).toBe(0);
  expect(existsSync(join(home, ".ssh/hedge-peers.conf"))).toBe(false);
});
