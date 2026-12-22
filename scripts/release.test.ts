import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDirs } from "../src/testing/git.ts";
import { spawnAsync } from "../src/testing/spawn.ts";

const temp = tempDirs();
afterEach(() => temp.cleanup());

const action = Bun.YAML.parse(readFileSync(join(import.meta.dir, "../.github/actions/publish/action.yml"), "utf8")) as { runs: { steps: { run?: string }[] } };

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
  expect(command).toEndWith("hedge.bundle manifest manifest.sigstore.json");
});
