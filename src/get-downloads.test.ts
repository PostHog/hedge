import { describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getShHarness, repoRoot } from "./testing/get-sh.ts";

const { temp, engine, sandbox, profile, getSh } = getShHarness();

describe("get.sh downloads", () => {
  const curlCalls = (calls: string) => calls.split("\n").filter((call) => call.startsWith("curl "));

  test("tries a failed download again, and goes on when a later try works", () => {
    const box = sandbox("Linux");
    box.failDownloads("*gh_9.9.9_linux_amd64.tar.gz", 2);
    const result = getSh(box, ["--ref", "v0.1.0", "--install-only"]);
    expect(result.code).toBe(0);
    expect(existsSync(join(box.home, ".local/bin/gh"))).toBe(true);
    expect(curlCalls(result.calls).filter((call) => call.includes("gh_9.9.9_linux_amd64.tar.gz"))).toHaveLength(3);
    expect(result.calls.split("\n")).toEqual(expect.arrayContaining(["sleep 1", "sleep 2"]));
  });

  test("stops after three failed tries and names what it could not download", () => {
    const box = sandbox("Linux");
    box.failDownloads("*gh_9.9.9_linux_amd64.tar.gz", 99);
    const result = getSh(box, ["--ref", "v0.1.0", "--install-only"]);
    expect(result.code).toBe(1);
    expect(result.output).toContain("Hedge: could not download gh.");
    expect(curlCalls(result.calls).filter((call) => call.includes("gh_9.9.9_linux_amd64.tar.gz"))).toHaveLength(3);
  });

  test("gives up on a download that cannot connect or stalls, the T3 Code installer's too, and tries it again", () => {
    const box = sandbox("Linux");
    box.stallDownloads("*gh_9.9.9_linux_amd64.tar.gz", 1);
    box.stallDownloads("*/SHA256SUMS", 1);
    const result = getSh(box, ["--ref", "v0.1.0", "--install-only"]);
    expect(result.code).toBe(0);
    expect(result.calls).not.toContain("curl hangs on");
    expect(curlCalls(result.calls).filter((call) => call.includes("gh_9.9.9_linux_amd64.tar.gz"))).toHaveLength(2);
    expect(curlCalls(result.calls).filter((call) => call.includes("/SHA256SUMS"))).toHaveLength(2);
    expect(existsSync(join(box.home, ".local/bin/t3"))).toBe(true);
  });

  test("installs the newest T3 Code nightly from the releases feed, so the installer never asks the GitHub API", () => {
    const box = sandbox("Linux");
    const result = getSh(box, ["--ref", "v0.1.0", "--install-only"]);
    expect(result.code).toBe(0);
    expect(result.calls).toContain("t3 installer channel=nightly version=0.1.9-nightly.20990102.7\n");
  });

  test("lets the T3 Code installer find the nightly itself when the releases feed is down or names none", () => {
    const down = sandbox("Linux");
    down.failDownloads("*releases.atom", 99);
    const empty = sandbox("Linux", { releasesFeed: "<feed></feed>" });
    for (const box of [down, empty]) {
      const result = getSh(box, ["--ref", "v0.1.0", "--install-only"]);
      expect(result.code).toBe(0);
      expect(result.calls).toContain("t3 installer channel=nightly version=\n");
    }
  });

  test("runs the T3 Code installer again when it fails, up to three times", () => {
    const recovers = sandbox("Linux", { t3Failures: 2 });
    const recovered = getSh(recovers, ["--ref", "v0.1.0", "--install-only"]);
    expect(recovered.code).toBe(0);
    expect(recovered.calls.split("\n").filter((call) => call.startsWith("t3 installer"))).toHaveLength(3);
    expect(existsSync(join(recovers.home, ".local/bin/t3"))).toBe(true);

    const broken = sandbox("Linux", { t3Failures: 99 });
    const tmp = join(broken.root, "tmp");
    mkdirSync(tmp);
    const failed = getSh(broken, ["--ref", "v0.1.0", "--install-only"], { env: { TMPDIR: tmp } });
    expect(failed.code).toBe(1);
    expect(readdirSync(tmp).filter((name) => existsSync(join(tmp, name, "curl")))).toEqual([]);
    expect(failed.output).toContain("returned HTTP 403");
    expect(failed.output).toContain("Hedge: T3 Code did not install.");
    expect(failed.calls.split("\n").filter((call) => call.startsWith("t3 installer"))).toHaveLength(3);
  });
});

describe("get.sh with an existing engine directory", () => {
  test("refuses a directory that is not an engine, and an engine with local changes", () => {
    const box = sandbox("Linux");
    const engineDir = join(box.home, ".local/share/hedge/engine");
    mkdirSync(engineDir, { recursive: true });
    writeFileSync(join(engineDir, "notes.txt"), "mine\n");
    expect(getSh(box, ["--ref", "v0.1.0", "--profile", profile()])).toMatchObject({ code: 1, output: expect.stringContaining("holds files that are not a Hedge engine") });
    expect(readFileSync(join(engineDir, "notes.txt"), "utf8")).toBe("mine\n");

    const fresh = sandbox("Linux");
    expect(getSh(fresh, ["--ref", "v0.1.0", "--install-only"]).code).toBe(0);
    const installed = join(fresh.home, ".local/share/hedge/engine");
    writeFileSync(join(installed, "hedge"), "# my patch\n");
    expect(getSh(fresh, ["--ref", "v0.1.0", "--profile", profile()])).toMatchObject({ code: 1, output: expect.stringContaining("has local changes") });
    expect(readFileSync(join(installed, "hedge"), "utf8")).toBe("# my patch\n");
  });
});

describe("profile install.sh shim", () => {
  function shim(hedgeJson: string, curl: string) {
    const box = sandbox("Linux");
    const dir = temp.make("profile-");
    writeFileSync(join(dir, "hedge.json"), hedgeJson);
    cpSync(join(repoRoot, "templates/profile/install.sh"), join(dir, "install.sh"));
    writeFileSync(join(box.bin, "curl"), `#!/bin/sh\necho "curl $*" >> "${box.log}"\n${curl}\n`);
    const result = Bun.spawnSync(["sh", join(dir, "install.sh")], { cwd: box.home, env: { PATH: box.bin, HOME: box.home } });
    return { dir, code: result.exitCode, output: result.stderr.toString(), calls: existsSync(box.log) ? readFileSync(box.log, "utf8") : "" };
  }
  test("runs get.sh from the engine pin of compact JSON with the profile directory", () => {
    const json = '{"engine":{"repo":"PostHog/hedge","ref":"v0.1.0","channel":"release"},"sources":[{"name":"team","repo":"me/team","ref":"v9.0.0"}]}';
    const box = sandbox("Linux");
    const dir = temp.make("profile-");
    writeFileSync(join(dir, "hedge.json"), json);
    cpSync(join(repoRoot, "templates/profile/install.sh"), join(dir, "install.sh"));
    writeFileSync(join(box.bin, "curl"), `#!/bin/sh\necho "curl $*" >> "${box.log}"\nwhile [ $# -gt 1 ]; do [ "$1" = -o ] && out=$2; shift; done\necho 'echo "get.sh $*" >> "${box.log}"' > "$out"\n`);
    const result = Bun.spawnSync(["sh", join(dir, "install.sh")], { cwd: box.home, env: { PATH: box.bin, HOME: box.home } });
    expect(result.exitCode).toBe(0);
    const calls = readFileSync(box.log, "utf8");
    expect(calls).toContain("curl -fsSL https://raw.githubusercontent.com/PostHog/hedge/3eb9856d8dc12fc7968aac5da4f55fb79591c594/get.sh -o ");
    expect(calls).toContain(`get.sh --profile-ref v0.1.0 --profile ${dir}`);
  });

  test("a tracking profile takes stable even with a historical tag in its ref", () => {
    const json = '{"engine":{"repo":"PostHog/hedge","ref":"v1.0.0","channel":"track"}}';
    const result = shim(json, `printf '%s\\n' 'echo "$*" >&2' > "$4"`);
    expect(result.code).toBe(0);
    expect(result.output).toContain("--profile-ref stable --profile");
  });

  test("fails when the download fails or the pin is missing", () => {
    const failed = shim('{"engine":{"ref":"v0.1.0"}}', "exit 22");
    expect(failed).toMatchObject({ code: 1, output: expect.stringContaining("could not download") });
    expect(shim('{"engine":{"repo":"x"}}', "exit 0")).toMatchObject({ code: 1, output: expect.stringContaining("needs an engine ref") });
  });
});

test.each([["1.3.2", "stable"], ["1.2.9", "v1.1.0"], ["1.3.2-canary", "stable"], ["", "stable"]])("the bootstrap stops before verification with Bun %s and ref %s", (version, ref) => {
  const box = sandbox("Linux");
  box.stub("gh", "echo --deny-self-hosted-runners");
  box.stub("bun", `[ "$1" = --version ] && echo "${version}"`);
  const env = { HEDGE_ENGINE_REPO: "https://github.com/PostHog/hedge.git" };
  const result = getSh(box, ["--install-only", "--ref", ref], { env });
  expect(result).toMatchObject({ code: 1, output: expect.stringContaining("Bun 1.3.3 or newer") });
  expect(result.calls).not.toContain("/src/release.ts");
  expect(existsSync(join(box.home, ".local/share/hedge/engine/hedge"))).toBe(false);
});

test("the bootstrap installs a compatible GitHub CLI when the system version lacks signer digest checks", () => {
  const box = sandbox("Linux");
  box.stub("gh", "echo --bundle --signer-workflow --source-ref --source-digest --deny-self-hosted-runners");
  getSh(box, ["--install-only"], { env: { HEDGE_ENGINE_REPO: "https://github.com/PostHog/hedge.git" } });
  expect(existsSync(join(box.home, ".local/bin/gh"))).toBe(true);
});

test("the bootstrap rejects a substituted verifier before it can install any engine", () => {
  const box = sandbox("Linux");
  const env = { HEDGE_ENGINE_REPO: "https://github.com/PostHog/hedge.git" };
  box.stub("bun", '[ "$1" = --version ] && echo 1.3.3');
  box.stub("gh", "echo --bundle --signer-workflow --signer-digest --source-ref --source-digest --deny-self-hosted-runners");
  const revision = readFileSync(join(repoRoot, "get.sh"), "utf8").match(/engine_slug\/([a-f0-9]{40})\/src/)![1];
  const base = "https://raw.githubusercontent.com/PostHog/hedge/" + revision;
  box.serve(base + "/src/release.ts", join(repoRoot, "get.sh"));
  box.serve(base + "/src/lock.ts", join(repoRoot, "src/lock.ts"));
  const rejected = getSh(box, ["--install-only"], { env });
  expect(rejected).toMatchObject({ code: 1, output: expect.stringContaining("verifier checksum mismatch") });
  expect(existsSync(join(box.home, ".local/share/hedge/engine/hedge"))).toBe(false);
});

test("a second ref is ambiguous", () => {
  const box = sandbox("Linux");
  const env = { HEDGE_ENGINE_REPO: "https://github.com/PostHog/hedge.git" };
  const result = getSh(box, ["--ref", "main", "--ref", "stable"], { env });
  expect(result.code).toBe(1);
  expect(result.output.trim()).toBe("Hedge: Give --ref only once.");
  expect(result.calls).not.toContain("curl ");
  expect(existsSync(join(box.home, ".local/share/hedge/engine"))).toBe(false);
});

test("a remote fork cannot replace the bootstrap source", () => {
  const box = sandbox("Linux");
  const result = getSh(box, ["--install-only"], { env: { HEDGE_ENGINE_REPO: "https://example.invalid/engine.git" } });
  expect(result.code).toBe(1);
  expect(result.output.trim()).toBe("Hedge: Remote engine installs require verified PostHog/hedge releases.");
  expect(result.calls).not.toContain("curl ");
  expect(existsSync(join(box.home, ".local/share/hedge/engine"))).toBe(false);
});

test("the bootstrap leaves an unsupported user-installed GitHub CLI untouched", () => {
  const box = sandbox("Linux");
  const gh = join(box.home, ".local/bin/gh");
  mkdirSync(join(box.home, ".local/bin"), { recursive: true });
  const original = "#!/bin/sh\nexit 1\n";
  writeFileSync(gh, original, { mode: 0o755 });
  const result = getSh(box, ["--install-only"], { env: { HEDGE_ENGINE_REPO: "https://github.com/PostHog/hedge.git" } });
  expect(result).toMatchObject({ code: 1, output: expect.stringContaining("Upgrade ~/.local/bin/gh") });
  expect(readFileSync(gh, "utf8")).toBe(original);
});

test.each([["--ref", "v1.2.3"], ["--ref", "v1.0.0"], ["--profile-ref", "--profile-ref v1.0.0"]])("the bootstrap passes %s to the checked verifier as %s", (flag, selection) => {
  const box = sandbox("Linux");
  box.stub("bun", '[ "$1" = --version ] && { echo 1.3.3; exit 0; }; exit 1');
  box.stub("gh", "echo --bundle --signer-workflow --signer-digest --source-ref --source-digest --deny-self-hosted-runners");
  const revision = readFileSync(join(repoRoot, "get.sh"), "utf8").match(/engine_slug\/([a-f0-9]{40})\/src/)![1];
  for (const file of ["release.ts", "lock.ts"]) box.serve(`https://raw.githubusercontent.com/PostHog/hedge/${revision}/src/${file}`, join(repoRoot, "src", file));
  const result = getSh(box, ["--install-only", flag, selection.split(" ").at(-1)!], { env: { HEDGE_ENGINE_REPO: "https://github.com/PostHog/hedge.git" } });
  expect(result.calls).toContain(`/release.ts ${box.home}/.local/share/hedge/engine ${selection}\n`);
  expect(result.code).toBe(1);
});

test("the bootstrap refuses a profile floor combined with an exact version", () => {
  const result = getSh(sandbox("Linux"), ["--profile-ref", "v1.0.0", "--ref", "v2.0.0"]);
  expect(result.output.trim()).toBe("Hedge: Give --ref only once.");
  expect(result.calls).not.toContain("curl ");
});
