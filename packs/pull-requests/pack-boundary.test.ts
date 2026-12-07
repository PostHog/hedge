import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const pack = import.meta.dir;
const guards = resolve(pack, "../guards");
const specifiers = /(?:\bfrom|\bimport)\s*\(?\s*["']([^"']+)["']/g;

test("no production file of the pull-requests pack imports the guards pack, which imports it", () => {
  const files = [...new Bun.Glob("**/*.ts").scanSync(pack)].filter((file) => !file.endsWith(".test.ts"));
  const reaching = files.flatMap((file) => [...readFileSync(join(pack, file), "utf8").matchAll(specifiers)]
    .filter(([, specifier]) => specifier!.startsWith(".") && resolve(dirname(join(pack, file)), specifier!).startsWith(`${guards}/`))
    .map(([, specifier]) => `${file} imports ${specifier}`));
  expect(files.length).toBeGreaterThan(0);
  expect(reaching).toEqual([]);
});
