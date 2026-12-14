import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chooseRelease, installRelease } from "./release.ts";
import { isolateGit, spawnGit, tempDirs } from "./testing/git.ts";

isolateGit();
const temp = tempDirs();
afterEach(() => temp.cleanup());

const legacy = "63f454e6e7136221cce4a87a7448abcde76dbd68\trefs/tags/v0.1.0-engine-core\nbc992b8d07685eda62e5e72fb88db20176960847\trefs/tags/v1.0.0\n";
const commit = "a".repeat(40);
const tags = (...names: string[]) => names.map((tag) => commit + "\trefs/tags/" + tag + "\n").join("");
const available = legacy + tags("v1.2.0", "v1.10.0", "v2.0.0", "nightly-202612141200", "nightly-202612140600");
const pin = (tag: string) => ({ tag, commit });

test("legacy installs take the newest stable, then stay on the same major until an explicit switch", () => {
  expect(() => chooseRelease(legacy)).toThrow("No eligible");
  expect(chooseRelease(available).tag).toBe("v2.0.0");
  expect(chooseRelease(available, pin("v1.2.0"))).toMatchObject({ tag: "v1.10.0", newMajor: "v2.0.0" });
  expect(chooseRelease(available, pin("v1.2.0"), "stable").tag).toBe("v2.0.0");
  expect(chooseRelease(available, pin("v1.2.0"), "nightly").tag).toBe("nightly-202612141200");
  expect(chooseRelease(available, pin("nightly-202612140600")).tag).toBe("nightly-202612141200");
  expect(chooseRelease(available, pin("nightly-202612140600"), "stable").tag).toBe("v2.0.0");
});

test("missing, ambiguous, moved or older releases cannot replace an installed release", () => {
  for (const list of ["", legacy, tags("v1.1.1"), tags("v1.2.0", "v1.2.0"), tags("v1.2.0").replace(commit, "b".repeat(40))])
    expect(() => chooseRelease(list, pin("v1.2.0"))).toThrow();
  expect(() => chooseRelease(available, pin("nightly-202612141800"))).toThrow();
  for (const ref of ["main", "", "v1.2.0\n", "v1.02.0", "v1.2.0-rc.1", "nightly-202612141200", "v１.2.0", "v1.2.0/other", "v1.2.0".repeat(500)])
    expect(() => chooseRelease(available, undefined, ref)).toThrow();
});

async function fixture() {
  const root = temp.make("release-");
  const engine = join(root, "engine");
  const assets = join(root, "assets");
  mkdirSync(engine);
  mkdirSync(assets);
  const git = (...args: string[]) => spawnGit(engine, ...args);
  await git("init", "-q", "-b", "main");
  writeFileSync(join(engine, "hedge"), "old");
  writeFileSync(join(engine, "package.json"), '{"name":"test"}');
  await git("add", ".");
  await git("commit", "-qm", "old");
  const old = await git("rev-parse", "HEAD");
  writeFileSync(join(engine, "hedge"), "new");
  await git("commit", "-qam", "new");
  const sha = await git("rev-parse", "HEAD");
  const bundle = join(assets, "hedge.bundle");
  await git("bundle", "create", bundle, "HEAD");
  await git("checkout", "-q", "--detach", old);
  const digest = createHash("sha256").update(readFileSync(bundle)).digest("hex");
  const manifest = `stable v1.2.3 ${sha} ${digest}\n`;
  const write = (line: string) => writeFileSync(join(assets, "manifest"), line);
  write(manifest);
  const stub = (name: string, body: string) => writeFileSync(join(root, name), "#!/bin/sh\n" + body + "\n", { mode: 0o755 });
  stub("curl", 'cp "' + assets + '/${2##*/}" "$4"');
  stub("gh", 'echo "$*" > "' + root + '/verify"\ntest -s manifest.sigstore.json');
  await git("tag", "v1.2.3", sha);
  await git("config", `url.${engine}.insteadOf`, "https://github.com/PostHog/hedge.git");
  const run = () => installRelease(engine, undefined, undefined, { ...Bun.env, HOME: root, PATH: root + ":" + Bun.env.PATH });
  const signature = join(assets, "manifest.sigstore.json");
  writeFileSync(signature, "fixture");
  return { run, root, git, write, manifest, old, sha, signature, bundle };
}

test("install binds the workflow, source and bundle to the selected tag before it records a pin", async () => {
  const { run, root, git, sha } = await fixture();
  expect(await run()).toMatchObject({ tag: "v1.2.3", commit: sha });
  const args = readFileSync(join(root, "verify"), "utf8");
  expect(args).toContain("attestation verify manifest --repo PostHog/hedge --bundle manifest.sigstore.json");
  expect(args).toContain("--signer-workflow PostHog/hedge/.github/workflows/sign-stable.yml --signer-digest 8952e84cd52fd170c7740a00bdf653f0b9f3bbbb");
  expect(args).toContain("--source-ref refs/heads/main --source-digest " + sha + " --deny-self-hosted-runners");
  expect(await git("rev-parse", "HEAD")).toBe(sha);
  expect(await git("config", "--local", "hedge.release")).toBe("v1.2.3 " + sha);
});

test("malformed or mismatched manifests, rejected attestations and changed bytes leave HEAD unchanged", async () => {
  const { run, git, write, manifest, sha, old, signature, bundle } = await fixture();
  for (const line of ["", manifest.trim(), manifest + manifest, manifest.replace(" ", "  "), manifest.replace("stable", "nightly"), manifest.replace("v1.2.3", "v1.2.4"), manifest.replace(sha, old), manifest + "\0"]) {
    write(line);
    await expect(run()).rejects.toThrow("manifest");
    expect(await git("rev-parse", "HEAD")).toBe(old);
  }
  write(manifest);
  writeFileSync(signature, "");
  await expect(run()).rejects.toThrow("attestation");
  writeFileSync(signature, "fixture");
  writeFileSync(bundle, "changed");
  await expect(run()).rejects.toThrow("checksum");
  expect(await git("rev-parse", "HEAD")).toBe(old);
  await expect(git("config", "--local", "hedge.release")).rejects.toThrow();
});

test("an interrupted pin write restores the earlier checkout and a retry can finish", async () => {
  const { run, root, git, old, sha } = await fixture();
  const lock = join(root, "engine/.git/config.lock");
  writeFileSync(lock, "");
  await expect(run()).rejects.toThrow("git config");
  expect(await git("rev-parse", "HEAD")).toBe(old);
  await Bun.file(lock).delete();
  expect((await run()).commit).toBe(sha);
  expect(await git("rev-parse", "HEAD")).toBe(sha);
});

test("an empty or duplicate local pin cannot turn into a fresh install", async () => {
  const { run, git, old } = await fixture();
  await git("config", "hedge.release", "");
  await expect(run()).rejects.toThrow("Invalid local");
  await git("config", "--add", "hedge.release", "v1.2.0 " + old);
  await expect(run()).rejects.toThrow("Invalid local");
  expect(await git("rev-parse", "HEAD")).toBe(old);
});
