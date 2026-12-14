import { isDatabaseUrl, openSql, revokePerson, storeDeadlineMs } from "./store.ts";

type Env = Record<string, string | undefined>;
type Outcome = { exitCode: 0 | 1; line: string };

const unanswered = () => new Error("the database at DATABASE_URL did not answer, or holds no router tables yet");

async function withinDeadline<T>(work: Promise<T>) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(unanswered()), storeDeadlineMs)));
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

export async function revoke(env: Env, given: string | undefined): Promise<Outcome> {
  const user = given?.trim() ?? "";
  const team = env.HEDGE_ROUTER_ALLOWED_TEAM?.trim() ?? "";
  const databaseUrl = env.DATABASE_URL?.trim() ?? "";
  if (!/^[UW][A-Z0-9]{2,30}$/.test(user)) return { exitCode: 1, line: "name the Slack member ID to revoke, such as: bun main.ts revoke U0123456789" };
  if (team === "") return { exitCode: 1, line: "missing: HEDGE_ROUTER_ALLOWED_TEAM" };
  if (databaseUrl === ":memory:") return { exitCode: 1, line: "revoke needs the router's persistent database: with DATABASE_URL=:memory:, the router keeps its pairings in its own memory, so rotate HEDGE_ROUTER_CREDENTIAL_KEY instead" };
  if (!isDatabaseUrl(databaseUrl)) return { exitCode: 1, line: "DATABASE_URL must start with postgres://, postgresql:// or sqlite://" };
  try {
    const sql = openSql(databaseUrl);
    const revoked = await withinDeadline(revokePerson(sql, { team, user }, Date.now())).finally(() => sql.close({ timeout: 0 }).catch(() => undefined));
    if (!revoked) return { exitCode: 1, line: `${user} has no pairing with this router` };
    return { exitCode: 0, line: `revoked ${user}: recorded; connected hubs stop when the router next reads it, within a minute while its database answers, and they pair again to come back` };
  } catch {
    return { exitCode: 1, line: unanswered().message };
  }
}
