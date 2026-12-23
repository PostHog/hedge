import { readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, sep } from "node:path";
import { snapshotFile } from "./settings-snapshot.ts";

const github = /^(?:https:\/\/github\.com\/|ssh:\/\/git\x40github\.com\/|git\x40github\.com:)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i;

function checkouts(home: string) {
  const list = JSON.parse(readFileSync(snapshotFile(home), "utf8"))["guards.workflow-off-repos"];
  if (typeof list !== "string" || !list.trim()) return;
  const root = realpathSync(home);
  const repos = new Map<string, string>();
  for (const entry of list.trim().split(/\s*,\s*/)) {
    const match = /^([a-zA-Z0-9-]+\/[\w.-]+)(?:=~\/([\w./-]+))?$/.exec(entry);
    if (!match || /\/\.+$/.test(match[1]) || match[2]?.split("/").some(part => !part || /^\.+$/.test(part))) return;
    const path = join(root, match[2] ?? "dev/github.com/" + match[1], ".git");
    if (repos.has(path)) return;
    repos.set(path, match[1].toLowerCase());
  }
  return repos;
}

export function workflowOff(home: string, cwd: string | undefined): string | undefined {
  if (typeof cwd !== "string" || !isAbsolute(cwd)) return;
  try {
    const repos = checkouts(home);
    if (!repos) return;
    const git = (...args: string[]) => {
      const result = Bun.spawnSync(["git", ...args], { cwd, env: process.env, stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: 2000 });
      if (result.exitCode !== 0) throw new Error("Unknown checkout");
      return result.stdout.toString().replace(/\n$/, "");
    };
    const [common, top, gitDir, ...extra] = git("rev-parse", "--path-format=absolute", "--git-common-dir", "--show-toplevel", "--absolute-git-dir").split("\n");
    const slug = repos.get(common);
    if (!slug || extra.length || !gitDir || realpathSync(common) !== common || realpathSync(top) !== top) return;
    const dir = realpathSync(cwd);
    if (dir !== top && !dir.startsWith(top + sep)) return;
    if (gitDir === common) {
      if (join(top, ".git") !== common) return;
    } else if (!git("worktree", "list", "--porcelain", "-z").split("\0").includes("worktree " + top)) return;
    const origin = (...args: string[]) => github.exec(git("remote", "get-url", "--all", ...args, "origin"))?.[1].toLowerCase();
    if (origin() === slug && origin("--push") === slug) return slug;
  } catch {
    return;
  }
}
