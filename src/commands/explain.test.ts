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
  const code = await main(["explain", ...args], { home: temp.make("home-"), engineRoot: repoRoot, platform: "linux", env: terminal.env ?? {}, tty: terminal.tty ?? false, print: (line) => lines.push(line) });
  return { code, output: lines.join("\n") };
}

async function streams(args: string[]) {
  const child = Bun.spawn([process.execPath, join(repoRoot, "src/cli.ts"), "explain", ...args], { env: { HOME: temp.make("home-"), PATH: process.env.PATH }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code, out, err };
}

async function card(args: string[]) {
  const { code, output } = await explain([...args, "--card"]);
  expect(code).toBe(0);
  const window = new Window();
  windows.push(window);
  window.document.write(output);
  return { html: output, document: window.document };
}

const hedgehogs = (document: Window["document"]) =>
  [...document.querySelectorAll("img")].map((image) => {
    const source = image.getAttribute("src")!;
    expect(source).toStartWith("data:image/png;base64,");
    return Buffer.from(source.slice(source.indexOf(",") + 1), "base64");
  });

const art = (...files: string[]) => files.map((file) => readFileSync(join(repoRoot, "page/art", file)));

const branches = (output: string) => output.split("\n").filter((line) => /[├└]─ /.test(line)).map((line) => line.replace(/^.*─ /, ""));

describe("hedge explain packs", () => {
  test("the card is a document html_preview takes, and carries each pack's own hedgehog as the bytes of its file in page/art", async () => {
    const { html, document } = await card(["packs", "orchestration", "memory"]);
    expect(html).toStartWith("<!doctype html>");
    expect(hedgehogs(document)).toEqual(art(scenes.packs.file, packCast.orchestration!.art.file, packCast.memory!.art.file));
    const list = document.querySelector("ul[aria-labelledby]")!;
    expect(document.getElementById(list.getAttribute("aria-labelledby")!)!.textContent).toBe("The packs you can pick");
    expect([...list.children].map((item) => item.querySelector("b")!.textContent)).toEqual(["Orchestration", "Memory"]);
  });

  test("only a terminal that shows colour gets the headline in yellow", async () => {
    const escapes = /\u001b\[[\d;]*m/;
    expect((await explain(["packs", ...everyday], { tty: true })).output).toMatch(/\u001b\[33mA pack is a set of workflows\u001b\[[\d;]*m/);
    for (const terminal of [{}, { tty: true, env: { NO_COLOR: "1" } }, { tty: true, env: { TERM: "dumb" } }]) expect((await explain(["packs", ...everyday], terminal)).output).not.toMatch(escapes);
  });

  test("each named pack shows once under its own name, and base or an old name alone shows no pack", async () => {
    const shown = async (...picks: string[]) => {
      const { code, output } = await explain(["packs", ...picks]);
      expect(code).toBe(0);
      return branches(output);
    };
    expect(await shown("base", "memory", "memory", "context-library", "recovery", "hub")).toEqual(["Memory", "Hub"]);
    expect(await shown("recovery", "context-library")).toEqual([]);
  });

  test("with no pack named, the text and the card show no list of packs", async () => {
    const text = await explain(["packs"]);
    expect(text.output).toContain("Base is always on");
    expect(text.output).not.toContain("The packs you can pick");
    const { document } = await card(["packs"]);
    const lines = everyday.map((name) => packCast[name]!.line);
    const lists = [...document.querySelectorAll("ul, ol, [role=list]")];
    expect(lists.map((list) => document.getElementById(list.getAttribute("aria-labelledby") ?? "")?.textContent ?? list.getAttribute("aria-label"))).not.toContain("The packs you can pick");
    expect(lists.filter((list) => lines.some((line) => list.textContent!.replace(/\s+/g, " ").includes(line)))).toEqual([]);
    expect(document.body.textContent).not.toContain("The packs you can pick");
    expect(hedgehogs(document)).toHaveLength(1);
  });

  test("each pack says the whole line of its card on the site", async () => {
    const { document } = await card(["packs", "mcp-gateway"]);
    const flat = (text: string) => text.replace(/[\s│]+/g, " ");
    expect(flat(document.body.textContent!)).toContain(packCast["mcp-gateway"]!.line);
    expect(flat((await explain(["packs", "mcp-gateway"])).output)).toContain(packCast["mcp-gateway"]!.line);
  });

  test("a pack the engine does not have, or a profile, is a usage error", async () => {
    const unknown = await explain(["packs", "orchestration", "made-up"]);
    expect(unknown.code).toBe(2);
    expect(unknown.output).toMatch(/no pack named made-up\. Packs: .*orchestration/);
    expect(unknown.output).not.toMatch(/\bbase\b/);
    expect(await explain(["packs", "orchestration", "--profile", "ada/ada-hedge"])).toMatchObject({ code: 2, output: expect.stringContaining("unknown option --profile") });
  });
});

test("a usage error goes to stderr, so a card written to a file holds no error", async () => {
  for (const args of [["packs", "made-up", "--card"], ["pack", "--card"], ["profile", "--profile", "ada", "--card"]]) {
    const { code, out, err } = await streams(args);
    expect([args, code, out, err.startsWith("hedge explain: ")]).toEqual([args, 2, "", true]);
  }
  const { code, out, err } = await streams(["pack", "memory", "--card"]);
  expect([code, out.startsWith("<!doctype html>"), err]).toEqual([0, true, ""]);
});

describe("hedge explain profile", () => {
  test("names the profile in the strip and at the top of the diagram, with this machine and each one you add under it", async () => {
    const { output } = await explain(["profile", "--profile", "ada/ada-hedge"]);
    expect(output.split("\n")).toContain("  ada/ada-hedge");
    expect(branches(output)).toEqual(["This machine", "Each machine you add"]);
    const { document } = await card(["profile", "--profile", "ada/ada-hedge"]);
    expect([...document.querySelectorAll("code")].map((code) => code.textContent)).toContain("ada/ada-hedge");
    expect(hedgehogs(document)).toEqual(art("list-hog.png", scenes.mac.file, scenes.vm.file));
  });

  test("without --profile, it names the profile by its usual name", async () => {
    const { code, output } = await explain(["profile"]);
    expect(code).toBe(0);
    expect(output.split("\n")).toContain("  <login>/<login>-hedge");
  });

  test("a profile name of 49 characters keeps to one line of 50 columns", async () => {
    const profile = `${"a".repeat(20)}/${"b".repeat(28)}`;
    const { output } = await explain(["profile", "--profile", profile]);
    expect(output.split("\n")).toContain(profile);
    expect(output.split("\n").filter((line) => line.length > 50 && !line.startsWith("https://"))).toEqual([]);
  });

  test("a profile name longer than a line stays whole on a line of its own", async () => {
    const login = "a-very-long-github-login-for-tests";
    const profile = `${login}/${login}-hedge`;
    const { code, output } = await explain(["profile", "--profile", profile]);
    expect(code).toBe(0);
    expect(output.split("\n").filter((line) => line.length > 50 && !line.startsWith("https://")).map((line) => line.trim())).toEqual([`${profile},`, profile]);
  });

  test("a profile that is not <owner>/<repo>, or a pack name, is a usage error", async () => {
    for (const profile of ["ada/..", "ada/", "ada"]) expect(await explain(["profile", "--profile", profile])).toMatchObject({ code: 2, output: expect.stringContaining("--profile") });
    expect(await explain(["profile", "--profile"])).toMatchObject({ code: 2, output: expect.stringContaining("--profile") });
    expect(await explain(["profile", "memory"])).toMatchObject({ code: 2, output: expect.stringContaining("unknown option memory") });
  });
});

describe("hedge explain pack", () => {
  test("tells the pack's own story from its setup note, under its own hedgehog, and links its page on the site", async () => {
    const note = readFileSync(join(repoRoot, "packs/memory/SETUP.md"), "utf8");
    const story = note.slice(note.lastIndexOf("\n## ")).split("\n").slice(2).join(" ").replace(/\s+/g, " ").trim();
    const { document } = await card(["pack", "memory"]);
    expect(document.querySelector("h2")!.textContent).toBe("What Memory does for you");
    expect(document.body.textContent!.replace(/\s+/g, " ")).toContain(story);
    expect(hedgehogs(document)).toEqual(art(packCast.memory!.art.file));
    expect(document.querySelector("a")!.getAttribute("href")).toBe("https://posthog.github.io/hedge/packs/memory/");
    const { output } = await explain(["pack", "memory"]);
    expect(output.replace(/\s+/g, " ")).toContain(story);
    expect(output).toContain("After setup, change your packs at any time");
  });

  test("names one pack, and Base, an old name, or a pack the engine does not have is a usage error", async () => {
    for (const args of [["pack"], ["pack", "memory", "hub"]]) expect(await explain(args)).toMatchObject({ code: 2, output: expect.stringContaining("name one pack") });
    for (const name of ["base", "made-up", "recovery"]) expect(await explain(["pack", name])).toMatchObject({ code: 2, output: expect.stringContaining(`no pack named ${name}. Packs: `) });
  });
});

describe("hedge explain hub", () => {
  const hub = (args: string[] = [], terminal: { tty?: boolean } = {}) => explain(["hub", ...args], terminal);
  const flat = (text: string) => text.replace(/[\s│]+/g, " ").toLowerCase();

  test("the terminal text says what a hub is, that a Mac cannot be the hub yet, and how to place it", async () => {
    const { code, output } = await hub();
    expect(code).toBe(0);
    expect(output.split("\n").slice(0, 3)).toEqual(["Hedge · as you add your second machine", "", "One of your machines is the hub"]);
    expect(branches(output)).toEqual(["The hub", "Nodes"]);
    expect(flat(output)).toContain("a mac cannot be the hub yet.");
    expect(flat(output)).toContain("to place it, run hedge hub here <ssh name> on that machine.");
    expect(output).toEndWith("How the hub works\nhttps://posthog.github.io/hedge/packs/hub/");
    expect((await hub([], { tty: true })).output).toContain("\u001b[33mOne of your machines is the hub\u001b[0m");
  });

  test("the card carries the hub's hedgehogs as the bytes of their files in page/art, under the list of your machines", async () => {
    const { html, document } = await card(["hub"]);
    expect(html).toStartWith("<!doctype html>");
    expect(hedgehogs(document)).toEqual(art(scenes.mac.file, scenes.hub.file, scenes.vm.file));
    const list = document.querySelector("ul[aria-labelledby]")!;
    expect(document.getElementById(list.getAttribute("aria-labelledby")!)!.textContent).toBe("Your machines");
    expect([...list.children].map((item) => item.querySelector("b")!.textContent)).toEqual(["The hub", "Nodes"]);
  });

  test("anything but nothing or one --card is a usage error, an empty argument too", async () => {
    for (const args of [["--profile", "ada/ada-hedge"], ["", "--profile", "ada/ada-hedge"], [""], ["memory"]]) expect(await hub(args)).toMatchObject({ code: 2, output: expect.stringContaining("unknown option") });
  });
});
