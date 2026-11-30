import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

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
    const steps = [...gettingStarted().matchAll(/^(\d+)\. (.+)$/gm)].map((match) => ({ number: Number(match[1]), text: match[2]!.replace(/[*_]/g, "") }));
    expect(steps.map((step) => step.number)).toEqual([1, 2]);
    expect(steps[0]!.text).toStartWith("Download [T3 Code](https://t3.codes)");
    expect(steps[1]!.text).toStartWith("Paste this prompt");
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
