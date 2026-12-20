import type { Counts } from "./counts.ts";
import type { After, Funnel } from "./store.ts";

const posthogCaptureUrl = "https://us.i.posthog.com/i/v1/analytics/events";
const sdkInfo = "hedge-router/1";
const notStored = new Set(["drop", "retry"]);
export const hourReportIntervalMs = 60 * 60_000;
export const hourReportBudgetMs = 10_000;

export type Analytics = { key: string; url?: string };
type HourReportOptions = { analytics: Analytics; now: () => number; after: After; counts: Counts; funnel: (at: number) => Promise<Funnel>; connectedHubs: () => number };

export const hourEvent = (at: number, gauges: Funnel, connectedHubs: number) => {
  const observedAt = new Date(at).toISOString();
  return { event: "slack router hour", uuid: crypto.randomUUID(), distinct_id: "hedge-slack-router", timestamp: observedAt, options: { process_person_profile: false }, properties: { $lib: "hedge-router", observed_at: observedAt, ...gauges, connectedHubs } };
};

type CaptureResult = { result?: unknown; details?: unknown };

const resultFor = (body: unknown, uuid: string) => {
  const found = (body as { results?: Record<string, CaptureResult> } | undefined)?.results?.[uuid];
  if (typeof found?.result !== "string") return "unreadable";
  return typeof found.details === "string" && found.details ? `${found.result} ${found.details}` : found.result;
};

export function createHourReport({ analytics, now, after, counts, funnel, connectedHubs }: HourReportOptions) {
  return async () => {
    const at = now();
    const gauges = await funnel(at).catch(() => undefined);
    if (!gauges) return;
    const event = hourEvent(at, gauges, connectedHubs());
    const aborted = new AbortController();
    const stop = after(hourReportBudgetMs, () => aborted.abort());
    const sentAt = new Date(now()).toISOString();
    const headers = { authorization: `Bearer ${analytics.key}`, "content-type": "application/json", "user-agent": sdkInfo, "posthog-sdk-info": sdkInfo, "posthog-attempt": "1", "posthog-request-id": crypto.randomUUID(), "posthog-request-timestamp": sentAt };
    const result = await fetch(analytics.url ?? posthogCaptureUrl, { method: "POST", headers, body: JSON.stringify({ created_at: sentAt, batch: [event] }), signal: aborted.signal }).then(
      async (response) => (response.ok ? resultFor(await response.json().catch(() => undefined), event.uuid) : undefined),
      () => undefined,
    );
    stop();
    if (result !== undefined) counts.wrote("analytics", result);
    if (result === undefined || notStored.has(result.split(" ")[0])) counts.add("analyticsFailed");
  };
}
