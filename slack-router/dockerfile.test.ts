import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const transpiler = new Bun.Transpiler({ loader: "ts" });
const importsOf = (file: string) => transpiler.scanImports(readFileSync(join(import.meta.dir, file), "utf8")).map((entry) => entry.path);

function reachableFrom(entry: string) {
  const reached = new Set<string>();
  const outside: string[] = [];
  const visit = (file: string) => {
    if (reached.has(file)) return;
    reached.add(file);
    for (const path of importsOf(file)) {
      if (path.startsWith("../")) outside.push(`${file} -> ${path}`);
      else if (path.startsWith("./")) visit(path.slice(2));
    }
  };
  visit(entry);
  return { reached: [...reached].sort(), outside };
}

test("the image copies exactly the files main.ts reaches, and none of them reaches outside the folder", () => {
  const copyLine = readFileSync(join(import.meta.dir, "Dockerfile"), "utf8").split("\n").find((line) => line.startsWith("COPY ")) ?? "";
  const copied = copyLine.split(" ").slice(1, -1).sort();
  expect(reachableFrom("main.ts")).toEqual({ reached: copied, outside: [] });
});
