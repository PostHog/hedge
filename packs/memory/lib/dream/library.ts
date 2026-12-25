import { lstatSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { relative } from "node:path";
import { markdownFiles } from "./budget.ts";
import { redactCredentials } from "./redact.ts";

// A linked note could show a model a file from outside the memory.
export const notesForModels = (root: string) => new Map(markdownFiles(root).filter((path) => lstatSync(path).isFile())
  .map((path) => [relative(root, path), redactCredentials(readFileSync(path, "utf8"))]));

export function writeWhole(path: string, value: unknown) {
  writeFileSync(`${path}.tmp`, JSON.stringify(value), { mode: 0o600 });
  renameSync(`${path}.tmp`, path);
}

// It settles every started call before it throws: the CLI exits on a failure, and a model it left behind would run on.
export async function pool<Item, Out>(jobs: number, items: Item[], work: (item: Item) => Promise<Out>): Promise<Out[]> {
  const out: Out[] = [];
  const failures: unknown[] = [];
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(jobs, items.length) }, async () => {
    while (next < items.length && !failures.length) {
      const at = next++;
      try {
        out[at] = await work(items[at]!);
      } catch (error) {
        failures.push(error);
      }
    }
  }));
  if (failures.length) throw failures[0];
  return out;
}
