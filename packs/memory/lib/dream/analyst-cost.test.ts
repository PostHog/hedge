import { afterEach, expect, test } from "bun:test";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "smol-toml";
import { tempDirs } from "../../../../src/testing/git.ts";
import { codexProviderTable, macCodexProviderTable } from "../../../../src/adapters/provider-config/proxy-route.ts";
import { costCommand } from "../../../hub/lib/cost/collect.ts";
import type { ModelRow } from "../../../base/lib/models.ts";
import { AnalystFailure, modelAsk } from "./analyze.ts";
import { boundedSpawn } from "./spawn.ts";

const temp = tempDirs();
afterEach(() => temp.cleanup());

const engine = join(import.meta.dir, "../../..");
const lookup: ModelRow = { role: "lookup", work: "Lookup", provider: "codex", model: "codex-small", effort: "low" };
const fixture = (name: string) => readFileSync(join(import.meta.dir, `${name}.fixture.jsonl`), "utf8");
const fakeId = () => [8, 4, 4, 4, 12].map((size) => Array.from({ length: size }, () => "0123456789abcdef"[Math.floor(Math.random() * 16)]).join("")).join("-");
const lane = ["lane", "thread", "1"].join("-");

const hedgeRoute = { model_provider: "hedge-proxy", model_providers: { "hedge-proxy": codexProviderTable } };

function machine({ mapped = true, codex = hedgeRoute as object } = {}) {
  const home = temp.make("hedge-dream-cost-home-");
  mkdirSync(join(home, ".codex"), { recursive: true });
  writeFileSync(join(home, ".codex/config.toml"), stringify({ model: "codex-small", ...codex }));
  if (mapped) {
    mkdirSync(join(home, ".config/hedge/hooks/SessionStart"), { recursive: true });
    symlinkSync(join(engine, "hub/hooks/cost-session.ts"), join(home, ".config/hedge/hooks/SessionStart/cost-session.ts"));
  }
  return home;
}

function fakeCodex(events: string, code = 0) {
  const bin = temp.make("hedge-dream-cost-bin-");
  const argvLog = join(bin, "codex-argv");
  writeFileSync(join(bin, "events.jsonl"), events);
  writeFileSync(join(bin, "codex"), `#!/bin/sh
printf '%s\\n' "$@" > "${argvLog}"
cat >/dev/null
for arg in "$@"; do [ "$previous" = "-o" ] && printf '{"done":true}' > "$arg"; previous="$arg"; done
case " $* " in *" --json "*) cat "${join(bin, "events.jsonl")}" ;; esac
exit ${code}
`, { mode: 0o755 });
  const argv = () => readFileSync(argvLog, "utf8").split("\n").slice(0, -1);
  return { env: { PATH: `${bin}:${process.env.PATH}`, HEDGE_COST_THREAD_ID: lane }, argv };
}

async function sessions(home: string) {
  const out: string[] = [];
  const code = await costCommand(["sessions", "--since", new Date(Date.now() - 60_000).toISOString()], { home, env: {}, fetch, now: Date.now, log: () => {}, peers: () => ({ aliases: [], ask: async () => ({ code: 1, stdout: "", stderr: "" }) }), print: (text) => out.push(text), warn: () => {} });
  expect(code).toBe(0);
  return (JSON.parse(out.join("")) as { sessions: unknown[] }).sessions;
}

const configOf = (argv: string[]) => parse(argv.flatMap((arg, index) => (argv[index - 1] === "-c" ? [arg] : [])).join("\n"));

test("a Dream Codex analyst, whose hooks are off, writes the session id Codex printed and the lane's thread into the session map", async () => {
  const home = machine();
  const session = fakeId();
  const codex = fakeCodex(fixture("codex-answered").replace("THREAD_ID", session));
  const before = Date.now();
  expect(await modelAsk(lookup, home, codex.env, boundedSpawn(), "prompt", {})("input", home)).toEqual({ done: true });
  expect(await sessions(home)).toEqual([{ at: expect.any(Number), provider: "codex", session, thread: lane }]);
  expect(((await sessions(home))[0] as { at: number }).at).toBeGreaterThanOrEqual(before);
});

test("a Dream Codex run hands Codex Hedge's proxy route when the machine's Codex config holds it", async () => {
  const home = machine();
  const codex = fakeCodex(fixture("codex-answered").replace("THREAD_ID", fakeId()));
  expect(await modelAsk(lookup, home, codex.env, boundedSpawn(), "prompt", {})("input", home)).toEqual({ done: true });
  expect(configOf(codex.argv())).toMatchObject(hedgeRoute);
});

function lastTurnFailed(events: string) {
  const lines = events.trimEnd().split("\n");
  const failed = JSON.parse(lines.at(-1)!) as { type: string; error: { message: string } };
  expect(failed.type).toBe("turn.failed");
  failed.error.message = `turn failed: ${failed.error.message}`;
  return [...lines.slice(0, -1), JSON.stringify(failed)].join("\n") + "\n";
}

test("each Dream Codex launch reads the route again, so a route removed during a batch is not used by the launches after it", async () => {
  const home = machine();
  const codex = fakeCodex(fixture("codex-answered").replace("THREAD_ID", fakeId()));
  const ask = modelAsk(lookup, home, codex.env, boundedSpawn(), "prompt", {});
  expect(await ask("input", home)).toEqual({ done: true });
  expect(configOf(codex.argv())).toMatchObject(hedgeRoute);
  writeFileSync(join(home, ".codex/config.toml"), stringify({ model: "codex-small", model_provider: "openai" }));
  expect(await ask("input", home)).toEqual({ done: true });
  expect(Object.keys(configOf(codex.argv())).filter((key) => key.startsWith("model_provider"))).toEqual([]);
});

test("on a Mac beside the hub, a Dream Codex run passes on the Mac's own route, whose key command checks the proxy before it prints the key", async () => {
  const macRoute = { model_provider: "hedge-proxy", model_providers: { "hedge-proxy": macCodexProviderTable } };
  const home = machine({ codex: macRoute });
  const codex = fakeCodex(fixture("codex-answered").replace("THREAD_ID", fakeId()));
  expect(await modelAsk(lookup, home, codex.env, boundedSpawn(), "prompt", {})("input", home)).toEqual({ done: true });
  expect(configOf(codex.argv())).toMatchObject(macRoute);
});

test("a failed Dream Codex run still writes its session, and names the error of the failed turn Codex reported in its events", async () => {
  const home = machine();
  const session = fakeId();
  const codex = fakeCodex(lastTurnFailed(fixture("codex-failed").replace("THREAD_ID", session)), 1);
  const failure = await modelAsk(lookup, home, codex.env, boundedSpawn(), "prompt", {})("input", home).catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(AnalystFailure);
  expect((failure as AnalystFailure).reason).toBe("exit 1");
  expect((failure as AnalystFailure).detail).toStartWith("turn failed: unexpected status 401 Unauthorized");
  expect(await sessions(home)).toEqual([{ at: expect.any(Number), provider: "codex", session, thread: lane }]);
});

test("a Dream Codex run writes no session where the session map is off", async () => {
  const unmapped = machine({ mapped: false });
  const codex = fakeCodex(fixture("codex-answered").replace("THREAD_ID", fakeId()));
  expect(await modelAsk(lookup, unmapped, codex.env, boundedSpawn(), "prompt", {})("input", unmapped)).toEqual({ done: true });
  expect(await sessions(unmapped)).toEqual([]);
});

test("a Dream Codex run keeps its own route where the Codex config is not Hedge's unedited route, or where CODEX_HOME names any Codex home", async () => {
  const edited = { model_provider: "hedge-proxy", model_providers: { "hedge-proxy": { ...codexProviderTable, base_url: "https://gateway.example.com/v1" } } };
  const cases = [{ codex: { model_provider: "openai" } }, { codex: edited }, { codex: hedgeRoute, codexHome: () => temp.make("hedge-dream-cost-codex-home-") }, { codex: hedgeRoute, codexHome: (home: string) => join(home, ".codex") }];
  for (const { codex, codexHome } of cases) {
    const home = machine({ codex });
    const answered = fakeCodex(fixture("codex-answered").replace("THREAD_ID", fakeId()));
    const env = codexHome ? { ...answered.env, CODEX_HOME: codexHome(home) } : answered.env;
    expect(await modelAsk(lookup, home, env, boundedSpawn(), "prompt", {})("input", home)).toEqual({ done: true });
    const config = configOf(answered.argv());
    expect([codex, "model_provider" in config || "model_providers" in config]).toEqual([codex, false]);
  }
});
