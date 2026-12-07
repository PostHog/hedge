import { afterEach, expect, test } from "bun:test";
import { chmodSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnRunner } from "./adapters/run.ts";
import { promptlessGitEnv, withoutRepoEnv } from "./repo-env.ts";
import { realMachine } from "./setup/commands.ts";
import { isolateGit, spawnGit, tempDirs } from "./testing/git.ts";

isolateGit();
const temp = tempDirs();
const hookEnv = ["GIT_DIR", "GIT_WORK_TREE"] as const;
const saved = Object.fromEntries(hookEnv.map((name) => [name, process.env[name]]));
afterEach(() => {
  for (const name of hookEnv) {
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

test("a nightly job fetches GitHub over https with the gh token when the global config forces SSH", () => {
  const home = temp.make("home-");
  writeFileSync(join(home, ".gitconfig"), '[url "git@github.com:"]\n  insteadOf = https://github.com/\n[protocol "https"]\n  allow = never\n');
  writeFileSync(join(home, "gh"), "#!/bin/sh\n");
  chmodSync(join(home, "gh"), 0o755);
  const env = { HOME: home, PATH: `${home}:${process.env.PATH}`, GIT_CONFIG_NOSYSTEM: "1" };
  const gitConfig = (extra: Record<string, string>, ...args: string[]) => Bun.spawnSync(["git", ...args], { env: promptlessGitEnv({ ...env, ...extra }) as Record<string, string> }).stdout.toString().trim();
  const fetchUrls = (extra: Record<string, string>) => ["https://github.com/o/r.git", "git@github.com:o/r.git"].map((url) => gitConfig(extra, "ls-remote", "--get-url", url));
  expect(fetchUrls({})).toEqual(["git@github.com:o/r.git", "git@github.com:o/r.git"]);
  expect(fetchUrls({ HEDGE_NIGHTLY: "1" })).toEqual(["https://github.com/o/r.git", "https://github.com/o/r.git"]);
  expect(gitConfig({ HEDGE_NIGHTLY: "1" }, "config", "--get", "protocol.https.allow")).toBe("");
  expect(gitConfig({ HEDGE_NIGHTLY: "1" }, "config", "--get-urlmatch", "credential.helper", "https://github.com")).toBe(`!'${join(home, "gh")}' auth git-credential`);
});
