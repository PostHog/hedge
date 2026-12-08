import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { leanClaude, modelSessionEnv, type ModelRow } from "../../../base/lib/models.ts";
import { stateDir } from "./config.ts";

export function leanCommand(row: ModelRow, command = "claude"): string[] {
  return [command, "-p", "--model", row.model, "--effort", row.effort, "--setting-sources", "", "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}',
    "--disable-slash-commands", "--no-session-persistence", "--tools", "", "--permission-mode", "dontAsk"];
}

export type LeanRun = { stdout: string; stderr: string; code: number };

export async function runLean(argv: string[], home: string, folder: string, prompt: string, timeout: number): Promise<LeanRun> {
  const parent = join(stateDir(home), folder);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const cwd = mkdtempSync(join(parent, "run-"));
  try {
    const lean = leanClaude(argv, home, modelSessionEnv(process.env), cwd);
    const child = Bun.spawn(lean.argv, { cwd, env: lean.env, stdin: Buffer.from(prompt), stdout: "pipe", stderr: "pipe", timeout });
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { stdout, stderr, code };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}
