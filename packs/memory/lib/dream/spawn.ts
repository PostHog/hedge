import type { Spawn } from "./analyze.ts";

export type After = (ms: number, stop: () => void) => () => void;

export const realTimer: After = (ms, stop) => {
  const timer = setTimeout(stop, ms);
  return () => clearTimeout(timer);
};

function stopGroup(group: number) {
  try { process.kill(-group, "SIGKILL"); } catch {}
}

const keptError = 65_536;

async function endOf(stream: ReadableStream<Uint8Array>) {
  const decoder = new TextDecoder();
  let text = "";
  for await (const chunk of stream) text = (text + decoder.decode(chunk, { stream: true })).slice(-keptError);
  return (text + decoder.decode()).slice(-keptError);
}

export function boundedSpawn(after: After = realTimer): Spawn {
  return async (argv, options) => {
    const child = Bun.spawn(argv, { cwd: options.cwd, env: options.env as Record<string, string>, stdin: new Blob([options.stdin]), stdout: "pipe", stderr: "pipe", detached: true });
    let timedOut = false;
    const clear = after(options.timeoutMs, () => { timedOut = true; stopGroup(child.pid); });
    try {
      const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), endOf(child.stderr), child.exited]);
      return { code, stdout, stderr, timedOut };
    } finally {
      clear();
    }
  };
}
