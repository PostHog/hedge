import { afterEach, describe, expect, test } from "bun:test";
import { cpSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { repoRoot } from "./testing/cli.ts";
import { tempDirs } from "./testing/git.ts";

const temp = tempDirs();
afterEach(() => temp.cleanup());

function realBunIn(dir: string) {
  mkdirSync(dir, { recursive: true });
  symlinkSync(process.execPath, join(dir, "bun"));
}

function wrongBunIn(dir: string, version: string) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "bun"), `#!/bin/sh\n[ "$1" = --version ] && { echo ${version}; exit 0; }\necho "wrong bun ran" >&2\nexit 3\n`, { mode: 0o755 });
}

function launcherSetup() {
  const engine = temp.make("engine-");
  cpSync(join(repoRoot, "hedge"), join(engine, "hedge"));
  mkdirSync(join(engine, "src"));
  writeFileSync(join(engine, "src/cli.ts"), `console.log(JSON.stringify({ path: process.env.PATH, args: process.argv.slice(2) }));\n`);
  const tools = temp.make("tools-");
  symlinkSync(Bun.which("dirname") ?? "/usr/bin/dirname", join(tools, "dirname"));
  return { engine, tools, home: temp.make("home-") };
}

async function launch(engine: string, env: Record<string, string>, cwd?: string) {
  const child = Bun.spawn(["/bin/sh", join(engine, "hedge"), "mode", "show"], { env, cwd, stdout: "pipe", stderr: "pipe" });
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code, stderr, cli: code === 0 ? JSON.parse(stdout) : stdout };
}

describe("hedge launcher finds Bun", () => {
  test("runs the Bun in ~/.bun/bin when PATH omits it, and gives the CLI ~/.local/bin, then ~/.bun/bin, as get.sh does, before ~/.local/bin exists", async () => {
    const { engine, tools, home } = launcherSetup();
    realBunIn(join(home, ".bun/bin"));
    expect(await launch(engine, { HOME: home, PATH: tools })).toEqual({ code: 0, stderr: "", cli: { path: `${tools}:${home}/.local/bin:${home}/.bun/bin`, args: ["mode", "show"] } });
  });

  test("keeps a Bun earlier on PATH ahead of the one in ~/.bun/bin", async () => {
    const { engine, tools, home } = launcherSetup();
    wrongBunIn(join(home, ".bun/bin"), "1.3.5");
    const earlier = temp.make("earlier-");
    realBunIn(earlier);
    expect(await launch(engine, { HOME: home, PATH: `${earlier}:${tools}` })).toEqual({ code: 0, stderr: "", cli: { path: `${earlier}:${tools}:${home}/.local/bin:${home}/.bun/bin`, args: ["mode", "show"] } });
  });

  test("adds no folder twice when PATH already holds ~/.bun/bin", async () => {
    const { engine, tools, home } = launcherSetup();
    realBunIn(join(home, ".bun/bin"));
    expect(await launch(engine, { HOME: home, PATH: `${home}/.bun/bin:${tools}` })).toEqual({ code: 0, stderr: "", cli: { path: `${home}/.bun/bin:${tools}:${home}/.local/bin`, args: ["mode", "show"] } });
  });

  test("leaves PATH alone when the home folder has a colon, which no PATH entry can hold", async () => {
    const { engine, tools } = launcherSetup();
    const home = join(temp.make("home-"), "a:b");
    realBunIn(join(home, ".bun/bin"));
    const earlier = temp.make("earlier-");
    realBunIn(earlier);
    expect(await launch(engine, { HOME: home, PATH: `${earlier}:${tools}` })).toEqual({ code: 0, stderr: "", cli: { path: `${earlier}:${tools}`, args: ["mode", "show"] } });
  });

  test("leaves PATH alone when the home folder is relative", async () => {
    const { engine, tools, home } = launcherSetup();
    const earlier = temp.make("earlier-");
    realBunIn(earlier);
    expect(await launch(engine, { HOME: basename(home), PATH: `${earlier}:${tools}` }, dirname(home))).toEqual({ code: 0, stderr: "", cli: { path: `${earlier}:${tools}`, args: ["mode", "show"] } });
  });

  test("keeps the current folder that an empty PATH searches, and runs the Bun there", async () => {
    const { engine, tools, home } = launcherSetup();
    realBunIn(tools);
    expect(await launch(engine, { HOME: home, PATH: "" }, tools)).toEqual({ code: 0, stderr: "", cli: { path: `:${home}/.local/bin:${home}/.bun/bin`, args: ["mode", "show"] } });
  });

  test("keeps get.sh's order, so an old Bun in ~/.local/bin asks for an upgrade", async () => {
    const { engine, tools, home } = launcherSetup();
    realBunIn(join(home, ".bun/bin"));
    wrongBunIn(join(home, ".local/bin"), "1.2.0");
    expect(await launch(engine, { HOME: home, PATH: tools })).toEqual({ code: 1, stderr: "Hedge needs Bun 1.3.3 or newer, and this is Bun 1.2.0. Run: bun upgrade\n", cli: "" });
  });

  test("says Bun is missing and exits 1 when neither PATH nor ~/.bun/bin has it", async () => {
    const { engine, tools, home } = launcherSetup();
    expect(await launch(engine, { HOME: home, PATH: tools })).toEqual({ code: 1, stderr: "Hedge needs Bun 1.3.3 or newer, and bun is not on PATH. Install it from https://bun.sh, then try again.\n", cli: "" });
  });
});
