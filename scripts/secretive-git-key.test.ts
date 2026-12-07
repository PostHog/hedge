import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const script = resolve(import.meta.dir, "secretive-git-key.sh");
const directories: string[] = [];
afterEach(() => directories.splice(0).forEach((path) => rmSync(path, { recursive: true, force: true })));

function run(args: string[]) {
  const bin = mkdtempSync(join(tmpdir(), "hedge-secretive-bin-"));
  directories.push(bin);
  for (const tool of ["ssh", "ssh-keygen"]) {
    writeFileSync(join(bin, tool), `#!/bin/sh\necho "${tool} $* agent=$SSH_AUTH_SOCK secretive=$HEDGE_SECRETIVE_AGENT" > "$FAKE_LOG"\n`);
    chmodSync(join(bin, tool), 0o755);
  }
  const log = join(bin, "log");
  Bun.spawnSync(["sh", script, ...args], { env: { PATH: `${bin}:${process.env.PATH}`, HOME: "/Users/a b", SSH_AUTH_SOCK: "/session.sock", FAKE_LOG: log } });
  return readFileSync(log, "utf8").trim();
}

test("GitHub ssh uses the Secretive socket while the session agent stays for proxies, other hosts and signing", () => {
  const socket = "/Users/a b/Library/Containers/com.maxgoedjen.Secretive.SecretAgent/Data/socket.ssh";
  expect(run(["ssh", "-o", "SendEnv=GIT_PROTOCOL", "git@github.com", "git-upload-pack 'o/r.git'"])).toBe(
    `ssh -o IdentityAgent=\${HEDGE_SECRETIVE_AGENT} -o IdentitiesOnly=yes -i /Users/a b/.config/hedge/secretive-key.pub -o SendEnv=GIT_PROTOCOL git@github.com git-upload-pack 'o/r.git' agent=/session.sock secretive=${socket}`,
  );
  expect(run(["ssh", "git@example.com", "git-upload-pack 'r.git'"])).toBe("ssh git@example.com git-upload-pack 'r.git' agent=/session.sock secretive=");
  expect(run(["-Y", "sign", "-n", "git", "-f", "key.pub", "buffer"])).toBe(`ssh-keygen -Y sign -n git -f key.pub buffer agent=${socket} secretive=`);
});
