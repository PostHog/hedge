import { describe, expect, test } from "bun:test";
import { hedgeLink } from "./writes.ts";
import { defaultLinkHosts, postLengthLimit, postLinkLimit, postMentionLimit, renderPost, renderPostLink } from "./slack-text.ts";

const pull = (number: number) => `https://github.com/org/repo/pull/${number}`;

describe("renderPost formats Markdown as Slack mrkdwn", () => {
  test("a list of pull requests under a heading shows as a bold title, bullets and linked numbers", () => {
    const text = ["## Open PRs", `- [#42](${pull(42)}): fixes the **checkout** form`, `- [#43](${pull(43)}): ~~drops~~ keeps the retry`, `  - nested [#44](${pull(44)})`, "* star bullet", "\t- tab bullet"].join("\n");
    expect(renderPost(text)).toBe(
      ["*Open PRs*", `• <${pull(42)}|#42>: fixes the *checkout* form`, `• <${pull(43)}|#43>: ~drops~ keeps the retry`, `  • nested <${pull(44)}|#44>`, "• star bullet", "\t• tab bullet"].join("\n"),
    );
  });

  test.each([
    ["# Title", "*Title*"],
    ["###### Six", "*Six*"],
    ["## **Title**", "*Title*"],
    ["## *Title*", "*Title*"],
    ["## Title with *part* bold", "*Title with part bold*"],
    ["## *a* and *b*", "*a and b*"],
    ["## **a** and *b*", "*a and b*"],
    ["## 2 * 3", "*2 * 3*"],
    ["### Hello **world** and ~~gone~~", "*Hello world and ~gone~*"],
    [`## See [#42](${pull(42)})`, `*See <${pull(42)}|#42>*`],
    ["####### seven", "####### seven"],
    ["##no space", "##no space"],
    ["## ", "## "],
    ["#\ttab", "*tab*"],
  ])("the heading %j renders as %j", (text, rendered) => {
    expect(renderPost(text)).toBe(rendered);
  });

  test.each([
    ["*bold* at line start", "*bold* at line start"],
    ["**bold** at line start", "*bold* at line start"],
    ["-not a bullet", "-not a bullet"],
    ["- ", "- "],
    ["         - nine spaces", "         - nine spaces"],
    ["        - eight spaces", "        • eight spaces"],
    ["---", "---"],
  ])("the line %j renders as %j", (text, rendered) => {
    expect(renderPost(text)).toBe(rendered);
  });

  test("bold and strikethrough pair inside one line, around links, and never touch URLs, identifiers, spaced or tripled delimiters", () => {
    expect(renderPost(`**[#42](${pull(42)}) shipped**`)).toBe(`*<${pull(42)}|#42> shipped*`);
    expect(renderPost("**https://github.com/org/repo/pull/1**")).toBe("*<https://github.com/org/repo/pull/1>*");
    expect(renderPost("see https://github.com/org/repo/blob/main/__init__.py and __ph_opt_in_out__")).toBe("see <https://github.com/org/repo/blob/main/__init__.py> and __ph_opt_in_out__");
    expect(renderPost("https://github.com/org/repo/blob/main/a**b**c.md")).toBe("<https://github.com/org/repo/blob/main/a**b**c.md>");
    expect(renderPost("a ** b ** c")).toBe("a ** b ** c");
    expect(renderPost("**a ** b**")).toBe("*a ** b*");
    expect(renderPost("***x*** and ****y****")).toBe("***x*** and ****y****");
    expect(renderPost("**open\nclose**")).toBe("**open\nclose**");
    expect(renderPost("~~a~~ **b** ~~c")).toBe("~a~ *b* ~~c");
    expect(renderPost("**a** **b**")).toBe("*a* *b*");
    expect(renderPost("> quoted **line**")).toBe("&gt; quoted *line*");
  });

  test("a fenced code block keeps its lines as escaped text, drops the language tag, and closes itself when the reply ends inside it", () => {
    const fenced = ["before **bold**", "```ts", "const a = <@U0123456789>; // <!here>", `- [#42](${pull(42)}) **b** ~~c~~`, "## not a heading", "```", "after **bold**"].join("\n");
    expect(renderPost(fenced)).toBe(["before *bold*", "```", "const a = &lt;@U0123456789&gt;; // &lt;!here&gt;", `- [#42](${pull(42)}) **b** ~~c~~`, "## not a heading", "```", "after *bold*"].join("\n"));
    expect(renderPost("```\nunclosed <@U0123456789> https://github.com/o/r/pull/1/a")).toBe("```\nunclosed &lt;@U0123456789&gt; https://github.com/o/r/pull/1/a\n```");
    expect(renderPost("````md\n```\nstill code\n````\nout")).toBe("```\n``\u200b`\nstill code\n```\nout");
    expect(renderPost("`````\n````\n`````")).toBe("```\n``\u200b``\n```");
    expect(renderPost("run ```ls``` now")).toBe("run ```ls``` now");
  });

  test("an inline code span stays literal across single and multi-backtick runs: no mention, link, bold or strikethrough inside it", () => {
    expect(renderPost(`\`<@U0123456789>\` \`[#1](${pull(1)})\` \`**bold** ~~x~~\` \`https://github.com/o/r/pull/1/a\``)).toBe(`\`&lt;@U0123456789&gt;\` \`[#1](${pull(1)})\` \`**bold** ~~x~~\` \`https://github.com/o/r/pull/1/a\``);
    expect(renderPost("`` `inner` <@U0123456789> **bold** https://github.com/o/r/pull/1/a ``")).toBe("`` `inner` &lt;@U0123456789&gt; **bold** https://github.com/o/r/pull/1/a ``");
    expect(renderPost("`` unmatched **bold** `` still")).toBe("`` unmatched **bold** `` still");
    expect(renderPost("`` unmatched **bold**")).toBe("`` unmatched *bold*");
    expect(renderPost("**a `b**` c**")).toBe("*a `b**` c*");
    expect(renderPost("an ` unmatched backtick <@U0123456789>")).toBe("an ` unmatched backtick <@U0123456789>");
  });

  test("CRLF line endings normalize cleanly to LF across headings and body lines", () => {
    expect(renderPost("## Title\r\n- **one**\r\ntwo\r\n")).toBe("*Title*\n• *one*\ntwo\n");
    expect(renderPost(`${"a".repeat(2999)}\r\n`)).toBe(`${"a".repeat(2999)}\n`);
  });
});

describe("renderPost links only to allowed hosts", () => {
  test("a Markdown link with balanced parentheses, query and Markdown image keeps its canonical URL", () => {
    expect(renderPost("[doc](https://github.com/org/repo/blob/main/a_(b).md)")).toBe("<https://github.com/org/repo/blob/main/a_(b).md|doc>");
    expect(renderPost("[q](https://github.com/o/r/pull/1/a?b=1&c=2)")).toBe("<https://github.com/o/r/pull/1/a?b=1&amp;c=2|q>");
    expect(renderPost("[case](https://GitHub.com/o/r/pull/1/a)")).toBe("<https://github.com/o/r/pull/1/a|case>");
    expect(renderPost("![alt](https://github.com/o/r/pull/1/a.png)")).toBe("![alt](https://github.com/o/r/pull/1/a.png)");
    expect(renderPost("![a [b]](https://github.com/o/r/pull/1/a.png)")).toBe("![a [b]](https://github.com/o/r/pull/1/a.png)");
    expect(renderPost('![alt](https://github.com/o/r/pull/1/a.png "title")')).toBe('![alt](https://github.com/o/r/pull/1/a.png "title")');
    expect(renderPost("![alt](<https://github.com/o/r/pull/1/a.png>)")).toBe("![alt](&lt;https://github.com/o/r/pull/1/a.png&gt;)");
    expect(renderPost("[](https://github.com/o/r/pull/1/a)")).toBe("[](https://github.com/o/r/pull/1/a)");
    expect(renderPost("[x](https://github.com/o/r/pull/1/a|b)")).toBe("[x](https://github.com/o/r/pull/1/a|b)");
    expect(renderPost("[x](https://github.com/o/r/pull/1/a|b/../c)")).toBe("[x](https://github.com/o/r/pull/1/a|b/../c)");
    expect(renderPost("[x](https:github.com/o/r/pull/1/a)")).toBe("[x](https:github.com/o/r/pull/1/a)");
    expect(renderPost("[x](HTTPS://github.com/o/r/pull/1/a)")).toBe("<https://github.com/o/r/pull/1/a|x>");
    expect(renderPost("[t3](https://app.t3.codes/threads/a)")).toBe("<https://app.t3.codes/threads/a|t3>");
  });

  test("a link label escapes &, <, > and | and never turns into a mention or a broadcast", () => {
    expect(renderPost("[a & b <c> | d](https://github.com/org/repo/pull/1)")).toBe("<https://github.com/org/repo/pull/1|a &amp; b &lt;c&gt; ¦ d>");
    expect(renderPost("[<@U0123456789> <!here>](https://github.com/o/r/pull/1/a)")).toBe("<https://github.com/o/r/pull/1/a|&lt;@U0123456789&gt; &lt;!here&gt;>");
    expect(renderPost("<https://github.com/o/r/pull/1/a|<@U0123456789>>")).toBe("&lt;https://github.com/o/r/pull/1/a|&lt;@U0123456789&gt;&gt;");
    expect(renderPost("<https://github.com/o/r/pull/1/a|<@U0123456789>")).toBe("&lt;https://github.com/o/r/pull/1/a|&lt;@U0123456789&gt;");
    expect(renderPost(`[${"x".repeat(201)}](https://github.com/o/r/pull/1/a)`)).toBe(`[${"x".repeat(201)}](https://github.com/o/r/pull/1/a)`);
  });

  test.each([
    "https://evil.example/a",
    "http://github.com/o/r/pull/1/a",
    "javascript:alert(1)",
    "https://user:pass@github.com/o/r/pull/1/a",
    "https://github.com.evil.example/a",
    "https://evil.example/github.com",
    "ftp://github.com/o/r/pull/1/a",
  ])("%s stays plain text in every link form, and a later allowed link still renders", (url) => {
    const after = ` then [ok](${pull(1)})`;
    expect(renderPost(`[x](${url})${after}`)).toBe(`[x](${url.replaceAll("&", "&amp;")}) then <${pull(1)}|ok>`);
    expect(renderPost(`<${url}|x>${after}`)).toBe(`&lt;${url}|x&gt; then <${pull(1)}|ok>`);
    expect(renderPost(`<${url}>${after}`)).toBe(`&lt;${url}&gt; then <${pull(1)}|ok>`);
    expect(renderPost(`see ${url}${after}`)).toBe(`see ${url} then <${pull(1)}|ok>`);
  });

  test("Slack's own link forms render for allowed hosts", () => {
    expect(renderPost("<https://github.com/o/r/pull/1/a|label> <https://github.com/o/r/pull/1/b>")).toBe("<https://github.com/o/r/pull/1/a|label> <https://github.com/o/r/pull/1/b>");
    expect(renderPost("<https://github.com/o/r/pull/1/a?b=1&amp;c=2|x &amp; y>")).toBe("<https://github.com/o/r/pull/1/a?b=1&amp;c=2|x &amp; y>");
    expect(renderPost("<https://github.com/o/r/pull/1/a?b=1&amp;c=2>")).toBe("<https://github.com/o/r/pull/1/a?b=1&amp;c=2>");
    expect(renderPost("<https://github.com/o/r/pull/1/a b|label>")).toBe("&lt;https://github.com/o/r/pull/1/a b|label&gt;");
    expect(renderPost("<https://github.com/o/r/pull/1/a|>")).toBe("&lt;https://github.com/o/r/pull/1/a|&gt;");
  });

  test("a bare URL drops trailing punctuation and unmatched parentheses, and needs a word boundary before it", () => {
    expect(renderPost(`see ${pull(42)}. Next`)).toBe(`see <${pull(42)}>. Next`);
    expect(renderPost(`(see ${pull(42)}), and ${pull(43)}?!`)).toBe(`(see <${pull(42)}>), and <${pull(43)}>?!`);
    expect(renderPost(`(${pull(42)})`)).toBe(`(<${pull(42)}>)`);
    expect(renderPost("https://github.com/o/r/pull/1/a_(b)")).toBe("<https://github.com/o/r/pull/1/a_(b)>");
    expect(renderPost(`x${pull(42)}`)).toBe(`x${pull(42)}`);
    expect(renderPost("https://")).toBe("https://");
    expect(renderPost(`[see ${pull(42)}]`)).toBe(`[see <${pull(42)}>]`);
    expect(renderPost("[x](https://github.com/o/r/pull/1/a]b)")).toBe("[x](<https://github.com/o/r/pull/1/a>]b)");
    expect(renderPost("https://github.com/o/r/pull/1/a?b=1&c=2")).toBe("<https://github.com/o/r/pull/1/a?b=1&amp;c=2>");
  });

  test("the router's extra hosts from HEDGE_ROUTER_ALLOWED_LINK_HOSTS widen every link form, and the defaults stay app.t3.codes and github.com", () => {
    const hosts = [...defaultLinkHosts, "hedge.example"];
    expect(defaultLinkHosts).toEqual(["app.t3.codes", "github.com"]);
    expect(renderPost("[a](https://hedge.example/a) <https://hedge.example/b|b> <https://hedge.example/c> https://hedge.example/d", hosts)).toBe("<https://hedge.example/a|a> <https://hedge.example/b|b> <https://hedge.example/c> <https://hedge.example/d>");
    expect(renderPost("[a](https://hedge.example/a)")).toBe("[a](https://hedge.example/a)");
    expect(renderPost("[a](https://github.com/o/r/pull/1/a)", ["hedge.example"])).toBe("[a](https://github.com/o/r/pull/1/a)");
  });

  test(`a post renders at most ${postLinkLimit} links across all forms, and the rest stay plain text`, () => {
    const forms = (index: number) => [`[${index}](${pull(index)})`, `<${pull(index)}|${index}>`, `<${pull(index)}>`, pull(index)][index % 4];
    const rendered = renderPost(Array.from({ length: postLinkLimit + 2 }, (_, index) => forms(index)).join("\n")) ?? "";
    const lines = rendered.split("\n");
    expect(lines.slice(0, postLinkLimit).every((line) => line.startsWith("<https://github.com/"))).toBe(true);
    expect(lines.slice(postLinkLimit)).toEqual([`&lt;${pull(postLinkLimit)}&gt;`, pull(postLinkLimit + 1)]);
  });
});

describe("renderPost keeps Slack syntax plain", () => {
  test(`a post mentions at most ${postMentionLimit} people by member ID, repeats included, and escapes every other Slack token`, () => {
    const people = ["U0000000011", "U0000000012", "W0000000013", "U0000000014", "U0000000015", "U0000000016"];
    expect(renderPost(`${people.map((user) => `<@${user}>`).join(" ")} <@U0000000011>`)).toBe("<@U0000000011> <@U0000000012> <@W0000000013> <@U0000000014> <@U0000000015> &lt;@U0000000016&gt; <@U0000000011>");
    const escaped = "<!here> <!channel> <!everyone> <!subteam^S0123456789> <!date^1700000000^{date}|today> <#C0123456789> <@U0123456789|fake> <mailto:someone> <@u0123456789> &lt;@U0123456789&gt;";
    expect(renderPost(escaped)).toBe(
      "&lt;!here&gt; &lt;!channel&gt; &lt;!everyone&gt; &lt;!subteam^S0123456789&gt; &lt;!date^1700000000^{date}|today&gt; &lt;#C0123456789&gt; &lt;@U0123456789|fake&gt; &lt;mailto:someone&gt; &lt;@u0123456789&gt; &amp;lt;@U0123456789&amp;gt;",
    );
  });

  test("bold markers next to a link cannot build a Slack token across tokens", () => {
    expect(renderPost("**<**[a](https://github.com/o/r/pull/1/a)**>**")).toBe("*&lt;*<https://github.com/o/r/pull/1/a|a>*&gt;*");
    expect(renderPost("<**@U0123456789**>")).toBe("&lt;*@U0123456789*&gt;");
    expect(renderPost("<[x](https://github.com/o/r/pull/1/a)|y>")).toBe("&lt;<https://github.com/o/r/pull/1/a|x>|y&gt;");
  });

  test("an empty reply, and one longer than 3,000 characters once rendered, renders nothing", () => {
    expect(renderPost(" \n\t")).toBeUndefined();
    expect(renderPost("&".repeat(postLengthLimit / 5))).toBe("&amp;".repeat(postLengthLimit / 5));
    expect(renderPost("&".repeat(postLengthLimit / 5 + 1))).toBeUndefined();
    expect(renderPost(`[x](https://github.com/o/r/blob/${"é".repeat(500)})`)).toBeUndefined();
    expect(renderPost(`https://github.com/o/r/blob/${"é".repeat(500)}`)).toBeUndefined();
  });

  test("hostile input renders in linear time", () => {
    for (const piece of ["[", "[a](b", "[a](https://github.com/(", "<", "<https://", "<https://a|<", "` ", "`` ", "``` ", "https://", "**", "~~", "** ", "[a](", "![a](https://github.com/o/r/pull/1/a)", "![a](b", "[](https://github.com/o/r/pull/1/a)"]) {
      expect(renderPost(piece.repeat(50_000))).toBeUndefined();
    }
    const ascendingTicks = Array.from({ length: 320 }, (_, index) => "`".repeat(index + 1)).join(" ");
    expect(renderPost(ascendingTicks)).toBeUndefined();
  });
});

test("the footer's Hedge link escapes its query for Slack and points at the Slack page", () => {
  expect(hedgeLink).toBe("<https://posthog.github.io/hedge/slack/?utm_source=slack&amp;utm_content=reply|Hedge>");
});

describe("links to github.com", () => {
  test("go only to a repository's pull requests, issues, commits, files, trees, runs and compares", () => {
    for (const path of ["org/repo/pull/42", "org/repo/pull/42/files", "org/repo/issues/7", "org/repo/issues/7/", "org/repo/actions/runs/1/job/2", "org/repo/commit/abc123", "org/repo/blob/main/README.md", "org/repo/tree/main/src", "org/repo/actions/runs/1", "org/repo/compare/main...fix"]) {
      expect(renderPost(`[x](https://github.com/${path})`)).toBe(`<https://github.com/${path}|x>`);
      expect(renderPostLink({ url: `https://github.com/${path}`, label: "x" }, defaultLinkHosts)).toBe(`<https://github.com/${path}|x>`);
    }
  });

  test("to any other github.com page stay plain text in a post, and a footer link to one is refused", () => {
    for (const path of ["login/oauth/authorize?client_id=Iv1.attacker&scope=repo", "org/repo", "org", "", "settings/tokens", "apps/hedge/installations/new", "org/repo/pulls", "org/repo/pull/", "org/repo/pull/example", "org/repo/pull/42x", "org/repo/settings/keys", "org/repo/issues/new", "org/repo/issues/new/choose", "org/repo/issues/12draft", "org/repo/actions/runs/7x", "org/repo/actions", "org/repo/actions/workflows/ci.yml", "org/repo/actions/caches"]) {
      expect(renderPost(`[x](https://github.com/${path})`)).toBe(`[x](https://github.com/${path.replaceAll("&", "&amp;")})`);
      expect(renderPostLink({ url: `https://github.com/${path}`, label: "x" }, defaultLinkHosts)).toBeUndefined();
    }
    expect(renderPost("https://github.com/login/oauth/authorize")).toBe("https://github.com/login/oauth/authorize");
  });

  test("leave other allowed hosts' paths alone", () => {
    expect(renderPostLink({ url: "https://app.t3.codes/threads/env-1/thread-1", label: "x" }, defaultLinkHosts)).toBe("<https://app.t3.codes/threads/env-1/thread-1|x>");
    expect(renderPost("[x](https://hedge.example/any/path)", ["hedge.example"])).toBe("<https://hedge.example/any/path|x>");
  });
});

describe("link labels", () => {
  test("give a link whose label holds a format character, such as a right-to-left override or a zero-width space, the fixed label Open link, so a label an older hub checked whole never reaches Slack changed", () => {
    expect(renderPostLink({ url: "https://app.t3.codes/threads/env-1/thread-1", label: "Slack:\u202eSecurity notice" }, defaultLinkHosts)).toBe("<https://app.t3.codes/threads/env-1/thread-1|Open link>");
    expect(renderPost(`[a\u200bb\u2066c](${pull(1)})`)).toBe(`<${pull(1)}|Open link>`);
    expect(renderPost(`<${pull(1)}|a\u200bb>`)).toBe(`<${pull(1)}|Open link>`);
    expect(renderPostLink({ url: pull(1), label: "\u202e\u200b" }, defaultLinkHosts)).toBe(`<${pull(1)}|Open link>`);
    expect(renderPostLink({ url: pull(1), label: "a\tb" }, defaultLinkHosts)).toBe(`<${pull(1)}|ab>`);
    expect(renderPostLink({ url: pull(1), label: "a b" }, defaultLinkHosts)).toBe(`<${pull(1)}|a b>`);
    expect(renderPostLink({ url: pull(1), label: `${"x".repeat(200)}\u200b` }, defaultLinkHosts)).toBeUndefined();
    expect(renderPostLink({ url: pull(1), label: `${"x".repeat(199)}\u200b` }, defaultLinkHosts)).toBe(`<${pull(1)}|Open link>`);
  });
});
