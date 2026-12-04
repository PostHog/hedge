import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../src/cli.ts";

const root = join(import.meta.dir, "..");
const guidePath = join(root, "docs/getting-started.md");
const read = (path: string) => readFileSync(path, "utf8");

async function hedgeCommands() {
  let usage = "";
  await main(["help"], { home: "/nonexistent", engineRoot: root, platform: "linux", print: (line) => (usage += line) });
  return new Set([...usage.matchAll(/^ {2}hedge ([a-z]+)/gm)].map((match) => match[1]));
}

describe("the getting-started guide", () => {
  test("the README links it", () => {
    expect(existsSync(guidePath)).toBe(true);
    expect(read(join(root, "README.md"))).toContain("(docs/getting-started.md)");
  });

  test("walks from the install line to a linked devbox", () => {
    const guide = read(guidePath);
    expect(guide).toContain("curl -fsSL https://raw.githubusercontent.com/PostHog/hedge/main/get.sh | sh");
    expect(guide).toContain("hedge devbox add");
    expect(guide).toContain("t3 up --connect");
  });

  test("sets up a plain machine's SSH host for the hub before it adds the machine", () => {
    const guide = read(guidePath).replace(/\s+/g, " ");
    const route = guide.indexOf("Then give the machine an SSH host for the hub, named as in your profile, as `SETUP.md` step 9 says.");
    const add = guide.indexOf("Then run `hedge machine add <ssh host>` on the hub.");
    expect([route >= 0, route < add]).toEqual([true, true]);
  });

  test("runs only hedge commands that exist", async () => {
    const known = await hedgeCommands();
    const used = [...read(guidePath).matchAll(/\bhedge ([a-z]+)\b/g)].map((match) => match[1]);
    expect(used.length).toBeGreaterThan(0);
    expect(used.filter((command) => !known.has(command))).toEqual([]);
  });

  test("starts on a Mac or any Linux VM, with Coder as one optional provider", () => {
    const guide = read(guidePath);
    const headings = [...guide.matchAll(/^## (.+)$/gm)].map((match) => match[1]!);
    expect(headings.slice(0, 6)).toEqual(["1. Start on your Mac", "2. Install Hedge on a Linux VM", "3. Make it your hub", "4. Add more Linux VMs", "5. Start threads on the nodes", "On Coder"]);
    expect(guide).toContain("curl -fsSL https://raw.githubusercontent.com/PostHog/hedge/main/get.sh | HEDGE_MAC_PREVIEW=1 sh");
    const beforeCoder = guide.slice(0, guide.indexOf("\n## On Coder\n"));
    expect(beforeCoder.match(/```sh\n[^`]*\bcoder\b/)).toBeNull();
    expect(beforeCoder.replace(/\s+/g, " ")).toContain("Not built yet: adding a Mac over SSH, a Mac as the hub, and moving an existing hub.");
  });

  test("puts the installed commands on the shell's PATH after the Linux install, adds the Hub pack with the MCP gateway off, and installs the Coder CLI on the hub before the hub signs in to Coder", () => {
    const guide = read(guidePath);
    const blocks = [...guide.matchAll(/^```sh\n([\s\S]*?)^```$/gm)].map((match) => match[1]!);
    const install = blocks.findIndex((block) => block.includes("get.sh | sh"));
    expect(blocks[install + 1]).toBe('export PATH="$HOME/.local/bin:$HOME/.bun/bin:$PATH"\n');
    expect(blocks.find((block) => block.includes("hedge hub here"))).toBe("hedge hub here\nhedge packs --add hub --workflows mcp-gateway=off\n");
    const coder = blocks.find((block) => block.includes("command -v coder"))!.split("\n");
    const at = (start: string) => coder.findIndex((line) => line.startsWith(start));
    expect(at("command -v coder")).toBeLessThan(at("coder login"));
    expect(at("coder login")).toBeLessThan(at("hedge machine add coder."));
  });
});
