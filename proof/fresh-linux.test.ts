import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnAsync } from "../src/testing/spawn.ts";

// cp -t is GNU, like the Linux machines the proof runs on.
test.if(process.platform === "linux")("the proof's skeleton takes files but no directory or FIFO, and a failed copy stops the script", async () => {
  const [line] = readFileSync(join(import.meta.dir, "fresh-linux.sh"), "utf8").match(/^find \/etc\/skel .*$/m)!;
  const dir = mkdtempSync(join(tmpdir(), "skel dir-"));
  try {
    mkdirSync(join(dir, "etc/toolchain"), { recursive: true });
    mkdirSync(join(dir, "skel"));
    writeFileSync(join(dir, "etc/.profile"), "x\n");
    expect((await spawnAsync(["mkfifo", join(dir, "etc/.pipe")])).exitCode).toBe(0);
    const copy = async (skel: string) =>
      (await spawnAsync(["timeout", "5", "sh", "-euc", line.replace("/etc/skel", '"$source"') + "\ntrue"], { env: { ...process.env, source: join(dir, "etc"), skel } })).exitCode;
    expect(await copy(join(dir, "skel"))).toBe(0);
    expect(readdirSync(join(dir, "skel"))).toEqual([".profile"]);
    expect(await copy(join(dir, "missing"))).not.toBe(0);
  } finally {
    rmSync(dir, { recursive: true });
  }
});
