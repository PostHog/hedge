import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnAsync } from "../src/testing/spawn.ts";

type Job = { name?: string; if?: string; needs?: string[]; "continue-on-error"?: boolean; strategy?: { matrix: Record<string, number[]> }; steps: { run?: string }[] };
const { jobs } = Bun.YAML.parse(readFileSync(join(import.meta.dir, "../.github/workflows/ci.yml"), "utf8")) as { jobs: Record<string, Job> };

test("CI runs the eight shards of the suite, each on its own runner", () => {
  expect(jobs.unit!.strategy!.matrix).toEqual({ shard: [1, 2, 3, 4, 5, 6, 7, 8] });
  expect(jobs.unit!.steps.at(-1)!.run).toEndWith("--shard=${{ matrix.shard }}/${{ strategy.job-total }}");
});

test("the required `test` check starts with the run and passes only when all eight shards did", async () => {
  const gate = jobs.test!;
  expect([gate.name, gate.if, gate.needs, gate["continue-on-error"]]).toEqual([undefined, undefined, undefined, undefined]);
  const bin = mkdtempSync(join(tmpdir(), "gate-"));
  try {
    // `gh` prints the next line of `answers` and fails on an empty one. `sleep` ends the script with 99 after the last line.
    const calls = '$(($(wc -l <"$DIR/calls")))';
    writeFileSync(join(bin, "gh"), `#!/bin/sh\necho >>"$DIR/calls"\nline=$(sed -n "${calls}p" "$DIR/answers")\n[ -n "$line" ] && echo "$line"\n`);
    writeFileSync(join(bin, "sleep"), `#!/bin/sh\n[ "${calls}" -lt "$(($(wc -l <"$DIR/answers")))" ] || exit 99\n`);
    for (const name of ["gh", "sleep"]) chmodSync(join(bin, name), 0o755);
    const exit = async (...answers: string[]) => {
      rmSync(join(bin, "calls"), { force: true });
      writeFileSync(join(bin, "answers"), answers.join("\n") + "\n");
      const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, DIR: bin };
      return (await spawnAsync(["bash", "-e", "-c", gate.steps.at(-1)!.run!], { env })).exitCode;
    };
    const seven = Array(7).fill("success");
    const eight = [...seven, "success"].join(" ");
    expect(await exit("", ["running", ...seven].join(" "), eight)).toBe(0);
    for (const last of ["failure", "cancelled", "skipped", "timed_out"]) expect(await exit([last, ...seven].sort().join(" "))).toBe(1);
    // An API error, a missing shard and a running shard keep the gate waiting.
    for (const waiting of ["", seven.join(" "), ["running", ...seven].join(" ")]) expect(await exit(waiting)).toBe(99);
  } finally {
    rmSync(bin, { recursive: true });
  }
});
