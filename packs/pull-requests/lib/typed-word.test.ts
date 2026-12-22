import { afterEach, describe, expect, test } from "bun:test";
import { startT3Stub, type T3Stub } from "../../base/lib/t3/testing.ts";
import { t3ThreadWords } from "./proof-answers.ts";
import { asksToShip, shipWord } from "./typed-word.ts";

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
  test.each([
    "Ship it acme/shop#12?", "PR 8 is merged, and 340 tests passed.\n\nShip it acme/shop#12?\n", "ship it: https://github.com/acme/shop/pull/12?", "Ship it [#12](https://github.com/acme/shop/pull/12)?", "Ship it Acme/Shop#12?",
  ])("%j asks about the PR in its last line", (message) => {
    expect(asksToShip(message, shop)).toBe(true);
  });

  test.each([
    "", "?", "Ship it?", "acme/shop#12 is ready.", "Ship it acme/shop#12", "Ship it acme/shop#12.", "acme/shop#12 is done. Ready to merge PR&nbsp;13?", "Ship it acme/shop#12?\n\nReady to merge PR 13?", "Is it time? Ship it acme/shop#12?", "Do not ship it acme/shop#12?",
    "Ship it acme/shop#13?", "Ship it acme/app#12?", "Ship it app#12?", "Ship it shop#12?", "Ship it #12?", "Ship it acme/shop#120?", "Ship it acme/shop#12 and acme/shop#13?", "Ship it acme/shop#12, acme/shop#12?", "Ship it [#12](https://github.com/acme/app/pull/12)?", "Ship it acme/shop#12 now?",
  ])("%j does not", (message) => {
    expect(asksToShip(message, shop)).toBe(false);
  });
});

test("the reader of the thread stops paging back at the time it was given", async () => {
  const page = (id: string, startedAt: string) => [{ item: { id, messageId: id, startedAt, type: "user_message", createdBy: "user", creationSource: "web", text: id } }];
  t3 = await startT3Stub({ shell: { projects: [], threads: [{ id: "lane", title: "Lane", projectId: "project", status: "idle" }] }, turnItems: { lane: page("ship it", "2026-10-25T10:00:00Z") }, history: { lane: [page("oldest", "2026-10-25T07:00:00Z"), page("older", "2026-10-25T08:00:00Z")] } });
  const words = await t3ThreadWords(t3.home, false, "2026-10-25T09:00:00Z")("lane");
  expect(words.map(({ text, sent }) => [text, sent])).toEqual([["older", "2026-10-25T08:00:00Z"], ["ship it", "2026-10-25T10:00:00Z"]]);
});
