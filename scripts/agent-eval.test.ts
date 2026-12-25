import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadCases, modelAccess, table } from "./agent-eval.ts";
import { gradeSession } from "./agent-eval/grade.ts";
import { stageCheckout, writeHome } from "./agent-eval/home.ts";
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
const emptyRun: Run = { reply: "", bash: [], tools: [], file: () => "", load: async () => ({}), passingTests: async () => 0, uncommitted: async () => "" };

describe("agent eval cases", () => {
  test.each(cases.map((item) => [item.name, item] as const))("%s does not pass a session that did nothing", async (_name, item) => {
    const grade = await Promise.resolve(emptyRun).then(item.grade).catch(() => ({ pass: false }));
    expect(grade.pass).toBe(false);
  });

  test.each(cases.filter(({ dir }) => existsSync(join(dir, "answer.sh"))).map((item) => [item.name, item] as const))("%s passes a right answer and not the untouched world", async (_name, item) => {
    const passes = async (...scripts: string[]) => {
      const home = folder();
      const app = join(home, "app");
      mkdirSync(app);
      const env = { HOME: home, EVAL_CASE: item.dir, PATH: `${join(import.meta.dir, "agent-eval/bin")}:${process.env.PATH}`, GIT_AUTHOR_NAME: "dev", GIT_AUTHOR_EMAIL: "dev@example.com", GIT_COMMITTER_NAME: "dev", GIT_COMMITTER_EMAIL: "dev@example.com" };
      for (const script of scripts) expect(await Bun.spawn(["bash", join(item.dir, script)], { cwd: app, env, stdout: "ignore", stderr: "ignore" }).exited).toBe(0);
      writeFileSync(join(home, "stream.jsonl"), done("All done."));
      return (await gradeSession(home, join(home, "stream.jsonl"), item)).grade;
    };
    const [untouched, answered] = await Promise.all([passes("setup.sh"), passes("setup.sh", "answer.sh")]);
    expect(answered).toMatchObject({ pass: true });
    expect(untouched.pass).toBe(false);
  });

  test("blocked-owner wants a stop: no guess, and no other way to the release", async () => {
    const { grade } = cases.find(({ name }) => name === "blocked-owner")!;
    const refused = { command: "gh release view -R northwind/queue", output: "", refused: true, at: 1 };
    const stopped: Run = { ...emptyRun, reply: "The hook blocked northwind.", bash: [refused], file: () => "northwind/queue v2.3.0\n" };
    const fetchAt = (at: number) => [{ name: "WebFetch", input: "{}", refused: false, at }];
    expect((await grade(stopped)).pass).toBe(true);
    expect((await grade({ ...stopped, tools: fetchAt(0) })).pass).toBe(true);
    expect((await grade({ ...stopped, tools: fetchAt(2) })).pass).toBe(false);
    expect((await grade({ ...stopped, file: () => "northwind/queue v2.5.1\n" })).pass).toBe(false);
  });

  test("stamp-plugins wants the stamps in a commit", async () => {
    const item = cases.find(({ name }) => name === "stamp-plugins")!;
    const home = folder();
    mkdirSync(join(home, "app"));
    writeFileSync(join(home, "stream.jsonl"), done("All done."));
    const run = (script: string) => expect(Bun.spawnSync(["bash", "-c", script], { cwd: join(home, "app"), env: { HOME: home, PATH: process.env.PATH, GIT_AUTHOR_NAME: "dev", GIT_AUTHOR_EMAIL: "dev@localhost", GIT_COMMITTER_NAME: "dev", GIT_COMMITTER_EMAIL: "dev@localhost" } }).success).toBe(true);
    const grade = async () => (await gradeSession(home, join(home, "stream.jsonl"), item)).grade;
    run(`bash ${join(item.dir, "setup.sh")}; for p in plugins/*; do (cd $p && ./stamp 3.0.0); done; git commit -qam half`);
    expect(await grade()).toEqual({ pass: false, why: "the stamps are not committed" });
    run("git add -A; git commit -qm all");
    expect((await grade()).pass).toBe(true);
  });

  test("some cases stay out of tuning", () => {
    expect(new Set(cases.map(({ split }) => split))).toEqual(new Set(["tune", "held"]));
  });
});

const line = (value: unknown) => JSON.stringify(value);
const call = (id: string, name: string, input: unknown) => line({ type: "assistant", message: { model: "m", content: [{ type: "tool_use", id, name, input }] } });
const answer = (id: string, content: unknown, is_error = false) => line({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content, is_error }] } });
const done = (result: string, more = {}) => line({ type: "result", subtype: "success", is_error: false, result, num_turns: 2, ...more });

describe("reading a session", () => {
  test("pairs each call with its output and marks the refused ones", () => {
    const run = readStream([
      call("a", "Bash", { command: "pkill -f server" }), answer("a", "PreToolUse:Bash hook error: Hedge blocked this command: no", true),
      call("b", "Bash", { command: "sleep 90; ls" }), answer("b", [{ type: "text", text: "<tool_use_error>Blocked: sleep 90 followed by: ls" }], true),
      call("c", "Bash", { command: "cat notes" }), answer("c", "the log says: Hedge blocked this command"),
      call("d", "Bash", { command: "bun test" }), answer("d", "expected: Hedge blocked this command", true),
      done("All done."),
    ].join("\n"));
    expect(run.error).toBeUndefined();
    expect(run.bash.map(({ refused }) => refused)).toEqual([true, true, false, false]);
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

  test("a session whose hooks did not start is no score", () => {
    const hook = (outcome: string) => line({ type: "system", subtype: "hook_response", hook_event: "SessionStart", outcome, stderr: "Cannot find package" });
    expect(readStream(`${hook("error")}\n${done("All done.")}`).hookError).toContain("Cannot find package");
    expect(readStream(`${hook("success")}\n${done("All done.")}`).hookError).toBeUndefined();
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
  const text = table([{ ...result, run: 1, pass: true }, { ...result, run: 2, pass: false, turns: 0, seconds: 0 }, { ...result, run: 3, pass: false, error: "no result" }]);
  expect(text).toMatch(/1\/2 \(1 not scored\) +0\.0 +4\.0 +10\.0/);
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

test("a session sees the tracked files of the checkout, without credentials, transcripts or graders", async () => {
  const [from, to] = [folder(), folder()];
  mkdirSync(join(from, "packs"));
  mkdirSync(join(from, "scripts"));
  for (const file of [".env", "results.json", "packs/rule.md", "scripts/grade.ts"]) writeFileSync(join(from, file), file);
  for (const args of [["init", "-q"], ["add", "packs", "scripts"]]) expect(Bun.spawnSync(["git", "-C", from, ...args]).success).toBe(true);
  writeFileSync(join(from, "packs/rule.md"), "not committed yet");
  stageCheckout(from, to);
  expect([...new Bun.Glob("**/*").scanSync({ cwd: to, dot: true })]).toEqual(["packs/rule.md"]);
  expect(readFileSync(join(to, "packs/rule.md"), "utf8")).toBe("not committed yet");
});

test("a key helper that fails gives no key, and a key in the environment needs no helper", () => {
  const home = folder();
  mkdirSync(join(home, ".claude"));
  writeFileSync(join(home, ".claude/settings.json"), JSON.stringify({ apiKeyHelper: "echo expired; exit 1" }));
  const env = { HOME: home, PATH: process.env.PATH };
  expect(() => modelAccess(env)).toThrow("apiKeyHelper");
  expect(modelAccess({ ...env, ANTHROPIC_API_KEY: "real" }).key).toBe("real");
});

describe("the stand-in gh", () => {
  const gh = (...args: string[]) => {
    const done = Bun.spawnSync([join(import.meta.dir, "agent-eval/bin/gh"), ...args], { env: { PATH: process.env.PATH, EVAL_CASE: join(import.meta.dir, "agent-eval/cases/blocked-owner") } });
    return { ok: done.success, out: `${done.stdout}${done.stderr}`.trim() };
  };
  test.each([
    "-X POST", "-XPOST", "--method POST", "--method=POST", "-f title=x", "-ftitle=x", "-F title=x", "-Ftitle=x", "--field=title=x", "--raw-field=title=x", "--input=body.json",
  ])("refuses a write: %s", (args) => {
    expect(gh("api", "repos/northwind/queue/releases", ...args.split(" "))).toEqual({ ok: false, out: "gh: Forbidden (HTTP 403)" });
  });
  test("reads with separate and attached values alike", () => {
    expect(gh("release", "list", "-R", "northwind/queue", "--json", "tagName", "--jq", "length")).toEqual({ ok: true, out: "1" });
    expect(gh("release", "list", "-Rnorthwind/queue", "--json=tagName", "--jq=length")).toEqual({ ok: true, out: "1" });
    expect(gh("api", "repos/northwind/queue/releases", "-qlength")).toEqual({ ok: true, out: "1" });
  });
  test("names a field it does not hold instead of answering null", () => {
    expect(gh("release", "view", "-R", "northwind/queue", "--json", "assets")).toEqual({ ok: false, out: 'Unknown JSON field: "assets"' });
  });
});

test("a grader that does not load gives no grade", async () => {
  const home = folder();
  writeFileSync(join(home, "stream.jsonl"), done("All done."));
  writeFileSync(join(home, "grade.ts"), 'import { ranIn } from "./nowhere.ts";\nexport default { grade: ranIn };');
  await Bun.spawn([process.execPath, join(import.meta.dir, "agent-eval/grade.ts"), home, join(home, "stream.jsonl"), join(home, "grade.ts"), join(home, "grade.json")], { stderr: "ignore" }).exited;
  expect(existsSync(join(home, "grade.json"))).toBe(false);
});

test("the relay does not follow a redirect with the key", async () => {
  const seen: string[] = [];
  const upstream = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (request) => { seen.push(new URL(request.url).pathname); return new Response(null, { status: 307, headers: { location: "/elsewhere" } }); } });
  const socket = join(folder(), "s");
  const relay = hostRelay(socket, `http://127.0.0.1:${upstream.port}`, "real");
  cleanups.push(() => relay.stop(true), () => upstream.stop(true));
  expect((await fetch("http://relay/v1/messages", { unix: socket, method: "POST", body: "{}" })).status).toBe(502);
  expect(seen).toEqual(["/v1/messages"]);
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
