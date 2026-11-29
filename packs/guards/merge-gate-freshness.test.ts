import { afterEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../../src/cli.ts";
import { tempDirs } from "../../src/testing/git.ts";
import { readSnapshot } from "../pull-requests/lib/authorization.ts";
import { givenReader } from "../pull-requests/lib/mode.ts";
import { engineSnapshotCheck, realGateIO } from "./lib/merge-gate.ts";

const temp = tempDirs();
afterEach(() => temp.cleanup());

const engineRoot = join(import.meta.dir, "../..");
const launcher = join(engineRoot, "hedge");
const noThreads = givenReader({ threads: async () => [], words: async () => [] });

function profileWith(settings: Record<string, unknown>, dir = temp.make("profile-")) {
  writeFileSync(join(dir, "hedge.json"), JSON.stringify({ schema: 1, engine: { repo: "PostHog/hedge", ref: "main", channel: "track" }, sources: [], packs: [], plan: "both", settings, workflows: {} }));
  return dir;
}

async function appliedHome(settings: Record<string, unknown>) {
  const home = temp.make("home-");
  const profile = profileWith(settings);
  const hedge = async (args: string[]): Promise<number> => main(args, { home, engineRoot, platform: "linux", env: {}, print: () => {}, run: async (command: string[]) => (command[1] === launcher ? hedge(command.slice(2)) : 0) });
  expect(await hedge(["apply", "--profile", profile])).toBe(0);
  return { home, profile };
}

function fakeCli(body: string) {
  const file = join(temp.make("cli-"), "cli.ts");
  writeFileSync(file, body);
  return file;
}

test("the hook asks the engine's own command whether the bytes it read are current, and a hedge earlier on PATH cannot vouch for them", async () => {
  const { home, profile } = await appliedHome({ "base.heavySlots": 3 });
  const applied = readSnapshot(home).text!;
  const holds = async (env: Record<string, string> = {}) => (await realGateIO(home, env, { reader: noThreads }).authorize!([], { kind: "merge", repository: "own/tools" })).holds.map((hold) => hold.name);
  expect(applied).toContain('"base.heavySlots": 3');
  expect(await engineSnapshotCheck(home, {})(applied)).toBe(true);
  expect(await engineSnapshotCheck(home, {})(`${applied} `)).toBe(false);
  expect(await holds()).toEqual(["merge word"]);

  profileWith({ "base.heavySlots": 4 }, profile);
  const bin = temp.make("bin-");
  writeFileSync(join(bin, "hedge"), `#!/bin/sh\ncat "${join(home, ".local/state/hedge/settings.json")}"\n`, { mode: 0o755 });
  const planted = { PATH: `${bin}:${process.env.PATH}` };
  expect(await engineSnapshotCheck(home, planted)(applied)).toBe(false);
  expect(await holds(planted)).toEqual(["settings", "merge word"]);
}, 20_000);

test("the check counts only an exit 0 that prints exactly the bytes the hook read, and a check past its deadline counts as stale", async () => {
  const home = temp.make("home-");
  const applied = `${JSON.stringify({ "pull-requests.mode": "full" }, null, 2)}\n`;
  const printing = (text: string, code = 0) => fakeCli(`if (Bun.argv.slice(2).join(" ") === "settings-snapshot --print") process.stdout.write(${JSON.stringify(text)});\nprocess.exit(${code});\n`);
  const check = (cli: string, deadline?: () => Promise<void>) => engineSnapshotCheck(home, {}, cli, deadline)(applied);
  expect(await check(printing(applied))).toBe(true);
  expect(await check(printing("ok"))).toBe(false);
  expect(await check(printing(""))).toBe(false);
  expect(await check(printing(applied, 1))).toBe(false);
  expect(await check(join(home, "missing-cli.ts"))).toBe(false);
  const hanging = fakeCli(`process.stdout.write(${JSON.stringify(applied)});\nsetInterval(() => {}, 1_000);\n`);
  let release = () => {};
  const deadline = new Promise<void>((done) => { release = done; });
  const answer = check(hanging, () => deadline);
  release();
  expect(await answer).toBe(false);
});
