
export type SlackApi = (method: string, args: Record<string, string | undefined>) => Promise<Record<string, any>>;
export type Sleep = (ms: number) => Promise<void>;

export const slackApiBase = "https://slack.com/api";


async function post(token: string, base: string, sleep: Sleep, method: string, args: Record<string, string | undefined>): Promise<Response> {
  const body = new URLSearchParams(Object.entries(args).filter((entry): entry is [string, string] => entry[1] !== undefined));
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(`${base}/${method}`, { method: "POST", headers: { Authorization: `Bearer ${token}` }, body });
    if (response.status === 429 && attempt < 3) {
      await sleep(Number(response.headers.get("retry-after") ?? 5) * 1000);
      continue;
    }
    return response;
  }
}

export class SlackRefusal extends Error {
  constructor(readonly method: string, readonly code: string) {
    super(`${method}: ${code}`);
  }
}

export const refusedWith = (error: unknown, method: string, codes: readonly string[]) => error instanceof SlackRefusal && error.method === method && codes.includes(error.code);

const isRecord = (value: unknown): value is Record<string, any> => typeof value === "object" && value !== null && !Array.isArray(value);

export function slackApi(token: string, base = slackApiBase, sleep: Sleep = Bun.sleep): SlackApi {
  return async (method, args) => {
    const response = await post(token, base, sleep, method, args);
    if (response.status !== 200) throw new Error(`${method}: HTTP ${response.status}`);
    const result: unknown = await response.json().catch(() => undefined);
    if (isRecord(result) && result.ok === true) return result;
    if (!isRecord(result) || result.ok !== false || typeof result.error !== "string") throw new Error(`${method}: Slack answered in a form Hedge cannot read`);
    throw new SlackRefusal(method, result.error);
  };
}

export async function authTest(token: string, base = slackApiBase, sleep: Sleep = Bun.sleep) {
  const response = await post(token, base, sleep, "auth.test", {});
  const header = response.headers.get("x-oauth-scopes");
  return { answer: (await response.json()) as Record<string, any>, scopes: header === null ? undefined : header.split(",").map((scope) => scope.trim()).filter(Boolean) };
}
