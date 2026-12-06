import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Window } from "happy-dom";
import { pageData } from "../../scripts/build-page.ts";
import { main } from "../cli.ts";
import { loadPacks } from "../pack/manifest.ts";
import { repoRoot } from "../testing/cli.ts";
import { tempDirs } from "../testing/git.ts";

const temp = tempDirs();
const windows: Window[] = [];
afterAll(async () => {
  for (const window of windows.splice(0)) await window.happyDOM.close();
  temp.cleanup();
});

const packs = (await loadPacks(repoRoot)).map((pack) => pack.manifest.name).filter((name) => name !== "base");

const topics = [["packs", ...packs], ["packs"], ["profile", "--profile", "ada/ada-hedge"], ["profile"], ...packs.map((name) => ["pack", name])];

async function explain(args: string[], engineRoot = repoRoot) {
  const lines: string[] = [];
  const code = await main(["explain", ...args], { home: temp.make("home-"), engineRoot, platform: "linux", env: {}, tty: false, print: (line) => lines.push(line) });
  return { code, output: lines.join("\n") };
}

const flat = (text: string) => text.replace(/[├└│─]/g, " ").replace(/\s+/g, " ").replace(/ ([.,:;])/g, "$1").trim();

async function cardWords(args: string[]) {
  const { code, output } = await explain([...args, "--card"]);
  expect([args, code]).toEqual([args, 0]);
  const window = new Window();
  windows.push(window);
  window.document.write(output);
  const walker = window.document.createTreeWalker(window.document.body, 4);
  const nodes: string[] = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) nodes.push(node.textContent!);
  const links = [...window.document.querySelectorAll("a")].map((link) => link.getAttribute("href")!);
  return flat([...nodes, ...links].join(" "));
}

async function textWords(args: string[]) {
  const { code, output } = await explain(args);
  expect([args, code]).toEqual([args, 0]);
  return flat(output);
}

describe("the two forms of every explainer", () => {
  test("the card and the terminal text say the same words in the same order", async () => {
    for (const args of topics) expect([args, await cardWords(args)]).toEqual([args, await textWords(args)]);
  });

  test("every terminal text fits 50 columns, but for the link, which stays whole", async () => {
    for (const args of topics) {
      const lines = (await explain(args)).output.split("\n");
      expect([args, lines.filter((line) => line.length > 50 && line !== lines.at(-1))]).toEqual([args, []]);
    }
  });
});

describe("the explainer of each pack", () => {
  test("every pack but Base has an explainer, made from the section at the end of its setup note", async () => {
    expect(packs.length).toBeGreaterThan(5);
    for (const name of packs) {
      const [, story = ""] = readFileSync(join(repoRoot, "packs", name, "SETUP.md"), "utf8").replace(/\r\n/g, "\n").split("\n## What this pack does for you\n");
      const output = (await explain(["pack", name])).output;
      expect([name, output.split("\n")[2]!.endsWith("does for you"), flat(story).split(" ").length > 20, flat(output).includes(flat(story.replace(/`/g, "")))]).toEqual([name, true, true, true]);
    }
  });

  test("a pack without that section has no explainer, and says which section it needs", async () => {
    const engine = temp.make("engine-");
    const dir = join(engine, "packs/plain");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "pack.json"), JSON.stringify({ schema: 1, name: "plain", summary: "A plain pack." }));
    expect(await explain(["pack", "plain"], engine)).toEqual({ code: 1, output: `hedge: pack plain has no explainer: its setup note needs the section "What this pack does for you" at its end` });
    writeFileSync(join(dir, "SETUP.md"), `# Plain\n\n## What this pack does for you\n\n`);
    expect((await explain(["pack", "plain"], engine)).code).toBe(1);
    writeFileSync(join(dir, "SETUP.md"), `# Plain\n\n## Ask\n\nNothing.\n\n## What this pack does for you\n\nIt  does one\nthing well.\n`);
    const { code, output } = await explain(["pack", "plain"], engine);
    expect([code, output.split("\n\n")[2]]).toEqual([0, "It does one thing well."]);
    writeFileSync(join(dir, "SETUP.md"), "# Plain\r\n\r\n## What this pack does for you\r\n\r\nIt does one\r\nthing well.\r\n");
    const windows = await explain(["pack", "plain"], engine);
    expect([windows.code, windows.output.split("\n\n")[2]]).toEqual([0, "It does one thing well."]);
  });

  test("its link opens the pack's page on the site, or all packs when the site has no page for it", async () => {
    const site = "https://posthog.github.io/hedge/packs/";
    const pages = new Set((await pageData({ audience: "public" })).packs.map((pack) => pack.name));
    const links = await Promise.all(packs.map(async (name) => [name, (await explain(["pack", name])).output.split("\n").at(-1)]));
    expect(links).toEqual(packs.map((name) => [name, pages.has(name) ? `${site}${name}/` : site]));
    expect(links.filter(([, url]) => url !== site).length).toBeGreaterThan(5);
  });
});
