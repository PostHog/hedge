import type { Run } from "./pr-ci.ts";

export type Gh = (args: string[]) => Promise<string>;

export const ghWithin = (timeoutMs?: number): Gh => async (args) => {
  const child = Bun.spawn(["gh", ...args], { stdout: "pipe", stderr: "pipe" });
  let late = false;
  const deadline = timeoutMs === undefined ? undefined : setTimeout(() => { late = true; child.kill(); }, timeoutMs);
  try {
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    if (late) throw new Error(`gh ${args[0]} gave no answer within ${timeoutMs} ms`);
    if (code) throw new Error(`gh ${args[0]} failed: ${stderr.trim()}`);
    return stdout.trim();
  } finally {
    clearTimeout(deadline);
  }
};

export const runGh: Gh = ghWithin();

export const ghThrough = (run: Run): Gh => async (args) => {
  const result = run(["gh", ...args]);
  if (result.code) throw new Error(`gh ${args[0]} failed: ${result.stderr.trim().split("\n")[0] || "no output"}`);
  return result.stdout.trim();
};
