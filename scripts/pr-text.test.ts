import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

type Job = { name?: string; if?: string; needs?: string; uses?: string };
type Workflow = { on: { pull_request: { types: string[] } | null }; jobs: Record<string, Job> };
const read = (name: string) => Bun.YAML.parse(readFileSync(join(import.meta.dir, "../.github/workflows", name), "utf8")) as Workflow;

test("an edit of a pull request's text scans the text and leaves the tests of its commit alone", () => {
  expect(read("ci.yml").on.pull_request).toBeNull();
  const { on, jobs } = read("pr-text.yml");
  expect(on.pull_request!.types).toEqual(["opened", "synchronize", "reopened", "edited"]);
  expect(jobs.text!.if).toBeUndefined();
});

test("a new base runs the whole CI again and reports as `test`, a name no skipped job here may carry", () => {
  const { "new-base": ci, "new-base-gate": gate, ...rest } = read("pr-text.yml").jobs;
  expect(Object.keys(rest)).toEqual(["text"]);
  expect(ci).toMatchObject({ if: "github.event.changes.base != null", uses: "./.github/workflows/ci.yml" });
  expect(gate).toMatchObject({
    name: "${{ github.event.changes.base != null && 'test' || 'new-base-gate' }}",
    if: "always() && github.event.changes.base != null",
    needs: "new-base",
  });
});
