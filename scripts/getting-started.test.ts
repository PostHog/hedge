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
    expect(guide).toContain("curl -fsSL https://raw.githubusercontent.com/PostHog/hedge/9e20f79e8f9547f77e3d7b12ce948fa50e5c6b77/get.sh | sh");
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

  test("starts on a Mac, then a Linux VM, makes it the hub, then adds machines, and needs no Coder before its Coder section", () => {
    const guide = read(guidePath);
    const blocks = [...guide.matchAll(/^```sh\n([\s\S]*?)^```$/gm)].map((match) => ({ at: match.index!, code: match[1]! }));
    const first = (...lines: string[]) => blocks.find((block) => {
      const at = lines.map((line) => block.code.split("\n").indexOf(line));
      return at.every((index, n) => index >= 0 && (n === 0 || index > at[n - 1]!));
    })?.at ?? -1;
    const getSh = "curl -fsSL https://raw.githubusercontent.com/PostHog/hedge/9e20f79e8f9547f77e3d7b12ce948fa50e5c6b77/get.sh |";
    const linuxSection = guide.indexOf("\n## 2. Install Hedge on a Linux VM\n");
    const linuxInstall = blocks.find((block) => block.at > linuxSection && block.code.includes(`${getSh} sh`))?.at ?? -1;
    const order = [first('export PATH="$HOME/.t3/bin:$PATH"', `${getSh} sh`), linuxInstall, first("t3 up --connect"), first("ssh -o BatchMode=yes <hub name> true"), first("hedge hub here <hub name>")];
    expect(order.every((at, index) => at >= 0 && (index === 0 || at > order[index - 1]!))).toBe(true);
    expect(guide.indexOf("`hedge machine add <ssh host>` on the hub")).toBeGreaterThan(order.at(-1)!);
    const coderSection = guide.indexOf("\n## On Coder\n");
    expect(coderSection).toBeGreaterThan(order.at(-1)!);
    expect(blocks.filter((block) => block.at < coderSection && /^\s*coder\b|\|\|\s*coder\b|&&\s*coder\b/m.test(block.code))).toEqual([]);
  });

  test("puts the installed commands on the shell's PATH after the Linux install, adds the Hub pack with the MCP gateway off, and installs the Coder CLI on the hub before the hub signs in to Coder", () => {
    const guide = read(guidePath);
    const blocks = [...guide.matchAll(/^```sh\n([\s\S]*?)^```$/gm)].map((match) => match[1]!);
    const linuxBlocks = [...guide.slice(guide.indexOf("\n## 2. Install Hedge on a Linux VM\n")).matchAll(/^```sh\n([\s\S]*?)^```$/gm)].map((match) => match[1]!);
    const install = linuxBlocks.findIndex((block) => block.includes("get.sh | sh"));
    expect(linuxBlocks[install + 1]).toBe('export PATH="$HOME/.local/bin:$HOME/.bun/bin:$PATH"\n');
    expect(blocks.find((block) => block.includes("hedge hub here"))).toBe("hedge hub here <hub name>\nhedge packs --add hub --workflows mcp-gateway=off\n");
    const coder = blocks.find((block) => block.includes("command -v coder"))!.split("\n");
    const at = (start: string) => coder.findIndex((line) => line.startsWith(start));
    expect(at("command -v coder")).toBeLessThan(at("coder login"));
    expect(at("coder login")).toBeLessThan(at("coder config-ssh --yes"));
    expect(at("coder config-ssh --yes")).toBeLessThan(at("hedge machine add coder."));
  });
});
