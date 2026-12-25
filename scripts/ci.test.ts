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
    // Each call prints the next line of `answers`, and the last one again after that.
    writeFileSync(join(bin, "gh"), 'n=$(cat "$DIR/n" 2>/dev/null || echo 1); echo $((n + 1)) >"$DIR/n"\n[ "$n" -le "$(wc -l <"$DIR/answers")" ] || n=$(wc -l <"$DIR/answers")\nsed -n "${n}p" "$DIR/answers"\n');
    writeFileSync(join(bin, "sleep"), ":\n");
    for (const name of ["gh", "sleep"]) {
      writeFileSync(join(bin, name), "#!/bin/sh\n" + readFileSync(join(bin, name), "utf8"));
      chmodSync(join(bin, name), 0o755);
    }
    const exit = async (...answers: string[]) => {
      rmSync(join(bin, "n"), { force: true });
      writeFileSync(join(bin, "answers"), answers.join("\n") + "\n");
      const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, DIR: bin };
      return (await spawnAsync(["timeout", "5", "bash", "-e", "-c", gate.steps.at(-1)!.run!], { env })).exitCode;
    };
    const seven = "success ".repeat(7);
    expect(await exit("", `running ${seven}`.trim(), `${seven}success`)).toBe(0);
    for (const last of ["failure", "cancelled", "skipped", "timed_out"]) expect(await exit([last, ...seven.trim().split(" ")].sort().join(" "))).toBe(1);
    // Seven shards are not eight: the gate keeps waiting until the job's own time limit.
    expect(await exit(seven.trim())).toBe(124);
  } finally {
    rmSync(bin, { recursive: true });
  }
}, 15_000);
