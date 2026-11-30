import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const check = join(import.meta.dir, "..", "proof", "launchd-run.sh");
const label = "dev.hedge.worktree-prune";
const noProfile = "hedge: no profile on this machine. Run get.sh, or pass --profile <dir>.\n";
const dirs: string[] = [];

type Read = { code?: number; text: string };

const status = (runs: number, lastExit: string, extra = "") => ({ text: `gui/501/${label} = {\n\tstate = not running\n\truns = ${runs}\n\tlast exit code = ${lastExit}\n${extra}}\n` });

function launchdRun(reads: Read[], log = "") {
  const dir = mkdtempSync(join(tmpdir(), "hedge-launchd-run-"));
  dirs.push(dir);
  const bin = join(dir, "bin");
  const marker = join(dir, "worktree-prune.log");
  mkdirSync(bin);
  reads.forEach((read, index) => {
    writeFileSync(join(dir, `print.${index + 1}`), read.text);
    writeFileSync(join(dir, `print.${index + 1}.code`), String(read.code ?? 0));
  });
  writeFileSync(join(dir, "log"), log);
  writeFileSync(join(dir, "count"), "0");
  const stub = (name: string, body: string) => {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  stub("sleep", "exit 0");
  stub("launchctl", `dir='${dir}'
case "$1" in
  kickstart) [ "$2" = "gui/501/${label}" ] || exit 1; cat "$dir/log" > '${marker}' ;;
  print)
    [ "$2" = "gui/501/${label}" ] || exit 113
    n=$(($(cat "$dir/count") + 1)); echo "$n" > "$dir/count"
    [ -e "$dir/print.$n" ] || n=${reads.length}
    cat "$dir/print.$n"; exit "$(cat "$dir/print.$n.code")" ;;
  *) exit 1 ;;
esac`);
  const result = Bun.spawnSync(["sh", check, "gui/501", label, marker], { env: { PATH: `${bin}:/usr/bin:/bin`, HEDGE_PROOF_LAUNCHD_WAIT: "3" } });
  const [said = "", ...report] = result.stdout.toString().split("\n");
  return { code: result.exitCode, verdict: result.exitCode === 0 ? "PASS" : "FAIL", said, report: report.join("\n") };
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("the fresh-Mac proof's launchd run check", () => {
  test("passes a run that ends with exit 0", () => {
    const run = launchdRun([status(8, "0"), status(9, "0")], "Done: 0 removed\n");
    expect(run).toEqual({ code: 0, verdict: "PASS", said: `launchd ran ${label} (runs 8 to 9, last exit 0)`, report: "" });
  });

  test("passes a run that ends with exit 1 when the job logged that the machine has no profile", () => {
    const run = launchdRun([status(8, "0"), status(9, "1")], noProfile);
    expect(run.verdict).toBe("PASS");
    expect(run.said).toBe(`launchd ran ${label} (runs 8 to 9, last exit 1, no profile on this machine)`);
  });

  test("fails a run that ends with exit 1 without the no-profile line", () => {
    const run = launchdRun([status(8, "0"), status(9, "1")], "hedge: something else broke\n");
    expect(run.verdict).toBe("FAIL");
    expect(run.said).toBe(`launchd ran ${label}, but it ended with exit 1 and its log does not say "no profile on this machine"`);
    expect(run.report).toBe(`   launchd status of ${label}:\n     state = not running\n     runs = 9\n     last exit code = 1\n   its log: 28 bytes\n`);
  });

  for (const [why, read] of [
    ["a crash with SIGSEGV", status(9, "0", "\tlast terminating signal = Segmentation fault: 11\n")],
    ["exit 139", status(9, "139")],
    ["exit 2", status(9, "2")],
    ["no exit yet", status(9, "(never exited)")],
  ] as const) {
    test(`fails a run that ends with ${why}`, () => {
      const run = launchdRun([status(8, "0"), read], noProfile);
      expect(run.verdict).toBe("FAIL");
      expect(run.said).toStartWith(`launchd ran ${label}, but it ended with `);
    });
  }

  test("fails when the status read before the kickstart fails, even when that read printed a run count", () => {
    const run = launchdRun([{ code: 5, text: "\truns = 7\n" }, status(8, "0")], "Done\n");
    expect(run.verdict).toBe("FAIL");
    expect(run.said).toBe(`launchctl print gui/501/${label} failed before the kickstart, so the proof has no run count to compare`);
  });

  test("fails when every status read after the kickstart fails, even when they print a new run count", () => {
    const run = launchdRun([status(8, "0"), { code: 5, text: "\tstate = not running\n\truns = 9\n\tlast exit code = 0\n" }], "Done\n");
    expect(run.verdict).toBe("FAIL");
    expect(run.said).toBe(`launchctl print gui/501/${label} failed after the kickstart, so the proof cannot tell how the run ended`);
  });

  test("waits past a read taken while launchd spawns the job, which still shows the last run's exit", () => {
    const spawning = { text: `gui/501/${label} = {\n\tstate = spawn scheduled\n\truns = 9\n\tlast exit code = 1\n}\n` };
    const run = launchdRun([status(8, "1"), spawning, status(9, "0")], "Done: 0 removed\n");
    expect(run).toEqual({ code: 0, verdict: "PASS", said: `launchd ran ${label} (runs 8 to 9, last exit 0)`, report: "" });
  });

  test("fails a run that has not ended when the wait is over", () => {
    const run = launchdRun([status(8, "0"), { text: `gui/501/${label} = {\n\tstate = spawn scheduled\n\truns = 9\n\tlast exit code = 0\n}\n` }], "");
    expect(run.verdict).toBe("FAIL");
    expect(run.said).toBe(`launchd did not run ${label} to its end (runs 8 to 9, marker present, state: spawn scheduled)`);
  });

  test("fails when the run count stays where it was", () => {
    const run = launchdRun([status(8, "0"), status(8, "0")], "Done\n");
    expect(run.verdict).toBe("FAIL");
    expect(run.said).toBe(`launchd did not run ${label} to its end (runs 8 to 8, marker present, state: not running)`);
  });
});
