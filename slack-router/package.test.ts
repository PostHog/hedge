import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import ts from "typescript";

const isBuiltIn = (specifier: string) => specifier === "bun" || specifier.startsWith("bun:") || specifier.startsWith("node:");
const packageOf = (specifier: string) => specifier.split("/").slice(0, specifier.startsWith("@") ? 2 : 1).join("/");

async function importsOutside(folder: string) {
  const manifest = await Bun.file(join(folder, "package.json")).json().catch(() => ({}));
  const declared = new Set(Object.keys({ ...manifest.dependencies, ...manifest.devDependencies }));
  const files = (await readdir(folder, { recursive: true })).filter((file) => file.endsWith(".ts") && !file.split(sep).includes("node_modules"));
  const outside: string[] = [];
  for (const file of files.sort()) {
    for (const { fileName: specifier } of ts.preProcessFile(await Bun.file(join(folder, file)).text(), true, true).importedFiles) {
      const inside = specifier.startsWith(".") && !relative(folder, resolve(folder, file, "..", specifier)).startsWith("..");
      if (!inside && !isBuiltIn(specifier) && !declared.has(packageOf(specifier))) outside.push(`${file}: ${specifier}`);
    }
  }
  return outside;
}

const scratch: string[] = [];
afterEach(async () => {
  for (const folder of scratch.splice(0)) await rm(folder, { recursive: true, force: true });
});

describe("the slack-router package", () => {
  test("imports nothing from outside its folder but built-in modules and its own declared packages", async () => {
    expect(await importsOutside(import.meta.dir)).toEqual([]);
  });

  test("the import check names a file that reaches outside the folder, also by a type import, an export, a dynamic import or an undeclared package", async () => {
    const folder = await mkdtemp(join(tmpdir(), "slack-router-imports-"));
    scratch.push(folder);
    await writeFile(join(folder, "package.json"), JSON.stringify({ devDependencies: { typescript: "^5.9.3" } }));
    await writeFile(join(folder, "inside.ts"), 'import { a } from "./other.ts";\nimport { test } from "bun:test";\nimport { join } from "node:path";\nimport ts from "typescript";\nconst from = (address: string) => address;\nfrom("203.0.113.1");\n');
    await writeFile(join(folder, "outside.ts"), 'import type { Profile } from "../src/profile.ts";\nexport { b } from "../../packs/slack/lib/slack.ts";\nconst c = await import("smol-toml");\n');
    expect(await importsOutside(folder)).toEqual(["outside.ts: ../src/profile.ts", "outside.ts: ../../packs/slack/lib/slack.ts", "outside.ts: smol-toml"]);
  });
});
