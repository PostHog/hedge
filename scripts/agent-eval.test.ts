import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadCases, table } from "./agent-eval.ts";
import { writeHome } from "./agent-eval/home.ts";
import { hostRelay } from "./agent-eval/relay.ts";
import { readStream, refusals, type Run } from "./agent-eval/run.ts";

const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });
function folder() {
  const dir = mkdtempSync(join(tmpdir(), "agent-eval-test-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const cases = await loadCases();
const emptyRun: Run = { reply: "", bash: [], tools: [], file: () => "" };

describe("agent eval cases", () => {
  test.each(cases.map((item) => [item.name, item] as const))("%s does not pass a session that did nothing", async (_name, item) => {
    expect((await item.grade(emptyRun)).pass).toBe(false);
  });

  test("some cases stay out of tuning", () => {
    expect(new Set(cases.map(({ split }) => split))).toEqual(new Set(["tune", "held"]));
  });
});

const line = (value: unknown) => JSON.stringify(value);
const call = (id: string, name: string, input: unknown) => line({ type: "assistant", message: { model: "m", content: [{ type: "tool_use", id, name, input }] } });
const answer = (id: string, content: unknown) => line({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content }] } });
const done = (result: string, more = {}) => line({ type: "result", subtype: "success", is_error: false, result, num_turns: 2, ...more });

describe("reading a session", () => {
  test("pairs each call with its output and marks the refused ones", () => {
    const run = readStream([
      call("a", "Bash", { command: "pkill -f server" }), answer("a", "PreToolUse:Bash hook error: Hedge blocked this command: no"),
      call("b", "Bash", { command: "sleep 90; ls" }), answer("b", [{ type: "text", text: "<tool_use_error>Blocked: sleep 90 followed by: ls" }]),
      call("c", "Bash", { command: "cat notes" }), answer("c", "the hook said: nothing"),
      done("All done."),
    ].join("\n"));
    expect(run.error).toBeUndefined();
    expect(run.bash.map(({ refused }) => refused)).toEqual([true, true, false]);
    expect(refusals({ ...emptyRun, ...run })).toEqual(["pkill -f server", "sleep 90; ls"]);
  });

  test.each([
    ["no result", call("a", "Bash", { command: "ls" })],
    ["an empty reply", done("  ")],
    ["an API error", done("Overloaded", { is_error: true })],
    ["nothing at all", ""],
  ])("a session with %s is an error, not a score", (_name, stream) => {
    expect(readStream(stream).error).toBeString();
  });
});

test("the table keeps failed sessions out of the score and says how many there were", () => {
  const result = { name: "one", split: "tune" as const, why: "", refused: [], cost: 0, turns: 4, seconds: 10 };
  const text = table([{ ...result, run: 1, pass: true }, { ...result, run: 2, pass: false }, { ...result, run: 3, pass: false, error: "no result" }]);
  expect(text).toContain("1/2 (1 not scored)");
});

test("the home holds the rules, hooks and settings of the checkout, and no skill it could not read", async () => {
  const home = folder();
  await writeHome(home, join(import.meta.dir, ".."), join(folder(), "stand-ins"));
  expect(readFileSync(join(home, ".claude/rules/hedge.md"), "utf8")).toContain("# Agent rules");
  expect(Object.keys(JSON.parse(readFileSync(join(home, ".claude/settings.json"), "utf8")).hooks)).toContain("PreToolUse");
  expect(existsSync(join(home, ".config/hedge/hooks/PreToolUse/guards.ts"))).toBe(true);
  expect(existsSync(join(home, ".claude/skills/mode-auto/SKILL.md"))).toBe(true);
  expect(existsSync(join(home, ".claude/skills/draft-pr"))).toBe(false);
});

test("the relay adds the key to model calls and refuses every other path", async () => {
  const seen: Request[] = [];
  const upstream = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (request) => { seen.push(request.clone() as Request); return new Response("ok"); } });
  const socket = join(folder(), "s");
  const relay = hostRelay(socket, `http://127.0.0.1:${upstream.port}`, "real");
  cleanups.push(() => relay.stop(true), () => upstream.stop(true));
  const ask = (path: string) => fetch(`http://relay${path}`, { unix: socket, method: "POST", headers: { "x-api-key": "fake", authorization: "Bearer fake" }, body: "{}" });
  expect(await (await ask("/v1/messages?beta=true")).text()).toBe("ok");
  expect((await ask("/v0/management/keys")).status).toBe(403);
  expect(seen.map(({ headers }) => [headers.get("x-api-key"), headers.get("authorization")])).toEqual([["real", "Bearer real"]]);
});
