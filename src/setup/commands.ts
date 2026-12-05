import { spawn } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { homedir, platform } from "node:os";
import { appLauncherRefusal, t3Command, withoutT3Overrides } from "../adapters/t3/launcher.ts";
import { envFor } from "../repo-env.ts";

export type ExecResult = { code: number; output: string; stdout: string };
/** input: text for the command's standard input, so a secret never goes on its command line. */
export type Exec = (command: string[], options?: { cwd?: string; timeoutMs?: number; input?: string }) => Promise<ExecResult>;
/** A command running in the background: stop ends it and everything it started, and exited gives its exit code, 127 when it could not start. */
export type Started = { stop(): void; exited: Promise<number> };

/** What setup needs from the machine: commands, a clock, and a browser. Tests replace each one. */
export type Machine = {
  exec: Exec;
  /** Starts a sign-in command in the background, its output shown in the terminal. */
  start(command: string[]): Started;
  /** Runs a command in the foreground with its output in the terminal, and the keyboard too when it needs input: /dev/tty, so it works when setup's own input is a pipe. */
  run(command: string[], options?: { input?: boolean }): Promise<number>;
  sleep(ms: number): Promise<void>;
  openUrl(url: string): Promise<void>;
  has(tool: string): boolean;
  t3Refusal?(): string | undefined;
};

type Environment = Record<string, string | undefined>;
export type ThisMachine = { os: NodeJS.Platform; home: string; env: Environment };

export function localMachine({ os, home, env }: ThisMachine): Machine {
  const local = (command: string[]) => (command[0] === "t3" ? t3Command(home, os, command.slice(1)) : command);
  const execEnv = (command: string[]) => (os === "darwin" ? { ...withoutT3Overrides(envFor(command, env)), HOME: env.HOME || home } : envFor(command, env));
  const machine: Machine = {
    async exec(given, options = {}) {
      const command = local(given);
      const limited = options.timeoutMs !== undefined;
      let child: ReturnType<typeof Bun.spawn<"ignore" | Blob, "pipe", "pipe">> | undefined;
      const endGroup = () => {
        try {
          if (child) process.kill(-child.pid, "SIGKILL");
        } catch {}
      };
      const release = () => {
        process.off("exit", endGroup);
        process.off("SIGINT", interrupted).off("SIGTERM", interrupted);
      };
      const interrupted = (signal: NodeJS.Signals) => {
        endGroup();
        release();
        if (!process.listenerCount(signal)) process.kill(process.pid, signal);
      };
      if (limited) process.once("exit", endGroup).on("SIGINT", interrupted).on("SIGTERM", interrupted);
      try {
        child = Bun.spawn(command, { cwd: options.cwd, env: execEnv(command), stdin: options.input === undefined ? "ignore" : new Blob([options.input]), stdout: "pipe", stderr: "pipe", detached: limited });
      } catch {
        release();
        return { code: 127, output: "", stdout: "" };
      }
      const deadline = limited ? setTimeout(endGroup, options.timeoutMs) : undefined;
      try {
        const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
        return { code, output: `${stdout}${stderr}`, stdout };
      } finally {
        clearTimeout(deadline);
        release();
      }
    },
    start(given) {
      const command = local(given);
      const child = spawn(command[0]!, command.slice(1), { stdio: ["ignore", "inherit", "inherit"], detached: true, env });
      const exited = new Promise<number>((resolve) => {
        child.once("error", () => resolve(127));
        child.once("exit", (code) => resolve(code ?? 1));
      });
      let running = true;
      void exited.then(() => (running = false));
      const stop = () => {
        if (!running || child.pid === undefined) return;
        running = false;
        try {
          process.kill(-child.pid, "SIGTERM");
        } catch {}
      };
      process.once("exit", stop);
      void exited.then(() => process.off("exit", stop));
      return { stop, exited };
    },
    async run(given, options = {}) {
      const keyboard = options.input ? openKeyboard() : undefined;
      const command = local(given);
      try {
        return await Bun.spawn(command, { env, stdin: keyboard ?? (options.input ? "inherit" : "ignore"), stdout: "inherit", stderr: "inherit" }).exited;
      } catch {
        return 127;
      } finally {
        if (keyboard !== undefined) closeSync(keyboard);
      }
    },
    sleep: (ms) => Bun.sleep(ms),
    async openUrl(url) {
      const opener = os === "darwin" ? "open" : "xdg-open";
      if (Bun.which(opener)) await machine.exec([opener, url]);
    },
    has: (tool) => Bun.which(tool) !== null,
    t3Refusal: () => (os === "darwin" ? appLauncherRefusal(home) : undefined),
  };
  return machine;
}

export const realMachine = localMachine({ os: platform(), home: homedir(), env: Bun.env });

function openKeyboard(): number | undefined {
  try {
    return openSync("/dev/tty", "r");
  } catch {
    return undefined;
  }
}
