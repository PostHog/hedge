import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Window } from "happy-dom";

const root = join(import.meta.dir, "..");
const readme = () => readFileSync(join(root, "README.md"), "utf8");
const rawMain = "https://raw.githubusercontent.com/PostHog/hedge/main/";

function gettingStarted() {
  const text = readme();
  const start = text.indexOf("\n## Getting started\n");
  expect(start).toBeGreaterThan(-1);
  const end = text.indexOf("\n## ", start + 1);
  return text.slice(start, end === -1 ? undefined : end);
}

function prompt() {
  const blocks = [...gettingStarted().matchAll(/^ *```\w*\n([\s\S]*?)^ *```$/gm)].map((match) => match[1]!.trim());
  expect(blocks.length).toBe(1);
  expect(blocks[0]!.split("\n").length).toBe(1);
  return blocks[0]!;
}

describe("the README", () => {
  test("opens with a picture of Hedge that is in the repo", () => {
    const text = readme();
    const picture = text.match(/<img src="([^"]+)"/);
    expect(picture).not.toBeNull();
    expect(text.indexOf(picture![0])).toBeLessThan(text.indexOf("## Getting started"));
    expect(existsSync(join(root, picture![1]!))).toBe(true);
  });

  test("gets you started in two steps: download T3 Code, then paste the prompt", () => {
    const document = new Window().document;
    document.body.innerHTML = Bun.markdown.html(gettingStarted());
    const lists = document.querySelectorAll("ol");
    expect(lists.length).toBe(1);
    const steps = [...lists[0]!.children].map((step) => step.textContent.trim());
    expect(steps.length).toBe(2);
    expect(steps[0]).toStartWith("Download T3 Code on your Mac");
    expect(steps[1]).toStartWith("Paste this prompt");
    expect(lists[0]!.querySelector("a")!.getAttribute("href")).toBe("https://t3.codes");
  });

  test("gives one prompt that points at a setup guide on main that is in the repo", () => {
    const urls = [...prompt().matchAll(/https:\/\/\S+/g)].map((match) => match[0].replace(/[.,)]$/, ""));
    expect(urls.length).toBe(1);
    expect(urls[0]!.startsWith(rawMain)).toBe(true);
    expect(existsSync(join(root, urls[0]!.slice(rawMain.length)))).toBe(true);
  });

  test("its prompt link opens the same prompt in T3 Code", () => {
    const link = gettingStarted().match(/\(https:\/\/app\.t3\.codes\/new\?prompt=([^)\s]+)\)/);
    expect(link).not.toBeNull();
    expect(decodeURIComponent(link![1]!)).toBe(prompt());
  });
});
