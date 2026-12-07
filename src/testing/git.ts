import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative } from "node:path";
import { repoUrl } from "../pack/sources.ts";
import type { SourceRef } from "../pack/types.ts";

export const gitEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: join(import.meta.dir, "gitconfig"),
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
};

export function isolateGit() {
  Object.assign(process.env, gitEnv);
}

export function git(dir: string, ...args: string[]) {
  const result = Bun.spawnSync(["git", ...args], { cwd: dir, env: gitEnv });
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
  return result.stdout.toString().trim();
}

export async function cachedCheckout(dir: string, ref: SourceRef) {
  mkdirSync(dir, { recursive: true });
  await spawnGit(dir, "init", "-q");
  await spawnGit(dir, "commit", "-q", "--allow-empty", "-m", "cached");
  writeFileSync(join(dir, ".git", "hedge-source.json"), JSON.stringify({ repo: repoUrl(ref.repo), ref: ref.ref, commit: await spawnGit(dir, "rev-parse", "HEAD") }) + "\n");
}

export async function spawnGit(dir: string, ...args: string[]) {
  const child = Bun.spawn(["git", ...args], { cwd: dir, env: gitEnv, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  if (code !== 0) throw new Error(`git ${args.join(" ")}: ${stderr}`);
  return stdout.trim();
}

export type SshRoute = "inherited" | "git-config" | "none";

export async function servedOnlyThroughWrapper(repo: string, root: string, route: SshRoute) {
  const user = "git";
  const served = join(root, "served");
  await spawnGit(root, "clone", "-q", "--bare", repo, join(served, user, "example", "repo.git"));
  const bin = join(root, "bin");
  mkdirSync(bin);
  const sshCalls = join(root, "ssh-calls");
  writeFileSync(join(bin, "ssh"), `#!/bin/sh\necho "SSH_ASKPASS=$SSH_ASKPASS SSH_ASKPASS_REQUIRE=$SSH_ASKPASS_REQUIRE $*" >> "${sshCalls}"\necho 'ssh: connect to host github.com port 22: Network is unreachable' >&2\nexit 255\n`, { mode: 0o755 });
  const wrapper = join(root, "coder");
  writeFileSync(wrapper, `#!/bin/sh\n[ "$1" = gitssh ] && [ "$2" = -- ] || exit 255\nshift 2\ncase "$1" in *@github.com) ;; *) exit 255;; esac\ncd "${served}/\${1%@*}" || exit 128\nexec sh -c "git \${2#git-}"\n`, { mode: 0o755 });
  const sshCommand = `${wrapper} gitssh --`;
  const config = join(root, "gitconfig");
  const saved = { PATH: process.env.PATH, GIT_SSH: process.env.GIT_SSH, GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND, GIT_SSH_VARIANT: process.env.GIT_SSH_VARIANT, GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL };
  writeFileSync(config, `[include]\n\tpath = ${saved.GIT_CONFIG_GLOBAL ?? "/dev/null"}\n[core]\n\tsshCommand = ${sshCommand}\n`);
  for (const name of ["GIT_SSH", "GIT_SSH_COMMAND", "GIT_SSH_VARIANT"]) delete process.env[name];
  process.env.PATH = `${bin}:${saved.PATH}`;
  if (route === "inherited") process.env.GIT_SSH_COMMAND = sshCommand;
  if (route === "git-config") process.env.GIT_CONFIG_GLOBAL = config;
  return {
    url: `${user}@github.com:example/repo.git`,
    plainSshCalls: () => (existsSync(sshCalls) ? readFileSync(sshCalls, "utf8").trim().split("\n") : []),
    restore() {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    },
  };
}

export function tempDirs() {
  const dirs: string[] = [];
  return {
    make(prefix = "hedge-test-") {
      const dir = mkdtempSync(join(tmpdir(), prefix));
      dirs.push(dir);
      return dir;
    },
    cleanup() {
      for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
    },
  };
}

type Entry = { path: string } & ({ kind: "dir" } | { kind: "link"; target: string } | { kind: "file"; mode: number; data: Buffer });

const pathFiles = new Set(["config", "gitdir", ".git"]);

function snapshot(root: string, dir = root, entries: Entry[] = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    const at = relative(root, path);
    if (entry.isSymbolicLink()) entries.push({ path: at, kind: "link", target: readlinkSync(path) });
    else if (entry.isDirectory()) {
      entries.push({ path: at, kind: "dir" });
      snapshot(root, path, entries);
    } else entries.push({ path: at, kind: "file", mode: statSync(path).mode, data: readFileSync(path) });
  }
  return entries;
}

function restore(entries: Entry[], from: string, to: string) {
  mkdirSync(to, { recursive: true });
  for (const entry of entries) {
    const path = join(to, entry.path);
    if (entry.kind === "dir") mkdirSync(path, { recursive: true });
    else if (entry.kind === "link") symlinkSync(entry.target.startsWith(from) ? to + entry.target.slice(from.length) : entry.target, path);
    else writeFileSync(path, pathFiles.has(basename(path)) ? entry.data.toString().replaceAll(from, to) : entry.data, { mode: entry.mode });
  }
}

export function template(build: (dir: string) => unknown) {
  let ready: Promise<{ from: string; entries: Entry[] }> | undefined;
  const prepare = async () => {
    const from = mkdtempSync(join(tmpdir(), "hedge-template-"));
    try {
      await build(from);
      return { from, entries: snapshot(from) };
    } finally {
      rmSync(from, { recursive: true, force: true });
    }
  };
  return async (target: string) => {
    ready ??= prepare();
    const { from, entries } = await ready;
    restore(entries, from, target);
    return target;
  };
}
