import { createCounts } from "./counts.ts";
import { isDatabaseUrl, openStore } from "./store.ts";

type Env = Record<string, string | undefined>;
type Outcome = { exitCode: 0 | 1; line: string };

const after = (ms: number, run: () => void) => {
  const timer = setTimeout(run, ms);
  return () => clearTimeout(timer);
};

export async function revoke(env: Env, given: string | undefined): Promise<Outcome> {
  const user = given?.trim() ?? "";
  const team = env.HEDGE_ROUTER_ALLOWED_TEAM?.trim() ?? "";
  const databaseUrl = env.DATABASE_URL?.trim() ?? "";
  if (!/^[UW][A-Z0-9]{2,30}$/.test(user)) return { exitCode: 1, line: "name the Slack member ID to revoke, such as: bun main.ts revoke U0123456789" };
  if (team === "") return { exitCode: 1, line: "missing: HEDGE_ROUTER_ALLOWED_TEAM" };
  if (!isDatabaseUrl(databaseUrl)) return { exitCode: 1, line: "DATABASE_URL must start with postgres://, postgresql:// or sqlite://" };
  try {
    const store = await openStore(databaseUrl, { now: Date.now, after, counts: createCounts(Date.now, () => undefined) });
    const revoked = await store.answered(store.revoke({ team, user })).finally(() => store.close());
    if (!revoked) return { exitCode: 1, line: `${user} has no pairing with this router` };
    return { exitCode: 0, line: `revoked ${user}: their hub stops within a minute, and they pair again to come back` };
  } catch (error) {
    return { exitCode: 1, line: (error as Error).message };
  }
}
