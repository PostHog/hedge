import { expect, test } from "bun:test";
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../../src/cli.ts";

const engineRoot = join(import.meta.dir, "../..");
const launcher = join(engineRoot, "hedge");

test("scratch apply", async () => {
  const home = mkdtempSync(join(tmpdir(), "scratch-home-"));
  const profile = mkdtempSync(join(tmpdir(), "scratch-profile-"));
  writeFileSync(join(profile, "hedge.json"), JSON.stringify({ schema: 1, engine: { repo: "PostHog/hedge", ref: "main", channel: "track" }, sources: [{ name: "agent-skills", repo: join(profile, "no-agent-skills"), ref: "main" }, { name: "mattpocock-skills", repo: join(profile, "no-mattpocock-skills"), ref: "main" }], packs: ["pull-requests", "guards"], plan: "both", settings: { "guards.person": "Robin", "pull-requests.mode": "auto" }, workflows: { "merge-gate": true } }));
  const lines: string[] = [];
  const hedge = async (args: string[]): Promise<number> => main(args, { home, engineRoot, platform: "linux", env: {}, print: (text: string) => lines.push(text), run: async (command: string[]) => (command[1] === launcher ? hedge(command.slice(2)) : 0) });
  const started = Date.now();
  const code = await hedge(["apply", "--profile", profile]); console.log(lines.join("\n").slice(-1500)); expect(code).toBe(0);
  console.log("ms", Date.now() - started, home);
  console.log(readFileSync(join(home, ".local/state/hedge/settings.json"), "utf8").slice(0, 400));
  console.log(require("node:child_process").execSync(`ls ${home}/.config/hedge/hooks/PreToolUse; cat ${home}/.config/hedge/machine.json`).toString());
}, 30_000);
