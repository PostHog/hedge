import { afterEach, expect, test } from "bun:test";
import { realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnRunner } from "./adapters/run.ts";
import { withoutRepoEnv } from "./repo-env.ts";
import { realMachine } from "./setup/commands.ts";
import { debugSettings, logsWhenDebugging } from "./testing/debug-gh.ts";
import { isolateGit, spawnGit, tempDirs } from "./testing/git.ts";

isolateGit();
const temp = tempDirs();
const changed = ["GIT_DIR", "GIT_WORK_TREE", "PATH", "DEBUG", "GH_DEBUG"] as const;
const saved = Object.fromEntries(changed.map((name) => [name, process.env[name]]));
afterEach(() => {
  for (const name of changed) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
  temp.cleanup();
});

async function hookOfOtherRepo() {
  const caller = temp.make("caller-");
  await spawnGit(caller, "init", "-q");
  const own = temp.make("own-");
  await spawnGit(own, "init", "-q");
  Object.assign(process.env, { GIT_DIR: join(caller, ".git"), GIT_WORK_TREE: caller });
  return { caller, own };
}

test("git -C works on its own repository inside another repository's hook", async () => {
  const { own } = await hookOfOtherRepo();
  const command = ["git", "-C", own, "rev-parse", "--absolute-git-dir"];
  const ownGitDir = join(realpathSync(own), ".git");
  expect((await spawnRunner(command)).stdout.trim()).toBe(ownGitDir);
  expect((await realMachine.exec(command)).stdout.trim()).toBe(ownGitDir);
});

test("git clone makes its own repository inside another repository's hook", async () => {
  const { own } = await hookOfOtherRepo();
  await spawnGit(own, "commit", "-q", "--allow-empty", "-m", "own");
  const runnerCopy = join(temp.make("copy-"), "repo");
  const machineCopy = join(temp.make("copy-"), "repo");
  expect((await spawnRunner(["git", "clone", "-q", own, runnerCopy])).code).toBe(0);
  expect((await realMachine.exec(["git", "clone", "-q", own, machineCopy])).code).toBe(0);
});

test("leaves Git's config variables, so git -c and credential settings still apply", () => {
  const env = { GIT_DIR: "/hook/.git", GIT_QUARANTINE_PATH: "/hook/.git/objects/incoming", GIT_CONFIG_PARAMETERS: "'a.b'='c'", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "a.b", GIT_CONFIG_VALUE_0: "c" };
  expect(withoutRepoEnv(env)).toEqual({ GIT_CONFIG_PARAMETERS: "'a.b'='c'", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "a.b", GIT_CONFIG_VALUE_0: "c" });
});

test("other commands keep the hook's repository", async () => {
  const { caller } = await hookOfOtherRepo();
  const command = ["sh", "-c", 'printf %s "$GIT_DIR"'];
  expect((await spawnRunner(command)).stdout).toBe(join(caller, ".git"));
  expect((await realMachine.exec(command)).stdout).toBe(join(caller, ".git"));
});

test.each(debugSettings)("gh answers Hedge without its debug log when the shell sets %o", async (debug) => {
  const bin = temp.make("bin-");
  const gh = join(bin, "gh");
  writeFileSync(gh, `#!/bin/sh\n[ "$2" = user ] && { echo nora; exit 0; }\necho "gh: Not Found (HTTP 404)" >&2; exit 1\n`, { mode: 0o755 });
  logsWhenDebugging(gh);
  Object.assign(process.env, { PATH: `${bin}:${process.env.PATH}`, ...debug });

  expect(await realMachine.exec(["gh", "api", "user"])).toEqual({ code: 0, stdout: "nora\n", output: "nora\n" });
  expect((await realMachine.exec(["gh", "api", "missing"])).output).toBe("gh: Not Found (HTTP 404)\n");
  expect(await spawnRunner(["gh", "api", "missing"])).toEqual({ code: 1, stdout: "", stderr: "gh: Not Found (HTTP 404)\n" });
  const asked = await spawnRunner(["sh", "-c", "gh api user"]);
  expect(asked.stdout).toBe("nora\n");
  expect(asked.stderr).toContain("* Request to https://api.github.com/");
});
