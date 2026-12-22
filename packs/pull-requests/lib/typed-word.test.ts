import { afterEach, describe, expect, test } from "bun:test";
import { startT3Stub, type T3Stub } from "../../base/lib/t3/testing.ts";
import { t3ThreadWords } from "./proof-answers.ts";
import { namesOnly, shipWord } from "./typed-word.ts";

let t3: T3Stub | undefined;
afterEach(async () => { await t3?.stop(); t3 = undefined; });

const shop = { repository: "acme/shop", pr: 12 };

describe("a typed message that is a merge word", () => {
  test.each(["ship it", "Ship it!", "ship it 🚢", "SHIP IT.", "stamp it and ship it", "stamp it, ship it", "  ship it\n"])("%j names no pull request", (text) => {
    expect(shipWord(text)).toBe("");
  });

  test.each([
    ["ship it acme/shop#12", "acme/shop#12"], ["ship it: https://github.com/acme/shop/pull/12", "https://github.com/acme/shop/pull/12"], ["ship it [acme/shop#12](https://github.com/acme/shop/pull/12)", "https://github.com/acme/shop/pull/12"], ["ship it [#12](https://github.com/acme/shop/pull/12)", "https://github.com/acme/shop/pull/12"],
    ["acme/shop#12: ship it", "acme/shop#12"], ["acme/shop#12, ship it", "acme/shop#12"], ["#12 ship it", "#12"], ["ship it https://github.com/acme/shop/pull/12/", "https://github.com/acme/shop/pull/12/"], ["ship it my-org/shop.js#12", "my-org/shop.js#12"], ["ship it shop#12", "shop#12"],
    ["stamp it, ship it acme/shop#12, acme/app#3 and #7", "acme/shop#12, acme/app#3 and #7"], ["ship it\n- acme/shop#12\n- acme/app#3", "acme/shop#12\n- acme/app#3"],
  ])("%j names them", (text, names) => {
    expect(shipWord(text)).toBe(names);
  });

  test.each([
    "ship it?", "should we ship it", "don't ship it", "do not ship it #12", "ship it tomorrow", "ship it when CI is green", "ship it once Robin approves", "ship it after lunch", "if it is green, ship it", "ship it but fix the typo first",
    "merge", "merge it", "ship", "ok, ship it", "ship it please", "ship #12", "merge acme/shop#12", "enqueue #12", "> ship it", "\"ship it\"", "`ship it`", "```\nship it\n```", "Robin said: ship it", "<pasted_content>ship it</pasted_content>", "the skill says ship it merges", "ship it #12 not #13", "ship it except #12",
    "ship it [acme/shop#12](https://github.com/acme/other/pull/12)", "ship it [app#12](https://github.com/acme/shop/pull/12)", "ship it [acme/shop#12](https://github.com/acme/shop/pull/13)", "ship it [the fix](https://github.com/acme/shop/pull/12)", "ship it https://github.com/acme/shop/issues/12", "ship it https://github.com.evil.dev/acme/shop/pull/12",
    "ship it #0", "ship\u200b it", "", "mode full", "#12", "ready PR", "stamp it", "ship it and then start the next one",
  ])("%j is none", (text) => {
    expect(shipWord(text)).toBeUndefined();
  });
});

describe("the message that a ship it without a name answers", () => {
  test.each(["#12 is ready.", "acme/shop#12 and shop#12 are the same.", "PR #12 passed 340 tests.", "github.com/acme/shop/pull/12 is ready.", "PR 12 is acme/shop#12.", "[#12](https://github.com/acme/shop/pull/12) https://github.com/acme/shop/pull/12/files", "Pull request #12 is ready."])("%j names the PR alone", (message) => {
    expect(namesOnly(message, shop)).toBe(true);
  });

  test.each(["", "The work is ready.", "PR 12 is ready.", "PR **12**", "Ready to merge this PR? 12 checks passed.", "#12 is done. Ready to merge PR\n13?", "#12 is done. Ready to merge PR\n\n- 13?", "#12 is done. Ready to merge _PR_ 13?", "#12 is done. Pull\nrequest 13?", "#12 is done. See shop/pull/13.", "#12 is done. Next is acme/app/pull/12.", "#12 is done. PRs 12", "Version 13 is ready.", "#12 is done. Ready to merge PR **13**?", "#12 is done. PR: 13?", "#12 is done. PR no. 13?", "#12 is done. Pull request number `13`?", "#12 is done. acme/shop/pull/13?", "#12 is done. It fixes github.com/acme/shop/issues/13.", "#12 is done. [#12](https://github.com/acme/app/pull/12)", "#13 is ready.", "#12 follows #13.", "acme/app#12", "app#12", "PR 13", "PR13", "PRs 12 and 13", "pull request 13", "https://github.com/acme/app/pull/12", "github.com/acme/shop/issues/13", "acme/shop#120"])("%j does not", (message) => {
    expect(namesOnly(message, shop)).toBe(false);
  });
});

test("one very long word in the answered message does not slow the check down", () => {
  expect(namesOnly(`${"a".repeat(100_000)} #12`, shop)).toBe(true);
  expect(namesOnly(`${"a".repeat(100_000)} #13`, shop)).toBe(false);
});

test("the reader of the thread stops paging back at the time it was given", async () => {
  const page = (id: string, startedAt: string) => [{ item: { id, messageId: id, startedAt, type: "user_message", createdBy: "user", creationSource: "web", text: id } }];
  t3 = await startT3Stub({ shell: { projects: [], threads: [{ id: "lane", title: "Lane", projectId: "project", status: "idle" }] }, turnItems: { lane: page("ship it", "2026-10-25T10:00:00Z") }, history: { lane: [page("oldest", "2026-10-25T07:00:00Z"), page("older", "2026-10-25T08:00:00Z")] } });
  const words = await t3ThreadWords(t3.home, false, "2026-10-25T09:00:00Z")("lane");
  expect(words.map(({ text, sent }) => [text, sent])).toEqual([["older", "2026-10-25T08:00:00Z"], ["ship it", "2026-10-25T10:00:00Z"]]);
});
