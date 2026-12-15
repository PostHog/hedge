export const slackApiBase = "https://slack.com/api/";

export type SlackAnswer = { ok: true; body: Record<string, unknown> } | { ok: false; error: string; retryAfter?: string };
export type SlackCall = (method: string, args: Record<string, unknown>, signal: AbortSignal) => Promise<SlackAnswer>;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

const formOf = (args: Record<string, unknown>) => new URLSearchParams(Object.entries(args).map(([name, value]) => [name, typeof value === "string" ? value : JSON.stringify(value)]));

export function slackBot(token: string, apiBase = slackApiBase): SlackCall {
  return async (method, args, signal) => {
    if (signal.aborted) return { ok: false, error: "budget" };
    let response: Response;
    try {
      response = await fetch(new URL(method, apiBase), { method: "POST", headers: { authorization: `Bearer ${token}` }, body: formOf(args), signal, redirect: "error" });
    } catch {
      return { ok: false, error: "ambiguous" };
    }
    if (response.status === 429) return { ok: false, error: "ratelimited", retryAfter: response.headers.get("retry-after") ?? undefined };
    const body: unknown = await response.json().catch(() => undefined);
    if (response.status >= 500 || !isRecord(body) || typeof body.ok !== "boolean") return { ok: false, error: "ambiguous" };
    if (response.ok && body.ok === true) return { ok: true, body };
    return { ok: false, error: typeof body.error === "string" ? body.error : "unknown_error" };
  };
}

export async function botTeamOf(slack: SlackCall, signal: AbortSignal) {
  const answer = await slack("auth.test", {}, signal);
  return answer.ok && typeof answer.body.team_id === "string" ? answer.body.team_id : undefined;
}

export const slackRetrySeconds = { fallback: 5, min: 1, max: 120 };

export function retrySecondsOf(retryAfter: string | undefined) {
  if (retryAfter === undefined || !/^\d+$/.test(retryAfter)) return slackRetrySeconds.fallback;
  const seconds = Number(retryAfter);
  if (!Number.isFinite(seconds)) return slackRetrySeconds.max;
  return Math.min(slackRetrySeconds.max, Math.max(slackRetrySeconds.min, seconds));
}
