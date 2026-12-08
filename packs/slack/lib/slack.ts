export type SlackApi = (method: string, args: Record<string, string | undefined>, signal?: AbortSignal) => Promise<Record<string, any>>;
export type Sleep = (ms: number, signal?: AbortSignal) => Promise<void>;

export const slackApiBase = "https://slack.com/api";

function untilAborted<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return work;
  work.catch(() => {});
  if (signal.aborted) return Promise.reject(new Error("stopped"));
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(new Error("stopped"));
    signal.addEventListener("abort", stop, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

export const wait: Sleep = (ms, signal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(new Error("stopped"));
    const stop = () => (clearTimeout(timer), reject(new Error("stopped")));
    const timer = setTimeout(() => (signal?.removeEventListener("abort", stop), resolve()), ms);
    signal?.addEventListener("abort", stop, { once: true });
  });

async function post(token: string, base: string, sleep: Sleep, method: string, args: Record<string, string | undefined>, signal?: AbortSignal): Promise<Response> {
  const body = new URLSearchParams(Object.entries(args).filter((entry): entry is [string, string] => entry[1] !== undefined));
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(`${base}/${method}`, { method: "POST", headers: { Authorization: `Bearer ${token}` }, body, ...(signal ? { signal } : {}) });
    if (response.status === 429 && attempt < 3) {
      await untilAborted(sleep(Number(response.headers.get("retry-after") ?? 5) * 1000, signal), signal);
      continue;
    }
    return response;
  }
}

const knownCodes = new Set([
  "message_not_found", "channel_not_found", "thread_not_found", "bad_timestamp", "not_in_channel", "is_archived", "ratelimited", "invalid_auth", "not_authed",
  "token_revoked", "token_expired", "account_inactive", "missing_scope", "no_permission", "access_denied", "invalid_arguments", "internal_error", "fatal_error",
  "service_unavailable", "request_timeout", "team_access_not_granted", "user_not_found",
]);

export const shownCode = (code: unknown) => (typeof code === "string" && knownCodes.has(code) ? code : "an error Hedge does not know");

export class SlackTrouble extends Error {}

export class SlackRefusal extends SlackTrouble {
  constructor(readonly method: string, readonly code: string) {
    super(`${method}: ${shownCode(code)}`);
  }
}

export const refusedWith = (error: unknown, method: string, codes: readonly string[]) => error instanceof SlackRefusal && error.method === method && codes.includes(error.code);

const isRecord = (value: unknown): value is Record<string, any> => typeof value === "object" && value !== null && !Array.isArray(value);

export function slackApi(token: string, base = slackApiBase, sleep: Sleep = wait): SlackApi {
  return async (method, args, signal) => {
    const response = await post(token, base, sleep, method, args, signal);
    if (response.status !== 200) throw new SlackTrouble(`${method}: HTTP ${response.status}`);
    const result: unknown = await untilAborted(response.json(), signal).catch(() => undefined);
    if (isRecord(result) && result.ok === true) return result;
    if (!isRecord(result) || result.ok !== false || typeof result.error !== "string") throw new SlackTrouble(`${method}: Slack answered in a form Hedge cannot read`);
    throw new SlackRefusal(method, result.error);
  };
}

export async function authTest(token: string, base = slackApiBase, sleep: Sleep = wait, signal?: AbortSignal) {
  const response = await post(token, base, sleep, "auth.test", {}, signal);
  const header = response.headers.get("x-oauth-scopes");
  const answer: unknown = await untilAborted(response.json(), signal).catch(() => undefined);
  return { status: response.status, answer: isRecord(answer) ? answer : {}, parsed: isRecord(answer), scopes: header === null ? undefined : header.split(",").map((scope) => scope.trim()).filter(Boolean) };
}
