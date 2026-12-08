import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const transpiler = new Bun.Transpiler({ loader: "ts" });
const read = (file: string) => readFileSync(join(import.meta.dir, file), "utf8");
const importsOf = (file: string) => transpiler.scanImports(read(file)).map((entry) => entry.path);
const isBuiltIn = (path: string) => path.startsWith("node:") || path === "bun";

function reachableFrom(entry: string) {
  const reached = new Set<string>();
  const outside: string[] = [];
  const visit = (file: string) => {
    if (reached.has(file)) return;
    reached.add(file);
    for (const path of importsOf(file)) {
      if (path.startsWith("./") && !path.slice(2).includes("/")) visit(path.slice(2));
      else if (!isBuiltIn(path)) outside.push(`${file} -> ${path}`);
    }
  };
  visit(entry);
  return { reached: [...reached].sort(), outside };
}

test("the image copies exactly the files main.ts reaches into its work folder, none of them imports anything but built-ins and its neighbours, and the smoke test expects the same files", () => {
  const copies = read("Dockerfile").split("\n").filter((line) => /^\s*COPY\b/i.test(line));
  expect(copies).toHaveLength(1);
  const copy = copies[0]?.trim().split(/\s+/).slice(1) ?? [];
  const smokeList = JSON.parse(/const runtimeModules = (\[[^\]]*\]);/.exec(read("smoke.ts"))?.[1] ?? "[]") as string[];
  expect(copy.at(-1)).toBe("./");
  expect(reachableFrom("main.ts")).toEqual({ reached: copy.slice(0, -1).sort(), outside: [] });
  expect(smokeList).toEqual(copy.slice(0, -1).sort());
});

test("the Dockerfile names main.ts and router.ts first and every other module in sorted order, and the smoke test lists its modules in sorted order", () => {
  const copied = read("Dockerfile").split("\n").find((line) => /^\s*COPY\b/i.test(line))?.trim().split(/\s+/).slice(1, -1) ?? [];
  const rest = copied.slice(2);
  const smokeList = JSON.parse(/const runtimeModules = (\[[^\]]*\]);/.exec(read("smoke.ts"))?.[1] ?? "[]") as string[];
  expect(copied.slice(0, 2)).toEqual(["main.ts", "router.ts"]);
  expect(rest).toEqual(rest.toSorted());
  expect(smokeList).toEqual(smokeList.toSorted());
});
