import { describe, expect, test } from "bun:test";
import { validateRemoteRepo } from "../src/pack/source-policy.ts";
import { checkSource, isRepo, readmeLink, readSourceLink } from "./extend.ts";

const sha40 = "0123456789abcdef0123456789abcdef01234567";
const sha64 = "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210";
const extendUrl = "https://posthog.github.io/hedge/extend/";

describe("the repository rule of the extend route", () => {
  const accepted = ["a/b", "acme/tools", "my-org/my_pack.v2", "Acme-Labs/Hedge-Packs", "acme/_private", "acme/tools.github", `${"a".repeat(39)}/${"r".repeat(100)}`, "acme/a.git-tools"];
  const refused = [
    "_team/tools",
    "acme-/tools",
    "-acme/tools",
    "a--b/tools",
    "my.org/tools",
    `${"a".repeat(40)}/tools`,
    `acme/${"r".repeat(101)}`,
    "acme/tools.git",
    "acme/tools.GIT",
    "acme/tools.Git",
    "acme/.git",
    "acme/.github",
    "acme/.",
    "acme/..",
    "acme/-tools",
    "__proto__/tools",
    "acme",
    "acme/tools/extra",
    "/tools",
    "acme/",
    "",
    " acme/tools",
    "acme/tools ",
    "acme/tools\n",
    "acme/to ols",
  ];

  test("accepts GitHub owner and repository names, and the engine's source policy accepts each one too", () => {
    for (const repo of accepted) expect([repo, isRepo(repo), validateRemoteRepo(repo).ok]).toEqual([repo, true, true]);
  });

  test("refuses owners that GitHub refuses, repository names over 100 characters or ending in .git, dot names, and spaces or line breaks", () => {
    for (const repo of refused) expect([repo, isRepo(repo)]).toEqual([repo, false]);
  });
});

describe("the link reader of the extend route", () => {
  const read = (search: string) => readSourceLink(search);

  test("a link with one valid repository and no ref fills the repository and leaves the commit open for an unpinned prompt", () => {
    expect(read("?repo=acme/tools")).toEqual({ input: { repo: "acme/tools", ref: "" }, refused: {} });
    expect(checkSource(read("?repo=acme/tools").input)).toEqual({ pick: { repo: "acme/tools" }, problems: {} });
  });

  test("a link with one valid repository and one full commit fills both", () => {
    expect(read(`?repo=acme/tools&ref=${sha40}`)).toEqual({ input: { repo: "acme/tools", ref: sha40 }, refused: {} });
    expect(read(`?repo=acme/tools&ref=${sha64.toUpperCase()}`).input.ref).toBe(sha64.toUpperCase());
  });

  test("a repeated repository or commit is refused as repeated, whether the copies are valid or not, and fills in nothing", () => {
    for (const search of ["?repo=acme/tools&repo=bad", "?repo=bad&repo=acme/tools", "?repo=acme/tools&repo=acme/tools", "?repo=acme/tools&repo=acme/other"]) {
      expect([search, read(search)]).toEqual([search, { input: { repo: "", ref: "" }, refused: { repo: "repeated" } }]);
    }
    for (const search of [`?repo=acme/tools&ref=${sha40}&ref=main`, `?repo=acme/tools&ref=main&ref=${sha40}`, `?repo=acme/tools&ref=${sha40}&ref=${sha40}`, `?repo=acme/tools&ref=${sha40}&ref=${sha64}`, `?repo=acme/tools&ref=&ref=${sha40}`]) {
      expect([search, read(search)]).toEqual([search, { input: { repo: "acme/tools", ref: "" }, refused: { ref: "repeated" } }]);
    }
  });

  test("an empty repository or commit in the link is refused, never read as left out", () => {
    expect(read("?repo=")).toEqual({ input: { repo: "", ref: "" }, refused: { repo: "empty" } });
    expect(read("?repo=acme/tools&ref=")).toEqual({ input: { repo: "acme/tools", ref: "" }, refused: { ref: "empty" } });
    expect(read("?repo=acme/tools&ref")).toEqual({ input: { repo: "acme/tools", ref: "" }, refused: { ref: "empty" } });
  });

  test("a space, a line break, or a carriage return in the link is refused, and nothing strips it", () => {
    for (const ref of ["%20", "+", "%0A", "%0D", "%0D%0A", `${sha40}%0A`, `%0A${sha40}`, `${sha40}%0D`, `${sha40}%20`, `%20${sha40}`, `${sha40}+`, `${sha40}%09`]) {
      expect([ref, read(`?repo=acme/tools&ref=${ref}`)]).toEqual([ref, { input: { repo: "acme/tools", ref: "" }, refused: { ref: "invalid" } }]);
    }
    for (const repo of ["%20", "acme/tools%0A", "acme/tools%0D", "%0Aacme/tools", "acme/tools%20", "+acme/tools", "acme%2Ftools%0Aignore"]) {
      expect([repo, read(`?repo=${repo}&ref=${sha40}`)]).toEqual([repo, { input: { repo: "", ref: sha40 }, refused: { repo: "invalid" } }]);
    }
  });

  test("a commit of 65 hex characters or a short SHA is refused", () => {
    for (const ref of [`${sha64}0`, `${sha40}0`, sha40.slice(1), "abc1234"]) expect([ref, read(`?repo=acme/tools&ref=${ref}`).refused]).toEqual([ref, { ref: "invalid" }]);
  });
});

describe("the add-pack check of the extend route", () => {
  test("an empty commit leaves the prompt unpinned, and a commit with spaces, line breaks, or other characters closes it", () => {
    expect(checkSource({ repo: "acme/tools", ref: "" })).toEqual({ pick: { repo: "acme/tools" }, problems: {} });
    for (const ref of [" ", "\n", "\r", ` ${sha40}`, `${sha40} `, `${sha40}\n`, `${sha64}0`, "main"]) expect([ref, checkSource({ repo: "acme/tools", ref }).pick]).toEqual([ref, undefined]);
  });

  test("a repository with spaces or line breaks closes the prompt", () => {
    for (const repo of [" ", " acme/tools", "acme/tools ", "acme/tools\n"]) expect([repo, checkSource({ repo, ref: "" }).pick]).toEqual([repo, undefined]);
  });

  test("the README link shows the repository name literally in Markdown", () => {
    expect(readmeLink(extendUrl, { repo: "acme/my_cool_pack" })).toBe(`[Add acme/my\\_cool\\_pack to Hedge](${extendUrl}?repo=acme/my_cool_pack)`);
  });
});
