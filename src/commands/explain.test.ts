import { afterEach, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Window } from "happy-dom";
import { main } from "../cli.ts";
import { repoRoot } from "../testing/cli.ts";
import { tempDirs } from "../testing/git.ts";

const temp = tempDirs();
const windows: Window[] = [];
afterEach(async () => {
  for (const window of windows.splice(0)) await window.happyDOM.close();
  temp.cleanup();
});

const everyday = ["pull-requests", "orchestration", "communication", "memory"];
const yellow = "\u001b[33m";

async function explain(args: string[], color = false) {
  const lines: string[] = [];
  const code = await main(["explain", "packs", ...args], { home: temp.make("home-"), engineRoot: repoRoot, platform: "linux", env: {}, color, print: (line) => lines.push(line) });
  return { code, output: lines.join("\n") };
}

async function card(args: string[]) {
  const { code, output } = await explain([...args, "--card"]);
  expect(code).toBe(0);
  const window = new Window();
  windows.push(window);
  window.document.write(output);
  return { html: output, document: window.document };
}

const flat = (text: string) => text.replace(/\s+/g, " ").replace(/ ([.,:;])/g, "$1").trim().toLowerCase();

function cardWords(document: Window["document"]) {
  const walker = document.createTreeWalker(document.body, 4);
  const nodes: string[] = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) nodes.push(node.textContent!.trim());
  const links = [...document.querySelectorAll("a")].map((link) => link.getAttribute("href")!);
  const phrases = [...nodes, ...links].filter((phrase) => /\p{L}/u.test(phrase));
  return { phrases, text: flat([...nodes, ...links].join(" ")) };
}

const terminalLines = (output: string) =>
  output
    .split("\n")
    .map((line) => line.replace(/[├└│─]/g, "").trim())
    .filter((line) => /\p{L}/u.test(line));

describe("hedge explain packs", () => {
  test("the card and the terminal text say the same words", async () => {
    const picks = [...everyday, "--profile", "ada/ada-hedge"];
    const { document } = await card(picks);
    const text = await explain(picks);
    expect(text.code).toBe(0);
    const words = cardWords(document);
    const terminal = flat(terminalLines(text.output).join(" "));
    expect(words.phrases.filter((phrase) => !terminal.includes(flat(phrase)))).toEqual([]);
    expect(terminalLines(text.output).filter((line) => !words.text.includes(flat(line)))).toEqual([]);
    expect(terminal).toContain("ada/ada-hedge");
  });

  test("the card is a document html_preview takes, and carries each hedgehog as the bytes of a file of page/art", async () => {
    const { html, document } = await card(["orchestration", "memory", "--profile", "ada/ada-hedge"]);
    expect(html).toStartWith("<!doctype html>");
    const art = readdirSync(join(repoRoot, "page/art")).map((file) => readFileSync(join(repoRoot, "page/art", file)).toString("base64"));
    const sources = [...document.querySelectorAll("img")].map((image) => image.getAttribute("src")!);
    expect(sources).toHaveLength(3);
    for (const source of sources) expect(art).toContain(source.replace(/^data:image\/png;base64,/, ""));
  });

  test("the terminal text fits 50 columns, and only a color terminal gets the headline in yellow", async () => {
    const plain = await explain([...everyday, "--profile", "ada/ada-hedge"]);
    expect(plain.output).not.toContain("\u001b");
    expect(Math.max(...plain.output.split("\n").map((line) => line.length))).toBeLessThanOrEqual(50);
    const colored = await explain([...everyday, "--profile", "ada/ada-hedge"], true);
    expect(colored.output).toContain(`${yellow}A pack adds one way of working`);
  });

  test("a profile name longer than a line stays whole on a line of its own, and every other line fits 50 columns", async () => {
    const login = "a-very-long-github-login-for-tests";
    const profile = `${login}/${login}-hedge`;
    const { code, output } = await explain([...everyday, "--profile", profile]);
    expect(code).toBe(0);
    expect(output.split("\n").filter((line) => line.length > 50).map((line) => line.trim())).toEqual([`${profile},`, profile]);
  });

  test("each picked pack shows once, and base is not a pick", async () => {
    const twice = await explain(["memory", "memory", "--profile", "ada/ada-hedge"]);
    expect(twice.output.split("\n").filter((line) => line.endsWith("─ Memory"))).toHaveLength(1);
    expect(await explain(["base", "memory", "--profile", "ada/ada-hedge"])).toMatchObject({ code: 2, output: expect.stringContaining("base") });
  });

  test("a pack the engine does not have, or no profile, is a usage error", async () => {
    const unknown = await explain(["orchestration", "made-up", "--profile", "ada/ada-hedge"]);
    expect(unknown.code).toBe(2);
    expect(unknown.output).toMatch(/no pack named made-up\. Packs: .*orchestration/);
    expect(unknown.output).not.toMatch(/\bbase\b/);
    expect(await explain(["orchestration"])).toMatchObject({ code: 2, output: expect.stringContaining("--profile") });
  });
});
