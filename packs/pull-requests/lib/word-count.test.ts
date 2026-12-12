import { describe, expect, test } from "bun:test";
import { countWords, report, smallChangeCap } from "./word-count.ts";

const receipt = [
  "<!-- hedge-proof-receipt head=abc hash=def -->",
  "| Proof | What ran | Result | Commit |",
  "| --- | --- | --- | --- |",
  "| live-run | one real send | delivered | `abc` |",
  "Full receipt: https://example.com/a/1",
  "<!-- /hedge-proof-receipt -->",
].join("\n");

describe("countWords", () => {
  test("counts the words of prose, the callout, tables and collapsed blocks, not their Markdown syntax", () => {
    const body = [
      "## Problem",
      "",
      "- A customer cannot send.",
      "",
      "<!-- merge-risk -->",
      "> - **Tier:** non-critical",
      "<!-- /merge-risk -->",
      "",
      "<details><summary>Decisions</summary>",
      "",
      "| Question | Answer |",
      "| --- | --- |",
      "</details>",
    ].join("\n");
    const count = countWords(body);
    expect(count.counted).toBe(10);
    expect(count.comments).toBe(6);
  });

  test("leaves out the receipt, fenced code, diagrams, template lines and comments", () => {
    const body = [
      "Two words.",
      receipt,
      "```mermaid",
      "flowchart LR",
      "    A[start] --> B[end]",
      "```",
      "~~~diff",
      "- old",
      "~~~",
      "- [x] I reviewed the submitted code.",
      "- No feature flag controls this change <!-- release-status: no-feature-flag -->",
      "<!-- Aim for 150 words. -->",
    ].join("\n");
    const count = countWords(body);
    expect(count.counted).toBe(2);
    expect(count.receipt).toBeGreaterThan(0);
    expect(count.code).toBe(11);
    expect(count.templateLines).toBe(18);
    expect(count.comments).toBe(6);
  });

  test("reads the older fleet receipt markers too", () => {
    expect(countWords(receipt.replaceAll("hedge-proof-receipt", "fleet-proof-receipt")).counted).toBe(0);
  });

  test("leaves out code as GitHub renders it: a longer closing run, a quoted fence, a fence that its quote ends, CRLF", () => {
    expect(countWords("```\nlog line\n`````\nafter").counted).toBe(1);
    expect(countWords("> ~~~\n> log line\n> ~~~\nafter").counted).toBe(1);
    expect(countWords("> ```\n> log line\n\nafter").counted).toBe(1);
    expect(countWords("```\r\nlog line\r\n```\r\nafter").counted).toBe(1);
    expect(countWords("<!--\n```\n-->\nafter").counted).toBe(1);
  });

  test("counts R&D in bold or in a link as one word, as hedge proof gate does", () => {
    expect(countWords("**R**&D and [R&D](https://example.com)").counted).toBe(3);
  });

  test("counts a merge-risk block as hedge proof gate does: its words, not its markers", () => {
    const block = "<!-- merge-risk -->\n**Merge risk: medium**\n\n**Verification:** decent 👀\n- No recording of the new dialog.\n\n**Tier:** non-critical\n<!-- /merge-risk -->\n";
    expect(countWords(`No picture: copy.\n\n${Array.from({ length: 785 }, () => "word").join(" ")}\n\n${block}`).counted).toBe(801);
  });

  test("keeps counting after a fence that a longer fence closes", () => {
    expect(countWords("````markdown\n```\ninner\n```\n````\nafter").counted).toBe(1);
  });
});

describe("report", () => {
  test("names the verdict and what was left out", () => {
    const line = report({ counted: 801, total: 1000, receipt: 150, code: 40, comments: 4, templateLines: 5 });
    expect(line).toStartWith("801 words counted, over the 800-word cap.");
    expect(line).toContain("receipt 150");
  });

  test("names the small-change cap when given it", () => {
    const line = report({ counted: 351, total: 400, receipt: 0, code: 40, comments: 4, templateLines: 5 }, smallChangeCap);
    expect(line).toStartWith("351 words counted, over the 350-word cap for a small change.");
  });
});
