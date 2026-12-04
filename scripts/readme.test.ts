import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");
const readme = () => read("README.md");
const rawMain = "https://raw.githubusercontent.com/PostHog/hedge/main/";
const site = "https://posthog.github.io/hedge/";
const words = (text: string) => text.replace(/\s+/g, " ");

function section(heading: string) {
  const text = readme();
  const start = text.indexOf(`\n## ${heading}\n`);
  expect(start).toBeGreaterThan(-1);
  const end = text.indexOf("\n## ", start + 1);
  return text.slice(start, end === -1 ? undefined : end);
}

const gettingStarted = () => section("Getting started");
const top = () => readme().slice(0, readme().indexOf("\n## "));

function prompt() {
  const blocks = [...gettingStarted().matchAll(/^ *```\w*\n([\s\S]*?)^ *```$/gm)].map((match) => match[1]!.split("\n").map((line) => line.trim()).join("\n").trim());
  expect(blocks.length).toBe(1);
  return blocks[0]!;
}

function packGroup(heading: string) {
  const packs = section("Packs");
  const start = packs.indexOf(`\n### ${heading}\n`);
  expect(start).toBeGreaterThan(-1);
  const end = packs.indexOf("\n### ", start + 1);
  return [...packs.slice(start, end === -1 ? undefined : end).matchAll(/^- \[([^\]]+)\]\(([^)]+)\)/gm)].map((match) => ({ name: match[1]!, href: match[2]! }));
}

const packSlug = (href: string) => href.match(/^https:\/\/posthog\.github\.io\/hedge\/packs\/([a-z-]+)\/$/)?.[1] ?? href.match(/^packs\/([a-z-]+)\/?$/)?.[1];

function svgTagsBalance(svg: string) {
  const open: string[] = [];
  for (const [tag, closing, name, selfClosing] of svg.replace(/<!--[\s\S]*?-->/g, "").matchAll(/<(\/?)([a-zA-Z][\w:-]*)(?:\s+[\w:-]+="[^"<]*")*\s*(\/?)>/g)) {
    if (selfClosing) continue;
    if (!closing) open.push(name!);
    else if (open.pop() !== name) throw new Error(`unbalanced ${tag}`);
  }
  return open;
}

describe("the README", () => {
  test("opens with a picture of Hedge that is in the repo", () => {
    const picture = top().match(/<img src="(docs\/[^"]+)"/);
    expect(picture).not.toBeNull();
    expect(existsSync(join(root, picture![1]!))).toBe(true);
  });

  test("leads with starting on your Mac and growing to any Linux VM, and asks for no Coder up front", () => {
    const lead = words(top());
    expect(lead).toContain("**Start on your Mac. Grow to any Linux VM.**");
    expect(lead).not.toContain("not on your Mac");
    expect(words(readme())).not.toMatch(/You need a Coder deployment/);
  });

  test("shows the What Hedge is lesson as a poster that links to its page, and links all three lessons", () => {
    const text = readme();
    expect(text).not.toContain("153cb394-af22-4096-8344-2c5487af3cfe");
    const poster = top().match(/\[!\[([^\]]+)\]\((https:\/\/github\.com\/PostHog\/hedge\/releases\/download\/lessons\/what-hedge-is-[0-9a-f]{12}\.jpg)\)\]\(([^)]+)\)/);
    expect(poster).not.toBeNull();
    expect(poster![1]).toStartWith("Watch: What Hedge is");
    expect(poster![3]).toBe(`${site}learn/what-hedge-is/`);
    const lessons = [...top().matchAll(/\]\(https:\/\/posthog\.github\.io\/hedge\/learn\/([a-z-]+)\/\)/g)].map((match) => match[1]!);
    expect([...new Set(lessons)]).toEqual(["what-hedge-is", "build-your-first-feature", "ship-it"]);
    for (const lesson of lessons) expect(existsSync(join(root, "lessons", `${lesson}.md`))).toBe(true);
  });

  test("gets you started in three steps: T3 Code on your Mac, the Mac prompt, then any Linux VM", () => {
    const steps = [...gettingStarted().matchAll(/^(\d+)\. \*\*([^*]+)\*\*/gm)].map((match) => `${match[1]} ${match[2]}`);
    expect(steps).toEqual(["1 Download [T3 Code](https://t3.codes)", "2 Paste this prompt", "3 Grow to any Linux VM"]);
  });

  test("gives one prompt that points at a setup guide on main and takes the guide's Mac path", () => {
    const [first, second, ...rest] = prompt().split("\n");
    expect(rest).toEqual([]);
    const urls = [...first!.matchAll(/https:\/\/\S+/g)].map((match) => match[0].replace(/[.,)]$/, ""));
    expect(urls.length).toBe(1);
    expect(urls[0]!.startsWith(rawMain)).toBe(true);
    const guide = urls[0]!.slice(rawMain.length);
    expect(existsSync(join(root, guide))).toBe(true);
    const route = words(read(guide).slice(0, read(guide).indexOf("\n## "))).match(/`(Where Hedge runs: [^`]+)`, follow \[Hedge on this Mac/);
    expect(second).toBe(route![1]!);
  });

  test("its prompt link opens the same prompt in T3 Code", () => {
    const link = gettingStarted().match(/\(https:\/\/app\.t3\.codes\/new\?prompt=([^)\s]+)\)/);
    expect(link).not.toBeNull();
    expect(decodeURIComponent(link![1]!)).toBe(prompt());
  });

  test("grows to a Linux VM with commands that exist, and names what is not built yet", () => {
    const grow = words(gettingStarted().slice(gettingStarted().indexOf("3. **Grow to any Linux VM**")));
    for (const command of ["hedge hub here", "hedge machine add <ssh host>"]) expect(grow).toContain(`\`${command}\``);
    expect(grow).toContain("Coder is optional");
    expect(grow).toContain("Not built yet: adding a Mac over SSH, a Mac as the hub, and moving an existing hub.");
  });

  test("puts Base in every Hedge, and splits the packs by where they run", () => {
    expect(section("Packs")).toContain("Base is in every Hedge. You pick the rest.");
    const anywhere = packGroup("Runs on your Mac and any Linux VM");
    const hub = packGroup("Needs an always-on Linux hub");
    expect(anywhere.map((pack) => pack.name)).toEqual(["Base", "Quality gates", "Orchestration", "Communication", "Guards", "Memory", "Integrations"]);
    expect(hub.map((pack) => pack.name)).toEqual(["Hub", "Slack", "Paging (incident.io)", "MCP gateway"]);
    const packs = new Set(readdirSync(join(root, "packs")));
    for (const { href } of [...anywhere, ...hub]) expect(packs.has(packSlug(href) ?? href)).toBe(true);
  });

  test("its overview picture is a well-formed SVG that names the Mac, a Linux VM, the hub, and the profile", () => {
    const svg = read("docs/hedge.svg");
    expect(svg.trimStart()).toStartWith("<svg ");
    expect(svgTagsBalance(svg)).toEqual([]);
    expect(svg).not.toMatch(/&(?!(?:amp|lt|gt|quot|apos|#\d+);)/);
    const text = words([...svg.matchAll(/<(?:text|desc)[^>]*>([^<]*)</g)].map((match) => match[1]).join(" "));
    for (const part of ["Your Mac", "Linux VM", "hub", "profile"]) expect(text).toContain(part);
    expect(text).not.toContain("only the T3 Code app");
  });
});
