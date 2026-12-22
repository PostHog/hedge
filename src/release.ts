import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { holdLock } from "./lock.ts";
import { promptlessGitEnv } from "./repo-env.ts";
import { engineRepo } from "./setup/defaults.ts";

export type ReleaseChannel = "stable" | "nightly";
export type ReleasePin = { tag: string; commit: string };
export type InstalledRelease = ReleasePin & { newMajor?: string };

const signer = "69f5f210319b3b0937c842c48b6536380885fbeb";
const stable = /^v(0|[1-9][0-9]{0,9})\.(0|[1-9][0-9]{0,9})\.(0|[1-9][0-9]{0,9})$/;
const nightly = /^nightly-[0-9]{12}$/;
const verifyFlags = ["--bundle", "--signer-workflow", "--signer-digest", "--source-ref", "--source-digest", "--deny-self-hosted-runners"];

const channelOf = (tag: string): ReleaseChannel => (nightly.test(tag) ? "nightly" : "stable");
const major = (tag: string) => Number(stable.exec(tag)?.[1]);
const compare = (a: string, b: string) => (nightly.test(a) ? a.localeCompare(b) : Bun.semver.order(a, b));

export function releaseCandidates(tags: string[], current?: ReleasePin, asked?: ReleaseChannel): { candidates: string[]; newerMajors: string[] } {
  const channel = asked ?? (current ? channelOf(current.tag) : "stable");
  const pattern = channel === "nightly" ? nightly : stable;
  const newestFirst = tags.filter((tag) => pattern.test(tag)).sort((a, b) => compare(b, a));
  const from = current && channelOf(current.tag) === channel ? current.tag : undefined;
  const notOlder = from ? newestFirst.filter((tag) => compare(tag, from) >= 0) : newestFirst;
  if (channel === "nightly" || asked || !from) return { candidates: notOlder, newerMajors: [] };
  return {
    candidates: notOlder.filter((tag) => major(tag) === major(from)),
    newerMajors: notOlder.filter((tag) => major(tag) > major(from)),
  };
}

export async function releasePin(dir: string): Promise<ReleasePin | undefined> {
  const child = Bun.spawn(["git", "config", "--local", "--get-all", "hedge.release"], { cwd: dir, env: promptlessGitEnv(), stdin: "ignore", stdout: "pipe", stderr: "ignore" });
  const [code, config] = await Promise.all([child.exited, new Response(child.stdout).text()]);
  if (code === 1) return undefined;
  const [, tag, commit] = /^(\S+) ([a-f0-9]{40})\n$/.exec(config) ?? [];
  if (!tag || !commit || !(stable.test(tag) || nightly.test(tag))) throw new Error("Invalid local Hedge release pin.");
  return { tag, commit };
}

export async function installRelease(dir: string, asked?: ReleaseChannel, env: NodeJS.ProcessEnv = promptlessGitEnv()): Promise<InstalledRelease> {
  const held = holdLock(join(dir, ".git", "hedge-release.lock"));
  const work = mkdtempSync(join(tmpdir(), "hedge-release-"));
  try {
    return await install(dir, work, asked, env);
  } finally {
    rmSync(work, { recursive: true, force: true });
    held.release();
  }
}

async function install(dir: string, work: string, asked: ReleaseChannel | undefined, env: NodeJS.ProcessEnv): Promise<InstalledRelease> {
  const run = runner(env);
  const git = (...args: string[]) => run(dir, ["git", ...args]);
  if (await git("status", "--porcelain")) throw new Error("The engine has local changes.");
  const current = await releasePin(dir);
  const listed = await git("ls-remote", "--refs", "--tags", `https://github.com/${engineRepo}.git`, "refs/tags/v*", "refs/tags/nightly-*");
  const tags = listed.split("\n").flatMap((line) => /\trefs\/tags\/(.+)$/.exec(line)?.[1] ?? []);
  const { candidates, newerMajors } = releaseCandidates(tags, current, asked);
  const before = (await git("rev-parse", "--verify", "HEAD")).trim();
  const packages = () => run(dir, [process.execPath, "install", "--frozen-lockfile", "--production"]);
  const newMajor = await firstPublished(newerMajors, work, run);

  const found = await firstPublished(candidates, work, run, current?.tag);
  if (!found) throw new Error("No published Hedge release for this channel. The installed engine stays in place.");
  if (current && found.tag === current.tag && before === current.commit) {
    await packages();
    return { ...current, newMajor: newMajor?.tag };
  }

  const { tag } = found;
  const { commit, digest } = readManifest(found.manifest ?? (await download(tag, "manifest", work, run)), tag);
  if (current?.tag === tag && current.commit !== commit) throw new Error(`Refusing ${tag}, because its commit changed.`);
  await verifyManifest(tag, commit, work, run);
  if (!(await download(tag, "hedge.bundle", work, run))) throw new Error(`Hedge ${tag} has no bundle.`);
  const bundle = join(work, "hedge.bundle");
  if (createHash("sha256").update(readFileSync(bundle)).digest("hex") !== digest) throw new Error("Hedge release checksum mismatch.");
  if ((await git("bundle", "list-heads", bundle)) !== `${commit} HEAD\n`) throw new Error("Unexpected Hedge bundle commit.");
  await git("fetch", "-q", "--no-tags", bundle, "HEAD");
  if (!/^100(?:755|644) blob /.test(await git("ls-tree", commit, "--", "hedge"))) throw new Error("The release has no hedge launcher.");
  await git("checkout", "-q", "--detach", commit);
  try {
    await packages();
    if (channelOf(tag) === "stable") await git("update-ref", `refs/hedge/releases/${tag}`, commit);
    await git("config", "--local", "hedge.release", `${tag} ${commit}`);
  } catch (error) {
    await git("checkout", "-q", "--detach", before);
    await packages();
    throw error;
  }
  return { tag, commit, newMajor: newMajor?.tag };
}

type Run = (cwd: string, args: string[]) => Promise<string>;

const runner = (env: NodeJS.ProcessEnv): Run => async (cwd, args) => {
  const child = Bun.spawn(args, { cwd, env: { ...env, GH_HOST: "github.com", GIT_TERMINAL_PROMPT: "0", GIT_NO_REPLACE_OBJECTS: "1" }, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 300_000 });
  const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  if (code !== 0) throw new Error(`${args.slice(0, 3).join(" ")} failed. ${err.trim().slice(-500)}`);
  return out;
};

async function firstPublished(tags: string[], work: string, run: Run, installed?: string): Promise<{ tag: string; manifest?: string } | undefined> {
  for (const tag of tags) {
    if (tag === installed) return { tag };
    const manifest = await download(tag, "manifest", work, run);
    if (manifest !== undefined) return { tag, manifest };
  }
}

async function download(tag: string, name: string, work: string, run: Run): Promise<string | undefined> {
  const status = await run(work, ["curl", "-qsSL", "-w", "%{http_code}", "-o", name, `https://github.com/${engineRepo}/releases/download/${tag}/${name}`]);
  if (status === "404") return undefined;
  if (status !== "200") throw new Error(`GitHub answered ${status} for ${name} of Hedge ${tag}.`);
  return readFileSync(join(work, name), "latin1");
}

function readManifest(manifest: string | undefined, tag: string): { commit: string; digest: string } {
  const [, channel, named, commit, digest] = /^(stable|nightly) (\S+) ([a-f0-9]{40}) ([a-f0-9]{64})\n$/.exec(manifest ?? "") ?? [];
  if (channel !== channelOf(tag) || named !== tag || !commit || !digest) throw new Error("Invalid Hedge release manifest.");
  return { commit, digest };
}

async function verifyManifest(tag: string, commit: string, work: string, run: Run): Promise<void> {
  const help = (await run(work, ["gh", "attestation", "verify", "--help"])).split(/\s+/);
  const missing = verifyFlags.find((flag) => !help.includes(flag));
  if (missing) throw new Error(`GitHub CLI lacks ${missing}. Upgrade gh, then run hedge update again.`);
  if ((await download(tag, "manifest.sigstore.json", work, run)) === undefined) throw new Error(`Hedge ${tag} has no signature.`);
  const channel = channelOf(tag);
  await run(work, [
    "gh", "attestation", "verify", "manifest", "--repo", engineRepo, "--bundle", "manifest.sigstore.json",
    "--signer-workflow", `${engineRepo}/.github/workflows/sign-${channel}.yml`, "--signer-digest", signer,
    "--source-ref", channel === "stable" ? `refs/tags/${tag}` : "refs/heads/main", "--source-digest", commit, "--deny-self-hosted-runners",
  ]);
}
