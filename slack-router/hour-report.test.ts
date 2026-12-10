import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { reactionAdded } from "./fake-slack.ts";
import { hourReportBudgetMs } from "./hour-report.ts";
import { connectPairedHub, startCaptureServer, startTestRouter, type TestRouter } from "./test-hub.ts";

const hour = 60 * 60_000;
const team = "T0000000001";
const key = ["phc", "test", "key"].join("_");
const started: TestRouter[] = [];
const captures: ReturnType<typeof startCaptureServer>[] = [];
const capture = () => {
  const one = startCaptureServer();
  captures.push(one);
  return one;
};
const router = async (settings: Parameters<typeof startTestRouter>[0]) => {
  const one = await startTestRouter(settings);
  started.push(one);
  return one;
};
afterEach(() => {
  for (const one of started.splice(0)) one.stop();
  for (const one of captures.splice(0)) one.stop();
});

const markOnce = async (one: TestRouter, hub: Awaited<ReturnType<typeof connectPairedHub>>["hub"], user: string) => {
  const event = reactionAdded(team, user);
  await one.slack.send(event);
  hub.ack((await hub.nextOf("event")).id);
  hub.claim(event.event_id);
  expect(await hub.nextOf("claimed")).toMatchObject({ granted: true });
};

const contractProperties = ["$lib", "$process_person_profile", "observed_at", "pairedPeople", "firstMarkedPeople", "markedPeople1d", "markedPeople7d", "connectedHubs"];

describe("the hourly Slack funnel event", () => {
  test("sends one event an hour to the batch endpoint with exactly the contract's names and keys, and no Slack, team, or channel ID", async () => {
    const posthog = capture();
    const one = await router({ analytics: { key, url: posthog.url } });
    const marked = await connectPairedHub(one, { team, user: "U0000000001" });
    await markOnce(one, marked.hub, "U0000000001");
    const idle = await connectPairedHub(one, { team, user: "U0000000002" });
    await connectPairedHub(one, { team, user: "U0000000003" }).then(({ hub }) => hub.close());
    expect(idle.first).toMatchObject({ type: "ready" });
    const arrived = posthog.nextRequest();
    one.clock.advance(hour);
    await arrived;
    expect(posthog.requests).toEqual([
      {
        path: "/batch/",
        contentType: "application/json",
        body: {
          api_key: key,
          batch: [
            {
              event: "slack router hour",
              distinct_id: "hedge-slack-router",
              timestamp: "2026-12-05T11:00:00.000Z",
              properties: { $lib: "hedge-router", $process_person_profile: false, observed_at: "2026-12-05T11:00:00.000Z", pairedPeople: 3, firstMarkedPeople: 1, markedPeople1d: 1, markedPeople7d: 1, connectedHubs: 2 },
            },
          ],
        },
      },
    ]);
    const [{ properties }] = (posthog.requests[0]!.body as { batch: [{ properties: Record<string, unknown> }] }).batch;
    expect(Object.keys(properties).sort()).toEqual([...contractProperties].sort());
    expect(JSON.stringify(posthog.requests)).not.toMatch(/[TUCW]0{3,}|Ev0|1700000000/);
    const next = posthog.nextRequest();
    one.clock.advance(hour);
    await next;
    expect(posthog.requests.map(({ body }) => (body as { batch: [{ timestamp: string }] }).batch[0].timestamp)).toEqual(["2026-12-05T11:00:00.000Z", "2026-12-05T12:00:00.000Z"]);
  });

  test("a router without a key sends nothing but Slack calls", async () => {
    const sent = spyOn(globalThis, "fetch");
    try {
      const one = await router({});
      const before = sent.mock.calls.length;
      one.clock.advance(3 * hour);
      await new Promise((settled) => setImmediate(settled));
      expect(sent.mock.calls.slice(before).map(([url]) => String(url)).filter((url) => !url.startsWith(one.slackApi.apiBase.href))).toEqual([]);
    } finally {
      sent.mockRestore();
    }
  });

  test("an endpoint that refuses the event is counted in the hour's log line, and the router keeps sending", async () => {
    const posthog = capture();
    posthog.answerWith(401);
    const one = await router({ analytics: { key, url: posthog.url } });
    const counted = one.clock.cleared(hourReportBudgetMs);
    one.clock.advance(hour);
    await counted;
    posthog.answerWith(200);
    const next = posthog.nextRequest();
    one.clock.advance(hour);
    await next;
    expect(one.logs.map((line) => JSON.parse(line).analyticsFailed)).toEqual([0, 1]);
  });
});
