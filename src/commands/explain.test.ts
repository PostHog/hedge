import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Window } from "happy-dom";
import { packCast, scenes } from "../../page/cast.ts";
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

async function explain(args: string[], terminal: { tty?: boolean; env?: Record<string, string | undefined> } = {}) {
  const lines: string[] = [];
  const code = await main(["explain", "packs", ...args], { home: temp.make("home-"), engineRoot: repoRoot, platform: "linux", env: terminal.env ?? {}, tty: terminal.tty ?? false, print: (line) => lines.push(line) });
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
    expect(text.output.split("\n")).toContain("  ada/ada-hedge");
  });

  test("the card is a document html_preview takes, and carries each pack's own hedgehog as the bytes of its file in page/art", async () => {
    const { html, document } = await card(["orchestration", "memory", "--profile", "ada/ada-hedge"]);
    expect(html).toStartWith("<!doctype html>");
    const sources = [...document.querySelectorAll("img")].map((image) => image.getAttribute("src")!);
    for (const source of sources) expect(source).toStartWith("data:image/png;base64,");
    const bytes = sources.map((source) => Buffer.from(decodeURIComponent(source.slice(source.indexOf(",") + 1)), "base64"));
    expect(bytes).toEqual([scenes.packs.file, packCast.orchestration!.art.file, packCast.memory!.art.file].map((file) => readFileSync(join(repoRoot, "page/art", file))));
    const list = document.querySelector('[aria-label="Your packs"]')!;
    expect(list.tagName).toBe("UL");
    expect([...list.children].map((item) => item.tagName)).toEqual(["LI", "LI"]);
    const [first, second] = [...list.children].map((item) => item.textContent);
    expect(first).toStartWith("Orchestration");
    expect(second).toStartWith("Memory");
  });

  test("the terminal text fits 50 columns, and only a terminal that shows colour gets the headline in yellow", async () => {
    const picks = [...everyday, "--profile", "ada/ada-hedge"];
    const plain = await explain(picks);
    expect(Math.max(...plain.output.split("\n").map((line) => line.length))).toBeLessThanOrEqual(50);
    const escapes = /\u001b\[[\d;]*m/;
    expect((await explain(picks, { tty: true })).output).toMatch(/\u001b\[33mA pack adds one way of working\u001b\[[\d;]*m/);
    for (const terminal of [{}, { tty: true, env: { NO_COLOR: "1" } }, { tty: true, env: { TERM: "dumb" } }]) expect((await explain(picks, terminal)).output).not.toMatch(escapes);
  });

  test("a profile name of 49 characters keeps to one line of 50 columns", async () => {
    const profile = `${"a".repeat(20)}/${"b".repeat(28)}`;
    const { output } = await explain(["memory", "--profile", profile]);
    expect(output.split("\n")).toContain(profile);
    expect(output.split("\n").filter((line) => line.length > 50)).toEqual([]);
  });

  test("a profile name longer than a line stays whole on a line of its own, and every other line fits 50 columns", async () => {
    const login = "a-very-long-github-login-for-tests";
    const profile = `${login}/${login}-hedge`;
    const { code, output } = await explain([...everyday, "--profile", profile]);
    expect(code).toBe(0);
    expect(output.split("\n").filter((line) => line.length > 50).map((line) => line.trim())).toEqual([`${profile},`, profile]);
  });

  test("each picked pack shows once under its own name, and base or an old name alone shows no pack", async () => {
    const shown = async (...picks: string[]) => {
      const { code, output } = await explain([...picks, "--profile", "ada/ada-hedge"]);
      expect(code).toBe(0);
      return output.split("\n").filter((line) => /[├└]─ /.test(line)).map((line) => line.replace(/^.*─ /, ""));
    };
    expect(await shown("base", "memory", "memory", "context-library", "recovery", "hub")).toEqual(["Memory", "Hub"]);
    expect(await shown("recovery", "memory", "hub")).toEqual(["Memory", "Hub"]);
    expect(await shown("recovery", "context-library")).toEqual([]);
  });

  test("a setup with only base still explains the profile", async () => {
    const text = await explain(["base", "--profile", "ada/ada-hedge"]);
    expect(text.code).toBe(0);
    expect(text.output).toContain("Base comes with every Hedge");
    expect(text.output).not.toMatch(/[├└]─/);
    const { document } = await card(["--profile", "ada/ada-hedge"]);
    expect(document.querySelector('[aria-label="Your packs"]')).toBeNull();
    expect(document.querySelectorAll("img")).toHaveLength(1);
  });

  test("each pack says the whole line of its card on the site", async () => {
    const { document } = await card(["mcp-gateway", "--profile", "ada/ada-hedge"]);
    const text = await explain(["mcp-gateway", "--profile", "ada/ada-hedge"]);
    expect(flat(document.body.textContent!)).toContain(flat(packCast["mcp-gateway"]!.line));
    expect(flat(terminalLines(text.output).join(" "))).toContain(flat(packCast["mcp-gateway"]!.line));
  });

  test("a pack the engine does not have, or no profile, is a usage error", async () => {
    const unknown = await explain(["orchestration", "made-up", "--profile", "ada/ada-hedge"]);
    expect(unknown.code).toBe(2);
    expect(unknown.output).toMatch(/no pack named made-up\. Packs: .*orchestration/);
    expect(unknown.output).not.toMatch(/\bbase\b/);
    expect(await explain(["orchestration"])).toMatchObject({ code: 2, output: expect.stringContaining("--profile") });
    expect(await explain(["orchestration", "--profile", "--card", "--profile", "ada/ada-hedge"])).toMatchObject({ code: 2, output: expect.stringContaining("--profile") });
    for (const profile of ["ada/..", "ada/"]) expect(await explain(["orchestration", "--profile", profile])).toMatchObject({ code: 2, output: expect.stringContaining("--profile") });
  });
});

describe("hedge explain hub", () => {
  async function hub(args: string[] = [], terminal: { tty?: boolean } = {}) {
    const lines: string[] = [];
    const code = await main(["explain", "hub", ...args], { home: temp.make("home-"), engineRoot: repoRoot, platform: "linux", env: {}, tty: terminal.tty ?? false, print: (line) => lines.push(line) });
    return { code, output: lines.join("\n") };
  }

  async function hubCard() {
    const { code, output } = await hub(["--card"]);
    expect(code).toBe(0);
    const window = new Window();
    windows.push(window);
    window.document.write(output);
    return { html: output, document: window.document };
  }

  test("the terminal text says what a hub is, that a Mac cannot be the hub yet, and fits 50 columns", async () => {
    const { code, output } = await hub();
    expect(code).toBe(0);
    expect(output.split("\n").slice(0, 3)).toEqual(["Hedge · as you add your second machine", "", "One of your machines is the hub"]);
    expect(output.split("\n").filter((line) => /[├└]─ /.test(line)).map((line) => line.replace(/^.*─ /, ""))).toEqual(["The hub", "Nodes"]);
    expect(flat(output)).toContain("a mac cannot be the hub yet.");
    expect(output.split("\n")).toContain("hedge hub here, on that machine.");
    expect(output).toEndWith("How the hub works\nhttps://posthog.github.io/hedge/packs/hub/");
    expect(Math.max(...output.split("\n").map((line) => line.length))).toBeLessThanOrEqual(50);
    expect((await hub([], { tty: true })).output).toContain("\u001b[33mOne of your machines is the hub\u001b[0m");
  });

  test("the card says the same words as the terminal text, and carries hedgehogs that are the bytes of their files in page/art", async () => {
    const { html, document } = await hubCard();
    const text = await hub();
    const words = cardWords(document);
    const terminal = flat(terminalLines(text.output).join(" "));
    expect(words.phrases.filter((phrase) => !terminal.includes(flat(phrase)))).toEqual([]);
    expect(terminalLines(text.output).filter((line) => !words.text.includes(flat(line)))).toEqual([]);
    expect(html).toStartWith("<!doctype html>");
    const sources = [...document.querySelectorAll("img")].map((image) => image.getAttribute("src")!);
    const bytes = sources.map((source) => Buffer.from(source.slice(source.indexOf(",") + 1), "base64"));
    expect(bytes).toEqual([scenes.hedge.file, scenes.hub.file, scenes.vm.file].map((file) => readFileSync(join(repoRoot, "page/art", file))));
    const list = document.querySelector('[aria-label="Your machines"]')!;
    expect([...list.children].map((item) => item.querySelector("b")!.textContent)).toEqual(["The hub", "Nodes"]);
    expect(document.querySelector('[aria-label="Your packs"]')).toBeNull();
  });

  test("an option it does not know is a usage error", async () => {
    expect(await hub(["--profile", "ada/ada-hedge"])).toMatchObject({ code: 2, output: expect.stringContaining("hedge explain hub [--card]") });
  });
});
