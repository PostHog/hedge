import { describe, expect, test } from "bun:test";
import { isDnsHostname, renderEphemeral, renderPost, slackLinkLabel, slackText } from "./slack-text.ts";

describe("Slack text", () => {
  test("slackText escapes the three characters Slack reads as markup, so no mention or link can form", () => {
    expect(slackText("<!here> & <@U0000000001|you> <https://evil.example|x>")).toBe("&lt;!here&gt; &amp; &lt;@U0000000001|you&gt; &lt;https://evil.example|x&gt;");
  });

  test("slackLinkLabel drops control characters, keeps a pipe from ending the label, and takes 1 to 200 characters", () => {
    expect(slackLinkLabel("a|b\n<c>")).toBe("a¦b&lt;c&gt;");
    expect([slackLinkLabel(""), slackLinkLabel("\u0000\u001f"), slackLinkLabel("x".repeat(201))]).toEqual([undefined, undefined, undefined]);
    expect(slackLinkLabel("x".repeat(200))).toBe("x".repeat(200));
  });

  test("a link keeps its canonical URL with & escaped, and refuses anything Slack could read as a second link", () => {
    expect(renderEphemeral([{ url: "https://github.com/a|<https://evil.example|x>", label: "x" }], ["github.com"])).toBeUndefined();
    expect(renderEphemeral([{ url: "https://github.com/a b", label: "x" }], ["github.com"])).toBe("<https://github.com/a%20b|x>");
    expect(renderEphemeral([{ url: "https://github.com/a?b=1&c=<2>", label: "x" }], ["github.com"])).toBe("<https://github.com/a?b=1&amp;c=%3C2%3E|x>");
    expect(renderEphemeral([{ url: "https://GITHUB.com/a", label: "x" }], ["github.com"])).toBe("<https://github.com/a|x>");
  });

  test("a post keeps its text, escaped, refuses blank text, and takes at most 3,000 characters after escaping", () => {
    expect(renderPost(" a & b ")).toBe(" a &amp; b ");
    expect(renderPost(" \n ")).toBeUndefined();
    expect(renderPost("&".repeat(600))).toBe("&amp;".repeat(600));
    expect(renderPost("&".repeat(601))).toBeUndefined();
  });

  test("isDnsHostname takes host names only", () => {
    expect(["github.com", "app.t3.codes", "a-b.example"].map(isDnsHostname)).toEqual([true, true, true]);
    expect(["", "-a.example", "a..example", "a.example:443", "a_b.example", `${"a".repeat(64)}.example`].map(isDnsHostname)).toEqual([false, false, false, false, false, false]);
  });
});
