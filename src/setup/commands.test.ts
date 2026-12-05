import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDirs } from "../testing/git.ts";
import { localMachine, realMachine } from "./commands.ts";
import { addressHere } from "./devbox.ts";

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
  expect(readFileSync(join(home, ".t3/userdata/cli-folders"), "utf8")).toBe("/\n".repeat(3));
  expect([existsSync(join(other, ".t3/userdata")), callsIn(leaked), callsIn(leaked, "dev")]).toEqual([false, [], []]);
});

function connectStandIn(path: string, home: string) {
  mkdirSync(join(path, ".."), { recursive: true, mode: 0o755 });
  const body = [
    "#!/bin/sh",
    `export T3CODE_HOME="\${T3CODE_HOME:-${home}}"`,
    'case "$1 $2 $3" in',
    "  'connect status --json') echo '{\"desired\":true,\"authenticated\":true,\"linked\":true}' ;;",
    '  \'auth session issue\') echo "{\\"sessionId\\":\\"hedge-1\\",\\"token\\":\\"$(cat "$T3CODE_HOME/token")\\"}" ;;',
    '  \'auth session revoke\') echo "$4" >> "$T3CODE_HOME/revoked" ;;',
    "  *) exit 2 ;;",
    "esac",
    "",
  ];
  writeFileSync(path, body.join("\n"), { mode: 0o755 });
}

function t3HomeWith(t3HomeDir: string, origin: string, token: string) {
  mkdirSync(join(t3HomeDir, "userdata"), { recursive: true, mode: 0o755 });
  writeFileSync(join(t3HomeDir, "userdata/server-runtime.json"), JSON.stringify({ origin, pid: process.pid }));
  writeFileSync(join(t3HomeDir, "token"), token);
}

test("on a Mac, the tunnel address comes from this home's T3 server, past a home with a space, a linked launcher, and a leaked T3 home and dev server", async () => {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request) => (request.headers.get("authorization") === "Bearer this-home" ? Response.json({ tunnelHostname: "this-mac.example.test" }) : new Response("no", { status: 401 })) });
  try {
    const home = temp.make("home with space-");
    const other = temp.make("other-");
    const leaked = join(temp.make("leaked-"), ".t3");
    t3HomeWith(join(home, ".t3"), `http://127.0.0.1:${server.port}`, "this-home");
    t3HomeWith(leaked, `http://127.0.0.1:${server.port}`, "another-home");
    connectStandIn(join(other, ".t3/bin/t3"), join(other, ".t3"));
    mkdirSync(join(home, ".t3/bin"), { recursive: true, mode: 0o755 });
    symlinkSync(join(other, ".t3/bin/t3"), join(home, ".t3/bin/t3"));
    const machine = localMachine({ os: "darwin", home, env: leaky(home, leaked) });
    expect(await addressHere(machine, "hedge machine add")).toEqual({ on: true, address: "https://this-mac.example.test" });
    expect(readFileSync(join(home, ".t3/revoked"), "utf8")).toBe("hedge-1\n");
  } finally {
    await server.stop(true);
  }
});

test("on a Mac, runs the launcher a link names as the file system follows it, a linked folder before its ..", async () => {
  const home = temp.make("home-");
  const tools = temp.make("tools-");
  const marking = (path: string, mark: string) => writeFileSync(path, `#!/bin/sh\n/usr/bin/touch '${join(tools, mark)}'\n`, { mode: 0o755 });
  mkdirSync(join(tools, "versions/2/bin"), { recursive: true, mode: 0o755 });
  marking(join(tools, "versions/2/t3"), "right");
  marking(join(tools, "t3"), "wrong");
  symlinkSync(join(tools, "versions/2/bin"), join(tools, "current"));
  mkdirSync(join(home, ".t3/bin"), { recursive: true, mode: 0o755 });
  symlinkSync(`${tools}/current/../t3`, join(home, ".t3/bin/t3"));
  const machine = localMachine({ os: "darwin", home, env: { HOME: home, PATH: "/usr/bin:/bin" } });
  expect((await machine.exec(["t3", "--version"])).code).toBe(0);
  expect([existsSync(join(tools, "right")), existsSync(join(tools, "wrong"))]).toEqual([true, false]);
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
