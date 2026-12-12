import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDirs } from "../../src/testing/git.ts";
import { guard } from "./hooks/guards.ts";

const temp = tempDirs();
afterEach(() => temp.cleanup());

const prose = (words: number) => Array.from({ length: words }, () => "word").join(" ");

function refusal(command: string, files: Record<string, string> = {}) {
  const cwd = temp.make("work-");
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(cwd, name, ".."), { recursive: true });
    writeFileSync(join(cwd, name), text);
  }
  return guard({ tool_name: "Bash", tool_input: { command: command.replaceAll("<cwd>", cwd) }, cwd }, temp.make("home-"), temp.make("root-"))?.hookSpecificOutput.permissionDecisionReason;
}

describe("the PR body guard", () => {
  test.each([
    "gh pr edit 12 --body-file body.md",
    "gh pr edit 12 -F body.md",
    "gh pr create --draft --title t --body-file body.md",
    "gh pr edit 12 --body-file=body.md",
    "gh pr edit 12 --body-file <cwd>/body.md",
    "cd notes && gh pr edit 12 --body-file ../body.md",
  ])("refuses an empty body file: %s", (command) => {
    const reason = refusal(command, { "body.md": " \n\n", "notes/keep": "" });
    expect(reason).toContain("is empty");
    expect(reason).toContain("blank");
  });

  test.each([
    ["gh pr edit 12 --body-file body.md", prose(801)],
    ["gh pr create --title t --body-file body.md", `${prose(790)}\n\n| a | b |\n| --- | --- |\n| ${prose(6)} | ${prose(6)} |`],
  ])("refuses a body file over the 800-word cap and prints the count: %s", (command, body) => {
    const reason = refusal(command, { "body.md": body });
    expect(reason).toMatch(/^Hedge blocked this command: the PR body in body\.md has \d+ words counted, over the 800-word cap\./);
    expect(reason).toContain("350");
  });

  test.each([
    `gh pr edit 12 --body ''`,
    `gh pr create --title t --body "  "`,
    `gh pr edit 12 -b ''`,
  ])("refuses an empty inline body: %s", (command) => {
    expect(refusal(command)).toContain("is empty");
  });

  test("refuses an inline body over the cap", () => {
    expect(refusal(`gh pr edit 12 --body '${prose(801)}'`)).toContain("801 words counted, over the 800-word cap");
  });

  test.each([
    "sed -i 's/a/#b/' body.md && gh pr edit 12 --body-file body.md",
    "printf '%s' \"$text\" > body.md; gh pr edit 12 --body-file body.md",
    "cat draft.md | tee body.md && gh pr create --title t --body-file ./body.md",
  ])("refuses a body file another command in the same call writes, since the guard reads it first: %s", (command) => {
    expect(refusal(command, { "body.md": prose(10) })).toContain("in a call of its own");
  });

  test.each([
    ["gh pr edit 12 --body-file body.md", prose(800)],
    ["gh pr create --title t --body-file body.md", `${prose(700)}\n\n<!-- hedge-proof-receipt head=a -->\n${prose(300)}\n<!-- /hedge-proof-receipt -->\n\n\`\`\`\n${prose(200)}\n\`\`\``],
    ["gh pr edit 12 --body-file body.md --add-label x", "One short line."],
    ["gh pr edit 12 --body-file missing.md", ""],
    ["gh pr edit 12 --body-file -", ""],
    ["gh issue comment 12 --body-file body.md", ""],
    ["gh pr comment 12 --body-file body.md", ""],
    ["gh pr edit 12 --title 'New title'", ""],
    ["cat body.md && gh pr edit 12 --body-file body.md", prose(20)],
    ["bun word-count.ts body.md && gh pr edit 12 --body-file body.md", prose(20)],
  ])("lets a body through when it is filled and within the cap: %s", (command, body) => {
    expect(refusal(command, { "body.md": body })).toBeUndefined();
  });
});
