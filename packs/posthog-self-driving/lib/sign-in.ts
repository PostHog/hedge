import { cannotTell } from "../../base/lib/command.ts";

export type Answer = { code: number; stdout: string };
type State = { code: number; says: string };
type Tool = { name: string; command: string[]; state: (answer: Answer) => State };

const signedIn = 0;
const usage = 2;
const waitsForPerson = 4;

const unreadable = (name: string): State => ({ code: cannotTell, says: `cannot read ${name}'s answer` });

function claudeState(answer: Answer): State {
  if (answer.code !== 0) return { code: waitsForPerson, says: "Claude Code lists no PostHog MCP server" };
  const status = answer.stdout.match(/^\s*Status:\s*(.+?)\s*$/m)?.[1];
  if (!status) return unreadable("Claude Code");
  if (/\bConnected$/.test(status)) return { code: signedIn, says: "Claude Code is signed in to PostHog" };
  return { code: /Needs authentication/.test(status) ? waitsForPerson : cannotTell, says: `Claude Code shows PostHog as ${status}` };
}

function codexState(answer: Answer): State {
  if (answer.code !== 0) return unreadable("Codex");
  let servers: unknown;
  try {
    servers = JSON.parse(answer.stdout);
  } catch {
    return unreadable("Codex");
  }
  if (!Array.isArray(servers)) return unreadable("Codex");
  const posthog = servers.find((server: { name?: unknown }) => server?.name === "posthog") as { auth_status?: unknown } | undefined;
  if (!posthog) return { code: waitsForPerson, says: "Codex lists no PostHog MCP server" };
  if (posthog.auth_status === "o_auth") return { code: signedIn, says: "Codex is signed in to PostHog" };
  return { code: posthog.auth_status === "not_logged_in" ? waitsForPerson : cannotTell, says: `Codex shows PostHog as ${String(posthog.auth_status)}` };
}

const tools: Record<string, Tool> = {
  claude: { name: "Claude Code", command: ["claude", "mcp", "get", "posthog"], state: claudeState },
  codex: { name: "Codex", command: ["codex", "mcp", "list", "--json"], state: codexState },
};

export async function readCommand(command: string[]): Promise<Answer> {
  const child = Bun.spawn(command, { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
  const [stdout, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  return { code, stdout };
}

export async function signInCommand(args: string[], io: { read: (command: string[]) => Promise<Answer>; print: (line: string) => void }): Promise<number> {
  const tool = args.length === 1 && Object.hasOwn(tools, args[0]!) ? tools[args[0]!]! : undefined;
  if (!tool) return io.print("Usage: hedge posthog-sign-in claude|codex"), usage;
  const state = await io.read(tool.command).then(tool.state, (error: Error): State => ({ code: cannotTell, says: `cannot run ${tool.command[0]}: ${error.message}` }));
  io.print(`hedge posthog-sign-in: ${state.says}`);
  return state.code;
}
