import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnAsync } from "../src/testing/spawn.ts";

type Step = { name?: string; run?: string; uses?: string };
type Job = { name?: string; if?: string; needs?: string; uses?: string; steps: Step[] };
type Workflow = { on: { pull_request: { types: string[] } | null }; jobs: Record<string, Job> };
const read = (name: string) => Bun.YAML.parse(readFileSync(join(import.meta.dir, "../.github/workflows", name), "utf8")) as Workflow;

test("an edit of a pull request's text starts the text scan and not the tests of its commit", () => {
  expect(read("ci.yml").on.pull_request).toBeNull();
  const { on, jobs } = read("pr-text.yml");
  expect(on.pull_request!.types).toEqual(["opened", "synchronize", "reopened", "edited"]);
  expect(jobs.text!.if).toBeUndefined();
});

test("the text scan gets the title and the body, and fails when the scanner does", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pr-text-"));
  try {
    mkdirSync(join(dir, "scripts"));
    writeFileSync(join(dir, "scripts/privacy-scan.sh"), "[ \"$1\" = --text ] || exit 9\ncat >seen\n! grep -q denied seen\n");
    const scan = async (pull_request: object) => {
      writeFileSync(join(dir, "event.json"), JSON.stringify({ pull_request }));
      const env = { ...process.env, GITHUB_EVENT_PATH: join(dir, "event.json"), RUNNER_TEMP: dir };
      return (await spawnAsync(["bash", "-e", "-c", read("pr-text.yml").jobs.text!.steps.at(-1)!.run!], { cwd: dir, env })).exitCode;
    };
    expect(await scan({ title: "A title", body: "A body" })).toBe(0);
    expect(readFileSync(join(dir, "seen"), "utf8")).toBe("A title\nA body\n");
    expect(await scan({ title: "denied", body: null })).not.toBe(0);
    expect(await scan({ title: "A title", body: "denied" })).not.toBe(0);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test("a new base runs the whole CI again, with the required `test` pending from the start", () => {
  const { text, "new-base": ci, "new-base-test": retest, ...rest } = read("pr-text.yml").jobs;
  expect([Object.keys(rest), text!.name, ci!.name]).toEqual([[], undefined, undefined]);
  expect(ci).toMatchObject({ if: "github.event.changes.base != null", uses: "./.github/workflows/ci.yml" });
  expect(retest).toMatchObject({ name: "${{ github.event.changes.base && 'test' }}", if: "github.event.changes.base != null" });
  expect(retest!.needs).toBeUndefined();
  // The same steps as in ci.yml, with the suite in one piece and no shards to wait for.
  const { unit, test: gate } = read("ci.yml").jobs;
  const whole = unit!.steps.map((step) => (step.run ? { ...step, run: step.run.replace(/ --shard=.*/, "") } : step));
  expect(retest!.steps).toEqual([...whole, ...gate!.steps.slice(0, -1).filter((step) => !whole.some((other) => Bun.deepEquals(other, step)))]);
});
