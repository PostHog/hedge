import { expect, test } from "bun:test";
import { Window } from "happy-dom";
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
  itemsLabel: "Your packs",
  items,
  ticks: [tick],
  link: { label: "All packs", url: "https://posthog.github.io/hedge/packs/" },
});

test("a command in backticks stays whole on one line of the terminal text", () => {
  const text = explainerText(explainer("Turn on the hub at any time from here: run `hedge hub here`."), false);
  expect(text.split("\n")).toContain("hedge hub here.");
});

test("a pack title or line keeps its backticks in both forms", async () => {
  const withCode = explainer("A tick.", [{ title: "Review `git status` output", line: "Reads `git log`.", art: "list-hog.png", tone: "sky" }]);
  const text = explainerText(withCode, false);
  const window = new Window();
  window.document.write(explainerCard(withCode, repoRoot));
  const card = window.document.body.textContent!;
  expect(text).toContain("└─ Review `git status` output");
  expect(text).toContain("Reads `git log`.");
  expect(card).toContain("Review `git status` output");
  expect(card).toContain("Reads `git log`.");
  await window.happyDOM.close();
});

test("a character of the text prints as written", () => {
  expect(explainerText(explainer("A mark \uE000 stays, and `a b` stays whole."), false)).toContain("A mark \uE000 stays, and a b stays whole.");
});
