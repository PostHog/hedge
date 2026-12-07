import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const pack = import.meta.dir;
const guards = resolve(pack, "../guards");
const transpiler = new Bun.Transpiler({ loader: "ts" });

test("no production file of the pull-requests pack imports the guards pack, which imports it", () => {
  const files = [...new Bun.Glob("**/*.ts").scanSync(pack)].filter((file) => !file.endsWith(".test.ts"));
  const reaching = files.flatMap((file) => transpiler.scanImports(readFileSync(join(pack, file), "utf8"))
    .filter(({ path }) => path.startsWith(".") && resolve(dirname(join(pack, file)), path).startsWith(`${guards}/`))
    .map(({ path }) => `${file} imports ${path}`));
  expect(files.length).toBeGreaterThan(0);
  expect(reaching).toEqual([]);
});
