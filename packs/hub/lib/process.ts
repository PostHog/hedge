import { heldLocks } from "./box-lock.ts";

export type Env = Record<string, string | undefined>;
export type Result = { code: number; stdout: string; stderr: string };
export type Capture = (argv: string[], options: { env?: Env; stdin?: string; timeoutMs: number; inherit?: boolean }) => Promise<Result>;
export type Timer = (ms: number, fire: () => void) => () => void;

export const timedOut = 124;
export const timeoutResult = (timeoutMs: number, stdout = ""): Result => ({ code: timedOut, stdout, stderr: `timed out after ${timeoutMs} ms` });

function kill(target: number): void {
  try {
    process.kill(target, "SIGKILL");
  } catch {
    return;
  }
}

const realTimer: Timer = (ms, fire) => {
  const timeout = setTimeout(fire, Math.max(1, Math.ceil(ms)));
  return () => clearTimeout(timeout);
};

export const orphanGraceSeconds = 10;

function holdingLocks(argv: string[], locks: number[], timeoutMs: number): string[] {
  if (!locks.length) return argv;
  const closed = locks.map((_, index) => `${index + 3}>&-`).join(" ");
  return ["timeout", "-s", "KILL", String(Math.ceil(timeoutMs / 1000) + orphanGraceSeconds), "/bin/sh", "-c", `exec "$@" ${closed}`, "hedge-box-lock", ...argv];
}

export function captureWith(timer: Timer): Capture {
  return async (argv, { env, stdin, timeoutMs, inherit = false }) => {
    const output = inherit ? "inherit" : "pipe";
    const locks = heldLocks();
    const input = stdin === undefined ? "ignore" : new TextEncoder().encode(stdin);
    const child = Bun.spawn(holdingLocks(argv, locks, timeoutMs), { env: env as Record<string, string> | undefined, stdio: [input, output, output, ...locks], detached: true });
    let expired = false;
    const cancel = timer(timeoutMs, () => {
      expired = true;
      kill(-child.pid);
      kill(child.pid);
    });
    try {
      const text = (stream: ReadableStream<Uint8Array> | number | undefined) => (stream instanceof ReadableStream ? new Response(stream).text() : "");
      const [stdout, stderr, code] = await Promise.all([text(child.stdout), text(child.stderr), child.exited]);
      return expired ? timeoutResult(timeoutMs, stdout) : { code, stdout, stderr };
    } finally {
      cancel();
    }
  };
}

export const capture = captureWith(realTimer);
