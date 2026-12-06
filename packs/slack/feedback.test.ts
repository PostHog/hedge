import { expect, test } from "bun:test";
import { defaultLinkHosts, ephemeralLengthLimit, ephemeralPartsLimit, renderEphemeral } from "../../slack-router/slack-text.ts";
import { ownMrkdwn, routerParts, type Parts } from "./lib/feedback.ts";

const rendered = (parts: Parts) => renderEphemeral(parts, defaultLinkHosts);

test("keeps links to hosts the router links, and shows any other link, a local one included, as its label", () => {
  const parts: Parts = [
    { text: "Started " },
    { url: "https://app.t3.codes/threads/env-1/thread-1", label: "Checkout" },
    { text: ", see " },
    { url: "http://127.0.0.1:3773/threads/env-1/thread-1", label: "the local thread" },
    { text: " and " },
    { url: "https://notes.example.com/checkout.md", label: "the note" },
    { text: "." },
  ];

  expect(routerParts(parts)).toEqual([{ text: "Started " }, { url: "https://app.t3.codes/threads/env-1/thread-1", label: "Checkout" }, { text: ", see the local thread and the note." }]);
  expect(rendered(routerParts(parts))).toBe("Started <https://app.t3.codes/threads/env-1/thread-1|Checkout>, see the local thread and the note.");
});

test("cuts a reply that Slack would show past 2,000 characters once escaped, and ends it with an ellipsis", () => {
  const parts: Parts = [{ text: "Started " }, { url: "https://github.com/example/notes/blob/main/notes/checkout.md", label: "Checkout" }, { text: ` ${"<&>".repeat(1_000)}` }];

  const shown = rendered(routerParts(parts));

  expect(shown).toStartWith("Started <https://github.com/example/notes/blob/main/notes/checkout.md|Checkout> &lt;&amp;&gt;");
  expect(shown).toEndWith("…");
  expect(shown!.length).toBeLessThanOrEqual(ephemeralLengthLimit);
  expect(shown!.length).toBeGreaterThan(ephemeralLengthLimit - 5);
});

test("drops a link that no longer fits and keeps what fits of its label", () => {
  const parts: Parts = [{ text: "x".repeat(1_995) }, { url: "https://github.com/example/notes", label: "the notes" }];

  expect(routerParts(parts)).toEqual([{ text: `${"x".repeat(1_995)}the …` }]);
});

test("sends a reply of more parts than the router takes as its plain text", () => {
  const parts: Parts = Array.from({ length: ephemeralPartsLimit + 1 }, (_, at): Parts[number] => (at % 2 ? { url: `https://github.com/example/${at}`, label: `#${at}` } : { text: ", " }));

  const shown = routerParts(parts);

  expect(shown).toHaveLength(1);
  expect(rendered(shown)).toStartWith(", #1, #3");
});

test("the own app shows the same reply as Slack mrkdwn with its links", () => {
  expect(ownMrkdwn([{ text: "Started <x> | " }, { url: "https://notes.example.com/a", label: "A | <b>" }])).toBe("Started &lt;x&gt; ¦ <https://notes.example.com/a|A ¦ &lt;b&gt;>");
});
