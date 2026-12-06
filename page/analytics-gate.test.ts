import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { buildSite, type SiteFiles } from "../scripts/build-page.ts";
import { withLessons } from "../src/testing/lessons.ts";
import { press, siteWindows } from "../src/testing/site-window.ts";

let site: SiteFiles;
beforeAll(async () => {
  site = await buildSite({ ...withLessons(), audience: "public" });
});

const { visit, closeAll } = siteWindows(() => site);
afterEach(closeAll);

describe("site analytics gate", () => {
  test("a page that already has a PostHog client sends neither clicks nor copies through it on another host, under another path, or with Do Not Track", async () => {
    for (const [at, doNotTrack] of [["https://team.example.com/hedge/"], ["https://posthog.github.io/hedge-preview/"], ["https://posthog.github.io/hedge/", "1"], ["https://posthog.github.io/hedge/", "yes"]] as [string, string?][]) {
      const calls: unknown[][] = [];
      const window = visit("start/index.html", { at, doNotTrack, preloaded: { capture: (...call) => calls.push(call) } });
      press(window, window.document.querySelector('header a[data-event="get_started_clicked"]'));
      const copy = window.document.querySelector('[data-copy="start-text"]') as unknown as HTMLButtonElement;
      copy.click();
      for (let turn = 0; turn < 50; turn++) await Promise.resolve();
      expect([at, doNotTrack, copy.textContent, calls]).toEqual([at, doNotTrack, "Copied", []]);
    }
  });
});
