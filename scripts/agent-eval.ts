import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { gradeSession } from "./agent-eval/grade.ts";
import { stageCheckout, writeHome } from "./agent-eval/home.ts";
import { hostRelay } from "./agent-eval/relay.ts";
import { type Case, type Grade, refusals } from "./agent-eval/run.ts";

const here = join(import.meta.dir, "agent-eval");
const image = "hedge-agent-eval";
const maxJobs = 6;
const usage = `Usage: bun scripts/agent-eval.ts [--runs 3] [--jobs ${maxJobs}] [--case <name part>]... [--split tune|held] [--hedge <checkout>] [--model claude-opus-5-6] [--effort high] [--out <new folder>]`;

class UsageError extends Error {}

function optionsOf(args: string[]) {
  const values: Record<string, string[]> = {};
  for (let at = 0; at < args.length; at += 2) {
    const name = args[at]!.replace(/^--/, "");
    if (!["runs", "jobs", "case", "split", "hedge", "model", "effort", "out"].includes(name) || args[at + 1] === undefined) throw new UsageError(usage);
    (values[name] ??= []).push(args[at + 1]!);
  }
  const one = (name: string, fallback: string) => values[name]?.at(-1) ?? fallback;
  const runs = Number(one("runs", "3"));
  const jobs = Number(one("jobs", String(maxJobs)));
  if (!Number.isInteger(runs) || runs < 1) throw new UsageError("--runs takes a whole number from 1");
  if (!Number.isInteger(jobs) || jobs < 1 || jobs > maxJobs) throw new UsageError(`--jobs takes 1 to ${maxJobs}`);
  return { runs, jobs, names: values.case ?? [], split: values.split?.at(-1), hedge: resolve(one("hedge", join(import.meta.dir, ".."))), model: one("model", "claude-opus-5-6"), effort: one("effort", "high"), out: values.out?.at(-1) };
}

export function modelAccess(env: Record<string, string | undefined>) {
  const file = join(env.HOME ?? homedir(), ".claude/settings.json");
  const settings = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  const helper = !env.ANTHROPIC_API_KEY && settings.apiKeyHelper ? Bun.spawnSync(["sh", "-c", settings.apiKeyHelper], { env }) : undefined;
  if (helper && !helper.success) throw new UsageError("The apiKeyHelper in ~/.claude/settings.json failed");
  const key = env.ANTHROPIC_API_KEY || helper?.stdout.toString().trim();
  if (!key) throw new UsageError("Set ANTHROPIC_API_KEY, or an apiKeyHelper in ~/.claude/settings.json. The key stays outside the container.");
  return { key, upstream: env.ANTHROPIC_BASE_URL || settings.env?.ANTHROPIC_BASE_URL || "https://api.anthropic.com" };
}

export async function loadCases(folder = join(here, "cases")) {
  const names = readdirSync(folder).sort();
  return Promise.all(names.map(async (name) => ({ name, dir: join(folder, name), ...(await import(join(folder, name, "grade.ts"))).default as Case })));
}

export type Result = Grade & { name: string; split: Case["split"]; run: number; error?: string; refused: string[]; cost: number; turns: number; seconds: number; model?: string };

export function table(results: Result[]) {
  const rows = [["case", "split", "passed", "refused calls", "turns", "seconds"]];
  const mean = (list: Result[], pick: (result: Result) => number) => (list.reduce((sum, result) => sum + pick(result), 0) / list.length).toFixed(1);
  const row = (name: string, split: string, list: Result[]) => {
    const scored = list.filter(({ error }) => !error);
    const errors = list.length - scored.length;
    // A session that ran out of time reports no turns, so it counts as a failure but not in the averages.
    const finished = scored.filter(({ turns }) => turns);
    rows.push([name, split, `${scored.filter(({ pass }) => pass).length}/${scored.length}${errors ? ` (${errors} not scored)` : ""}`, ...finished.length ? [mean(finished, ({ refused }) => refused.length), mean(finished, ({ turns }) => turns), mean(finished, ({ seconds }) => seconds)] : ["-", "-", "-"]]);
  };
  for (const name of new Set(results.map(({ name }) => name))) {
    const list = results.filter((result) => result.name === name);
    row(name, list[0]!.split, list);
  }
  for (const split of ["tune", "held"] as const) {
    const list = results.filter((result) => result.split === split);
    if (list.length) row("all", split, list);
  }
  const widths = rows[0]!.map((_, column) => Math.max(...rows.map((cells) => cells[column]!.length)));
  return rows.map((cells) => cells.map((cell, column) => cell.padEnd(widths[column]!)).join("  ").trimEnd()).join("\n");
}

async function main(args: string[]) {
  const options = optionsOf(args);
  const { key, upstream } = modelAccess(process.env);
  const cases = (await loadCases()).filter(({ name, split }) => (!options.names.length || options.names.some((part) => name.includes(part))) && (!options.split || split === options.split));
  if (!cases.length) throw new UsageError("no case matches");
  const modules = join(options.hedge, "node_modules");
  if (!existsSync(modules)) throw new UsageError(`Run bun install in ${options.hedge} first: its hooks need their packages`);
  if (options.out === "" || options.out && existsSync(resolve(options.out))) throw new UsageError("--out takes the path of a new folder");
  if (options.out && resolve(options.out).startsWith(`${modules}/`)) throw new UsageError("--out must be outside node_modules, which every session can read");
  const out = resolve(options.out ?? mkdtempSync(join(tmpdir(), "agent-eval-")));
  mkdirSync(out, { recursive: true });
  const built = Bun.spawnSync(["docker", "build", "-q", "-t", image, here], { stdout: "ignore", stderr: "inherit" });
  if (!built.success) throw new Error("docker could not build the image");
  const claude = Bun.which("claude");
  if (!claude) throw new UsageError("Claude Code is not installed");
  const claudePath = realpathSync(claude);
  const scratch = mkdtempSync(join(tmpdir(), "agent-eval-run-"));
  const relay = hostRelay(join(scratch, "model.sock"), upstream, key);
  const template = join(scratch, "home");
  await writeHome(template, options.hedge, join(scratch, "skills"));
  const checkout = join(scratch, "checkout");
  stageCheckout(options.hedge, checkout);

  async function runCase(item: (typeof cases)[number], run: number): Promise<Result> {
    const log = join(out, `${item.name}-${run}`);
    const home = join(log, "home");
    mkdirSync(join(log, "log"), { recursive: true });
    cpSync(template, home, { recursive: true, verbatimSymlinks: true });
    mkdirSync(join(log, "grade"));
    const container = <Err extends "pipe" | "ignore">(stderr: Err, mounts: string[], more: string[]) => Bun.spawn(["docker", "run", "--rm", "--init", "--network", "none", "--memory", "3g", "--user", `${process.getuid!()}:${process.getgid!()}`, "-e", "HOME=/home/dev",
      ...[`${home}:/home/dev`, `${process.execPath}:/usr/local/bin/bun:ro`, ...mounts].flatMap((mount) => ["-v", mount]), ...more], { stdout: "ignore", stderr });
    // The session sees its task, its world and the staged checkout, never a grader.
    const world = ["prompt.md", "setup.sh", "gh.json"].filter((name) => existsSync(join(item.dir, name))).map((name) => `${join(item.dir, name)}:/case/${name}:ro`);
    const session = container("pipe", [`${join(log, "log")}:/log`, ...world, ...["enter.sh", "relay.ts", "bin/gh"].map((name) => `${join(here, name)}:/eval/${name}:ro`), `${checkout}:${options.hedge}:ro`, `${realpathSync(modules)}:${modules}:ro`, `${join(scratch, "model.sock")}:/run/eval/model.sock`, `${claudePath}:/usr/local/bin/claude:ro`],
      ["-e", `EVAL_MODEL=${options.model}`, "-e", `EVAL_EFFORT=${options.effort}`, image, "bash", "/eval/enter.sh"]);
    const stderr = await new Response(session.stderr as ReadableStream).text();
    const exit = await session.exited;
    const grader = container("ignore", [`${join(log, "log")}:/log:ro`, `${join(log, "grade")}:/grade`, `${here}:/eval:ro`], [image, "timeout", "-k", "5", "60", "bun", "/eval/grade.ts", "/home/dev", "/log/stream.jsonl", `/eval/cases/${item.name}/grade.ts`, "/grade/grade.json"]);
    const graderExit = await grader.exited;
    const graded = join(log, "grade/grade.json");
    if (!existsSync(graded) || !lstatSync(graded).isFile()) throw new Error(`the grader wrote no grade and ended with exit code ${graderExit}`);
    const { read, grade } = JSON.parse(readFileSync(graded, "utf8")) as Awaited<ReturnType<typeof gradeSession>>;
    // An agent that never finishes gave a wrong answer. Every other early end says nothing about the checkout.
    const slow = exit === 124 && !read.hookError;
    const problem = slow ? undefined : read.hookError ?? read.error ?? (exit ? `the session ended with exit code ${exit}` : undefined);
    const error = problem && `${problem} ${stderr.slice(0, 200)}`.trim();
    const result = { name: item.name, split: item.split, run, ...error ? { pass: false, why: error, error } : slow ? { pass: false, why: "ran out of time" } : grade, refused: refusals(read), cost: read.cost, turns: read.turns, seconds: read.seconds, model: read.model };
    console.error(`${error ? "?" : result.pass ? "PASS" : "FAIL"} ${item.name} ${run}: ${result.why}`);
    return result;
  }

  const queue = Array.from({ length: options.runs }, (_, run) => cases.map((item) => ({ item, run: run + 1 }))).flat();
  const results: Result[] = [];
  await Promise.all(Array.from({ length: options.jobs }, async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      const { item, run } = next;
      results.push(await runCase(item, run).catch((error): Result => ({ name: item.name, split: item.split, run, pass: false, why: "no grade", error: String(error), refused: [], cost: 0, turns: 0, seconds: 0 })));
    }
  }));
  await relay.stop(true);
  rmSync(scratch, { recursive: true, force: true });
  results.sort((left, right) => left.name.localeCompare(right.name) || left.run - right.run);
  const commit = Bun.spawnSync(["git", "-C", options.hedge, "rev-parse", "--short", "HEAD"]).stdout.toString().trim();
  writeFileSync(join(out, "results.json"), JSON.stringify({ commit, model: options.model, effort: options.effort, results }, null, 2));
  console.log(`${table(results)}\n\nHedge ${commit}, ${options.model} at ${options.effort} effort. Transcripts: ${out}`);
  return results.some(({ error }) => error) ? 1 : 0;
}

if (import.meta.main) {
  try {
    process.exit(await main(Bun.argv.slice(2)));
  } catch (error) {
    console.error((error as Error).message);
    process.exit(error instanceof UsageError ? 2 : 1);
  }
}
