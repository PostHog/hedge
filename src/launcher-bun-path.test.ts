import { afterEach, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { repoRoot } from "./testing/cli.ts";
import { tempDirs } from "./testing/git.ts";

const temp = tempDirs();
afterEach(() => temp.cleanup());

function fakeBun(dir: string, name: string, report: string) {
  mkdirSync(dir, { recursive: true });
  const script = `#!/bin/sh\n[ "$1" = --version ] && { echo 1.3.5; exit 0; }\nprintf '%s\\n%s\\n%s\\n' ${name} "$PATH" "\${HEDGE_INERT:-unset}" > "${report}"\n`;
  writeFileSync(join(dir, "bun"), script, { mode: 0o755 });
}

function launcherSetup() {
  const engine = temp.make("engine-");
  cpSync(join(repoRoot, "hedge"), join(engine, "hedge"));
  const tools = temp.make("tools-");
  symlinkSync(Bun.which("dirname") ?? "/usr/bin/dirname", join(tools, "dirname"));
  const home = temp.make("home-");
  return { engine, tools, home, report: join(home, "ran.txt") };
}

async function launch(engine: string, env: Record<string, string>) {
  const child = Bun.spawn(["/bin/sh", join(engine, "hedge"), "version"], { env, stdout: "pipe", stderr: "pipe" });
  const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  return { code, stderr };
}

describe("hedge launcher finds Bun", () => {
  test("runs the Bun in ~/.bun/bin when PATH omits it, and gives children ~/.local/bin and ~/.bun/bin", async () => {
    const { engine, tools, home, report } = launcherSetup();
    fakeBun(join(home, ".bun/bin"), "home-bun", report);
    mkdirSync(join(home, ".local/bin"), { recursive: true });
    expect(await launch(engine, { HOME: home, PATH: tools, HEDGE_INERT: "1" })).toEqual({ code: 0, stderr: "" });
    expect(readFileSync(report, "utf8")).toBe(`home-bun\n${tools}:${home}/.local/bin:${home}/.bun/bin\nunset\n`);
  });

  test("keeps a Bun earlier on PATH ahead of the one in ~/.bun/bin", async () => {
    const { engine, tools, home, report } = launcherSetup();
    fakeBun(join(home, ".bun/bin"), "home-bun", report);
    const earlier = temp.make("earlier-");
    fakeBun(earlier, "path-bun", report);
    expect(await launch(engine, { HOME: home, PATH: `${earlier}:${tools}` })).toEqual({ code: 0, stderr: "" });
    expect(readFileSync(report, "utf8")).toBe(`path-bun\n${earlier}:${tools}:${home}/.bun/bin\nunset\n`);
  });

  test("leaves PATH alone when it already holds ~/.bun/bin", async () => {
    const { engine, tools, home, report } = launcherSetup();
    fakeBun(join(home, ".bun/bin"), "home-bun", report);
    expect(await launch(engine, { HOME: home, PATH: `${home}/.bun/bin:${tools}` })).toEqual({ code: 0, stderr: "" });
    expect(readFileSync(report, "utf8")).toBe(`home-bun\n${home}/.bun/bin:${tools}\nunset\n`);
  });

  test("says Bun is missing and exits 1 when neither PATH nor ~/.bun/bin has it", async () => {
    const { engine, tools, home, report } = launcherSetup();
    expect(await launch(engine, { HOME: home, PATH: tools })).toEqual({ code: 1, stderr: "Hedge needs Bun 1.3.3 or newer, and bun is not on PATH. Install it from https://bun.sh, then try again.\n" });
    expect(existsSync(report)).toBe(false);
  });
});
