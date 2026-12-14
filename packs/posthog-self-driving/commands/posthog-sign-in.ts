import { runCommand } from "../../base/lib/command.ts";

const usage = 2;
const notSignedIn = 1;

const claudeStatus = (stdout: string) => stdout.match(/^\s*Status:\s*(.+?)\s*$/m)?.[1] ?? "";

function codexAuth(stdout: string) {
  try {
    const servers: unknown = JSON.parse(stdout);
    return Array.isArray(servers) ? servers.find((server: { name?: unknown }) => server?.name === "posthog")?.auth_status : undefined;
  } catch {
    return undefined;
  }
}

const tools: Record<string, { command: string[]; signedIn: (stdout: string) => boolean }> = {
  claude: { command: ["claude", "mcp", "get", "posthog"], signedIn: (stdout) => /\bConnected$/.test(claudeStatus(stdout)) },
  codex: { command: ["codex", "mcp", "list", "--json"], signedIn: (stdout) => codexAuth(stdout) === "o_auth" },
};

async function signedIn(args: string[]) {
  const tool = args.length === 1 && Object.hasOwn(tools, args[0]!) ? tools[args[0]!]! : undefined;
  if (!tool) return console.error("Usage: hedge posthog-sign-in claude|codex"), usage;
  const child = Bun.spawn(tool.command, { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
  const [stdout, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  return code === 0 && tool.signedIn(stdout) ? 0 : notSignedIn;
}

await runCommand(() => signedIn(Bun.argv.slice(2)), "hedge posthog-sign-in", notSignedIn);
