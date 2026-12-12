import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AvailableSource } from "../../src/pack/types.ts";
import { tempDirs } from "../../src/testing/git.ts";
import { devbox, engineSource, resolveEngine, skillSources } from "../../src/testing/packs.ts";

const temp = tempDirs();
afterEach(() => temp.cleanup());
let engine: AvailableSource;
beforeAll(async () => (engine = await engineSource()));

const fixtures = join(import.meta.dir, "fixtures");
const command = join(import.meta.dir, "commands", "posthog-sign-in.ts");

type Tool = { answer?: string; text?: string; exit?: number };

function stubs(claude: Tool, codex: Tool) {
  const bin = temp.make("bin-");
  const stub = (name: string, args: string, tool: Tool) => {
    const body = tool.answer ? `cat "${join(fixtures, tool.answer)}"` : `printf '%s' '${tool.text ?? ""}'`;
    writeFileSync(join(bin, name), `#!/bin/sh\n[ "$*" = "${args}" ] || exit 2\n${body}\nexit ${tool.exit ?? 0}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  stub("claude", "mcp get posthog", claude);
  stub("codex", "mcp list --json", codex);
  return bin;
}

async function probed(claude: Tool, codex: Tool) {
  const plan = resolveEngine([engine, ...skillSources(temp.make("skills-"), engine)], { packs: ["posthog-self-driving"], plan: "both" }, devbox);
  const bin = stubs(claude, codex);
  const steps = plan.human.filter((step) => step.pack === "posthog-self-driving");
  return Object.fromEntries(
    await Promise.all(
      steps.map(async (step) => {
        const [hedge, name, ...args] = step.probe;
        expect([hedge, name]).toEqual(["hedge", "posthog-sign-in"]);
        const child = Bun.spawn(["bun", command, ...args], { stdout: "ignore", stderr: "ignore", env: { ...Bun.env, PATH: `${bin}:${Bun.env.PATH}` } });
        return [step.id, await child.exited];
      }),
    ),
  );
}

describe("the PostHog sign-in probes", () => {
  test("pass on the answers of Claude Code and Codex signed in to PostHog", async () => {
    expect(await probed({ answer: "claude-mcp-get-connected.txt" }, { answer: "codex-mcp-list-signed-in.json" })).toEqual({ "posthog-sign-in-claude": 0, "posthog-sign-in-codex": 0 });
  });

  test("fail on the answers of Claude Code and Codex that wait for a sign-in", async () => {
    expect(await probed({ answer: "claude-mcp-get-needs-auth.txt" }, { answer: "codex-mcp-list-signed-out.json" })).toEqual({ "posthog-sign-in-claude": 1, "posthog-sign-in-codex": 1 });
  });

  test("fail when a tool lists no PostHog server, cannot connect, answers what they cannot read, or exits failed", async () => {
    const signedInCodex = await Bun.file(join(fixtures, "codex-mcp-list-signed-in.json")).text();
    const otherServer = JSON.stringify(JSON.parse(signedInCodex).map((server: { name: string }) => ({ ...server, name: "other" })));
    expect(await probed({ text: 'No MCP server named "posthog".', exit: 1 }, { text: otherServer })).toEqual({ "posthog-sign-in-claude": 1, "posthog-sign-in-codex": 1 });
    expect(await probed({ text: "posthog:\n  Status: ✘ Failed to connect\n" }, { text: "not json" })).toEqual({ "posthog-sign-in-claude": 1, "posthog-sign-in-codex": 1 });
    expect(await probed({ answer: "claude-mcp-get-connected.txt", exit: 143 }, { answer: "codex-mcp-list-signed-in.json", exit: 1 })).toEqual({ "posthog-sign-in-claude": 1, "posthog-sign-in-codex": 1 });
  });
});
