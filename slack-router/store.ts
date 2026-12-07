import { SQL } from "bun";
import type { Counts } from "./counts.ts";
import type { Person } from "./routes.ts";

export const storeDeadlineMs = 5_000;
export const markLifetimeMs = 25 * 60 * 60_000;
export const unmarkedLifetimeMs = 30 * 24 * 60 * 60_000;

export type MarkPlace = { channel: string; ts: string; threadTs: string | null };
export type WriteMark = MarkPlace & { visibleReplies: boolean; expiresAt: number };
export type After = (ms: number, run: () => void) => () => void;
export type Choice = { visibleReplies: boolean; actionTs: number };
export type Settings = Choice & { paired: boolean; issued: boolean };
type StoreOptions = { now: () => number; after: After; counts: Counts };
type Claim = "inserted" | "held" | "refused";

const schema = [
  `CREATE TABLE IF NOT EXISTS user_settings (
    team TEXT NOT NULL,
    user_id TEXT NOT NULL,
    visible_replies INTEGER NOT NULL DEFAULT 0,
    visible_replies_action_ts BIGINT NOT NULL DEFAULT 0,
    min_generation BIGINT NOT NULL DEFAULT 0,
    issued_generation BIGINT NOT NULL DEFAULT 0,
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
  `CREATE TABLE IF NOT EXISTS unmarked_pairings (
    team TEXT NOT NULL,
    user_id TEXT NOT NULL,
    generation BIGINT NOT NULL,
    paired_at BIGINT NOT NULL,
    PRIMARY KEY (team, user_id)
  )`,
];

export const isDatabaseUrl = (url: string) => url === ":memory:" || /^(postgres|postgresql|sqlite):\/\/./.test(url);

type ChoiceRow = { visible_replies: unknown; visible_replies_action_ts: unknown };
const choiceOf = (row: ChoiceRow): Choice => ({ visibleReplies: Number(row.visible_replies) === 1, actionTs: Number(row.visible_replies_action_ts) });

const unanswered = () => new Error("the database at DATABASE_URL did not answer");

export async function openStore(url: string, { now, after, counts }: StoreOptions) {
  let sql: SQL;
  try {
    sql = new SQL(url, { connection: { statement_timeout: String(storeDeadlineMs) } });
  } catch {
    throw unanswered();
  }
  const answered = <T>(work: PromiseLike<T>, deadlineMs = storeDeadlineMs) =>
    new Promise<T>((resolve, reject) => {
      let settled = false;
      const fail = (error: unknown) => {
        if (settled) return;
        settled = true;
        counts.add("storeFailed");
        reject(error);
      };
      const stop = after(deadlineMs, () => fail(new Error("the store did not answer in time")));
      work.then(
        (value) => {
          if (settled) return;
          settled = true;
          stop();
          resolve(value);
        },
        (error: unknown) => {
          stop();
          fail(error);
        },
      );
    });

  const boot = async () => {
    await answered(sql`SELECT 1`);
    for (const statement of schema) await answered(sql.unsafe(statement));
    const [settings] = await answered<{ highest: unknown }[]>(sql`SELECT MAX(min_generation) AS highest FROM user_settings`);
    return Number(settings?.highest ?? 0);
  };
  const highestGeneration = await boot().catch(async () => {
    await sql.close({ timeout: 0 }).catch(() => undefined);
    throw unanswered();
  });

  let sweeping = false;
  const failOpen = <T>(work: Promise<T>, fallback: T) =>
    work.catch(() => {
      counts.add("storeFailed");
      return fallback;
    });

  return {
    highestGeneration,
    answered,
    async resume({ team, user }: Person, generation: number) {
      const rows = await sql`
        INSERT INTO user_settings (team, user_id, min_generation, updated_at)
        VALUES (${team}, ${user}, CAST(${generation} AS BIGINT), CAST(${now()} AS BIGINT))
        ON CONFLICT (team, user_id) DO UPDATE
          SET min_generation = EXCLUDED.min_generation, updated_at = EXCLUDED.updated_at
          WHERE user_settings.min_generation <= EXCLUDED.min_generation
        RETURNING visible_replies, visible_replies_action_ts`;
      return rows[0] && choiceOf(rows[0]);
    },
    async settingsOf({ team, user }: Person): Promise<Settings> {
      const [row] = await sql<(ChoiceRow & { min_generation: unknown; issued_generation: unknown })[]>`SELECT min_generation, issued_generation, visible_replies, visible_replies_action_ts FROM user_settings WHERE team = ${team} AND user_id = ${user}`;
      return { paired: Number(row?.min_generation ?? 0) > 0, issued: Number(row?.issued_generation ?? 0) > 0, ...choiceOf(row ?? { visible_replies: 0, visible_replies_action_ts: 0 }) };
    },
    async chooseVisibleReplies({ team, user }: Person, on: boolean, actionTs: number): Promise<Choice | undefined> {
      const [row] = await sql<ChoiceRow[]>`
        UPDATE user_settings SET visible_replies = ${on ? 1 : 0}, visible_replies_action_ts = CAST(${actionTs} AS BIGINT), updated_at = CAST(${now()} AS BIGINT)
        WHERE team = ${team} AND user_id = ${user} AND min_generation > 0 AND visible_replies_action_ts < CAST(${actionTs} AS BIGINT)
        RETURNING visible_replies, visible_replies_action_ts`;
      return row && choiceOf(row);
    },
    issueGeneration: ({ team, user }: Person, candidate: number) =>
      sql.begin(async (tx) => {
        const [row] = await tx<{ issued_generation: unknown }[]>`
        INSERT INTO user_settings (team, user_id, issued_generation, updated_at)
        VALUES (${team}, ${user}, CAST(${candidate} AS BIGINT), CAST(${now()} AS BIGINT))
        ON CONFLICT (team, user_id) DO UPDATE
          SET issued_generation = CASE
              WHEN user_settings.issued_generation >= user_settings.min_generation AND user_settings.issued_generation >= EXCLUDED.issued_generation THEN user_settings.issued_generation + 1
              WHEN user_settings.min_generation >= EXCLUDED.issued_generation THEN user_settings.min_generation + 1
              ELSE EXCLUDED.issued_generation
            END,
            updated_at = EXCLUDED.updated_at
        RETURNING issued_generation`;
        const generation = Number(row?.issued_generation);
        await failOpen(
          tx.savepoint(
            (point) => point`
              INSERT INTO unmarked_pairings (team, user_id, generation, paired_at)
              VALUES (${team}, ${user}, CAST(${generation} AS BIGINT), CAST(${now()} AS BIGINT))
              ON CONFLICT (team, user_id) DO UPDATE SET generation = EXCLUDED.generation, paired_at = EXCLUDED.paired_at
                WHERE unmarked_pairings.generation < EXCLUDED.generation`,
          ),
          [],
        );
        return generation;
      }),
    async claim({ team, user }: Person, generation: number, id: string, place: MarkPlace | undefined): Promise<Claim> {
      const { claim, first } = await sql.begin(async (tx) => {
        const inserted = place
          ? await tx<{ id: string }[]>`
              INSERT INTO marks (id, team, user_id, channel, ts, thread_ts, generation, claimed_at, expires_at)
              SELECT ${id}, ${team}, ${user}, ${place.channel}, ${place.ts}, ${place.threadTs}, CAST(${generation} AS BIGINT), CAST(${now()} AS BIGINT), CAST(${now() + markLifetimeMs} AS BIGINT)
              WHERE EXISTS (SELECT 1 FROM user_settings WHERE team = ${team} AND user_id = ${user} AND min_generation <= CAST(${generation} AS BIGINT))
              ON CONFLICT (id) DO NOTHING
              RETURNING id`
          : [];
        const [mark] = inserted.length === 1 ? [] : await tx<{ generation: unknown }[]>`
          SELECT marks.generation FROM marks
          JOIN user_settings ON user_settings.team = marks.team AND user_settings.user_id = marks.user_id
          WHERE marks.id = ${id} AND marks.team = ${team} AND marks.user_id = ${user}
            AND marks.expires_at > CAST(${now()} AS BIGINT)
            AND user_settings.min_generation <= CAST(${generation} AS BIGINT)`;
        const claim: Claim = inserted.length === 1 ? "inserted" : mark !== undefined && Number(mark.generation) === generation ? "held" : "refused";
        if (claim === "refused") return { claim, first: false };
        const removed = await failOpen(tx.savepoint((point) => point`DELETE FROM unmarked_pairings WHERE team = ${team} AND user_id = ${user} AND generation = CAST(${generation} AS BIGINT) RETURNING generation`), []);
        return { claim, first: removed.length === 1 };
      });
      if (first) counts.add("firstMarks");
      return claim;
    },
    async writeMark({ team, user }: Person, generation: number, id: string): Promise<WriteMark | undefined> {
      const [mark] = await sql<{ channel: string; ts: string; thread_ts: string | null; visible_replies: unknown; expires_at: unknown }[]>`
        SELECT marks.channel, marks.ts, marks.thread_ts, user_settings.visible_replies, marks.expires_at FROM marks
        JOIN user_settings ON user_settings.team = marks.team AND user_settings.user_id = marks.user_id
        WHERE marks.id = ${id} AND marks.team = ${team} AND marks.user_id = ${user}
          AND marks.generation = CAST(${generation} AS BIGINT)
          AND marks.expires_at > CAST(${now()} AS BIGINT)
          AND user_settings.min_generation <= CAST(${generation} AS BIGINT)`;
      return mark && { channel: mark.channel, ts: mark.ts, threadTs: mark.thread_ts, visibleReplies: Number(mark.visible_replies) === 1, expiresAt: Number(mark.expires_at) };
    },
    async resolveThread({ team, user }: Person, id: string, threadTs: string) {
      await sql`UPDATE marks SET thread_ts = ${threadTs} WHERE id = ${id} AND team = ${team} AND user_id = ${user} AND thread_ts IS NULL`;
    },
    async endMark({ team, user }: Person, id: string) {
      await sql`UPDATE marks SET expires_at = 0 WHERE id = ${id} AND team = ${team} AND user_id = ${user}`;
    },
    sweep() {
      if (sweeping) return Promise.resolve();
      sweeping = true;
      return failOpen(sql`DELETE FROM marks WHERE claimed_at <= CAST(${now() - markLifetimeMs} AS BIGINT)`, [])
        .then(() => failOpen(sql`DELETE FROM unmarked_pairings WHERE paired_at <= CAST(${now() - unmarkedLifetimeMs} AS BIGINT)`, []))
        .then(() => undefined)
        .finally(() => (sweeping = false));
    },
    close: () => sql.close({ timeout: 0 }).catch(() => undefined),
  };
}

export type Store = Awaited<ReturnType<typeof openStore>>;
