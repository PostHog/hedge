import { afterEach, expect, test } from "bun:test";
import { chmod, lstat, mkdir, mkdtemp, readFile, readlink, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { install, plan } from "./install.ts";

const temporary: string[] = [];
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "hedge-install-"));
  temporary.push(root);
  const home = join(root, "home");
  await mkdir(home);
  const source = join(root, "skill");
  await mkdir(source);
  await writeFile(join(source, "SKILL.md"), "A shared skill.\n");
  return { root, home, source };
}
afterEach(async () => {
  await Promise.all(temporary.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

test("installation exposes files and links, then has no changes", async () => {
  const { home, source } = await fixture();
  const files = [{ target: ".agents/skills/example", source }, { target: ".config/example", content: "shared\n" }];
  expect((await plan(home, files)).map((action) => action.operation)).toEqual(["create", "create"]);
  await expect(lstat(join(home, ".agents"))).rejects.toThrow();
  await install(home, files);
  expect(await readFile(join(home, ".agents/skills/example/SKILL.md"), "utf8")).toBe("A shared skill.\n");
  expect(await readFile(join(home, ".config/example"), "utf8")).toBe("shared\n");
  expect((await install(home, files)).actions.map((action) => action.operation)).toEqual(["keep", "keep"]);
});

test("installation leaves Hedge's state folder open to its owner only, also when an older install made it open to others", async () => {
  const { home } = await fixture();
  const state = join(home, ".local/state/hedge");
  await mkdir(join(state, "reply-tokens"), { recursive: true });
  await chmod(state, 0o775);
  await install(home, []);
  expect((await stat(state)).mode & 0o777).toBe(0o700);
});

test("installation replaces a reply-tokens link in Hedge's state folder with a private folder, and leaves the link's target alone", async () => {
  const { root, home } = await fixture();
  const state = join(home, ".local/state/hedge");
  const elsewhere = join(root, "elsewhere");
  await mkdir(elsewhere);
  await writeFile(join(elsewhere, "kept"), "theirs");
  await mkdir(state, { recursive: true });
  await symlink(elsewhere, join(state, "reply-tokens"));
  await install(home, []);
  const tokens = await lstat(join(state, "reply-tokens"));
  expect([tokens.isDirectory(), tokens.mode & 0o777, await readFile(join(elsewhere, "kept"), "utf8")]).toEqual([true, 0o700, "theirs"]);
});

test("installation makes an existing reply-tokens folder private", async () => {
  const { home } = await fixture();
  const tokens = join(home, ".local/state/hedge/reply-tokens");
  await mkdir(tokens, { recursive: true, mode: 0o775 });
  await chmod(tokens, 0o775);
  await install(home, []);
  expect((await stat(tokens)).mode & 0o777).toBe(0o700);
});

test("one unmanaged conflict stops every target change", async () => {
  const { home } = await fixture();
  await writeFile(join(home, "existing"), "personal");
  const files = [{ target: "new", content: "new" }, { target: "existing", content: "shared" }];
  await expect(install(home, files)).rejects.toThrow("existing");
  expect(await readFile(join(home, "existing"), "utf8")).toBe("personal");
  await expect(lstat(join(home, "new"))).rejects.toThrow();
  await expect(lstat(join(home, ".local/state/hedge/state.json"))).rejects.toThrow();
});

test("explicit adoption preserves the full replaced directory in a backup", async () => {
  const { home, source } = await fixture();
  await mkdir(join(home, "skill/nested"), { recursive: true });
  await writeFile(join(home, "skill/nested/local.txt"), "keep this");
  const result = await install(home, [{ target: "skill", source }], "core", { adopt: ["skill"] });
  expect(result.backupRoot).toBeDefined();
  expect(await readFile(join(result.backupRoot!, "skill/nested/local.txt"), "utf8")).toBe("keep this");
  expect(await readlink(join(home, "skill"))).toBe(source);
});

test("generated configuration updates preserve local edits", async () => {
  const { home } = await fixture();
  await install(home, [{ target: "settings", content: "version 1" }]);
  await install(home, [{ target: "settings", content: "version 2" }]);
  await writeFile(join(home, "settings"), "my edit");
  const next = [{ target: "settings", content: "version 3" }];
  expect(await plan(home, next)).toEqual([{ target: "settings", operation: "conflict", reason: "Managed file changed locally" }]);
  await expect(install(home, next)).rejects.toThrow();
  expect(await readFile(join(home, "settings"), "utf8")).toBe("my edit");
});

test("removed owned links are retired while unrelated files survive", async () => {
  const { home, source } = await fixture();
  await install(home, [{ target: "skills/retired", source }]);
  await writeFile(join(home, "skills/personal"), "personal skill");
  const result = await install(home, []);
  expect(result.actions).toEqual([{ target: "skills/retired", operation: "remove" }]);
  await expect(lstat(join(home, "skills/retired"))).rejects.toThrow();
  expect(await readFile(join(home, "skills/personal"), "utf8")).toBe("personal skill");
  expect(await readlink(join(result.backupRoot!, "skills/retired"))).toBe(source);
});

test("links follow a relocated source checkout", async () => {
  const { root, home, source } = await fixture();
  await install(home, [{ target: "skill", source }]);
  const moved = join(root, "moved-skill");
  await mkdir(moved);
  await writeFile(join(moved, "SKILL.md"), "new checkout");
  await rm(source, { recursive: true });
  const result = await install(home, [{ target: "skill", source: moved }]);
  expect(result.actions).toEqual([{ target: "skill", operation: "replace" }]);
  expect(await readFile(join(home, "skill/SKILL.md"), "utf8")).toBe("new checkout");
});

test("path traversal and linked parent directories cannot receive configuration", async () => {
  const { root, home } = await fixture();
  const outside = join(root, "outside");
  await mkdir(outside);
  await symlink(outside, join(home, ".config"));
  await expect(install(home, [{ target: ".config/settings", content: "shared" }])).rejects.toThrow("Resolve, adopt, or skip: .config/settings");
  await expect(install(home, [{ target: "../outside/settings", content: "shared" }])).rejects.toThrow("Path leaves its root");
  await install(home, [{ target: ".config/settings", content: "shared" }], "core", { adopt: [".config/settings"] });
  await expect(lstat(join(outside, "settings"))).rejects.toThrow();
  expect(await readFile(join(home, ".config/settings"), "utf8")).toBe("shared");
});

test("a folder link that Hedge installed gives way to the files it now writes inside it", async () => {
  const { home, source } = await fixture();
  await install(home, [{ target: "guides", source }], "hedge");
  const result = await install(home, [{ target: "guides/new.md", content: "new guide" }], "hedge");
  expect(await readFile(join(home, "guides/new.md"), "utf8")).toBe("new guide");
  expect(await readlink(join(result.backupRoot!, "guides"))).toBe(source);
  expect(await readFile(join(source, "SKILL.md"), "utf8")).toBe("A shared skill.\n");
});

test("adopting a file never moves a linked folder that holds another setup's file", async () => {
  const { root, home } = await fixture();
  const outside = join(root, "outside");
  await mkdir(outside);
  await writeFile(join(outside, "other.md"), "theirs");
  await symlink(outside, join(home, "guides"));
  await install(home, [{ target: "kept", content: "core" }], "core");
  const state = join(home, ".local/state/hedge/state.json");
  const owned = JSON.parse(await readFile(state, "utf8"));
  owned.groups.core["guides/other.md"] = { kind: "file", hash: owned.groups.core.kept.hash };
  await writeFile(state, JSON.stringify(owned));
  await expect(install(home, [{ target: "guides/new.md", content: "new" }], "hedge", { adopt: ["guides/new.md"] })).rejects.toThrow("Resolve, adopt, or skip: guides/new.md");
  expect(await readlink(join(home, "guides"))).toBe(outside);
});

test("taking over a setup that owns a file inside a linked folder moves that folder and writes the new file", async () => {
  const { root, home } = await fixture();
  const outside = join(root, "outside");
  await mkdir(outside);
  await writeFile(join(outside, "other.md"), "theirs");
  await symlink(outside, join(home, "guides"));
  await install(home, [{ target: "kept", content: "core" }], "core");
  const state = join(home, ".local/state/hedge/state.json");
  const owned = JSON.parse(await readFile(state, "utf8"));
  owned.groups.core["guides/other.md"] = { kind: "file", hash: owned.groups.core.kept.hash };
  await writeFile(state, JSON.stringify(owned));
  const result = await install(home, [{ target: "guides/new.md", content: "new" }], "hedge", { release: ["core"] });
  expect(await readFile(join(home, "guides/new.md"), "utf8")).toBe("new");
  expect(await readlink(join(result.backupRoot!, "guides"))).toBe(outside);
  expect(Object.keys(JSON.parse(await readFile(state, "utf8")).groups)).toEqual(["hedge"]);
});

test("a failed adoption puts a linked folder it moved aside back", async () => {
  const { root, home } = await fixture();
  const outside = join(root, "outside");
  await mkdir(outside);
  await symlink(outside, join(home, ".config"));
  await expect(install(home, [
    { target: ".config/settings", content: "shared" },
    { target: `parent/${"x".repeat(256)}`, content: "cannot write" },
  ], "core", { adopt: [".config/settings"] })).rejects.toThrow();
  expect(await readlink(join(home, ".config"))).toBe(outside);
  await expect(lstat(join(outside, "settings"))).rejects.toThrow();
});

test("an operation failure rolls back earlier changes and keeps ownership state", async () => {
  const { home } = await fixture();
  await install(home, [{ target: "settings", content: "original" }]);
  const state = join(home, ".local/state/hedge/state.json");
  const before = await readFile(state, "utf8");
  // A missing parent passes inspection. Creating the long filename then fails.
  await expect(install(home, [
    { target: "settings", content: "updated" },
    { target: `parent/${"x".repeat(256)}`, content: "cannot write" },
  ])).rejects.toThrow();
  expect(await readFile(join(home, "settings"), "utf8")).toBe("original");
  expect(await readFile(state, "utf8")).toBe(before);
  expect((await lstat(join(home, "parent"))).isDirectory()).toBe(true);
  expect((await install(home, [{ target: "settings", content: "original" }])).actions[0]?.operation).toBe("keep");
});


test("managed targets cannot replace Hedge state through ancestors or aliases", async () => {
  const { home } = await fixture();
  await install(home, [{ target: "settings", content: "original" }]);
  const state = join(home, ".local/state/hedge/state.json");
  const before = await readFile(state, "utf8");
  for (const target of [".local", ".local/state", ".local/state/hedge", ".local/state/./hedge/state.json"]) {
    await expect(install(home, [
      { target: "settings", content: "updated" },
      { target, content: "would replace state" },
    ], "core", { adopt: [target] })).rejects.toThrow();
    expect(await readFile(state, "utf8")).toBe(before);
    expect(await readFile(join(home, "settings"), "utf8")).toBe("original");
  }
});

test("a hedge record of a file in a path from before the rename is dropped, and the file stays", async () => {
  const { home } = await fixture();
  await mkdir(join(home, ".config/fleet/hooks"), { recursive: true });
  await writeFile(join(home, ".config/fleet/hooks/run.sh"), "old hook\n");
  await install(home, [{ target: "kept", content: "kept\n" }], "hedge");
  const state = join(home, ".local/state/hedge/state.json");
  const owned = JSON.parse(await readFile(state, "utf8"));
  owned.groups.hedge[".config/fleet/hooks/run.sh"] = { kind: "file", hash: new Bun.CryptoHasher("sha256").update("old hook\n").digest("hex") };
  await writeFile(state, JSON.stringify(owned));

  await install(home, [{ target: "kept", content: "kept\n" }], "hedge");

  expect(await readFile(join(home, ".config/fleet/hooks/run.sh"), "utf8")).toBe("old hook\n");
  expect(Object.keys(JSON.parse(await readFile(state, "utf8")).groups.hedge)).toEqual(["kept"]);
});

test("refuses a target in a path from before the rename", async () => {
  const { home } = await fixture();
  await expect(plan(home, [{ target: ".local/share/fleet/engine/packs/base/pack.json", content: "{}" }])).rejects.toThrow("Hedge never writes in .local/share/fleet/engine/packs/base/pack.json, a path from before the rename");
  await expect(lstat(join(home, ".local/share/fleet"))).rejects.toThrow();
});
