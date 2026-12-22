import { afterEach, expect, test } from "bun:test";
import { startT3Stub, type T3Stub } from "../../base/lib/t3/testing.ts";
import { t3ThreadWords } from "./proof-answers.ts";
import { shippedPr } from "./typed-word.ts";

let t3: T3Stub | undefined;
afterEach(async () => { await t3?.stop(); t3 = undefined; });

test.each([
  ["ship it acme/shop#12", "acme/shop"], ["Ship it acme/shop#12", "acme/shop"], ["ship it acme/shop#12 \n", "acme/shop"], ["ship it my-org/shop.js#12", "my-org/shop.js"],
])("%j is the merge word for the pull request it names", (text, repository) => {
  expect(shippedPr(text)).toEqual({ repository, pr: 12 });
});

test.each([
  "", "ship it", "    ship it acme/shop#12", "\nship it acme/shop#12", "Ship it!", "ship it 🚢", "stamp it and ship it", "ship it #12", "ship it shop#12", "ship it acme/shop#0", "ship it acme/shop#012", "ship it acme/shop", "ship it acme/shop#12.", "ship it acme/shop#12?", "ship it: acme/shop#12", "ship it  acme/shop#12", "ship it\nacme/shop#12",
  "acme/shop#12: ship it", "stamp it, ship it acme/shop#12", "ship it acme/shop#12 and acme/app#3", "ship it acme/shop#12\nship it acme/app#3", "ship it acme/shop#12\nwait", "wait\nship it acme/shop#12", "ship it acme/shop#12 when CI is green", "don't ship it acme/shop#12", "ok, ship it acme/shop#12", "should we ship it acme/shop#12",
  "ship it https://github.com/acme/shop/pull/12", "ship it [acme/shop#12](https://github.com/acme/shop/pull/12)", "ship it a/acme/shop#12", "ship it acme\u200b/shop#12", "ship it acme/shop#12&nbsp;", "ship it acme/shop#１２", "ſhip it acme/shop#12",
  "> ship it acme/shop#12", "\"ship it acme/shop#12\"", "`ship it acme/shop#12`", "```\nship it acme/shop#12\n```", "<pasted_content>ship it acme/shop#12</pasted_content>", "merge acme/shop#12", "acme/shop#12",
])("%j is none", (text) => {
  expect(shippedPr(text)).toBeUndefined();
});

test("the reader of the thread stops paging back at the time it was given", async () => {
  const page = (id: string, startedAt: string) => [{ item: { id, messageId: id, startedAt, type: "user_message", createdBy: "user", creationSource: "web", text: id } }];
  t3 = await startT3Stub({ shell: { projects: [], threads: [{ id: "lane", title: "Lane", projectId: "project", status: "idle" }] }, turnItems: { lane: page("ship it", "2026-10-25T10:00:00Z") }, history: { lane: [page("oldest", "2026-10-25T07:00:00Z"), page("older", "2026-10-25T08:00:00Z")] } });
  const words = await t3ThreadWords(t3.home, false, "2026-10-25T09:00:00Z")("lane");
  expect(words.map(({ text, sent }) => [text, sent])).toEqual([["older", "2026-10-25T08:00:00Z"], ["ship it", "2026-10-25T10:00:00Z"]]);
});
