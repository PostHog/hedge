import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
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
  const body = ["#!/bin/sh", ...(home ? [`export T3CODE_HOME="\${T3CODE_HOME:-${home}}"`] : []), 'if [ -n "$VITE_DEV_SERVER_URL" ]; then state=dev; else state=userdata; fi', '/bin/mkdir -p "$T3CODE_HOME/$state"', 'echo "$*" >> "$T3CODE_HOME/$state/cli-calls"', 'pwd >> "$T3CODE_HOME/$state/cli-folders"', 'echo "$T3CODE_HOME" >> "$T3CODE_HOME/$state/cli-homes"', ""];
  writeFileSync(path, body.join("\n"), { mode: 0o755 });
}

const leaky = (home: string, leaked: string, path = "/usr/bin:/bin") => ({ HOME: home, PATH: path, T3CODE_HOME: leaked, VITE_DEV_SERVER_URL: "http://127.0.0.1:5733" });

const callsIn = (t3HomeDir: string, state = "userdata") => (existsSync(join(t3HomeDir, state, "cli-calls")) ? readFileSync(join(t3HomeDir, state, "cli-calls"), "utf8").split("\n").filter(Boolean) : []);

test("on a Mac, the machine's t3 commands and T3 home reads reach this home's T3 Code, past a launcher written for another home, a space in the home, and a leaked T3 home and dev server", async () => {
  const home = temp.make("home with space-");
  const other = temp.make("other-");
  const leaked = join(temp.make("leaked-"), ".t3");
  mkdirSync(join(leaked, "userdata"), { recursive: true });
  writeFileSync(join(leaked, "userdata/server-runtime.json"), "another T3\n");
  mkdirSync(join(home, ".t3/userdata"), { recursive: true, mode: 0o755 });
  writeFileSync(join(home, ".t3/userdata/server-runtime.json"), "this T3\n");
  standInT3(join(home, ".t3/bin/t3"), join(other, ".t3"));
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
    '  \'auth session issue\') rm -f "$T3CODE_HOME/revoked"; echo "{\\"sessionId\\":\\"hedge-1\\",\\"token\\":\\"$(cat "$T3CODE_HOME/token")\\"}" ;;',
    '  \'auth session revoke\') [ "$4" != hedge-1 ] || : > "$T3CODE_HOME/revoked" ;;',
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

test("on a Mac, the tunnel address comes from this home's T3 server, past a home with a space, a launcher written for another home, a leaked T3 home and dev server, and an empty HOME", async () => {
  const home = temp.make("home with space-");
  const usable = (request: Request) => request.headers.get("authorization") === "Bearer this-home" && !existsSync(join(home, ".t3/revoked"));
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request) => (usable(request) ? Response.json({ tunnelHostname: "this-mac.example.test" }) : new Response("no", { status: 401 })) });
  const tokenNow = async () => (await fetch(`http://127.0.0.1:${server.port}/`, { headers: { authorization: "Bearer this-home" } })).status;
  try {
    const other = temp.make("other-");
    const leaked = join(temp.make("leaked-"), ".t3");
    t3HomeWith(join(home, ".t3"), `http://127.0.0.1:${server.port}`, "this-home");
    t3HomeWith(leaked, `http://127.0.0.1:${server.port}`, "another-home");
    connectStandIn(join(home, ".t3/bin/t3"), join(other, ".t3"));
    for (const sessionHome of [home, ""]) {
      const machine = { ...localMachine({ os: "darwin", home, env: leaky(sessionHome, leaked) }), sleep: async () => {} };
      expect({ address: await addressHere(machine, "hedge machine add"), after: await tokenNow() }).toEqual({ address: { on: true, address: "https://this-mac.example.test" }, after: 401 });
    }
  } finally {
    await server.stop(true);
  }
});

test("on a Mac, runs no launcher that is a link or sits in a linked folder, and names the link", async () => {
  for (const linked of [".t3/bin/t3", ".t3/bin", ".t3"]) {
    const home = temp.make("home-");
    const other = temp.make("other-");
    standInT3(join(other, ".t3/bin/t3"), join(other, ".t3"));
    mkdirSync(join(home, linked, ".."), { recursive: true, mode: 0o755 });
    symlinkSync(join(other, linked), join(home, linked));
    const ran = await localMachine({ os: "darwin", home, env: { HOME: home, PATH: "/usr/bin:/bin" } }).exec(["t3", "--version"]);
    expect({ linked, code: ran.code, output: ran.output, calls: callsIn(join(other, ".t3")) }).toEqual({
      linked,
      code: 127,
      output: `Hedge runs only the t3 command that the T3 Code app writes to ~/.t3/bin, and ~/${linked} is a link, so Hedge runs no t3. Hedge does not support a linked T3 home: keep it as it is and report it as a Hedge issue.\n`,
      calls: [],
    });
  }
});

test("on a Mac, a ~/.t3/bin that is a file, or a ~/.t3 Hedge cannot read, stops t3 with the open-the-app line, and a HOME that is a link stops it with the real-path line", async () => {
  const home = temp.make("home-");
  mkdirSync(join(home, ".t3"), { mode: 0o755 });
  writeFileSync(join(home, ".t3/bin"), "", { mode: 0o644 });
  const stopped = await localMachine({ os: "darwin", home, env: { HOME: home, PATH: "/usr/bin:/bin" } }).exec(["t3", "--version"]);
  expect(stopped).toMatchObject({ code: 127, output: "T3 Code's t3 command is not in ~/.t3/bin. Open the T3 Code app once, so it writes its t3 command there.\n" });
  const locked = temp.make("locked-");
  standInT3(join(locked, ".t3/bin/t3"));
  chmodSync(join(locked, ".t3"), 0o000);
  try {
    const unreadable = await localMachine({ os: "darwin", home: locked, env: { HOME: locked, PATH: "/usr/bin:/bin" } }).exec(["t3", "--version"]);
    expect(unreadable).toMatchObject({ code: 127, output: "T3 Code's t3 command is not in ~/.t3/bin. Open the T3 Code app once, so it writes its t3 command there.\n" });
  } finally {
    chmodSync(join(locked, ".t3"), 0o755);
  }
  const real = temp.make("real-");
  standInT3(join(real, ".t3/bin/t3"));
  const alias = join(temp.make("alias-"), "home");
  symlinkSync(real, alias);
  expect(await localMachine({ os: "darwin", home: alias, env: { HOME: alias, PATH: "/usr/bin:/bin" } }).exec(["t3", "--version"])).toMatchObject({ code: 127, output: "Hedge runs no ~/.t3/bin/t3, because HOME is not the real path of your home folder. Set HOME to that path, such as /Users/<you>, with no link, . or .. in it.\n" });
  expect(existsSync(join(real, ".t3/userdata/cli-homes"))).toBe(false);
});

test("on a Mac, hedge machine address names the folder that other accounts can write and how to fix it, and runs no t3", async () => {
  const home = realpathSync(temp.make("home-"));
  chmodSync(home, 0o755);
  standInT3(join(home, ".t3/bin/t3"), join(home, ".t3"));
  chmodSync(join(home, ".t3/bin"), 0o777);
  const machine = localMachine({ os: "darwin", home, env: { HOME: home, PATH: "/usr/bin:/bin" } });
  expect(await addressHere(machine, "hedge machine address").catch((error: Error) => error.message)).toBe("Hedge runs no ~/.t3/bin/t3, because other accounts can write ~/.t3/bin, so another account could have changed what is in it. Make ~/.t3/bin writable only by you, such as with chmod go-w ~/.t3/bin. Then run hedge machine address again.");
  expect(callsIn(join(home, ".t3"))).toEqual([]);
});

test("hedge machine address keeps its own line when a t3 that ran exits 127 with output, on a Mac and on Linux", async () => {
  const home = realpathSync(temp.make("home-"));
  chmodSync(home, 0o755);
  const failing = ["#!/bin/sh", "echo 'sh: node: not found' >&2", "exit 127", ""].join("\n");
  mkdirSync(join(home, ".t3/bin"), { recursive: true, mode: 0o755 });
  writeFileSync(join(home, ".t3/bin/t3"), failing, { mode: 0o755 });
  const bin = temp.make("bin-");
  writeFileSync(join(bin, "t3"), failing, { mode: 0o755 });
  const said = (os: NodeJS.Platform) => addressHere(localMachine({ os, home, env: { HOME: home, PATH: `${bin}:/usr/bin:/bin` } }), "hedge machine address").catch((error: Error) => error.message);
  const generic = "T3 Code here did not answer t3 connect status. Check that T3 Code runs here, then run hedge machine address again.";
  expect([await said("darwin"), await said("linux")]).toEqual([generic, generic]);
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
