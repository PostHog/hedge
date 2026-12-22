import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git, tempDirs } from "../src/testing/git.ts";
import { spawnAsync } from "../src/testing/spawn.ts";

const temp = tempDirs();
afterEach(() => temp.cleanup());

const action = Bun.YAML.parse(readFileSync(join(import.meta.dir, "../.github/actions/publish/action.yml"), "utf8")) as { runs: { steps: { run?: string }[] } };

test("CI rejects a signer that would disappear when the pull request is squashed", async () => {
  const dir = temp.make("signer-");
  mkdirSync(join(dir, ".github/workflows"), { recursive: true });
  mkdirSync(join(dir, "src"));
  git(dir, "init", "-q", "-b", "main");
  git(dir, "commit", "-qm", "base", "--allow-empty");
  git(dir, "update-ref", "refs/remotes/origin/main", "HEAD");
  git(dir, "commit", "-qm", "proposed signer", "--allow-empty");
  const pin = git(dir, "rev-parse", "HEAD");
  writeFileSync(join(dir, ".github/workflows/release.yml"), ["stable", "nightly"].map(channel => `    uses: PostHog/hedge/.github/workflows/sign-${channel}.yml@${pin}\n`).join(""));
  writeFileSync(join(dir, "src/release.ts"), `const signer = "${pin}";\n`);
  const ci = Bun.YAML.parse(readFileSync(join(import.meta.dir, "../.github/workflows/ci.yml"), "utf8")) as { jobs: { privacy: { steps: { name?: string; run: string }[] } } };
  const script = ci.jobs.privacy.steps.find(step => step.name?.includes("one signer on main"))!.run;
  const check = () => spawnAsync(["bash", "-eo", "pipefail", "-c", script], { cwd: dir });
  expect((await check()).exitCode).toBe(1);
  git(dir, "update-ref", "refs/remotes/origin/main", "HEAD");
  expect((await check()).exitCode).toBe(0);
});

test.each(["stable", "nightly"])("the %s publish step checks provenance before it can create a release", async (channel) => {
  const dir = temp.make("publisher-");
  const tag = channel === "stable" ? "v1.2.3" : "nightly-202612140600";
  const ref = channel === "stable" ? `refs/tags/${tag}` : "refs/heads/main";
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
  expect(command).toStartWith(`release create ${tag} --repo PostHog/hedge`);
  expect(command.includes("--verify-tag")).toBe(channel === "stable");
  expect(command.includes("--target source")).toBe(channel === "nightly");
  expect(command.includes("--prerelease --latest=false")).toBe(channel === "nightly");
  const flags = channel === "stable" ? "--verify-tag --notes Stable" : "--target source --prerelease --latest=false --notes Nightly";
  expect(command).toEndWith(`${flags} build of source manifest manifest.sigstore.json`);
});
