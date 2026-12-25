import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { spawnAsync } from "../src/testing/spawn.ts";

type Job = { if?: string; needs?: string[]; strategy?: { matrix: { shard: number[] } }; steps: { run?: string; env?: Record<string, string> }[] };
const { jobs } = Bun.YAML.parse(readFileSync(join(import.meta.dir, "../.github/workflows/ci.yml"), "utf8")) as { jobs: Record<string, Job> };

test("CI numbers its test shards from 1 without a gap, so every test file runs in one of them", () => {
  const { shard } = jobs.unit!.strategy!.matrix;
  expect(shard).toEqual(shard.map((_, index) => index + 1));
  expect(jobs.unit!.steps.at(-1)!.run).toEndWith("--shard=${{ matrix.shard }}/${{ strategy.job-total }}");
});

test("the required `test` check runs even when a shard fails, and fails unless every job it needs succeeded", async () => {
  const gate = jobs.test!;
  expect(gate.if).toBe("always()");
  expect(gate.needs).toEqual(["unit", "static"]);
  const [step] = gate.steps;
  expect(step!.env).toEqual({ RESULTS: "${{ join(needs.*.result, ' ') }}" });
  const exit = async (RESULTS: string) => (await spawnAsync(["bash", "-e", "-c", step!.run!], { env: { ...process.env, RESULTS } })).exitCode;
  expect(await exit("success success")).toBe(0);
  for (const results of ["failure success", "success failure", "cancelled success", "success skipped", "skipped skipped", "success", ""]) {
    expect(await exit(results)).not.toBe(0);
  }
});
