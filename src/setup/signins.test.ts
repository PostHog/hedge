import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { addedEntries } from "../whats-new.ts";
import { tempDirs } from "../testing/git.ts";
import type { Machine } from "./commands.ts";
import { claudeSignIn } from "./signins.ts";

const temp = tempDirs();
afterEach(() => temp.cleanup());

const hook = resolve(import.meta.dir, "../../packs/base/hooks/whats-new.ts");
const startup = JSON.stringify({ session_id: "s1", source: "startup" });

test("the Claude sign-in probe that hedge setup runs leaves what changed in Hedge for the next session a person starts", async () => {
  const home = temp.make("home-");
  const bin = temp.make("bin-");
  const announced = join(home, ".local/state/hedge/announced-changelog.md");
  mkdirSync(dirname(announced), { recursive: true });
  writeFileSync(announced, "# Changelog\n");
  writeFileSync(join(bin, "claude"), `#!/bin/sh\nif [ "$1" = auth ]; then echo '{"loggedIn":true}'; exit 0; fi\necho '${startup}' | "${process.execPath}" "${hook}" claude > "$HOME/probe-hook.txt"\necho ok\n`);
  chmodSync(join(bin, "claude"), 0o755);
  const env = { PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`, HOME: home };
  const exec: Machine["exec"] = async (command) => {
    const child = Bun.spawn(command, { env, stdout: "pipe", stderr: "pipe" });
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    return { code, stdout, output: stdout + stderr };
  };

  expect(await claudeSignIn({ exec } as Machine).probe()).toBe(true);

  expect(readFileSync(join(home, "probe-hook.txt"), "utf8")).toBe("");
  expect(readFileSync(announced, "utf8")).toBe("# Changelog\n");
  const person = Bun.spawn([process.execPath, hook, "claude"], { env, stdin: new Blob([startup]), stdout: "pipe" });
  const [newest] = addedEntries("", readFileSync(resolve(import.meta.dir, "../../CHANGELOG.md"), "utf8"));
  expect(await new Response(person.stdout).text()).toContain(`- ${newest}`);
});
