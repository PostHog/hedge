import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gitEnv, spawnGit, tempDirs } from "../src/testing/git.ts";
import { spawnAsync } from "../src/testing/spawn.ts";

const temp = tempDirs();
afterEach(() => temp.cleanup());

async function engine() {
  const dir = temp.make("engine-");
  await spawnGit(dir, "init", "-q", "-b", "main");
  writeFileSync(join(dir, "hedge"), "released");
  await spawnGit(dir, "add", "hedge");
  await spawnGit(dir, "commit", "-qm", "engine");
  const commit = await spawnGit(dir, "rev-parse", "HEAD");
  const tagOnMain = async (tag: string) => {
    await spawnGit(dir, "tag", "-a", tag, "-m", tag);
    await spawnGit(dir, "update-ref", "refs/remotes/origin/main", "HEAD");
  };
  const out = join(dir, "release");
  const build = (channel: string, tag: string, sha = commit) =>
    spawnAsync(["bash", join(import.meta.dir, "package-release.sh"), channel, tag, sha, out], { cwd: dir, env: { ...gitEnv, HOME: dir } });
  return { build, commit, dir, out, tagOnMain };
}

test.each([["stable", "v1.2.3"], ["nightly", "nightly-202612140600"]])("a %s release ships the selected commit and its SHA-256", async (channel, tag) => {
  const { build, commit, dir, out, tagOnMain } = await engine();
  if (channel === "stable") await tagOnMain(tag);
  writeFileSync(join(dir, "hedge"), "uncommitted");
  expect(await build(channel, tag)).toMatchObject({ exitCode: 0 });
  const bundle = join(out, "hedge.bundle");
  const digest = createHash("sha256").update(readFileSync(bundle)).digest("hex");
  expect(readFileSync(join(out, "manifest"), "utf8")).toBe([channel, tag, commit, digest].join(" ") + "\n");
  const target = temp.make("install-");
  await spawnGit(target, "init", "-q");
  await spawnGit(target, "fetch", "-q", bundle, "HEAD");
  expect(await spawnGit(target, "rev-parse", "FETCH_HEAD")).toBe(commit);
  expect(await spawnGit(target, "show", "FETCH_HEAD:hedge")).toBe("released");
});

test("a release stops if the checked out commit differs from the approved commit", async () => {
  const { build, commit, dir, out } = await engine();
  await spawnGit(dir, "commit", "--allow-empty", "-qm", "another commit");
  expect(await build("stable", "v1.2.3", commit)).toMatchObject({ exitCode: 1, stderr: "The release commit does not match HEAD.\n" });
  expect(existsSync(out)).toBe(false);
});

test("stable and nightly tags belong to separate channels", async () => {
  const { build, out } = await engine();
  for (const [channel, tag] of [
    ["stable", "nightly-202612140600"], ["nightly", "v1.0.0"], ["track", "main"],
    ["stable", "v01.0.0"], ["stable", "v1.2.3\n"], ["stable", ""], ["nightly", "nightly-latest"],
  ] as const) {
    expect(await build(channel, tag)).toMatchObject({ exitCode: 1, stderr: "Invalid release channel or tag.\n" });
    expect(existsSync(out)).toBe(false);
  }
});

test("a shallow checkout cannot publish a bundle that needs missing history", async () => {
  const { dir, out, build } = await engine();
  await spawnGit(dir, "commit", "--allow-empty", "-qm", "next");
  await spawnGit(dir, "fetch", "-q", "--depth=1", "file://" + dir, "HEAD");
  expect(await build("stable", "v1.2.3", await spawnGit(dir, "rev-parse", "HEAD"))).toMatchObject({
    exitCode: 1,
    stderr: "The release needs a full checkout.\n",
  });
  expect(existsSync(out)).toBe(false);
});

test("a second nightly for the same commit skips publishing", async () => {
  const { dir, out, build, tagOnMain } = await engine();
  await spawnGit(dir, "tag", "nightly-202612140000");
  expect(await build("nightly", "nightly-202612140600")).toMatchObject({ exitCode: 0 });
  expect(existsSync(out)).toBe(false);
  await tagOnMain("v1.2.3");
  expect(await build("stable", "v1.2.3")).toMatchObject({ exitCode: 0 });
});

test("a stable release needs its tag on the release commit, and that commit on main", async () => {
  const { commit, dir, out, build, tagOnMain } = await engine();
  expect(await build("stable", "v1.2.3")).toMatchObject({ exitCode: 1, stderr: "Release tag v1.2.3 does not point at the release commit.\n" });
  await tagOnMain("v1.2.3");
  await spawnGit(dir, "commit", "--allow-empty", "-qm", "not merged");
  const unmerged = await spawnGit(dir, "rev-parse", "HEAD");
  expect(await build("stable", "v1.2.3", unmerged)).toMatchObject({ exitCode: 1, stderr: "Release tag v1.2.3 does not point at the release commit.\n" });
  await spawnGit(dir, "tag", "v1.2.4");
  expect(await build("stable", "v1.2.4", unmerged)).toMatchObject({ exitCode: 1, stderr: "The release commit is not on main.\n" });
  expect(existsSync(out)).toBe(false);
  await spawnGit(dir, "checkout", "-q", commit);
  expect(await build("stable", "v1.2.3")).toMatchObject({ exitCode: 0 });
});
