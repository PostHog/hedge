import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDirs } from "../testing/git.ts";
import { localMachine, realMachine } from "./commands.ts";
import { t3HomeGuard } from "./devbox.ts";

const temp = tempDirs();
afterEach(() => temp.cleanup());

const ended = (pid: number) => Bun.spawn(["tail", `--pid=${pid}`, "-s", "0.01", "-f", "/dev/null"]).exited;
const holdOutputOpen = (fifo: string) => ["sh", "-c", `tail -f /dev/null & echo $! > ${fifo}; wait`];

async function holderPid(fifo: string) {
  const reader = Bun.spawn(["cat", fifo], { stdout: "pipe" });
  return Number((await new Response(reader.stdout).text()).trim());
}

async function fifoIn(dir: string) {
  const fifo = join(dir, "holder");
  await Bun.spawn(["mkfifo", fifo]).exited;
  return fifo;
}

test.if(process.platform === "linux")("a command that runs past its time limit returns, since everything it started ends, even a process that holds its output open", async () => {
  const fifo = await fifoIn(temp.make("exec-"));
  const [result, holder] = await Promise.all([realMachine.exec(holdOutputOpen(fifo), { timeoutMs: 1000 }), holderPid(fifo)]);
  try {
    expect(result.code).not.toBe(0);
    expect(await ended(holder)).toBe(0);
  } finally {
    try {
      process.kill(holder, "SIGKILL");
    } catch {}
  }
}, 4000);

test.if(process.platform === "linux")("a command with a time limit ends with everything it started when Hedge is interrupted or terminated", async () => {
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    const fifo = await fifoIn(temp.make("exec-"));
    const script = `import { realMachine } from ${JSON.stringify(join(import.meta.dir, "commands.ts"))}; await realMachine.exec(${JSON.stringify(holdOutputOpen(fifo))}, { timeoutMs: 600000 });`;
    const hedge = Bun.spawn(["bun", "-e", script], { stdout: "ignore", stderr: "ignore" });
    const holder = await holderPid(fifo);
    try {
      hedge.kill(signal);
      await hedge.exited;
      expect({ signal, ended: await ended(holder) }).toEqual({ signal, ended: 0 });
    } finally {
      try {
        process.kill(holder, "SIGKILL");
      } catch {}
    }
  }
}, 4000);

function standInT3(path: string, home?: string) {
  mkdirSync(join(path, ".."), { recursive: true, mode: 0o755 });
  const body = ["#!/bin/sh", ...(home ? [`export T3CODE_HOME="\${T3CODE_HOME:-${home}}"`] : []), 'if [ -n "$VITE_DEV_SERVER_URL" ]; then state=dev; else state=userdata; fi', '/bin/mkdir -p "$T3CODE_HOME/$state"', 'echo "$*" >> "$T3CODE_HOME/$state/cli-calls"', 'pwd >> "$T3CODE_HOME/$state/cli-folders"', ""];
  writeFileSync(path, body.join("\n"), { mode: 0o755 });
}

const leaky = (home: string, leaked: string, path = "/usr/bin:/bin") => ({ HOME: home, PATH: path, T3CODE_HOME: leaked, VITE_DEV_SERVER_URL: "http://127.0.0.1:5733" });

const callsIn = (t3HomeDir: string, state = "userdata") => (existsSync(join(t3HomeDir, state, "cli-calls")) ? readFileSync(join(t3HomeDir, state, "cli-calls"), "utf8").split("\n").filter(Boolean) : []);

const readRuntime = ["sh", "-c", `${t3HomeGuard} cat "\${T3CODE_HOME:-$HOME/.t3}/userdata/server-runtime.json"`];

test("on a Mac, the machine's t3 commands and T3 home reads reach this home's T3 Code, past a linked launcher, a space in the home, and a leaked T3 home and dev server", async () => {
  const home = temp.make("home with space-");
  const other = temp.make("other-");
  const leaked = join(temp.make("leaked-"), ".t3");
  mkdirSync(join(leaked, "userdata"), { recursive: true });
  writeFileSync(join(leaked, "userdata/server-runtime.json"), "another T3\n");
  mkdirSync(join(home, ".t3/userdata"), { recursive: true, mode: 0o755 });
  writeFileSync(join(home, ".t3/userdata/server-runtime.json"), "this T3\n");
  standInT3(join(other, ".t3/bin/t3"), join(other, ".t3"));
  mkdirSync(join(home, ".t3/bin"), { recursive: true, mode: 0o755 });
  symlinkSync(join(other, ".t3/bin/t3"), join(home, ".t3/bin/t3"));
  const machine = localMachine({ os: "darwin", home, env: leaky(home, leaked) });
  const worktree = temp.make("worktree-");
  mkdirSync(join(worktree, ".t3"));
  expect((await machine.exec(["t3", "environment", "list", "--json"], { cwd: worktree })).code).toBe(0);
  expect(await machine.run(["t3", "pair", "--ttl", "5m"])).toBe(0);
  expect(await machine.start(["t3", "serve"]).exited).toBe(0);
  expect(callsIn(join(home, ".t3"))).toEqual(["environment list --json", "pair --ttl 5m", "serve"]);
  expect(readFileSync(join(home, ".t3/userdata/cli-folders"), "utf8")).toBe(`${join(home, ".t3")}\n`.repeat(3));
  expect([existsSync(join(other, ".t3/userdata")), callsIn(leaked), callsIn(leaked, "dev")]).toEqual([false, [], []]);
  expect(await machine.exec(readRuntime)).toMatchObject({ code: 0, stdout: "this T3\n" });
});

test("on Linux, the machine runs t3 from PATH with the T3 home and dev server it has, and reads that T3 home", async () => {
  const home = temp.make("home-");
  const bin = temp.make("bin-");
  const leaked = join(home, "elsewhere");
  mkdirSync(join(leaked, "userdata"), { recursive: true });
  writeFileSync(join(leaked, "userdata/server-runtime.json"), "the session's T3\n");
  standInT3(join(bin, "t3"));
  const machine = localMachine({ os: "linux", home, env: leaky(home, leaked, `${bin}:/usr/bin:/bin`) });
  expect((await machine.exec(["t3", "environment", "list", "--json"])).code).toBe(0);
  expect(await machine.run(["t3", "pair", "--ttl", "5m"])).toBe(0);
  expect(await machine.start(["t3", "serve"]).exited).toBe(0);
  expect(callsIn(leaked, "dev")).toEqual(["environment list --json", "pair --ttl 5m", "serve"]);
  expect(await machine.exec(["sh", "-c", `cat "\${T3CODE_HOME:-$HOME/.t3}/userdata/server-runtime.json"`])).toMatchObject({ code: 0, stdout: "the session's T3\n" });
});
