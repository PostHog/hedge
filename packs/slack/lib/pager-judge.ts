import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { leanClaude, modelSessionEnv } from "../../base/lib/models.ts";

export type Verdict = { critical: number; time_sensitive: number; needs_recipient: number; recipient_answered: boolean; recipient_answer_at: string; page_if_unanswered: boolean; page: boolean; reason: string };
export type Failure = { error: string; stderr: string };
export type Call = Verdict | Failure;
export type Failed = (failure: Failure, attempt: number) => boolean;
export type Judge = (prompt: string, failed: Failed) => Promise<Call[]>;
export type JudgeOptions = { claude?: string; home: string; dir: string };

export const judgeModel = { model: "claude-haiku-5-5", effort: "high" } as const;
export const callsPerCheck = 3;
const gate = readFileSync(join(import.meta.dir, "pager-gate.md"), "utf8");
const timeoutMs = 150_000;
const score = { type: "integer" };
const schema = {
  type: "object",
  additionalProperties: false,
  required: ["critical", "time_sensitive", "needs_recipient", "recipient_answered", "recipient_answer_at", "page_if_unanswered", "page", "reason"],
  properties: { critical: score, time_sensitive: score, needs_recipient: score, recipient_answered: { type: "boolean" }, recipient_answer_at: { type: "string" }, page_if_unanswered: { type: "boolean" }, page: { type: "boolean" }, reason: { type: "string" } },
};

export const isFailure = (call: Call): call is Failure => "error" in call;
const tail = (text: string) => text.trim().split("\n").slice(-20).join("\n").slice(-2000);

function claudeArgv(claude: string): string[] {
  return [claude, "-p", "--model", judgeModel.model, "--effort", judgeModel.effort, "--setting-sources", "", "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}',
    "--disable-slash-commands", "--no-session-persistence", "--tools", "", "--permission-mode", "dontAsk", "--system-prompt", gate, "--output-format", "json", "--json-schema", JSON.stringify(schema)];
}

function verdictOf(stdout: string): Verdict | undefined {
  let answer: { is_error?: boolean; structured_output?: Partial<Verdict> } = {};
  try { answer = JSON.parse(stdout); } catch {}
  const verdict = answer.structured_output;
  return !answer.is_error && typeof verdict?.page === "boolean" && typeof verdict.recipient_answered === "boolean" && typeof verdict.recipient_answer_at === "string" && typeof verdict.page_if_unanswered === "boolean" && typeof verdict.reason === "string" ? (verdict as Verdict) : undefined;
}

async function askOnce(prompt: string, { claude = "claude", home, dir }: JudgeOptions): Promise<Call> {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lean = leanClaude(claudeArgv(claude), home, modelSessionEnv(process.env), dir);
  try {
    const child = Bun.spawn(lean.argv, { cwd: dir, env: lean.env, stdin: Buffer.from(prompt), stdout: "pipe", stderr: "pipe", timeout: timeoutMs });
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    if (code !== 0) return { error: `${judgeModel.model} exited with ${code}`, stderr: tail(stderr || stdout) };
    return verdictOf(stdout) ?? { error: `${judgeModel.model} gave no verdict`, stderr: tail(stderr || stdout) };
  } catch (error) {
    return { error: `${judgeModel.model} did not start: ${(error as Error).message}`, stderr: "" };
  }
}

async function askWithRetry(prompt: string, options: JudgeOptions, failed: Failed): Promise<Call> {
  for (let attempt = 1; ; attempt++) {
    const call = await askOnce(prompt, options);
    if (!isFailure(call)) return call;
    if (!failed(call, attempt) || attempt === 2) return call;
  }
}

export function haikuJudge(options: JudgeOptions): Judge {
  return (prompt, failed) => Promise.all(Array.from({ length: callsPerCheck }, () => askWithRetry(prompt, options, failed)));
}
