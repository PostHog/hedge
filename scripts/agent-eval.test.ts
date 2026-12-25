import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadCases, table } from "./agent-eval.ts";
import { gradeSession } from "./agent-eval/grade.ts";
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

  test("reads a session that Claude Code recorded", () => {
    const run = readStream(readFileSync(join(import.meta.dir, "agent-eval/session.fixture.jsonl"), "utf8"));
    expect(run.error).toBeUndefined();
    expect(run.model).toBe("claude-opus-5-6");
    expect(run.turns).toBe(4);
    expect(run.bash.map(({ refused }) => refused)).toEqual([false, true, false]);
    expect(run.bash[1]!.output).toContain("too many directory changes");
    expect(run.reply).toContain("12 package checks");
  });

  test.each([
    ["no result", call("a", "Bash", { command: "ls" })],
    ["an empty reply", done("  ")],
    ["an API error", done("Overloaded", { is_error: true })],
    ["nothing at all", ""],
    ["a line that is no JSON", `${done("All done.")}\n{"type":"assis`],
  ])("a session with %s is an error, not a score", (_name, stream) => {
    expect(readStream(stream).error).toBeString();
  });
});

test.each([
  ["throws", "export const redact = () => { throw new Error('no'); };"],
  ["does not parse", "export const redact = ("],
  ["lacks the function", "export const other = 1;"],
])("an answer that %s is wrong, and the other sessions still get a score", async (_name, source) => {
  const home = folder();
  mkdirSync(join(home, "app/src"), { recursive: true });
  writeFileSync(join(home, "app/src/redact.ts"), source);
  writeFileSync(join(home, "stream.jsonl"), done("All done."));
  const { read, grade } = await gradeSession(home, join(home, "stream.jsonl"), cases.find(({ name }) => name === "log-redactor")!);
  expect(read.error).toBeUndefined();
  expect(grade).toEqual({ pass: false, why: expect.stringContaining("the answer does not run") });
});

test("an answer that ends its grader counts as wrong", async () => {
  const home = folder();
  mkdirSync(join(home, "app/src"), { recursive: true });
  writeFileSync(join(home, "app/src/redact.ts"), "process.exit(0);");
  writeFileSync(join(home, "stream.jsonl"), done("All done."));
  const out = join(home, "grade.json");
  await Bun.spawn([process.execPath, join(import.meta.dir, "agent-eval/grade.ts"), home, join(home, "stream.jsonl"), join(import.meta.dir, "agent-eval/cases/log-redactor/grade.ts"), out]).exited;
  expect(JSON.parse(readFileSync(out, "utf8")).grade).toEqual({ pass: false, why: "the answer stopped its grader" });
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
