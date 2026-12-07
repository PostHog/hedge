import { expect, test } from "bun:test";
import { slackPairPrompt as routerPrompt, t3PairLink } from "../slack-router/home.ts";
import { slackPairPrompt, t3Link } from "./prompt.ts";

test("the Slack router's one-click pair link is the /slack/ page's T3 Code link, byte for byte", () => {
  expect(routerPrompt).toBe(slackPairPrompt);
  expect(t3PairLink).toBe(t3Link(slackPairPrompt));
});
