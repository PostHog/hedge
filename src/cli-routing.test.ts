import { afterEach, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "./cli.ts";
import { bunCheckout, nodeEnvs } from "./testing/bun-checkout.ts";
import { cliFixtures, repoRoot } from "./testing/cli.ts";
import { tempDirs } from "./testing/git.ts";

const temp = tempDirs();
afterEach(() => temp.cleanup());
const { profileDir, hedge, engineWithCommands } = cliFixtures(temp);

describe("hedge routing", () => {
  async function machineWith(packs: string[]) {
    const home = temp.make("home-");
    const engine = engineWithCommands();
    expect((await hedge(["apply", "--profile", profileDir(packs)], home, engine)).code).toBe(0);
    return { home, engine };
  }

  test("runs an engine command", async () => {
    const { home, engine } = await machineWith(["tools"]);
    expect(await hedge(["doctor"], home, engine)).toMatchObject({ code: 0 });
  });

  test("runs a command from an enabled pack with its arguments", async () => {
    const { home, engine } = await machineWith(["tools"]);
    expect((await hedge(["hello", "a", "b"], home, engine)).code).toBe(0);
    expect(readFileSync(join(home, "hello.txt"), "utf8")).toBe("tools a b");
  });

  test("gives a pack command the resolved settings, defaults and profile answers included", async () => {
    const home = temp.make("home-");
    const engine = engineWithCommands();
    const tools = join(engine, "packs/tools");
    const settings = [
      { key: "tools.slots", question: "How many?", type: "number", default: 2 },
      { key: "tools.name", question: "Which name?", type: "string", default: "plain" },
    ];
    writeFileSync(join(tools, "pack.json"), JSON.stringify({ schema: 1, name: "tools", summary: "tools pack.", settings }));
    writeFileSync(join(tools, "commands/hello.ts"), `await Bun.write(Bun.env.HOME + "/hello.txt", Bun.env.HEDGE_SETTINGS ?? "none");\n`);
    const profile = profileDir(["tools"]);
    const file = JSON.parse(readFileSync(join(profile, "hedge.json"), "utf8"));
    writeFileSync(join(profile, "hedge.json"), JSON.stringify({ ...file, settings: { "tools.name": "mine" } }));
    expect((await hedge(["apply", "--profile", profile], home, engine)).code).toBe(0);
    expect((await hedge(["hello"], home, engine)).code).toBe(0);
    expect(JSON.parse(readFileSync(join(home, "hello.txt"), "utf8"))).toMatchObject({ "tools.slots": 2, "tools.name": "mine" });
  });

  test("gives a pack command the handlers that enabled packs declare", async () => {
    const home = temp.make("home-");
    const engine = engineWithCommands();
    writeFileSync(join(engine, "packs/rival/pack.json"), JSON.stringify({ schema: 1, name: "rival", summary: "rival pack.", handlers: [{ seam: "review-bot", path: "lib/bot.ts" }, { seam: "pr-command", path: "lib/bot.ts", subcommands: ["queue-wait"] }] }));
    writeFileSync(join(engine, "packs/tools/commands/hello.ts"), `await Bun.write(Bun.env.HOME + "/hello.txt", JSON.stringify([Bun.env.HEDGE_HANDLERS, Bun.env.HEDGE_HANDLER_SUBCOMMANDS]));\n`);
    rmSync(join(engine, "packs/rival/commands/hello.ts"));
    mkdirSync(join(engine, "packs/rival/lib"));
    writeFileSync(join(engine, "packs/rival/lib/bot.ts"), "export {};\n");
    expect((await hedge(["apply", "--profile", profileDir(["tools", "rival"])], home, engine)).code).toBe(0);
    expect((await hedge(["hello"], home, engine)).code).toBe(0);
    const [handlers, subcommands] = JSON.parse(readFileSync(join(home, "hello.txt"), "utf8"));
    expect(JSON.parse(handlers)).toEqual({ "review-bot": join(engine, "packs/rival/lib/bot.ts"), "pr-command": join(engine, "packs/rival/lib/bot.ts") });
    expect(JSON.parse(subcommands)).toEqual({ "pr-command": ["queue-wait"] });
  });

  test("gives a pack command the model table of the user's AI plan", async () => {
    const { home, engine } = await machineWith(["tools"]);
    writeFileSync(join(engine, "packs/tools/commands/hello.ts"), `await Bun.write(Bun.env.HOME + "/hello.txt", Bun.env.HEDGE_MODELS ?? "none");\n`);
    expect((await hedge(["hello"], home, engine)).code).toBe(0);
    const models = JSON.parse(readFileSync(join(home, "hello.txt"), "utf8"));
    expect(models.map((row: { role: string }) => row.role)).toEqual(["lookup", "survey", "research", "implementation", "review", "review-codex", "security", "incident"]);
    expect(models.find((row: { role: string }) => row.role === "review")).toMatchObject({ provider: "codex" });
  });

  test("gives a pack command the user's AI plan", async () => {
    const { home, engine } = await machineWith(["tools"]);
    writeFileSync(join(engine, "packs/tools/commands/hello.ts"), `await Bun.write(Bun.env.HOME + "/hello.txt", Bun.env.HEDGE_PLAN ?? "none");\n`);
    expect((await hedge(["hello"], home, engine)).code).toBe(0);
    expect(readFileSync(join(home, "hello.txt"), "utf8")).toBe("both");
  });

  test.if(process.platform === "linux")("runs a hedge heavy job as the hedge process itself, so a stop sent only to hedge reaches the job once", async () => {
    const home = temp.make("home-");
    const engine = engineWithCommands();
    cpSync(join(repoRoot, "src"), join(engine, "src"), { recursive: true });
    cpSync(join(repoRoot, "hedge"), join(engine, "hedge"));
    symlinkSync(join(repoRoot, "node_modules"), join(engine, "node_modules"));
    const profile = profileDir(["tools"]);
    const saved = JSON.parse(readFileSync(join(profile, "hedge.json"), "utf8"));
    writeFileSync(join(profile, "hedge.json"), JSON.stringify({ ...saved, settings: { "base.heavySlots": 1, "base.diskFloorGigabytes": 0 } }));
    expect((await hedge(["apply", "--profile", profile], home, engine)).code).toBe(0);
    const bin = temp.make("bin-");
    writeFileSync(join(bin, "systemd-run"), `#!/bin/sh\nwhile [ "$1" != -- ]; do shift; done; shift; exec "$@"\n`, { mode: 0o755 });
    const env = { ...Bun.env, HOME: home, XDG_RUNTIME_DIR: home, PATH: `${bin}:${Bun.env.PATH}` };
    const stops = join(home, "stops");
    const job = Bun.spawn(["sh", join(engine, "hedge"), "heavy", "--", "sh", "-c", `tail -f /dev/null 9>&- & tail=$!; trap 'kill $tail; echo TERM >> "$0"; exit 143' TERM; echo $$; wait $tail`, stops], { env, stdin: "ignore", stdout: "pipe", stderr: "pipe", detached: true });
    try {
      const reader = job.stdout.getReader();
      let said = "";
      while (!said.includes("\n")) {
        const { value, done } = await reader.read();
        if (done) break;
        said += new TextDecoder().decode(value);
      }
      expect(said).toBe(`${job.pid}\n`);
      process.kill(job.pid, "SIGTERM");
      expect(await job.exited).toBe(143);
      expect(readFileSync(stops, "utf8")).toBe("TERM\n");
    } finally {
      try { process.kill(-job.pid, "SIGKILL"); } catch {}
    }
  });

  test("runs a pack command inside a checkout without the checkout's .env files or bunfig.toml", async () => {
    const engine = engineWithCommands();
    cpSync(join(repoRoot, "src"), join(engine, "src"), { recursive: true });
    cpSync(join(repoRoot, "hedge"), join(engine, "hedge"));
    symlinkSync(join(repoRoot, "node_modules"), join(engine, "node_modules"));
    const home = temp.make("home-");
    expect((await hedge(["apply", "--profile", profileDir(["tools"])], home, engine)).code).toBe(0);
    const report = join(home, "env.json");
    writeFileSync(join(engine, "packs/tools/commands/hello.ts"), `await Bun.write(${JSON.stringify(report)}, JSON.stringify(Object.fromEntries(Object.entries(Bun.env).filter(([name]) => name.startsWith("CHECKOUT_")))));\n`);
    const checkout = bunCheckout(temp);
    const inherited = Object.fromEntries(Object.entries(Bun.env).filter(([key]) => !/^(HEDGE|FLEET)_|^NODE_ENV$/.test(key)));
    for (const nodeEnv of nodeEnvs) {
      rmSync(report, { force: true });
      const child = Bun.spawn(["sh", join(engine, "hedge"), "hello"], { cwd: checkout.dir, env: { ...inherited, HOME: home, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0", ...(nodeEnv ? { NODE_ENV: nodeEnv } : {}) }, stdout: "ignore", stderr: "pipe" });
      const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
      expect([nodeEnv, code, stderr, JSON.parse(readFileSync(report, "utf8"))]).toEqual([nodeEnv, 0, "", {}]);
    }
    expect(checkout.preloaded()).toBe(false);
  });

  test("sends a pack command's loopback requests past the user's HTTP proxy", async () => {
    const { home, engine } = await machineWith(["tools"]);
    const [proxy, target] = [countingListener(), countingListener()];
    try {
      writeFileSync(join(engine, "packs/tools/commands/hello.ts"), `process.env.HTTP_PROXY = ${JSON.stringify(proxy.url)};\nawait fetch(${JSON.stringify(`${target.url}/v1/models`)});\n`);
      expect((await hedge(["hello"], home, engine)).code).toBe(0);
      expect([proxy.connections(), target.connections()]).toEqual([0, 1]);
    } finally {
      proxy.stop();
      target.stop();
    }
  });

  test.each([
    ["no exceptions, so only NO_PROXY, which every client falls back to", {}, ["127.0.0.1,localhost", null]],
    ["only NO_PROXY", { NO_PROXY: "a.invalid" }, ["a.invalid,127.0.0.1,localhost", null]],
    ["only no_proxy", { no_proxy: "a.invalid" }, [null, "a.invalid,127.0.0.1,localhost"]],
    ["an empty NO_PROXY, which Codex reads as set and the others skip, so Hedge removes it", { NO_PROXY: "", no_proxy: "a.invalid" }, [null, "a.invalid,127.0.0.1,localhost"]],
    ["an empty no_proxy, which Hedge removes", { NO_PROXY: "a.invalid", no_proxy: "" }, ["a.invalid,127.0.0.1,localhost", null]],
    ["an empty no_proxy and no NO_PROXY", { no_proxy: "" }, ["127.0.0.1,localhost", null]],
    ["a bare wildcard beside an empty no_proxy", { NO_PROXY: "*", no_proxy: "" }, ["*", null]],
    ["two spellings that disagree, with spaces, blanks and repeats", { NO_PROXY: "a.invalid,localhost", no_proxy: " b.invalid , ,b.invalid" }, ["a.invalid,localhost,127.0.0.1", " b.invalid , ,b.invalid,127.0.0.1,localhost"]],
    ["a bare wildcard, which curl reads as skip every proxy", { NO_PROXY: "*", no_proxy: "b.invalid" }, ["*", "b.invalid,127.0.0.1,localhost"]],
    ["a padded wildcard and a blank value, which curl reads as one host and as no host", { NO_PROXY: " * ", no_proxy: " , " }, [" * ,127.0.0.1,localhost", " , ,127.0.0.1,localhost"]],
    ["a value of only spaces, which curl reads as no host", { NO_PROXY: "a.invalid", no_proxy: "  " }, ["a.invalid,127.0.0.1,localhost", "  ,127.0.0.1,localhost"]],
    ["a wildcard among other entries, which curl reads as a host", { NO_PROXY: "*,a.invalid", no_proxy: "*," }, ["*,a.invalid,127.0.0.1,localhost", "*,,127.0.0.1,localhost"]],
  ])("adds loopback to each proxy exception spelling of a pack command that holds a value, or to NO_PROXY alone, and removes an empty one: %s", async (_, exceptions, expected) => {
    const { home, engine } = await machineWith(["tools"]);
    const report = join(home, "exceptions.json");
    writeFileSync(join(engine, "packs/tools/commands/hello.ts"), `await Bun.write(${JSON.stringify(report)}, JSON.stringify([Bun.env.NO_PROXY, Bun.env.no_proxy]));\n`);
    expect((await hedge(["hello"], home, engine, exceptions)).code).toBe(0);
    expect(JSON.parse(readFileSync(report, "utf8"))).toEqual(expected);
  });

  test("hands a pack command its caller's own proxy exceptions beside the ones it widens, so the proxy key helper sees the route of the agent that calls it", async () => {
    const { home, engine } = await machineWith(["tools"]);
    const report = join(home, "exceptions.json");
    writeFileSync(join(engine, "packs/tools/commands/hello.ts"), `await Bun.write(${JSON.stringify(report)}, JSON.stringify([Bun.env.NO_PROXY ?? null, Bun.env.HEDGE_CALLER_NO_PROXY ?? null]));\n`);
    expect((await hedge(["hello"], home, engine, { NO_PROXY: "a.invalid" })).code).toBe(0);
    expect(JSON.parse(readFileSync(report, "utf8"))).toEqual(["a.invalid,127.0.0.1,localhost", JSON.stringify({ NO_PROXY: "a.invalid" })]);
    expect((await hedge(["hello"], home, engine, { no_proxy: "127.0.0.1", HEDGE_CALLER_NO_PROXY: JSON.stringify({ no_proxy: "b.invalid" }) })).code).toBe(0);
    expect(JSON.parse(readFileSync(report, "utf8"))).toEqual([null, JSON.stringify({ no_proxy: "127.0.0.1" })]);
  });

  test("refuses to start on a Bun that ignores --no-env-file, and says how to upgrade", async () => {
    const engine = engineWithCommands();
    cpSync(join(repoRoot, "hedge"), join(engine, "hedge"));
    const bin = temp.make("bin-");
    const ran = join(bin, "cli-ran");
    writeFileSync(join(bin, "bun"), `#!/bin/sh\n[ "$1" = --version ] && { echo 1.3.2; exit 0; }\n: > "${ran}"\n`, { mode: 0o755 });
    const child = Bun.spawn(["sh", join(engine, "hedge"), "help"], { env: { HOME: temp.make("home-"), PATH: `${bin}:/usr/bin:/bin` }, stdout: "pipe", stderr: "pipe" });
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect({ code, stdout, stderr, ran: existsSync(ran) }).toEqual({ code: 1, stdout: "", stderr: "Hedge needs Bun 1.3.3 or newer, and this is Bun 1.3.2. Run: bun upgrade\n", ran: false });
  });

  test("runs a leading hedge in a pack step with this engine's launcher, not one on PATH", async () => {
    const home = temp.make("home-");
    const engine = engineWithCommands();
    cpSync(join(repoRoot, "src"), join(engine, "src"), { recursive: true });
    cpSync(join(repoRoot, "hedge"), join(engine, "hedge"));
    symlinkSync(join(repoRoot, "node_modules"), join(engine, "node_modules"));
    const base = JSON.parse(readFileSync(join(engine, "packs/base/pack.json"), "utf8"));
    writeFileSync(join(engine, "packs/base/pack.json"), JSON.stringify({ ...base, steps: [] }));
    writeFileSync(join(engine, "packs/tools/pack.json"), JSON.stringify({ schema: 1, name: "tools", summary: "tools pack.", steps: [{ id: "greet", run: ["hedge", "hello", "from-step"] }] }));
    const lines: string[] = [];
    const code = await main(["apply", "--profile", profileDir(["tools"])], { home, engineRoot: engine, platform: "linux", env: {}, print: (line) => lines.push(line) });
    expect({ code, output: lines.join("\n") }).toMatchObject({ code: 0 });
    expect(readFileSync(join(home, "hello.txt"), "utf8")).toBe("tools from-step");
  });

  test("doctor --profile runs the nested hedge in a step's check against that profile, not the remembered one", async () => {
    const home = temp.make("home-");
    const engine = engineWithCommands();
    cpSync(join(repoRoot, "src"), join(engine, "src"), { recursive: true });
    cpSync(join(repoRoot, "hedge"), join(engine, "hedge"));
    symlinkSync(join(repoRoot, "node_modules"), join(engine, "node_modules"));
    const base = JSON.parse(readFileSync(join(engine, "packs/base/pack.json"), "utf8"));
    writeFileSync(join(engine, "packs/base/pack.json"), JSON.stringify({ ...base, steps: [] }));
    const settings = [{ key: "tools.name", question: "Which name?", type: "string" }];
    writeFileSync(join(engine, "packs/tools/pack.json"), JSON.stringify({ schema: 1, name: "tools", summary: "tools pack.", settings, steps: [{ id: "greet", run: ["true"], check: ["hedge", "hello"] }] }));
    writeFileSync(join(engine, "packs/tools/commands/hello.ts"), `await Bun.write(Bun.env.HOME + "/hello.txt", JSON.parse(Bun.env.HEDGE_SETTINGS ?? "{}")["tools.name"] ?? "none");\n`);
    const named = (name: string) => {
      const dir = profileDir(["tools"]);
      const file = JSON.parse(readFileSync(join(dir, "hedge.json"), "utf8"));
      writeFileSync(join(dir, "hedge.json"), JSON.stringify({ ...file, settings: { "tools.name": name } }));
      return dir;
    };
    const remembered = named("remembered");
    const chosen = named("chosen");
    const run = (args: string[]) => main(args, { home, engineRoot: engine, platform: "linux", env: {}, print: () => {} });
    expect(await run(["apply", "--profile", remembered])).toBe(0);
    expect(readFileSync(join(home, "hello.txt"), "utf8")).toBe("remembered");

    await run(["doctor", "--profile", chosen]);
    expect(readFileSync(join(home, "hello.txt"), "utf8")).toBe("chosen");
    expect(JSON.parse(readFileSync(join(home, ".config/hedge/machine.json"), "utf8")).profileDir).toBe(remembered);
  });

  test("doctor --profile runs a pack.ts check against that profile, not the remembered one", async () => {
    const home = temp.make("home-");
    const engine = engineWithCommands();
    cpSync(join(repoRoot, "src"), join(engine, "src"), { recursive: true });
    cpSync(join(repoRoot, "hedge"), join(engine, "hedge"));
    symlinkSync(join(repoRoot, "node_modules"), join(engine, "node_modules"));
    const base = JSON.parse(readFileSync(join(engine, "packs/base/pack.json"), "utf8"));
    writeFileSync(join(engine, "packs/base/pack.json"), JSON.stringify({ ...base, steps: [] }));
    mkdirSync(join(engine, "packs/probe"));
    writeFileSync(
      join(engine, "packs/probe/pack.ts"),
      `export default { sdk: 1, name: "probe", summary: "probe pack.", register(hedge) {
  const greeting = hedge.setting({ key: "probe.greeting", type: "string", question: "Which greeting?" });
  hedge.check({ id: "probe-greeted", say: "Greet with the chosen profile.", test: async (ctx) => ctx.get(greeting) === "chosen" });
} };\n`,
    );
    const named = (name: string) => {
      const dir = profileDir(["probe"]);
      const file = JSON.parse(readFileSync(join(dir, "hedge.json"), "utf8"));
      writeFileSync(join(dir, "hedge.json"), JSON.stringify({ ...file, settings: { "probe.greeting": name } }));
      return dir;
    };
    const lines: string[] = [];
    const run = (args: string[]) => main(args, { home, engineRoot: engine, platform: "linux", env: {}, print: (line) => lines.push(line) });
    await run(["apply", "--profile", named("remembered")]);
    lines.length = 0;
    await run(["doctor"]);
    expect(lines).toContain("To do: Greet with the chosen profile.");

    lines.length = 0;
    await run(["doctor", "--profile", named("chosen")]);
    expect(lines).not.toContain("To do: Greet with the chosen profile.");
  });

  test("leaves hedge explain with a topic other than packs to an enabled pack's explain command", async () => {
    const home = temp.make("home-");
    const engine = engineWithCommands();
    writeFileSync(join(engine, "packs/tools/commands/explain.ts"), `await Bun.write(Bun.env.HOME + "/explain.txt", Bun.argv.slice(2).join(" "));\n`);
    expect((await hedge(["apply", "--profile", profileDir(["tools"])], home, engine)).code).toBe(0);
    expect((await hedge(["explain", "status", "x"], home, engine)).code).toBe(0);
    expect(readFileSync(join(home, "explain.txt"), "utf8")).toBe("status x");
  });

  test("reports a command that two enabled packs ship", async () => {
    const home = temp.make("home-");
    const result = await hedge(["apply", "--profile", profileDir(["tools", "rival"])], home, engineWithCommands());
    expect(result).toMatchObject({ code: 1, output: "hedge: command hello is shipped by both tools and rival" });
    expect(existsSync(join(home, ".agents"))).toBe(false);
  });

  test("names the pack to turn on for a command of a disabled pack", async () => {
    const { home, engine } = await machineWith([]);
    expect(await hedge(["hello"], home, engine)).toMatchObject({ code: 2, output: "hedge hello comes from the Rival Tools pack, which is off. Turn it on with hedge packs." });
    expect(existsSync(join(home, "hello.txt"))).toBe(false);
    expect((await hedge(["nope"], home, engine)).output).toStartWith("hedge: unknown command nope");
  });
});

function countingListener() {
  let opened = 0;
  const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { open: () => { opened += 1; }, data: (socket) => { socket.end("HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}"); } } });
  return { url: `http://127.0.0.1:${listener.port}`, connections: () => opened, stop: () => listener.stop(true) };
}
