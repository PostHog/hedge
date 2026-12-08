import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isCalendarDate } from "../page/changelog.ts";

const root = join(import.meta.dir, "..");
const text = readFileSync(join(root, "CHANGELOG.md"), "utf8");
const lines = text.split("\n");
const repoUrl = "https://github.com/PostHog/hedge";
const legacy = { label: "v0.1.0", tag: "v0.1.0-engine-core" };
const releaseHeading = /^## \[(?:(v\d+\.\d+\.\d+)\] - (\d{4}-\d{2}-\d{2})|(\d{4}-\d{2}-\d{2})\])$/;
const metadataLine = /^_(\d{4}-\d{2}-\d{2}) · \[#(\d+)\]\(https:\/\/github\.com\/PostHog\/hedge\/pull\/\2\) · \[([0-9a-f]{7})\]\(https:\/\/github\.com\/PostHog\/hedge\/commit\/\3[0-9a-f]{33}\)_$/;

const sections = lines.flatMap((line, index) => (line.startsWith("## ") ? [{ line, index }] : []));
const released = sections.slice(1).map(({ line, index }, position) => {
  const match = releaseHeading.exec(line);
  const tag = match?.[1];
  const date = match?.[2] ?? match?.[3];
  return { line, index, end: sections[position + 2]?.index ?? lines.length, tag, date, label: tag ?? date };
});

const throughCommit = (date: string) => (JSON.parse(readFileSync(join(root, "changelog", `${date}.json`), "utf8")) as { throughCommit: string }).throughCommit;
const refOf = (release: (typeof released)[number]) => (release.tag === legacy.label ? legacy.tag : (release.tag ?? throughCommit(release.date!)));
const referenceLink = (label: string) => new RegExp(`^\\[${label.replaceAll(".", "\\.")}\\]: (.+)$`, "m").exec(text)?.[1];

test("CHANGELOG.md starts with its title and links the curated changelog", () => {
  expect(lines[0]).toBe("# Changelog");
  expect(text.slice(0, text.indexOf("\n## "))).toContain("https://posthog.github.io/hedge/changelog/");
});

test("the first section is Unreleased, each later one is a dated release, newest first, and v0.1.0 is last", () => {
  expect(sections[0]?.line).toBe("## [Unreleased]");
  expect(released.length).toBeGreaterThan(1);
  for (const release of released) {
    expect(release.date, release.line).toBeDefined();
    expect(isCalendarDate(release.date!), release.line).toBe(true);
  }
  const dates = released.map((release) => release.date!);
  expect(dates).toEqual([...dates].sort().reverse());
  expect(released.at(-1)?.tag).toBe(legacy.label);
});

test("a window without a release tag names a curated changelog file", () => {
  for (const release of released.filter((release) => !release.tag)) {
    expect(existsSync(join(root, "changelog", `${release.date}.json`)), release.line).toBe(true);
  }
});

test("each reference link compares a release with the one before it", () => {
  expect(referenceLink("Unreleased")).toBe(`${repoUrl}/compare/${refOf(released[0]!)}...HEAD`);
  released.forEach((release, position) => {
    const older = released[position + 1];
    const expected = older ? `${repoUrl}/compare/${refOf(older)}...${refOf(release)}` : `${repoUrl}/tree/${refOf(release)}`;
    expect(referenceLink(release.label!), release.line).toBe(expected);
  });
});

test("each entry of a release after v0.1.0 has a date, pull request, and commit line under its heading", () => {
  const entries = released
    .filter((release) => release.tag !== legacy.label)
    .flatMap((release) => lines.slice(release.index + 1, release.end).flatMap((line, offset) => (line.startsWith("### ") ? [{ release, index: release.index + 1 + offset }] : [])));
  expect(entries.length).toBeGreaterThan(0);
  for (const { release, index } of entries) {
    const next = lines.slice(index + 1).find((line) => line.trim() !== "") ?? "";
    const match = metadataLine.exec(next);
    expect(match, lines[index]).not.toBeNull();
    expect(isCalendarDate(match![1]!), lines[index]).toBe(true);
    expect(match![1]! <= release.date!, lines[index]).toBe(true);
  }
});
