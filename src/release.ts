import { holdLock } from "./lock.ts";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const repo = "PostHog/hedge";
const signer = "8952e84cd52fd170c7740a00bdf653f0b9f3bbbb";
const stable = /^v(0|[1-9][0-9]{0,9})\.(0|[1-9][0-9]{0,9})\.(0|[1-9][0-9]{0,9})$/;
const nightly = /^nightly-[0-9]{12}$/;
export class AwaitingFirstRelease extends Error {}

type Pin = { tag: string; commit: string };
const major = (tag: string) => Number(stable.exec(tag)?.[1]);
const compare = (a: string, b: string) => {
  if (nightly.test(a)) return a.localeCompare(b);
  const left = a.slice(1).split(".").map(Number);
  const right = b.slice(1).split(".").map(Number);
  return left[0] - right[0] || left[1] - right[1] || left[2] - right[2];
};

export function chooseRelease(list: string, current?: Pin, request?: string, profileRef?: string) {
  const channel = request ?? (current && nightly.test(current.tag) ? "nightly" : "stable");
  const exact = stable.test(channel) ? channel : undefined;
  if (!exact && channel !== "stable" && channel !== "nightly") throw new Error("Choose stable, nightly or a stable version tag.");
  const tags = new Map<string, string>();
  for (const line of list.split("\n")) {
    const match = /^([a-f0-9]{40})\trefs\/tags\/(.+)$/.exec(line);
    if (!match) continue;
    const [, sha, name] = match;
    if (!(channel === "nightly" ? nightly : stable).test(name) || name === "v1.0.0") continue;
    if (tags.has(name)) throw new Error("Duplicate release tag.");
    tags.set(name, sha);
  }
  if (!request && !current && !tags.size && list.includes("\trefs/tags/v1.0.0\n")) throw new AwaitingFirstRelease("No eligible stable release yet.");
  const versions = [...tags.keys()].sort(compare);
  const floor = request || channel === "nightly" ? undefined : current?.tag ?? profileRef;
  if (floor !== undefined && !stable.test(floor)) throw new Error("Invalid stable profile pin.");
  const tag = exact ?? versions.findLast((v) => !floor || major(v) === major(floor));
  if (!tag || !tags.has(tag)) throw new Error("No eligible Hedge release. The installed engine stays in place.");
  const commit = tags.get(tag)!;
  if (floor && compare(tag, floor) < 0) throw new Error("Refusing an older release.");
  if (current && nightly.test(current.tag) === nightly.test(tag)) {
    if (compare(tag, current.tag) < 0 || (tag === current.tag && current.commit !== commit)) throw new Error("Refusing an older or changed release.");
  }
  const newMajor = versions.findLast((v) => major(v) > major(tag));
  return { tag, commit, newMajor };
}

export async function installRelease(dir: string, request?: string, profileRef?: string, env = Bun.env) {
  const held = holdLock(join(dir, ".git", "hedge-release.lock"));
  try {
    return await installLocked(dir, request, profileRef, env);
  } finally {
    held.release();
  }
}

async function installLocked(dir: string, request: string | undefined, profileRef: string | undefined, env: NodeJS.ProcessEnv) {
  async function run(cwd: string, args: string[], optional = false) {
    const child = Bun.spawn(args, { cwd, env: { ...env, GIT_TERMINAL_PROMPT: "0", GIT_NO_REPLACE_OBJECTS: "1" }, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 300_000 });
    const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    if (code !== 0 && !(optional && code === 1)) {
      if (args[0] === "gh") throw new Error("Hedge attestation verification failed. Check your GitHub CLI version and network connection.");
      throw new Error(`${args[0]} ${args[1]} failed. ${err.trim().slice(-500)}`);
    }
    return out;
  }
  const git = (...args: string[]) => run(dir, ["git", ...args]);
  if (await git("status", "--porcelain")) throw new Error("The engine has local changes.");
  const config = await run(dir, ["git", "config", "--local", "--get-all", "hedge.release"], true);
  const saved = /^(\S+) ([a-f0-9]{40})\n$/.exec(config);
  if (config && (!saved || !(stable.test(saved[1]) || nightly.test(saved[1])))) throw new Error("Invalid local Hedge release pin.");
  const current = saved ? { tag: saved[1], commit: saved[2] } : undefined;
  const list = await git("ls-remote", "--refs", "--tags", `https://github.com/${repo}.git`, "refs/tags/v*", "refs/tags/nightly-*");
  const release = chooseRelease(list, current, request, profileRef);
  const { tag, commit } = release;
  const head = async () => (await run(dir, ["git", "rev-parse", "--quiet", "--verify", "HEAD"], true)).trim();
  const before = await head();
  const packages = () => run(dir, [process.execPath, "install", "--frozen-lockfile", "--production"]);
  if (current?.tag === tag && before === commit) {
    await packages();
    return release;
  }

  const work = mkdtempSync(join(tmpdir(), "hedge-release-"));
  try {
    const download = (name: string) => run(work, ["curl", "-qfsSL", `https://github.com/${repo}/releases/download/${tag}/${name}`, "-o", name]);
    await download("manifest");
    const manifest = readFileSync(join(work, "manifest"));
    const channel = nightly.test(tag) ? "nightly" : "stable";
    const digest = manifest.toString().split(" ")[3]?.trim();
    if (!digest || !/^[a-f0-9]{64}$/.test(digest) || !manifest.equals(Buffer.from(`${channel} ${tag} ${commit} ${digest}\n`))) throw new Error("Invalid Hedge release manifest.");
    await download("manifest.sigstore.json");
    await run(work, ["gh", "attestation", "verify", "manifest", "--repo", repo, "--bundle", "manifest.sigstore.json",
      "--signer-workflow", `${repo}/.github/workflows/sign-${channel}.yml`, "--signer-digest", signer,
      "--source-ref", "refs/heads/main", "--source-digest", commit, "--deny-self-hosted-runners"]);
    await download("hedge.bundle");
    const bundle = join(work, "hedge.bundle");
    if (createHash("sha256").update(readFileSync(bundle)).digest("hex") !== digest) throw new Error("Hedge release checksum mismatch.");
    if (await git("bundle", "list-heads", bundle) !== commit + " HEAD\n") throw new Error("Unexpected Hedge bundle commit.");
    await git("fetch", "-q", "--no-tags", bundle, "HEAD");
    if (!/^100(?:755|644) blob /.test(await git("ls-tree", commit, "--", "hedge"))) throw new Error("Release has no hedge launcher.");
    if (await head() !== before || await git("status", "--porcelain")) throw new Error("The engine changed during verification. Retry the update.");
    await git("checkout", "-q", "--detach", commit);
    try {
      await packages();
      await git("update-ref", "refs/hedge/releases/" + tag, commit);
      await git("config", "--local", "hedge.release", tag + " " + commit);
    } catch (error) {
      if (before) {
        await git("checkout", "-q", "--detach", before);
        await packages();
      }
      throw error;
    }
    return release;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  try {
    console.log((await installRelease(process.argv[2]!, process.argv[3])).tag);
  } catch (error) {
    console.error("Hedge release verification or install failed. Use a current GitHub CLI with attestation support.", (error as Error).message);
    process.exitCode = 1;
  }
}
