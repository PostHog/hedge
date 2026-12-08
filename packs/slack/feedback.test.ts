import { expect, test } from "bun:test";
import { defaultLinkHosts, ephemeralLengthLimit, ephemeralPartsLimit, renderEphemeral } from "../../slack-router/slack-text.ts";
import { feedbackFor, routerParts, type Parts } from "./lib/feedback.ts";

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

  expect(rendered(routerParts(parts))).toBe(`${"x".repeat(1_995)}the …`);
});

test("sends a reply of more parts than the router takes as its plain text", () => {
  const parts: Parts = Array.from({ length: ephemeralPartsLimit + 1 }, (_, at): Parts[number] => (at % 2 ? { url: `https://github.com/example/${at}`, label: `#${at}` } : { text: ", " }));

  const shown = rendered(routerParts(parts));

  expect(shown).toStartWith(", #1, #3");
  expect(shown).not.toContain("<https://");
});

test("logs only the router error code when a feedback write fails, never its message", async () => {
  const logged: string[] = [];
  const feedback = feedbackFor({ channel: "C1", ts: "1.1", eventId: "Ev1" }, "C1:1.1:message", {
    log: (line) => logged.push(line),
    router: { write: async () => ({ ok: false, code: "denied", message: "sensitive router text" }) },
  });

  await feedback.tell("1.1", [{ text: "Started" }], { broadcastButton: true });

  expect(logged).toEqual(["C1:1.1:message: the ephemeral reply failed: denied"]);
});
