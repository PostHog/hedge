import type { Counts } from "./counts.ts";
import type { After, Funnel } from "./store.ts";

export const posthogBatchUrl = "https://us.i.posthog.com/batch/";
export const hourReportIntervalMs = 60 * 60_000;
export const hourReportBudgetMs = 10_000;

export type Analytics = { key: string; url?: string };
type HourReportOptions = { analytics: Analytics; now: () => number; after: After; counts: Counts; funnel: (at: number) => Promise<Funnel>; connectedHubs: () => number };

export const hourEvent = (at: number, gauges: Funnel, connectedHubs: number) => {
  const observedAt = new Date(at).toISOString();
  return { event: "slack router hour", distinct_id: "hedge-slack-router", timestamp: observedAt, properties: { $lib: "hedge-router", $process_person_profile: false, observed_at: observedAt, ...gauges, connectedHubs } };
};

export function createHourReport({ analytics, now, after, counts, funnel, connectedHubs }: HourReportOptions) {
  return async () => {
    const at = now();
    const gauges = await funnel(at).catch(() => undefined);
    if (!gauges) return;
    const event = hourEvent(at, gauges, connectedHubs());
    const aborted = new AbortController();
    const stop = after(hourReportBudgetMs, () => aborted.abort());
    const sent = await fetch(analytics.url ?? posthogBatchUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ api_key: analytics.key, batch: [event] }), signal: aborted.signal }).then(
      (response) => response.ok,
      () => false,
    );
    stop();
    if (!sent) counts.add("analyticsFailed");
  };
}
