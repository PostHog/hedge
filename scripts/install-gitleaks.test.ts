import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnAsync } from "../src/testing/spawn.ts";

const script = resolve(import.meta.dir, "install-gitleaks.sh");
const directories: string[] = [];
afterEach(() => directories.splice(0).forEach((path) => rmSync(path, { recursive: true, force: true })));

function tempDir(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  directories.push(dir);
  return dir;
}

async function install(os: string, machine: string, githubFails = 0) {
  const bin = tempDir("hedge-gitleaks-bin-");
  const tools: Record<string, string> = {
    uname: `[ "$1" = -s ] && echo ${os} || echo ${machine}`,
    curl: [
      `echo "$(cat "${bin}/clock" 2>/dev/null || echo 0)" >> "${bin}/requests"`,
      `tries=$(cat "${bin}/tries" 2>/dev/null || echo 0)`,
      `echo $((tries + 1)) > "${bin}/tries"`,
      `if [ "$tries" -lt ${githubFails} ]; then echo "curl: (22) The requested URL returned error: 618" >&2; exit 22; fi`,
      'while [ $# -gt 0 ]; do [ "$1" = -o ] && echo tampered > "$2"; shift; done',
    ].join("\n"),
    sleep: `echo $(($(cat "${bin}/clock" 2>/dev/null || echo 0) + $1)) > "${bin}/clock"`,
  };
  for (const [name, body] of Object.entries(tools)) {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  }
  const target = join(tempDir("hedge-gitleaks-target-"), "bin");
  const child = await spawnAsync(["sh", script, target], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
  const requestedAt = existsSync(join(bin, "requests")) ? readFileSync(join(bin, "requests"), "utf8").trim().split("\n").map(Number) : [];
  return { code: child.exitCode, error: child.stderr, installed: existsSync(join(target, "gitleaks")), requestedAt };
}

test.each([
  ["Linux", "x86_64", "linux_x64"],
  ["Linux", "aarch64", "linux_arm64"],
  ["Darwin", "x86_64", "darwin_x64"],
  ["Darwin", "arm64", "darwin_arm64"],
])("on %s %s it checks the %s build and refuses a download that fails the checksum", async (os, machine, platform) => {
  expect(await install(os, machine)).toEqual({
    code: 1,
    error: `install-gitleaks: checksum mismatch for gitleaks_8.21.2_${platform}.tar.gz.\n`,
    installed: false,
    requestedAt: [0],
  });
});

test("refuses a machine without a pinned build", async () => {
  expect(await install("Linux", "riscv64")).toEqual({
    code: 1,
    error: "install-gitleaks: no pinned gitleaks build for Linux riscv64.\n",
    installed: false,
    requestedAt: [],
  });
});

test("rides out GitHub errors and still checks the download", async () => {
  expect(await install("Linux", "x86_64", 3)).toEqual({
    code: 1,
    error: `${"curl: (22) The requested URL returned error: 618\n".repeat(3)}install-gitleaks: checksum mismatch for gitleaks_8.21.2_linux_x64.tar.gz.\n`,
    installed: false,
    requestedAt: [0, 2, 6, 14],
  });
});

test("gives up after the fourth GitHub error", async () => {
  expect(await install("Linux", "x86_64", 4)).toEqual({
    code: 1,
    error: `${"curl: (22) The requested URL returned error: 618\n".repeat(4)}install-gitleaks: could not download gitleaks_8.21.2_linux_x64.tar.gz.\n`,
    installed: false,
    requestedAt: [0, 2, 6, 14],
  });
});
