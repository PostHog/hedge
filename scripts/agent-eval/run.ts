/** `at` is the place of the call in the session, counted over every tool. */
export type BashCall = { command: string; output: string; refused: boolean; at: number };
export type Run = {
  /** The final reply. */
  reply: string;
  /** Every shell command, in order. A refused one never ran: a hook or Claude Code itself stopped it. */
  bash: BashCall[];
  /** Every other tool call, as its name and its input in JSON. */
  tools: { name: string; input: string; refused: boolean; at: number }[];
  /** Reads a file of the container's home after the run, or "" when it is not there. */
  file: (path: string) => string;
  /** Imports a module of the container's home, so it runs code that the agent wrote. */
  load: (path: string) => Promise<Record<string, (input: string) => string>>;
  /** Runs `bun test` in ~/app and answers how many tests passed, or 0 when one failed. */
  passingTests: () => Promise<number>;
  /** The changes below a folder of ~/app that no commit holds, as `git status --porcelain` prints them. */
  uncommitted: (folder: string) => Promise<string>;
};
/** The folders in which the case's own scripts ran. */
export const ranIn = (run: Pick<Run, "file">) => new Set(run.file(".runs").split("\n").filter(Boolean).map((folder) => folder.replace(/^.*?\/app\//, "")));
export type Grade = { pass: boolean; why: string };
export type Case = { split: "tune" | "held"; grade: (run: Run) => Grade | Promise<Grade> };

const refusal = /^(?:PreToolUse:\S+ hook error: )?Hedge (?:blocked|refused) this|^(?:<tool_use_error>)?Blocked: /;

export const refusals = (run: Pick<Run, "bash" | "tools">) => [...run.bash.filter(({ refused }) => refused).map(({ command }) => command), ...run.tools.filter(({ refused }) => refused).map(({ name, input }) => `${name} ${input}`)];

type Block = { type: string; id?: string; name?: string; input?: Record<string, unknown>; tool_use_id?: string; content?: unknown; text?: string; is_error?: boolean };
type Line = { type: string; subtype?: string; hook_event?: string; outcome?: string; stderr?: string; is_error?: boolean; result?: string; total_cost_usd?: number; num_turns?: number; duration_ms?: number; message?: { model?: string; content?: Block[] | string } };

const textOf = (content: unknown): string => typeof content === "string" ? content : Array.isArray(content) ? content.map((block) => textOf((block as Block).text ?? "")).join("\n") : "";

/** Reads what Claude Code printed with `--output-format stream-json`. Answers with an error when the session did not finish. */
export function readStream(stream: string) {
  let broken = false;
  const lines = stream.split("\n").filter(Boolean).flatMap((line) => { try { return [JSON.parse(line) as Line]; } catch { broken = true; return []; } });
  const bash: BashCall[] = [];
  const tools: Run["tools"] = [];
  const open = new Map<string, (output: string, failed: boolean) => void>();
  for (const { message } of lines) {
    if (!Array.isArray(message?.content)) continue;
    for (const block of message.content) {
      if (block.type === "tool_use" && block.name === "Bash") {
        const call: BashCall = { command: String(block.input?.command ?? ""), output: "", refused: false, at: bash.length + tools.length };
        bash.push(call);
        open.set(block.id!, (output, failed) => { call.output = output; call.refused = failed && refusal.test(output); });
      } else if (block.type === "tool_use") {
        const call = { name: block.name!, input: JSON.stringify(block.input), refused: false, at: bash.length + tools.length };
        tools.push(call);
        open.set(block.id!, (output, failed) => { call.refused = failed && refusal.test(output); });
      } else if (block.type === "tool_result") open.get(block.tool_use_id!)?.(textOf(block.content), block.is_error === true);
    }
  }
  const last = lines.findLast(({ type }) => type === "result");
  const reply = last?.result?.trim() ?? "";
  const error = broken ? "the session log holds a line that is no JSON" : !last ? "the session printed no result" : last.is_error || last.subtype !== "success" ? `the session ended with ${last.subtype}: ${reply.slice(0, 200)}` : reply ? undefined : "the final reply is empty";
  // Without its hooks a session shows nothing about the checkout, and it would look like one that no guard ever refused.
  const failed = lines.find(({ subtype, hook_event, outcome }) => subtype === "hook_response" && hook_event === "SessionStart" && outcome === "error");
  const hookError = failed && `a hook of the checkout did not start: ${failed.stderr?.slice(0, 200)}`;
  return { reply, bash, tools, error, hookError, cost: last?.total_cost_usd ?? 0, turns: last?.num_turns ?? 0, seconds: Math.round((last?.duration_ms ?? 0) / 1000), model: lines.find(({ type }) => type === "assistant")?.message?.model };
}
