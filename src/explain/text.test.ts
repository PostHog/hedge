import { expect, test } from "bun:test";
import type { Explainer } from "./explainer.ts";
import { repoRoot } from "../testing/cli.ts";
import { explainerCard } from "./card.ts";
import { explainerText } from "./text.ts";

const explainer = (tick: string, items: Explainer["items"] = []): Explainer => ({
  moment: "while a test runs",
  headline: { lead: "A test", mark: "explains" },
  art: "list-hog.png",
  tone: "sky",
  strip: "A strip.",
  diagramRoot: "ada/ada-hedge",
  items,
  ticks: [tick],
  link: { label: "All packs", url: "https://posthog.github.io/hedge/packs/" },
});

test("a command in backticks stays whole on one line of the terminal text", () => {
  const text = explainerText(explainer("Turn on the hub at any time from here: run `hedge hub here`."), false);
  expect(text.split("\n")).toContain("hedge hub here.");
});

test("a pack title or line keeps its backticks in both forms", () => {
  const withCode = explainer("A tick.", [{ title: "Review `git status` output", line: "Reads `git log`.", art: "list-hog.png", tone: "sky" }]);
  const text = explainerText(withCode, false);
  const card = explainerCard(withCode, repoRoot);
  expect(text).toContain("└─ Review `git status` output");
  expect(text).toContain("Reads `git log`.");
  expect(card).toContain("<b>Review `git status` output</b>");
  expect(card).toContain("<span>Reads `git log`.</span>");
});
