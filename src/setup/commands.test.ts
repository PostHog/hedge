import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDirs } from "../testing/git.ts";
import { onThisMachine, realMachine } from "./commands.ts";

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

function launcherIn(t3HomeDir: string) {
  mkdirSync(join(t3HomeDir, "bin"), { recursive: true });
  const body = ["#!/bin/sh", `home='${t3HomeDir}'`, 'export T3CODE_HOME="${T3CODE_HOME:-$home}"', 'state="$T3CODE_HOME/${VITE_DEV_SERVER_URL:+dev}${VITE_DEV_SERVER_URL:-userdata}"', '/bin/mkdir -p "$state"', 'echo "$*" >> "$state/cli-calls"', ""];
  writeFileSync(join(t3HomeDir, "bin/t3"), body.join("\n"), { mode: 0o755 });
}

async function spawned(local: ReturnType<typeof onThisMachine>, env: Record<string, string>) {
  const child = Bun.spawn(local.command, { env: local.env ?? env, stdout: "pipe", stderr: "pipe" });
  const [stdout, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  return { stdout, code };
}

const leaky = (leaked: string) => ({ PATH: "/usr/bin:/bin", T3CODE_HOME: leaked, VITE_DEV_SERVER_URL: "http://127.0.0.1:5733" });

test("on a Mac, the machine's t3 commands and T3 home reads reach this home's T3 Code, past a linked launcher and a leaked T3 home", async () => {
  const home = temp.make("home-");
  const other = temp.make("other-");
  const leaked = join(temp.make("leaked-"), ".t3");
  launcherIn(join(other, ".t3"));
  mkdirSync(join(home, ".t3/bin"), { recursive: true });
  symlinkSync(join(other, ".t3/bin/t3"), join(home, ".t3/bin/t3"));
  const env = leaky(leaked);
  expect((await spawned(onThisMachine(["t3", "environment", "list", "--json"], "darwin", home, env), env)).code).toBe(0);
  expect(readFileSync(join(home, ".t3/userdata/cli-calls"), "utf8")).toBe("environment list --json\n");
  expect(existsSync(join(other, ".t3/userdata"))).toBe(false);
  expect(existsSync(leaked)).toBe(false);
  const read = await spawned(onThisMachine(["sh", "-c", 'echo "${T3CODE_HOME:-$HOME/.t3} ${VITE_DEV_SERVER_URL:-no dev server}"'], "darwin", home, env), env);
  expect(read.stdout).toBe(`${join(home, ".t3")} no dev server\n`);
});

test("on Linux, the machine runs each command as given, with the environment it has", async () => {
  const home = temp.make("home-");
  const env = leaky(join(home, "elsewhere"));
  expect(onThisMachine(["t3", "pair", "--ttl", "5m"], "linux", home, env)).toEqual({ command: ["t3", "pair", "--ttl", "5m"] });
  const read = await spawned(onThisMachine(["sh", "-c", 'echo "$T3CODE_HOME"'], "linux", home, env), env);
  expect(read.stdout).toBe(`${join(home, "elsewhere")}\n`);
});
