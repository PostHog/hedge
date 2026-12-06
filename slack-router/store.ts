import { SQL } from "bun";
import type { Counts } from "./counts.ts";

export const storeDeadlineMs = 5_000;
export const markLifetimeMs = 25 * 60 * 60_000;

export type Person = { team: string; user: string };
export type MarkPlace = { channel: string; ts: string; threadTs: string | null };
type After = (ms: number, run: () => void) => () => void;
type StoreOptions = { now: () => number; after: After; counts: Counts };

const schema = [
  `CREATE TABLE IF NOT EXISTS user_settings (
    team TEXT NOT NULL,
    user_id TEXT NOT NULL,
    visible_replies INTEGER NOT NULL DEFAULT 0,
    visible_replies_action_ts BIGINT NOT NULL DEFAULT 0,
    min_generation BIGINT NOT NULL DEFAULT 0,
    updated_at BIGINT NOT NULL,
    PRIMARY KEY (team, user_id)
  )`,
  `CREATE TABLE IF NOT EXISTS marks (
    id TEXT PRIMARY KEY,
    team TEXT NOT NULL,
    user_id TEXT NOT NULL,
    channel TEXT NOT NULL,
    ts TEXT NOT NULL,
    thread_ts TEXT,
    generation BIGINT NOT NULL,
    claimed_at BIGINT NOT NULL,
    expires_at BIGINT NOT NULL
  )`,
];

export const isDatabaseUrl = (url: string) => url === ":memory:" || /^(postgres|postgresql|sqlite):\/\/./.test(url);

const unanswered = () => new Error("the database at DATABASE_URL did not answer");

export async function openStore(url: string, { now, after, counts }: StoreOptions) {
  let sql: SQL;
  try {
    sql = new SQL(url);
  } catch {
    throw unanswered();
  }
  const withinDeadline = <T>(query: SQL.Query<T>) =>
    new Promise<T>((resolve, reject) => {
      const stop = after(storeDeadlineMs, () => {
        query.cancel();
        reject(new Error("the store did not answer in time"));
      });
      query.then(
        (rows) => (stop(), resolve(rows)),
        (error: unknown) => (stop(), reject(error)),
      );
    });
  const run = async <T>(query: SQL.Query<T>) => {
    try {
      return await withinDeadline(query);
    } catch (error) {
      counts.add("storeFailed");
      throw error;
    }
  };

  const highestStoredGeneration = async () => {
    await run(sql`SELECT 1`);
    for (const statement of schema) await run(sql.unsafe(statement));
    const [row] = await run<{ highest: unknown }[]>(sql`SELECT MAX(min_generation) AS highest FROM user_settings`);
    return Number(row?.highest ?? 0);
  };
  const highestGeneration = await highestStoredGeneration().catch(async () => {
    await sql.close({ timeout: 0 }).catch(() => undefined);
    throw unanswered();
  });

  return {
    highestGeneration,
    async resume({ team, user }: Person, generation: number) {
      const rows = await run(sql`
        INSERT INTO user_settings (team, user_id, min_generation, updated_at)
        VALUES (${team}, ${user}, CAST(${generation} AS BIGINT), CAST(${now()} AS BIGINT))
        ON CONFLICT (team, user_id) DO UPDATE
          SET min_generation = EXCLUDED.min_generation, updated_at = EXCLUDED.updated_at
          WHERE user_settings.min_generation <= EXCLUDED.min_generation
        RETURNING min_generation, visible_replies`);
      return rows.length === 1;
    },
    async claim({ team, user }: Person, generation: number, id: string, place: MarkPlace | undefined) {
      const claimedAt = now();
      if (place) {
        const inserted = await run(sql`
          INSERT INTO marks (id, team, user_id, channel, ts, thread_ts, generation, claimed_at, expires_at)
          SELECT ${id}, ${team}, ${user}, ${place.channel}, ${place.ts}, ${place.threadTs}, CAST(${generation} AS BIGINT), CAST(${claimedAt} AS BIGINT), CAST(${claimedAt + markLifetimeMs} AS BIGINT)
          WHERE EXISTS (SELECT 1 FROM user_settings WHERE team = ${team} AND user_id = ${user} AND min_generation <= CAST(${generation} AS BIGINT))
          ON CONFLICT (id) DO NOTHING
          RETURNING id`);
        if (inserted.length === 1) return true;
      }
      const [mark] = await run<{ generation: unknown }[]>(sql`
        SELECT marks.generation FROM marks
        JOIN user_settings ON user_settings.team = marks.team AND user_settings.user_id = marks.user_id
        WHERE marks.id = ${id} AND marks.team = ${team} AND marks.user_id = ${user}
          AND marks.expires_at > CAST(${claimedAt} AS BIGINT)
          AND user_settings.min_generation <= CAST(${generation} AS BIGINT)`);
      return mark !== undefined && Number(mark.generation) === generation;
    },
    async sweep() {
      await run(sql`DELETE FROM marks WHERE expires_at <= CAST(${now()} AS BIGINT)`);
    },
    close: () => sql.close({ timeout: 0 }).catch(() => undefined),
  };
}

export type Store = Awaited<ReturnType<typeof openStore>>;
