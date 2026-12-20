import { holdLock } from "./lock.ts";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const repo = "PostHog/hedge";
const signer = "2fba9c2c37d023d2397a06e34feef6678cd5c9e5";
const stable = /^v(0|[1-9][0-9]{0,9})\.(0|[1-9][0-9]{0,9})\.(0|[1-9][0-9]{0,9})$/;
const nightly = /^nightly-[0-9]{12}$/;

type ReleaseRequest = string | { exact: string };
type Pin = { tag: string; commit: string };
const major = (tag: string) => Number(stable.exec(tag)?.[1]);
const compare = (a: string, b: string) => nightly.test(a) ? a.localeCompare(b) : Bun.semver.order(a, b);

export function chooseRelease(list: string, current?: Pin, request?: ReleaseRequest, profileRef?: string) {
  const exact = typeof request === "object" ? request.exact : undefined;
  if (exact !== undefined && !stable.test(exact)) throw new Error("Invalid release tag.");
  const channel = typeof request === "object" ? "stable" : request ?? (current && nightly.test(current.tag) ? "nightly" : "stable");
  if (channel !== "stable" && channel !== "nightly") throw new Error("Choose stable or nightly.");
  const tags = new Map<string, string>();
  for (const line of list.split("\n")) {
    const match = /^([a-f0-9]{40})\trefs\/tags\/(.+)$/.exec(line);
    if (!match) continue;
    const [, sha, name] = match;
    if (!(channel === "nightly" ? nightly : stable).test(name) || name === "v1.0.0") continue;
    if (tags.has(name)) throw new Error("Duplicate release tag.");
    tags.set(name, sha);
  }
  const versions = [...tags.keys()].sort(compare);
  if (profileRef !== undefined && !stable.test(profileRef)) throw new Error("Invalid stable profile pin.");
  const floor = request || channel === "nightly" ? undefined : current?.tag ?? profileRef;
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

export async function installRelease(dir: string, request?: ReleaseRequest, profileRef?: string, env = Bun.env) {
  const held = holdLock(join(dir, ".git", "hedge-release.lock"));
  try {
    return await installLocked(dir, request, profileRef, env);
  } finally {
    held.release();
  }
}

async function installLocked(dir: string, request: ReleaseRequest | undefined, profileRef: string | undefined, env: NodeJS.ProcessEnv) {
  async function run(cwd: string, args: string[], optional = false) {
    const childEnv = args[0] === "gh" ? { ...env, GH_HOST: "github.com" } : env;
    const child = Bun.spawn(args, { cwd, env: { ...childEnv, GIT_TERMINAL_PROMPT: "0", GIT_NO_REPLACE_OBJECTS: "1" }, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 300_000 });
    const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    if (code !== 0 && !(optional && code === 1)) {
      if (args[0] === "gh") throw new Error(args.includes("--help") ? "Upgrade GitHub CLI for gh attestation verify, then retry." : "Hedge attestation verification failed. Check the release and your network connection.");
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
    const help = (await run(work, ["gh", "attestation", "verify", "--help"])).split(/\s+/);
    for (const flag of ["--bundle", "--signer-workflow", "--signer-digest", "--source-ref", "--source-digest", "--deny-self-hosted-runners"]) {
      if (!help.includes(flag)) throw new Error(`GitHub CLI lacks ${flag}. Upgrade gh and retry the Hedge update.`);
    }
    const source = tag === "v1.1.0" ? "refs/heads/first-stable" : "refs/heads/main";
    await run(work, ["gh", "attestation", "verify", "manifest", "--repo", repo, "--bundle", "manifest.sigstore.json",
      "--signer-workflow", `${repo}/.github/workflows/sign-${channel}.yml`, "--signer-digest", signer,
      "--source-ref", source, "--source-digest", commit, "--deny-self-hosted-runners"]);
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
      if (channel === "stable") await git("update-ref", "refs/hedge/releases/" + tag, commit);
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
    const [dir, ref, floor, ...extra] = process.argv.slice(2);
    if (!dir || extra.length || (ref === "--profile-ref") !== (floor !== undefined)) throw new Error("Invalid release arguments.");
    const exact = ref === undefined || floor !== undefined ? undefined : { exact: ref };
    console.log((await installRelease(dir, exact, floor)).tag);
  } catch (error) {
    console.error("Hedge release verification or install failed. Use a current GitHub CLI with attestation support.", (error as Error).message);
    process.exitCode = 1;
  }
}
