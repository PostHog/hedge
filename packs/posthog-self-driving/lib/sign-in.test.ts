import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { cannotTell } from "../../base/lib/command.ts";
import { signInCommand, type Answer } from "./sign-in.ts";

const fixture = (name: string) => Bun.file(join(import.meta.dir, "..", "fixtures", name)).text();
const manifest = await Bun.file(join(import.meta.dir, "..", "pack.json")).json();

async function asked(args: string[], answers: Record<string, Answer | Error>) {
  const lines: string[] = [];
  const commands: string[][] = [];
  const code = await signInCommand(args, {
    read: async (command) => {
      commands.push(command);
      const answer = answers[command[0]!];
      if (answer instanceof Error) throw answer;
      return answer ?? { code: 1, stdout: "" };
    },
    print: (line) => lines.push(line),
  });
  return { code, lines, commands };
}

describe("hedge posthog-sign-in", () => {
  test("reads Claude Code's sign-in from claude mcp get, which exits 0 signed in or not", async () => {
    const connected = await asked(["claude"], { claude: { code: 0, stdout: await fixture("claude-mcp-get-connected.txt") } });
    expect(connected).toEqual({ code: 0, lines: ["hedge posthog-sign-in: Claude Code is signed in to PostHog"], commands: [["claude", "mcp", "get", "posthog"]] });
    const waiting = await asked(["claude"], { claude: { code: 0, stdout: await fixture("claude-mcp-get-needs-auth.txt") } });
    expect([waiting.code, waiting.lines]).toEqual([4, ["hedge posthog-sign-in: Claude Code shows PostHog as ! Needs authentication"]]);
  });

  test("reads Codex's sign-in from the posthog entry of codex mcp list --json", async () => {
    const signedIn = await asked(["codex"], { codex: { code: 0, stdout: await fixture("codex-mcp-list-signed-in.json") } });
    expect(signedIn).toEqual({ code: 0, lines: ["hedge posthog-sign-in: Codex is signed in to PostHog"], commands: [["codex", "mcp", "list", "--json"]] });
    const waiting = await asked(["codex"], { codex: { code: 0, stdout: await fixture("codex-mcp-list-signed-out.json") } });
    expect([waiting.code, waiting.lines]).toEqual([4, ["hedge posthog-sign-in: Codex shows PostHog as not_logged_in"]]);
    const other = JSON.parse(await fixture("codex-mcp-list-signed-in.json")).map((entry: { name: string }) => ({ ...entry, name: "other" }));
    expect((await asked(["codex"], { codex: { code: 0, stdout: JSON.stringify(other) } })).code).toBe(4);
  });

  test("waits for the person when the tool lists no PostHog server, and cannot tell when it does not answer as it did", async () => {
    expect((await asked(["claude"], { claude: { code: 1, stdout: "" } })).code).toBe(4);
    expect((await asked(["claude"], { claude: { code: 0, stdout: "posthog:\n  Status: ✗ Failed to connect\n" } })).code).toBe(cannotTell);
    expect((await asked(["claude"], { claude: new Error("spawn claude ENOENT") })).lines).toEqual(["hedge posthog-sign-in: cannot run claude: spawn claude ENOENT"]);
    expect((await asked(["claude"], { claude: new Error("spawn claude ENOENT") })).code).toBe(cannotTell);
    expect((await asked(["codex"], { codex: { code: 0, stdout: "not json" } })).code).toBe(cannotTell);
    expect((await asked(["codex"], { codex: { code: 2, stdout: "" } })).code).toBe(cannotTell);
    expect((await asked(["gemini"], {})).code).toBe(2);
  });

  test("the pack's sign-in steps probe with this command, one for each tool", () => {
    expect(manifest.human.map((step: { id: string; probe: string[] }) => [step.id, step.probe])).toEqual([
      ["posthog-sign-in-claude", ["hedge", "posthog-sign-in", "claude"]],
      ["posthog-sign-in-codex", ["hedge", "posthog-sign-in", "codex"]],
    ]);
  });
});
