import { expect, test } from "bun:test";
import type { Explainer } from "./explainer.ts";
import { explainerText } from "./text.ts";

const explainer = (tick: string): Explainer => ({
  moment: "while a test runs",
  headline: { lead: "A test", mark: "explains" },
  art: "list-hog.png",
  tone: "sky",
  strip: "A strip.",
  diagramRoot: "ada/ada-hedge",
  items: [],
  ticks: [tick],
  link: { label: "All packs", url: "https://posthog.github.io/hedge/packs/" },
});

test("a command in backticks stays whole on one line of the terminal text", () => {
  const text = explainerText(explainer("Turn on the hub at any time from here: run `hedge hub here`."), false);
  expect(text.split("\n")).toContain("hedge hub here.");
});
