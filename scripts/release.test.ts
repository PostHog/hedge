import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gitEnv, spawnGit, tempDirs } from "../src/testing/git.ts";
import { spawnAsync } from "../src/testing/spawn.ts";

const temp = tempDirs();
afterEach(() => temp.cleanup());

const action = Bun.YAML.parse(readFileSync(join(import.meta.dir, "../.github/actions/publish/action.yml"), "utf8")) as { runs: { steps: { run?: string }[] } };

test("cutover requires every pin in the installed history even when a release tag contains it", async () => {
  const ci = Bun.YAML.parse(readFileSync(join(import.meta.dir, "../.github/workflows/ci.yml"), "utf8")) as { jobs: { "verify-cutover": { steps: { run?: string }[] } } };
  const dir = temp.make("cutover-");
  const git = (...args: string[]) => spawnGit(dir, ...args);
  await git("init", "-q");
  await git("commit", "-qm", "candidate", "--allow-empty");
  const candidate = await git("rev-parse", "HEAD");
  await git("commit", "-qm", "unrelated to installed history", "--allow-empty");
  const outside = await git("rev-parse", "HEAD");
  await git("tag", "v1.1.0");
  writeFileSync(join(dir, "bun"), `#!/bin/sh
set -e
git -C "$4" fetch -q "$HOME" refs/tags/v1.1.0:refs/tags/v1.1.0
git -C "$4" checkout -q --detach "$CANDIDATE"
git -C "$4" config --local hedge.release "v1.1.0 $CANDIDATE"
`, { mode: 0o755 });
  const run = (pins: string[]) => spawnAsync(["bash", "-eo", "pipefail", "-c", ci.jobs["verify-cutover"].steps.at(-1)!.run!], {
    cwd: dir,
    env: { ...gitEnv, HOME: dir, TMPDIR: dir, PATH: dir + ":" + process.env.PATH, CANDIDATE: candidate, PINS: pins.join(" ") },
  });
  expect((await run([candidate, candidate, candidate, candidate])).exitCode).toBe(0);
  expect((await run([])).exitCode).not.toBe(0);
  expect((await run([candidate, candidate, candidate, outside])).exitCode).not.toBe(0);
});

test.each([["stable", "v1.1.0", "first-stable"], ["stable", "v1.2.3", "main"], ["nightly", "nightly-202612140600", "main"]])("the %s publish step checks provenance for %s before it can create a release", async (channel, tag, branch) => {
  const dir = temp.make("publisher-");
  const ref = "refs/heads/" + branch;
  const release = join(dir, "release");
  mkdirSync(release);
  const bundle = join(dir, "attestation");
  writeFileSync(bundle, "signed");
  writeFileSync(join(dir, "gh"), `#!/bin/sh
case "$1 $2" in
  "attestation verify") echo "$*" > verified; exit "$STATUS" ;;
  "release create") echo "$*" > published ;;
  *) exit 2 ;;
esac
`, { mode: 0o755 });
  const run = (status: number) => spawnAsync(["bash", "-eo", "pipefail", "-c", action.runs.steps.at(-1)!.run!], {
    cwd: dir,
    env: { HOME: dir, PATH: dir + ":" + process.env.PATH, RUNNER_TEMP: dir, CHANNEL: channel, TAG: tag, GITHUB_SHA: "source", GITHUB_REF: ref, SIGNER: "signer", BUNDLE: bundle, STATUS: String(status) },
  });
  expect((await run(1)).exitCode).toBe(1);
  expect(existsSync(join(release, "published"))).toBe(false);
  expect(readFileSync(join(release, "verified"), "utf8").trim()).toBe(`attestation verify manifest --repo PostHog/hedge --bundle manifest.sigstore.json --signer-workflow PostHog/hedge/.github/workflows/sign-${channel}.yml --signer-digest signer --source-ref ${ref} --source-digest source --deny-self-hosted-runners`);
  expect((await run(0)).exitCode).toBe(0);
  const command = readFileSync(join(release, "published"), "utf8").trim();
  expect(command).toStartWith(`release create ${tag} --repo PostHog/hedge --target source`);
  expect(command.includes("--prerelease --latest=false")).toBe(channel === "nightly");
  expect(command).toEndWith("hedge.bundle manifest manifest.sigstore.json");
});
