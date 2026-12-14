import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { hourEvent } from "../slack-router/hour-report.ts";

test("the usage data page names the router's event and every field it sends", () => {
  const doc = readFileSync(join(import.meta.dir, "..", "docs", "usage-data.md"), "utf8");
  const section = doc.slice(doc.indexOf("## The shared Slack router"), doc.indexOf("\n## ", doc.indexOf("## The shared Slack router") + 1));
  const event = hourEvent(0, { pairedPeople: 0, firstMarkedPeople: 0, markedPeople1d: 0, markedPeople7d: 0 }, 0);
  const named = [event.event, "distinct_id", event.distinct_id, event.properties.$lib, "HEDGE_ROUTER_POSTHOG_KEY", "us.i.posthog.com/i/v1/analytics/events", ...Object.keys(event.properties)];
  expect(named.filter((word) => !section.includes(`\`${word}\``))).toEqual([]);
});
