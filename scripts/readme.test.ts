import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Window } from "happy-dom";
import { setupRevision } from "../src/setup/revisions.ts";
import { main } from "../src/cli.ts";

const root = join(import.meta.dir, "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");
const readme = () => read("README.md");
const rawGuide = `https://raw.githubusercontent.com/PostHog/hedge/${setupRevision}/`;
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

const notBuiltYet = ["adding a Mac over SSH", "a Mac as the hub", "moving an existing hub", "the MCP gateway or hub HTTPS on a Mac whose hub is not a Coder workspace"];

async function hedgeCommands() {
  let usage = "";
  await main(["help"], { home: "/nonexistent", engineRoot: root, platform: "linux", print: (line) => (usage += `${line}\n`) });
  const forms = [...usage.matchAll(/^ {2}hedge ([a-z-]+)(?: (\[[^\]\s]+|[a-z-]+))?([^\n]*)/gm)].flatMap(([, command, sub, rest]) => {
    const operand = /</.test(rest!.replace(/--[a-z-]+ <[^>]+>/g, ""));
    const named = sub ? sub.replace(/^\[/, "").split("|").map((word) => `${command} ${word}`) : [command!];
    return [[command!, false] as const, ...named.map((name) => [name, operand] as const)];
  });
  return new Map(forms.map(([name]) => [name, forms.some(([other, operand]) => other === name && operand)]));
}

function parseSvg(svg: string) {
  const document = new new Window().DOMParser().parseFromString(svg, "image/svg+xml");
  expect(document.querySelector("parsererror")).toBeNull();
  return document;
}

function rendered(markdown: string) {
  const document = new Window().document;
  document.body.innerHTML = Bun.markdown.html(markdown);
  return document;
}

describe("the README", () => {
  test("opens with the overview picture of Hedge, before Getting started", () => {
    const picture = rendered(top()).querySelector('img[src="docs/hedge.svg"]');
    expect(picture?.getAttribute("alt")).toBeTruthy();
  });

  test("leads with starting on your Mac and growing to multiple machines, and asks for no Coder up front", () => {
    const lead = words(top());
    expect(lead).toContain("**Start on your Mac. Grow to multiple machines.**");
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

  test("gets you started in three steps: T3 Code on your Mac, the Mac prompt, then multiple machines", () => {
    const steps = [...gettingStarted().matchAll(/^(\d+)\. \*\*([^*]+)\*\*/gm)].map((match) => `${match[1]} ${match[2]}`);
    expect(steps).toEqual(["1 Download [T3 Code](https://t3.codes)", "2 Paste this prompt", "3 Grow to multiple machines"]);
  });

  test("gives one prompt that points at the pinned setup guide and takes the guide's Mac path", () => {
    const [first, second, ...rest] = prompt().split("\n");
    expect(rest).toEqual([]);
    const urls = [...first!.matchAll(/https:\/\/\S+/g)].map((match) => match[0].replace(/[.,)]$/, ""));
    expect(urls.length).toBe(1);
    expect(urls[0]!.startsWith(rawGuide)).toBe(true);
    const guide = urls[0]!.slice(rawGuide.length);
    expect(existsSync(join(root, guide))).toBe(true);
    const route = words(read(guide).slice(0, read(guide).indexOf("\n## "))).match(/`(Where Hedge runs: [^`]+)`, follow \[Hedge on this Mac/);
    expect(second).toBe(route![1]!);
  });

  test("its prompt link opens the same prompt in T3 Code", () => {
    const link = gettingStarted().match(/\(https:\/\/app\.t3\.codes\/new\?prompt=([^)\s]+)\)/);
    expect(link).not.toBeNull();
    expect(decodeURIComponent(link![1]!)).toBe(prompt());
  });

  test("grows to a Linux VM with hedge commands that exist, in the order they run, and names what is not built yet", async () => {
    const grow = words(gettingStarted().slice(gettingStarted().indexOf("3. **Grow to multiple machines**")));
    const commands = [...rendered(grow).querySelectorAll("code")].map((node) => node.textContent);
    const order = ["t3 up --connect", "hedge hub here <hub name>", "hedge machine add <ssh host>"].map((command) => commands.indexOf(command));
    expect(order.every((at, index) => at >= 0 && (index === 0 || at > order[index - 1]!))).toBe(true);
    const known = await hedgeCommands();
    const invocations = commands.filter((command) => command.startsWith("hedge ")).map((command) => command.match(/^hedge ((?:[a-z-]+ ?){1,2}?)(?: (<[a-z ]+>))?$/));
    expect(invocations.length).toBeGreaterThan(0);
    const unknown = invocations.filter((match) => !match || !known.has(match[1]!.trim()) || (match[2] !== undefined && !known.get(match[1]!.trim())));
    expect(unknown).toEqual([]);
    expect(grow).toContain("Coder is optional");
    const missing = grow.match(/Not built yet: ([^.]+)\./)![1]!;
    for (const item of notBuiltYet) expect(missing).toContain(item);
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

  test("its overview picture parses as SVG and names the Mac, a Linux VM, the hub, and the profile", () => {
    const svg = read("docs/hedge.svg");
    expect(svg).not.toMatch(/&(?!(?:amp|lt|gt|quot|apos|#\d+);)/);
    const document = parseSvg(svg);
    expect([document.documentElement.tagName.toLowerCase(), document.documentElement.namespaceURI]).toEqual(["svg", "http://www.w3.org/2000/svg"]);
    const text = words([...document.querySelectorAll("text")].map((node) => node.textContent).join(" "));
    for (const part of ["Your Mac", "Linux VM", "hub", "profile"]) expect(text).toContain(part);
  });
});
