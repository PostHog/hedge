import { SQL, type TransactionSQL } from "bun";
import type { Counts } from "./counts.ts";
import { allowEventPrefix, shortcutEventPrefix } from "./events.ts";
import type { Person } from "./routes.ts";
import { markLifetimeMs } from "./wire.ts";

export const storeDeadlineMs = 5_000;
export const storeIdleInTransactionMs = 10_000;
export { markLifetimeMs };
export const optionalWriteMs = 500;
const markedEveryMs = 60 * 60_000;
const day = 24 * 60 * 60_000;
export const statusLifetimeMs = 32 * 24 * 60 * 60_000;

export type AllowMode = "thread" | "channel";
export type AllowPlace = { mode: AllowMode; target: string; expiresAt: number; includeThreads?: true };
export type MarkPlace = { channel: string; ts: string; threadTs: string | null; allow?: AllowPlace };
export type WriteMark = MarkPlace & { visibleReplies: boolean; expiresAt: number; muted: boolean; epoch: number; muteChannel: string; broadcastAllowed: boolean; broadcastEpoch: number; mode?: AllowMode; includeThreads?: true; target?: string };
export type After = (ms: number, run: () => void) => () => void;
export type Choice = { visibleReplies: boolean; actionTs: number };
export type Settings = Choice & { paired: boolean; issued: boolean };
type StoreOptions = { now: () => number; after: After; counts: Counts; optionalWriteMs?: number };
type Claim = "inserted" | "held" | "refused";
export type StatusPlace = Person & { channel: string; rootTs: string; statusKey: string };
export type StatusState = "posting" | "live" | "ambiguous" | "deleted" | "retired";
export type StatusRow = { state: StatusState; statusTs: string | null; edits: number; updatedAt: number };
export type ThreadPlace = Person & { channel: string; rootTs: string };
export type Muting = "muted" | "already" | "stale" | "unpaired";
export type Unmuting = "unmuted" | "remuted" | "refused";
export type ClickUnmuting = "unmuted" | "already" | "unpaired" | "duplicate";
export type Mute = { muted: boolean; epoch: number };
export type ClaimedEdit = { statusTs: string; edits: number; epoch: number; previousUpdatedAt: number; previousExpiresAt: number; hasMute: boolean };
export type ChannelMove = { moved: number; to: string };
export type BotPostKind = "post" | "status";
export type BotPost = { team: string; channel: string; messageTs: string; user: string; rootTs: string; kind: BotPostKind; statusKey: string | null; broadcast: boolean; hasMute: boolean };
export type RecordedBotPost = BotPost & { createdAt: number };
export type ChannelPostsOutcome = "allowed" | "stopped" | "already" | "stale" | "muted" | "optedOut" | "unpaired";
export type ChannelPostsToggle = { outcome: ChannelPostsOutcome; allowed: boolean; epoch: number; muteEpoch: number; channel: string };
type MarkGate = Person & { generation: number; id: string; channel?: string };
export type AllowPost = { team: string; channel: string; messageTs: string; user: string; mode: AllowMode; rootTs: string; target: string };
export type RecordedAllowPost = AllowPost & { createdAt: number; broadcast: boolean };
export type RepliesTable = "bot_posts" | "allow_posts";
export type AllowOpenState = { paired: boolean; issued: boolean; visibleReplies: boolean; generationAllowed: boolean; muted: boolean };
export type AllowRevoke = "revoked" | "already_revoked" | "expired";
export type Funnel = { pairedPeople: number; firstMarkedPeople: number; markedPeople1d: number; markedPeople7d: number };

const schema = [
  `CREATE TABLE IF NOT EXISTS user_settings (
    team TEXT NOT NULL,
    user_id TEXT NOT NULL,
    visible_replies INTEGER NOT NULL DEFAULT 0,
    visible_replies_action_ts BIGINT NOT NULL DEFAULT 0,
    min_generation BIGINT NOT NULL DEFAULT 0,
    issued_generation BIGINT NOT NULL DEFAULT 0,
    updated_at BIGINT NOT NULL,
    first_marked_at BIGINT,
    last_marked_at BIGINT,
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
  `CREATE TABLE IF NOT EXISTS shortcut_marks (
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
  `CREATE TABLE IF NOT EXISTS mark_status (
    team TEXT NOT NULL,
    user_id TEXT NOT NULL,
    channel TEXT NOT NULL,
    root_ts TEXT NOT NULL,
    status_key TEXT NOT NULL,
    status_ts TEXT,
    state TEXT NOT NULL,
    claim_token TEXT,
    edits INTEGER NOT NULL DEFAULT 0,
    updated_at BIGINT NOT NULL,
    expires_at BIGINT NOT NULL,
    PRIMARY KEY (team, user_id, channel, root_ts, status_key)
  )`,
  `CREATE TABLE IF NOT EXISTS muted_threads (
    team TEXT NOT NULL,
    user_id TEXT NOT NULL,
    channel TEXT NOT NULL,
    thread_ts TEXT NOT NULL,
    muted INTEGER NOT NULL,
    epoch BIGINT NOT NULL DEFAULT 0,
    updated_at BIGINT NOT NULL,
    PRIMARY KEY (team, user_id, channel, thread_ts)
  )`,
  `CREATE TABLE IF NOT EXISTS unmute_keys (
    team TEXT NOT NULL,
    user_id TEXT NOT NULL,
    unmute_key TEXT NOT NULL,
    channel TEXT NOT NULL,
    thread_ts TEXT NOT NULL,
    applied_at BIGINT NOT NULL,
    PRIMARY KEY (team, user_id, unmute_key)
  )`,
  `CREATE TABLE IF NOT EXISTS mute_clicks (
    team TEXT NOT NULL,
    user_id TEXT NOT NULL,
    click_key TEXT NOT NULL,
    applied_at BIGINT NOT NULL,
    PRIMARY KEY (team, user_id, click_key)
  )`,
  `CREATE TABLE IF NOT EXISTS channel_aliases (
    team TEXT NOT NULL,
    old_channel TEXT NOT NULL,
    new_channel TEXT NOT NULL,
    event_order BIGINT NOT NULL,
    updated_at BIGINT NOT NULL,
    PRIMARY KEY (team, old_channel),
    CHECK (old_channel <> new_channel)
  )`,
  `CREATE TABLE IF NOT EXISTS bot_posts (
    team TEXT NOT NULL,
    channel TEXT NOT NULL,
    message_ts TEXT NOT NULL,
    user_id TEXT NOT NULL,
    root_ts TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('post', 'status')),
    status_key TEXT,
    broadcast INTEGER NOT NULL DEFAULT 0 CHECK (broadcast IN (0, 1)),
    has_mute INTEGER NOT NULL DEFAULT 0 CHECK (has_mute IN (0, 1)),
    created_at BIGINT NOT NULL,
    PRIMARY KEY (team, channel, message_ts)
  )`,
  `CREATE INDEX IF NOT EXISTS bot_posts_message ON bot_posts (team, message_ts)`,
  `CREATE INDEX IF NOT EXISTS bot_posts_created ON bot_posts (created_at)`,
  `CREATE TABLE IF NOT EXISTS channel_post_grants (
    team TEXT NOT NULL,
    user_id TEXT NOT NULL,
    channel TEXT NOT NULL,
    thread_ts TEXT NOT NULL,
    allowed INTEGER NOT NULL CHECK (allowed IN (0, 1)),
    epoch BIGINT NOT NULL,
    mute_epoch BIGINT NOT NULL DEFAULT 0,
    updated_at BIGINT NOT NULL,
    PRIMARY KEY (team, user_id, channel, thread_ts)
  )`,
  `CREATE TABLE IF NOT EXISTS allow_marks (
    id TEXT PRIMARY KEY,
    team TEXT NOT NULL,
    user_id TEXT NOT NULL,
    channel TEXT NOT NULL,
    ts TEXT NOT NULL,
    thread_ts TEXT NOT NULL,
    mode TEXT NOT NULL CHECK (mode IN ('thread', 'channel')),
    include_threads INTEGER NOT NULL DEFAULT 0 CHECK (include_threads IN (0, 1)),
    target TEXT NOT NULL,
    revoked INTEGER NOT NULL DEFAULT 0 CHECK (revoked IN (0, 1)),
    generation BIGINT NOT NULL,
    claimed_at BIGINT NOT NULL,
    expires_at BIGINT NOT NULL,
    CHECK (mode <> 'channel' OR thread_ts = '')
  )`,
  `CREATE INDEX IF NOT EXISTS allow_marks_claimed_at ON allow_marks (claimed_at)`,
  `CREATE TABLE IF NOT EXISTS allow_posts (
    team TEXT NOT NULL,
    channel TEXT NOT NULL,
    message_ts TEXT NOT NULL,
    user_id TEXT NOT NULL,
    mode TEXT NOT NULL CHECK (mode IN ('thread', 'channel')),
    root_ts TEXT NOT NULL,
    target TEXT NOT NULL,
    created_at BIGINT NOT NULL,
    broadcast INTEGER NOT NULL DEFAULT 0 CHECK (broadcast IN (0, 1)),
    PRIMARY KEY (team, channel, message_ts),
    CHECK (mode <> 'channel' OR root_ts = '')
  )`,
  `CREATE INDEX IF NOT EXISTS allow_posts_message ON allow_posts (team, message_ts)`,
  `CREATE INDEX IF NOT EXISTS allow_posts_created_at ON allow_posts (created_at)`,
];

export const isDatabaseUrl = (url: string) => url === ":memory:" || /^(postgres|postgresql|sqlite):\/\/./.test(url);

type ChoiceRow = { visible_replies: unknown; visible_replies_action_ts: unknown };
const choiceOf = (row: ChoiceRow): Choice => ({ visibleReplies: Number(row.visible_replies) === 1, actionTs: Number(row.visible_replies_action_ts) });

const statusWhere = (sql: SQL, { team, user, channel, rootTs, statusKey }: StatusPlace) => sql`team = ${team} AND user_id = ${user} AND channel = ${channel} AND root_ts = ${rootTs} AND status_key = ${statusKey}`;

const isShortcutMark = (id: string) => id.startsWith(shortcutEventPrefix);
export const isAllowMark = (id: string) => id.startsWith(allowEventPrefix);
const markTableOf = (id: string) => (isAllowMark(id) ? "allow_marks" : isShortcutMark(id) ? "shortcut_marks" : "marks");
export const allowTargetPattern = /^[A-Za-z0-9_-]{1,128}$/;
const isAllowPlace = (place: MarkPlace | undefined, at: number): place is MarkPlace & { threadTs: string; allow: AllowPlace } =>
  place !== undefined &&
  place.allow !== undefined &&
  typeof place.threadTs === "string" &&
  (place.allow.mode === "thread" || place.allow.mode === "channel") &&
  (place.allow.mode !== "channel" || place.threadTs === "") &&
  (place.allow.includeThreads === undefined || (place.allow.includeThreads === true && place.allow.mode === "channel")) &&
  allowTargetPattern.test(place.allow.target) &&
  Number.isSafeInteger(place.allow.expiresAt) &&
  place.allow.expiresAt > at;

const canonicalOf = (sql: SQL, team: SQL.Query<unknown> | string, channel: SQL.Query<unknown> | string) => sql`COALESCE((SELECT channel_aliases.new_channel FROM channel_aliases WHERE channel_aliases.team = ${team} AND channel_aliases.old_channel = ${channel}), ${channel})`;

const threadWhere = (sql: SQL, { team, user, channel, rootTs }: ThreadPlace) => sql`team = ${team} AND user_id = ${user} AND channel = ${canonicalOf(sql, team, channel)} AND thread_ts = ${rootTs}`;

const mutedHere = (sql: SQL, { team, user, channel, rootTs }: ThreadPlace) => sql`SELECT 1 FROM muted_threads WHERE muted_threads.team = ${team} AND muted_threads.user_id = ${user} AND muted_threads.channel = ${canonicalOf(sql, team, channel)} AND muted_threads.thread_ts = ${rootTs} AND muted_threads.muted = 1`;

const consentedMark = (sql: SQL, { team, user, generation, id }: MarkGate, channel: string, now: number, locked = false) => sql`
  SELECT 1 FROM ${sql(markTableOf(id))} AS mark
  JOIN user_settings ON user_settings.team = mark.team AND user_settings.user_id = mark.user_id
  WHERE mark.id = ${id} AND mark.team = ${team} AND mark.user_id = ${user} AND mark.channel = ${channel}
    AND mark.generation = CAST(${generation} AS BIGINT)
    AND mark.expires_at > CAST(${now} AS BIGINT)
    AND user_settings.min_generation <= CAST(${generation} AS BIGINT)
    AND user_settings.visible_replies = 1
    ${isAllowMark(id) ? sql`AND 1 = 0` : sql``}
  ${locked ? sql`FOR SHARE OF mark, user_settings` : sql``}`;

const sameCanonical = (sql: SQL, team: string, column: SQL.Query<unknown>, channel: string) => sql`${canonicalOf(sql, team, column)} = ${canonicalOf(sql, team, channel)}`;

const unanswered = () => new Error("the database at DATABASE_URL did not answer");

export const openSql = (url: string) => new SQL(url, { connection: { statement_timeout: String(storeDeadlineMs) } });

export async function revokePerson(sql: SQL, { team, user }: Person, at: number) {
  const rows = await sql`
    UPDATE user_settings
      SET issued_generation = CASE WHEN issued_generation > min_generation THEN issued_generation ELSE min_generation END,
        min_generation = CASE WHEN issued_generation > min_generation THEN issued_generation ELSE min_generation END + 1, updated_at = CAST(${at} AS BIGINT)
      WHERE team = ${team} AND user_id = ${user} AND (min_generation > 0 OR issued_generation > 0)
    RETURNING min_generation`;
  return rows.length === 1;
}

export async function openStore(url: string, { now, after, counts, optionalWriteMs: optionalMs = optionalWriteMs }: StoreOptions) {
  const isPostgres = /^postgres(ql)?:\/\//.test(url);
  let sql: SQL;
  try {
    sql = openSql(url);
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

  const hasColumn = async (db: SQL, table: string, name: string) => {
    const [found] = await (isPostgres
      ? db<{ found: unknown }[]>`SELECT COUNT(*) AS found FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = ${table} AND column_name = ${name}`
      : db<{ found: unknown }[]>`SELECT COUNT(*) AS found FROM pragma_table_info(${table}) WHERE name = ${name}`);
    return Number(found?.found) > 0;
  };
  const addColumn = async (db: SQL, table: string, name: string, type: string) => {
    if (!(await hasColumn(db, table, name))) await db.unsafe(`ALTER TABLE ${table} ADD COLUMN ${isPostgres ? "IF NOT EXISTS " : ""}${name} ${type}`);
  };
  const flag = (name: string) => `INTEGER NOT NULL DEFAULT 0 CHECK (${name} IN (0, 1))`;

  const addMarkedTimes = (tx: TransactionSQL) =>
    tx`
      UPDATE user_settings SET first_marked_at = seen.first_at, last_marked_at = seen.last_at
      FROM (
        SELECT team, user_id, MIN(at) AS first_at, MAX(at) AS last_at FROM (
          SELECT team, user_id, created_at AS at FROM bot_posts
          UNION ALL SELECT team, user_id, created_at FROM allow_posts
          UNION ALL SELECT team, user_id, claimed_at FROM marks
          UNION ALL SELECT team, user_id, claimed_at FROM shortcut_marks
          UNION ALL SELECT team, user_id, claimed_at FROM allow_marks
        ) AS marked GROUP BY team, user_id
      ) AS seen
      WHERE user_settings.team = seen.team AND user_settings.user_id = seen.user_id AND user_settings.first_marked_at IS NULL`;

  const boot = async () => {
    await answered(sql`SELECT 1`);
    for (const statement of schema) await answered(sql.unsafe(statement));
    await answered(addColumn(sql, "allow_posts", "broadcast", flag("broadcast")));
    await answered(addColumn(sql, "allow_marks", "include_threads", flag("include_threads")));
    await answered(
      sql.begin(async (tx) => {
        if (await hasColumn(tx, "user_settings", "last_marked_at")) return;
        await addColumn(tx, "user_settings", "first_marked_at", "BIGINT");
        await addColumn(tx, "user_settings", "last_marked_at", "BIGINT");
        await addMarkedTimes(tx);
      }),
    );
    const [settings] = await answered<{ highest: unknown }[]>(sql`SELECT MAX(min_generation) AS highest FROM user_settings`);
    return Number(settings?.highest ?? 0);
  };
  const highestGeneration = await boot().catch(async () => {
    await sql.close({ timeout: 0 }).catch(() => undefined);
    throw unanswered();
  });

  const begin = <T>(work: (tx: TransactionSQL) => Promise<T>) =>
    isPostgres
      ? sql.begin(async (tx) => {
          await tx`SELECT set_config('idle_in_transaction_session_timeout', ${`${storeIdleInTransactionMs}ms`}, true)`;
          return work(tx);
        })
      : sql.begin("IMMEDIATE", work);

  const muteLock = async (tx: TransactionSQL, team: string, exclusive = false) => {
    if (!isPostgres) return;
    if (exclusive) await tx`SELECT pg_advisory_xact_lock(hashtext('hedge_slack_mute'), hashtext(${team}))`;
    else await tx`SELECT pg_advisory_xact_lock_shared(hashtext('hedge_slack_mute'), hashtext(${team}))`;
  };

  const threadLock = async (tx: TransactionSQL, { team, user, channel, rootTs }: ThreadPlace) => {
    if (!isPostgres) return;
    const [row] = await tx<{ channel: string }[]>`SELECT ${canonicalOf(tx, team, channel)} AS channel`;
    await tx`SELECT pg_advisory_xact_lock(hashtext('hedge_slack_thread'), hashtext(${JSON.stringify([team, user, row?.channel ?? channel, rootTs])}))`;
  };

  const nextEpoch = (tx: TransactionSQL, at: number) => tx`CASE WHEN epoch + 1 > CAST(${at} AS BIGINT) THEN epoch + 1 ELSE CAST(${at} AS BIGINT) END`;

  const threadEpochOf = (tx: TransactionSQL, place: ThreadPlace) => tx`COALESCE((SELECT muted_threads.epoch FROM muted_threads WHERE ${threadWhere(tx, place)}), 0)`;

  const revokeChannelPosts = (tx: TransactionSQL, place: ThreadPlace, at: number) => tx`
    INSERT INTO channel_post_grants (team, user_id, channel, thread_ts, allowed, epoch, mute_epoch, updated_at)
    SELECT ${place.team}, ${place.user}, ${canonicalOf(tx, place.team, place.channel)}, ${place.rootTs}, 0, CAST(${Math.max(1, at)} AS BIGINT), ${threadEpochOf(tx, place)}, CAST(${at} AS BIGINT) WHERE true
    ON CONFLICT (team, user_id, channel, thread_ts) DO UPDATE
      SET allowed = 0,
        epoch = CASE WHEN channel_post_grants.epoch + 1 > EXCLUDED.epoch THEN channel_post_grants.epoch + 1 ELSE EXCLUDED.epoch END,
        mute_epoch = EXCLUDED.mute_epoch,
        updated_at = EXCLUDED.updated_at`;

  const settingsLocked = (tx: TransactionSQL, { team, user }: Person) => tx<{ visible_replies: unknown }[]>`SELECT visible_replies FROM user_settings WHERE team = ${team} AND user_id = ${user} AND min_generation > 0 AND (issued_generation = 0 OR min_generation <= issued_generation) ${isPostgres ? tx`FOR SHARE` : tx``}`;

  const muteLocked = async (tx: TransactionSQL, place: ThreadPlace): Promise<Mute> => {
    const [row] = await tx<{ muted: unknown; epoch: unknown }[]>`SELECT muted, epoch FROM muted_threads WHERE ${threadWhere(tx, place)} ${isPostgres ? tx`FOR SHARE` : tx``}`;
    return { muted: Number(row?.muted ?? 0) === 1, epoch: Number(row?.epoch ?? 0) };
  };

  const muteIn = async (tx: TransactionSQL, place: ThreadPlace, epoch: number): Promise<Muting> => {
    const [paired] = await settingsLocked(tx, place);
    if (!paired) return "unpaired";
    const updated = await tx`UPDATE muted_threads SET muted = 1, updated_at = CAST(${now()} AS BIGINT) WHERE ${threadWhere(tx, place)} AND muted = 0 AND epoch = CAST(${epoch} AS BIGINT) RETURNING muted`;
    if (updated.length === 1) return "muted";
    const inserted =
      epoch === 0
        ? await tx`
            INSERT INTO muted_threads (team, user_id, channel, thread_ts, muted, epoch, updated_at)
            SELECT ${place.team}, ${place.user}, ${canonicalOf(tx, place.team, place.channel)}, ${place.rootTs}, 1, 0, CAST(${now()} AS BIGINT) WHERE true
            ON CONFLICT (team, user_id, channel, thread_ts) DO NOTHING
            RETURNING muted`
        : [];
    if (inserted.length === 1) return "muted";
    const [row] = await tx<{ muted: unknown; epoch: unknown }[]>`SELECT muted, epoch FROM muted_threads WHERE ${threadWhere(tx, place)}`;
    return row && Number(row.muted) === 1 && Number(row.epoch) === epoch ? "already" : "stale";
  };

  const sweepOld = (table: string, column: string) =>
    isPostgres
      ? sql`DELETE FROM ${sql(table)} WHERE ctid IN (SELECT ctid FROM ${sql(table)} WHERE ${sql(column)} <= CAST(${now() - statusLifetimeMs} AS BIGINT) FOR UPDATE SKIP LOCKED)`
      : sql`DELETE FROM ${sql(table)} WHERE ${sql(column)} <= CAST(${now() - statusLifetimeMs} AS BIGINT)`;

  let sweeping: Promise<void> | undefined;
  let sweepAgain: Promise<void> | undefined;
  const failOpen = <T>(work: Promise<T>, fallback: T) =>
    work.catch(() => {
      counts.add("storeFailed");
      return fallback;
    });
  const optionalWrite = <T>(tx: TransactionSQL, write: (point: SQL) => Promise<T[]>) =>
    failOpen(
      tx.savepoint(async (point) => {
        if (!isPostgres) return write(point);
        const limit = `${optionalMs}ms`;
        const [before] = await point<{ lock: string; statement: string }[]>`
          WITH before AS MATERIALIZED (SELECT current_setting('lock_timeout') AS lock, current_setting('statement_timeout') AS statement)
          SELECT lock, statement, set_config('lock_timeout', ${limit}, true), set_config('statement_timeout', ${limit}, true) FROM before`;
        const rows = await write(point);
        await point`SELECT set_config('lock_timeout', ${before!.lock}, true), set_config('statement_timeout', ${before!.statement}, true)`;
        return rows;
      }),
      [] as T[],
    );

  const claimMark = async (tx: TransactionSQL, { team, user }: Person, generation: number, id: string, place: MarkPlace | undefined): Promise<Claim> => {
    const marks = tx(markTableOf(id));
    const inserted = place
      ? await tx<{ id: string }[]>`
          INSERT INTO ${marks} (id, team, user_id, channel, ts, thread_ts, generation, claimed_at, expires_at)
          SELECT ${id}, ${team}, ${user}, ${place.channel}, ${place.ts}, ${place.threadTs}, CAST(${generation} AS BIGINT), CAST(${now()} AS BIGINT), CAST(${now() + markLifetimeMs} AS BIGINT)
          WHERE EXISTS (SELECT 1 FROM user_settings WHERE team = ${team} AND user_id = ${user} AND min_generation <= CAST(${generation} AS BIGINT))
          ON CONFLICT (id) DO NOTHING
          RETURNING id`
      : [];
    const [mark] = inserted.length === 1 ? [] : await tx<{ generation: unknown }[]>`
      SELECT mark.generation FROM ${marks} AS mark
      JOIN user_settings ON user_settings.team = mark.team AND user_settings.user_id = mark.user_id
      WHERE mark.id = ${id} AND mark.team = ${team} AND mark.user_id = ${user}
        AND mark.expires_at > CAST(${now()} AS BIGINT)
        AND user_settings.min_generation <= CAST(${generation} AS BIGINT)`;
    return inserted.length === 1 ? "inserted" : mark !== undefined && Number(mark.generation) === generation ? "held" : "refused";
  };

  const claimAllow = async (tx: TransactionSQL, { team, user }: Person, generation: number, id: string, place: MarkPlace | undefined, at: number, allowChannelThreads: boolean): Promise<Claim> => {
    const inserted = isAllowPlace(place, at) && (place.allow.includeThreads !== true || allowChannelThreads)
      ? await tx<{ id: string }[]>`
          INSERT INTO allow_marks (id, team, user_id, channel, ts, thread_ts, mode, include_threads, target, revoked, generation, claimed_at, expires_at)
          SELECT ${id}, ${team}, ${user}, ${place.channel}, ${place.ts}, ${place.threadTs}, ${place.allow.mode}, ${place.allow.includeThreads === true ? 1 : 0}, ${place.allow.target}, 0, CAST(${generation} AS BIGINT), CAST(${at} AS BIGINT), CAST(${place.allow.expiresAt} AS BIGINT)
          WHERE EXISTS (SELECT 1 FROM user_settings WHERE team = ${team} AND user_id = ${user} AND min_generation <= CAST(${generation} AS BIGINT))
          ON CONFLICT (id) DO NOTHING
          RETURNING id`
      : [];
    const [mark] = inserted.length === 1 ? [] : await tx<{ generation: unknown; include_threads: unknown }[]>`
      SELECT mark.generation, mark.include_threads FROM allow_marks AS mark
      JOIN user_settings ON user_settings.team = mark.team AND user_settings.user_id = mark.user_id
      WHERE mark.id = ${id} AND mark.team = ${team} AND mark.user_id = ${user}
        AND mark.revoked = 0
        AND mark.expires_at > CAST(${at} AS BIGINT)
        AND user_settings.min_generation <= CAST(${generation} AS BIGINT)`;
    return inserted.length === 1 ? "inserted" : mark !== undefined && Number(mark.generation) === generation && (Number(mark.include_threads) === 0 || allowChannelThreads) ? "held" : "refused";
  };

  const allowWriteMark = async ({ team, user }: Person, generation: number, id: string, rootTs: string): Promise<WriteMark | undefined> => {
    const [mark] = await sql<{ channel: string; ts: string; thread_ts: string; mode: AllowMode; include_threads: unknown; target: string; visible_replies: unknown; expires_at: unknown; muted: unknown; mute_channel: string }[]>`
      SELECT mark.channel, mark.ts, mark.thread_ts, mark.mode, mark.include_threads, mark.target, user_settings.visible_replies, mark.expires_at, muted_threads.muted, ${canonicalOf(sql, sql`mark.team`, sql`mark.channel`)} AS mute_channel FROM allow_marks AS mark
      JOIN user_settings ON user_settings.team = mark.team AND user_settings.user_id = mark.user_id
      LEFT JOIN muted_threads ON ${rootTs !== "" ? sql`1 = 1` : sql`1 = 0`} AND muted_threads.team = mark.team AND muted_threads.user_id = mark.user_id AND muted_threads.channel = ${canonicalOf(sql, sql`mark.team`, sql`mark.channel`)} AND muted_threads.thread_ts = ${rootTs}
      WHERE mark.id = ${id} AND mark.team = ${team} AND mark.user_id = ${user}
        AND mark.generation = CAST(${generation} AS BIGINT)
        AND mark.revoked = 0
        AND mark.expires_at > CAST(${now()} AS BIGINT)
        AND user_settings.min_generation <= CAST(${generation} AS BIGINT)`;
    if (!mark) return undefined;
    const includeThreads = mark.mode === "channel" && Number(mark.include_threads) === 1;
    return { channel: mark.channel, ts: mark.ts, threadTs: mark.thread_ts, visibleReplies: Number(mark.visible_replies) === 1, expiresAt: Number(mark.expires_at), muted: Number(mark.muted ?? 0) === 1, epoch: 0, muteChannel: mark.mute_channel, broadcastAllowed: false, broadcastEpoch: 0, mode: mark.mode, ...(includeThreads ? { includeThreads: true as const } : {}), target: mark.target };
  };

  return {
    highestGeneration,
    answered,
    async minGenerations(team: string, users: string[]) {
      const listed = isPostgres ? sql`user_id = ANY(${users})` : sql`user_id IN (SELECT value FROM json_each(${JSON.stringify(users)}))`;
      const rows = await sql<{ user_id: string; min_generation: unknown }[]>`SELECT user_id, min_generation FROM user_settings WHERE team = ${team} AND ${listed} AND min_generation > 0`;
      return rows.map((row) => ({ person: { team, user: row.user_id }, minGeneration: Number(row.min_generation) }));
    },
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
      const [floor, issued] = [Number(row?.min_generation ?? 0), Number(row?.issued_generation ?? 0)];
      return { paired: floor > 0 && (issued === 0 || floor <= issued), issued: issued > 0, ...choiceOf(row ?? { visible_replies: 0, visible_replies_action_ts: 0 }) };
    },
    async chooseVisibleReplies({ team, user }: Person, on: boolean, actionTs: number): Promise<Choice | undefined> {
      const [row] = await sql<ChoiceRow[]>`
        UPDATE user_settings SET visible_replies = ${on ? 1 : 0}, visible_replies_action_ts = CAST(${actionTs} AS BIGINT), updated_at = CAST(${now()} AS BIGINT)
        WHERE team = ${team} AND user_id = ${user} AND min_generation > 0 AND visible_replies_action_ts < CAST(${actionTs} AS BIGINT)
        RETURNING visible_replies, visible_replies_action_ts`;
      return row && choiceOf(row);
    },
    async issueGeneration({ team, user }: Person, candidate: number) {
      const [row] = await sql<{ issued_generation: unknown }[]>`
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
      return Number(row?.issued_generation);
    },
    claim: ({ team, user }: Person, generation: number, id: string, place: MarkPlace | undefined, allowChannelThreads = false) =>
      begin(async (tx): Promise<Claim> => {
        const at = now();
        const claim: Claim = isAllowMark(id) ? await claimAllow(tx, { team, user }, generation, id, place, at, allowChannelThreads) : await claimMark(tx, { team, user }, generation, id, place);
        if (claim === "inserted")
          await optionalWrite(
            tx,
            (point) => point`
              UPDATE user_settings SET first_marked_at = COALESCE(first_marked_at, CAST(${at} AS BIGINT)), last_marked_at = CAST(${at} AS BIGINT)
              WHERE team = ${team} AND user_id = ${user} AND (last_marked_at IS NULL OR last_marked_at <= CAST(${at - markedEveryMs} AS BIGINT))`,
          );
        return claim;
      }),
    async funnel(team: string, at: number): Promise<Funnel> {
      const [row] = await sql<{ paired: unknown; first_marked: unknown; marked_1d: unknown; marked_7d: unknown }[]>`
        SELECT COUNT(*) AS paired, COUNT(first_marked_at) AS first_marked,
          COUNT(CASE WHEN last_marked_at > CAST(${at - day} AS BIGINT) THEN 1 END) AS marked_1d,
          COUNT(CASE WHEN last_marked_at > CAST(${at - 7 * day} AS BIGINT) THEN 1 END) AS marked_7d
        FROM user_settings WHERE team = ${team} AND min_generation > 0`;
      return { pairedPeople: Number(row?.paired ?? 0), firstMarkedPeople: Number(row?.first_marked ?? 0), markedPeople1d: Number(row?.marked_1d ?? 0), markedPeople7d: Number(row?.marked_7d ?? 0) };
    },
    async writeMark({ team, user }: Person, generation: number, id: string, rootTs = ""): Promise<WriteMark | undefined> {
      if (isAllowMark(id)) return allowWriteMark({ team, user }, generation, id, rootTs);
      const [mark] = await sql<{ channel: string; ts: string; thread_ts: string | null; visible_replies: unknown; expires_at: unknown; muted: unknown; epoch: unknown; mute_channel: string; broadcast_allowed: unknown; broadcast_epoch: unknown; broadcast_mute_epoch: unknown }[]>`
        SELECT mark.channel, mark.ts, mark.thread_ts, user_settings.visible_replies, mark.expires_at, muted_threads.muted, muted_threads.epoch, ${canonicalOf(sql, sql`mark.team`, sql`mark.channel`)} AS mute_channel, grants.allowed AS broadcast_allowed, grants.epoch AS broadcast_epoch, grants.mute_epoch AS broadcast_mute_epoch FROM ${sql(markTableOf(id))} AS mark
        JOIN user_settings ON user_settings.team = mark.team AND user_settings.user_id = mark.user_id
        LEFT JOIN muted_threads ON muted_threads.team = mark.team AND muted_threads.user_id = mark.user_id AND muted_threads.channel = ${canonicalOf(sql, sql`mark.team`, sql`mark.channel`)} AND muted_threads.thread_ts = ${rootTs}
        LEFT JOIN channel_post_grants AS grants ON grants.team = mark.team AND grants.user_id = mark.user_id AND grants.channel = ${canonicalOf(sql, sql`mark.team`, sql`mark.channel`)} AND grants.thread_ts = ${rootTs} AND grants.updated_at > CAST(${now() - statusLifetimeMs} AS BIGINT)
        WHERE mark.id = ${id} AND mark.team = ${team} AND mark.user_id = ${user}
          AND mark.generation = CAST(${generation} AS BIGINT)
          AND mark.expires_at > CAST(${now()} AS BIGINT)
          AND user_settings.min_generation <= CAST(${generation} AS BIGINT)`;
      if (!mark) return undefined;
      const muted = Number(mark.muted ?? 0) === 1;
      const epoch = Number(mark.epoch ?? 0);
      const granted = Number(mark.broadcast_allowed ?? 0) === 1 && !muted && Number(mark.broadcast_mute_epoch ?? 0) === epoch;
      return { channel: mark.channel, ts: mark.ts, threadTs: mark.thread_ts, visibleReplies: !isShortcutMark(id) && Number(mark.visible_replies) === 1, expiresAt: Number(mark.expires_at), muted, epoch, muteChannel: mark.mute_channel, broadcastAllowed: granted, broadcastEpoch: Number(mark.broadcast_epoch ?? 0) };
    },
    async resolveThread({ team, user }: Person, id: string, threadTs: string) {
      await sql`UPDATE ${sql(markTableOf(id))} SET thread_ts = ${threadTs} WHERE id = ${id} AND team = ${team} AND user_id = ${user} AND thread_ts IS NULL`;
    },
    async endMark({ team, user }: Person, id: string) {
      await sql`UPDATE ${sql(markTableOf(id))} SET expires_at = 0 WHERE id = ${id} AND team = ${team} AND user_id = ${user}`;
    },
    async isRevokedAllowMark({ team, user }: Person, generation: number, id: string) {
      const rows = await sql`
        SELECT 1 AS revoked FROM allow_marks AS mark
        JOIN user_settings ON user_settings.team = mark.team AND user_settings.user_id = mark.user_id
        WHERE mark.id = ${id} AND mark.team = ${team} AND mark.user_id = ${user}
          AND mark.generation = CAST(${generation} AS BIGINT)
          AND mark.revoked = 1
          AND user_settings.min_generation <= CAST(${generation} AS BIGINT)`;
      return rows.length > 0;
    },
    revokeAllowMark: ({ team, user }: Person, id: string) =>
      begin(async (tx): Promise<AllowRevoke> => {
        const rows = await tx`UPDATE allow_marks SET revoked = 1, expires_at = 0 WHERE id = ${id} AND team = ${team} AND user_id = ${user} AND revoked = 0 AND expires_at > CAST(${now()} AS BIGINT) RETURNING id`;
        if (rows.length === 1) return "revoked";
        const [existing] = await tx<{ revoked: unknown }[]>`SELECT revoked FROM allow_marks WHERE id = ${id} AND team = ${team} AND user_id = ${user}`;
        return Number(existing?.revoked ?? 0) === 1 ? "already_revoked" : "expired";
      }),
    async allowOpenState({ team, user }: Person, generation: number, thread?: { channel: string; rootTs: string }): Promise<AllowOpenState> {
      const muted = thread ? sql`CASE WHEN EXISTS (${mutedHere(sql, { team, user, channel: thread.channel, rootTs: thread.rootTs })}) THEN 1 ELSE 0 END` : sql`0`;
      const [row] = await sql<{ min_generation: unknown; issued_generation: unknown; visible_replies: unknown; muted: unknown }[]>`SELECT min_generation, issued_generation, visible_replies, ${muted} AS muted FROM user_settings WHERE team = ${team} AND user_id = ${user}`;
      const [floor, issued] = [Number(row?.min_generation ?? 0), Number(row?.issued_generation ?? 0)];
      return { paired: floor > 0 && (issued === 0 || floor <= issued), issued: issued > 0, visibleReplies: Number(row?.visible_replies ?? 0) === 1, generationAllowed: row !== undefined && floor <= generation, muted: Number(row?.muted ?? 0) === 1 };
    },
    async statusOf(place: StatusPlace): Promise<StatusRow | undefined> {
      const [row] = await sql<{ state: StatusState; status_ts: string | null; edits: unknown; updated_at: unknown }[]>`
        SELECT state, status_ts, edits, updated_at FROM mark_status WHERE ${statusWhere(sql, place)}`;
      return row && { state: row.state, statusTs: row.status_ts, edits: Number(row.edits), updatedAt: Number(row.updated_at) };
    },
    async reserveStatus(place: StatusPlace, token: string) {
      const inserted = await sql`
        INSERT INTO mark_status (team, user_id, channel, root_ts, status_key, status_ts, state, claim_token, edits, updated_at, expires_at)
        SELECT ${place.team}, ${place.user}, ${place.channel}, ${place.rootTs}, ${place.statusKey}, NULL, 'posting', ${token}, 0, CAST(${now()} AS BIGINT), CAST(${now() + statusLifetimeMs} AS BIGINT)
        WHERE NOT EXISTS (${mutedHere(sql, place)})
        ON CONFLICT (team, user_id, channel, root_ts, status_key) DO NOTHING
        RETURNING status_key`;
      return inserted.length === 1;
    },
    async postedStatus(place: StatusPlace, token: string, statusTs: string) {
      const updated = await sql`
        UPDATE mark_status SET state = 'live', status_ts = ${statusTs}, updated_at = CAST(${now()} AS BIGINT), expires_at = CAST(${now() + statusLifetimeMs} AS BIGINT)
        WHERE ${statusWhere(sql, place)} AND state = 'posting' AND claim_token = ${token} RETURNING status_key`;
      if (updated.length !== 1) throw new Error("the status reservation is gone");
    },
    async unreserveStatus(place: StatusPlace, token: string) {
      await sql`DELETE FROM mark_status WHERE ${statusWhere(sql, place)} AND state = 'posting' AND claim_token = ${token}`;
    },
    async doubtStatus(place: StatusPlace, token: string) {
      await sql`UPDATE mark_status SET state = 'ambiguous', updated_at = CAST(${now()} AS BIGINT), expires_at = CAST(${now() + statusLifetimeMs} AS BIGINT) WHERE ${statusWhere(sql, place)} AND state = 'posting' AND claim_token = ${token}`;
    },
    claimStatusEdit: (place: StatusPlace, editsPerStatus: number, cooldownMs: number, writer?: MarkGate) =>
      begin(async (tx): Promise<ClaimedEdit | undefined> => {
        await muteLock(tx, place.team);
        await threadLock(tx, place);
        const at = now();
        if (writer) {
          const [consented] = await consentedMark(tx, writer, writer.channel ?? place.channel, at, isPostgres);
          if (!consented) return undefined;
        }
        const mute = await muteLocked(tx, place);
        if (mute.muted) return undefined;
        const [before] = await tx<{ updated_at: unknown; expires_at: unknown }[]>`SELECT updated_at, expires_at FROM mark_status WHERE ${statusWhere(tx, place)} ${isPostgres ? tx`FOR UPDATE` : tx``}`;
        if (!before) return undefined;
        const [row] = await tx<{ status_ts: string; edits: unknown }[]>`
          UPDATE mark_status SET edits = edits + 1, updated_at = CAST(${at} AS BIGINT), expires_at = CAST(${at + statusLifetimeMs} AS BIGINT)
          WHERE ${statusWhere(tx, place)} AND state = 'live' AND edits < ${editsPerStatus} AND updated_at <= CAST(${at - cooldownMs} AS BIGINT)
          RETURNING status_ts, edits`;
        if (!row) return undefined;
        const [post] = await tx<{ has_mute: unknown }[]>`SELECT has_mute FROM bot_posts WHERE team = ${place.team} AND message_ts = ${row.status_ts} AND ${sameCanonical(tx, place.team, tx`bot_posts.channel`, place.channel)} LIMIT 1`;
        return { statusTs: row.status_ts, edits: Number(row.edits), epoch: mute.epoch, previousUpdatedAt: Number(before.updated_at), previousExpiresAt: Number(before.expires_at), hasMute: post === undefined ? true : Number(post.has_mute) === 1 };
      }),
    async releaseStatusEdit(place: StatusPlace, { edits, previousUpdatedAt, previousExpiresAt }: Pick<ClaimedEdit, "edits" | "previousUpdatedAt" | "previousExpiresAt">) {
      await sql`UPDATE mark_status SET edits = edits - 1, updated_at = CAST(${previousUpdatedAt} AS BIGINT), expires_at = CAST(${previousExpiresAt} AS BIGINT) WHERE ${statusWhere(sql, place)} AND state = 'live' AND edits = ${edits}`;
    },
    async deletedStatus(place: StatusPlace) {
      await sql`UPDATE mark_status SET state = 'deleted', updated_at = CAST(${now()} AS BIGINT), expires_at = CAST(${now() + statusLifetimeMs} AS BIGINT) WHERE ${statusWhere(sql, place)}`;
    },
    async liveStatusByKey({ team, user, channel, rootTs, statusKey }: StatusPlace) {
      const [row] = await sql<{ channel: string; status_ts: string }[]>`SELECT channel, status_ts FROM mark_status WHERE team = ${team} AND user_id = ${user} AND ${sameCanonical(sql, team, sql`mark_status.channel`, channel)} AND root_ts = ${rootTs} AND status_key = ${statusKey} AND state = 'live' AND status_ts IS NOT NULL LIMIT 1`;
      return row && { channel: row.channel, statusTs: row.status_ts };
    },
    async retireStatus(place: StatusPlace, statusTs: string) {
      await sql`UPDATE mark_status SET state = 'retired', updated_at = CAST(${now()} AS BIGINT), expires_at = CAST(${now() + statusLifetimeMs} AS BIGINT) WHERE ${statusWhere(sql, place)} AND state = 'live' AND status_ts = ${statusTs}`;
    },
    async liveStatusKeyOf({ team, user, channel, rootTs }: ThreadPlace, statusTs: string) {
      const [row] = await sql<{ status_key: string; mute_channel: string; channel: string }[]>`SELECT status_key, channel, ${canonicalOf(sql, team, channel)} AS mute_channel FROM mark_status WHERE team = ${team} AND user_id = ${user} AND ${sameCanonical(sql, team, sql`mark_status.channel`, channel)} AND root_ts = ${rootTs} AND status_ts = ${statusTs} AND state = 'live'`;
      return row && { statusKey: row.status_key, muteChannel: row.mute_channel, channel: row.channel };
    },
    async hasLiveStatus({ team, user, channel, rootTs }: ThreadPlace) {
      const rows = await sql`SELECT 1 AS live FROM mark_status WHERE team = ${team} AND user_id = ${user} AND ${sameCanonical(sql, team, sql`mark_status.channel`, channel)} AND root_ts = ${rootTs} AND state = 'live' LIMIT 1`;
      return rows.length > 0;
    },
    async statusShows({ team, user, channel, rootTs }: ThreadPlace, statusTs: string, edits: number, { muted, epoch }: Mute) {
      const rows = await sql`
        SELECT 1 AS shows FROM mark_status
        JOIN muted_threads ON muted_threads.team = mark_status.team AND muted_threads.user_id = mark_status.user_id AND muted_threads.channel = ${canonicalOf(sql, sql`mark_status.team`, sql`mark_status.channel`)} AND muted_threads.thread_ts = mark_status.root_ts
        JOIN user_settings ON user_settings.team = mark_status.team AND user_settings.user_id = mark_status.user_id AND user_settings.visible_replies = 1
        WHERE mark_status.team = ${team} AND mark_status.user_id = ${user} AND ${sameCanonical(sql, team, sql`mark_status.channel`, channel)} AND mark_status.root_ts = ${rootTs}
          AND mark_status.status_ts = ${statusTs} AND mark_status.state = 'live' AND mark_status.edits = ${edits}
          AND muted_threads.muted = ${muted ? 1 : 0} AND muted_threads.epoch = CAST(${epoch} AS BIGINT)`;
      return rows.length > 0;
    },
    async muteOf(place: ThreadPlace): Promise<Mute> {
      const [row] = await sql<{ muted: unknown; epoch: unknown }[]>`SELECT muted, epoch FROM muted_threads WHERE ${threadWhere(sql, place)}`;
      return { muted: Number(row?.muted ?? 0) === 1, epoch: Number(row?.epoch ?? 0) };
    },
    muteThread: (place: ThreadPlace, epoch: number) =>
      begin(async (tx): Promise<Muting> => {
        await muteLock(tx, place.team);
        await threadLock(tx, place);
        const muting = await muteIn(tx, place, epoch);
        if (muting === "muted" || muting === "already") await revokeChannelPosts(tx, place, now());
        return muting;
      }),
    muteThreadCurrent: (place: ThreadPlace, clickKey: string) =>
      begin(async (tx): Promise<{ muting: Muting | "duplicate"; epoch: number }> => {
        await muteLock(tx, place.team);
        await threadLock(tx, place);
        const [paired] = await settingsLocked(tx, place);
        if (!paired) return { muting: "unpaired", epoch: 0 };
        const claimed = await tx`
          INSERT INTO mute_clicks (team, user_id, click_key, applied_at)
          VALUES (${place.team}, ${place.user}, ${clickKey}, CAST(${now()} AS BIGINT))
          ON CONFLICT (team, user_id, click_key) DO NOTHING
          RETURNING click_key`;
        if (claimed.length !== 1) return { muting: "duplicate", epoch: 0 };
        const { epoch } = await muteLocked(tx, place);
        const muting = await muteIn(tx, place, epoch);
        if (muting === "muted" || muting === "already") await revokeChannelPosts(tx, place, now());
        return { muting, epoch };
      }),
    unmuteClicked: (place: ThreadPlace, clickKey: string) =>
      begin(async (tx): Promise<{ unmuting: ClickUnmuting; epoch: number }> => {
        await muteLock(tx, place.team);
        await threadLock(tx, place);
        const [paired] = await settingsLocked(tx, place);
        if (!paired) return { unmuting: "unpaired", epoch: 0 };
        const at = now();
        const claimed = await tx`
          INSERT INTO mute_clicks (team, user_id, click_key, applied_at)
          VALUES (${place.team}, ${place.user}, ${clickKey}, CAST(${at} AS BIGINT))
          ON CONFLICT (team, user_id, click_key) DO NOTHING
          RETURNING click_key`;
        if (claimed.length !== 1) return { unmuting: "duplicate", epoch: 0 };
        const [unmuted] = await tx<{ epoch: unknown }[]>`UPDATE muted_threads SET muted = 0, epoch = ${nextEpoch(tx, at)}, updated_at = CAST(${at} AS BIGINT) WHERE ${threadWhere(tx, place)} AND muted = 1 RETURNING epoch`;
        return unmuted ? { unmuting: "unmuted", epoch: Number(unmuted.epoch) } : { unmuting: "already", epoch: (await muteLocked(tx, place)).epoch };
      }),
    toggleChannelPosts: (place: ThreadPlace, epoch: number, muteEpoch: number, allow: boolean) =>
      begin(async (tx): Promise<ChannelPostsToggle> => {
        await muteLock(tx, place.team);
        await threadLock(tx, place);
        const at = now();
        const [settings] = await settingsLocked(tx, place);
        const mute = await muteLocked(tx, place);
        const [here] = await tx<{ channel: string }[]>`SELECT ${canonicalOf(tx, place.team, place.channel)} AS channel`;
        const channel = here?.channel ?? place.channel;
        const [row] = await tx<{ allowed: unknown; epoch: unknown; mute_epoch: unknown; updated_at: unknown }[]>`SELECT allowed, epoch, mute_epoch, updated_at FROM channel_post_grants WHERE ${threadWhere(tx, place)} ${isPostgres ? tx`FOR UPDATE` : tx``}`;
        const fresh = row !== undefined && Number(row.updated_at) > at - statusLifetimeMs;
        const stored = { allowed: fresh && Number(row.allowed) === 1, epoch: fresh ? Number(row.epoch) : 0 };
        const active = stored.allowed && !mute.muted && Number(row?.mute_epoch ?? 0) === mute.epoch;
        const unchanged = (outcome: ChannelPostsOutcome): ChannelPostsToggle => ({ outcome, allowed: active, epoch: stored.epoch, muteEpoch: mute.epoch, channel });
        if (!settings) return unchanged("unpaired");
        if (allow && active) return unchanged("already");
        if (allow && mute.muted) return unchanged("muted");
        if (allow && (stored.epoch !== epoch || mute.epoch !== muteEpoch)) return unchanged("stale");
        if (allow && Number(settings.visible_replies) !== 1) return unchanged("optedOut");
        if (!allow && fresh && !stored.allowed) return unchanged("already");
        const next = Math.max(Number(row?.epoch ?? 0) + 1, at);
        await tx`
          INSERT INTO channel_post_grants (team, user_id, channel, thread_ts, allowed, epoch, mute_epoch, updated_at)
          SELECT ${place.team}, ${place.user}, ${channel}, ${place.rootTs}, ${allow ? 1 : 0}, CAST(${next} AS BIGINT), CAST(${mute.epoch} AS BIGINT), CAST(${at} AS BIGINT) WHERE true
          ON CONFLICT (team, user_id, channel, thread_ts) DO UPDATE SET allowed = EXCLUDED.allowed, epoch = EXCLUDED.epoch, mute_epoch = EXCLUDED.mute_epoch, updated_at = EXCLUDED.updated_at`;
        return { outcome: allow ? "allowed" : "stopped", allowed: allow, epoch: next, muteEpoch: mute.epoch, channel };
      }),
    recordBotPost: ({ team, channel, messageTs, user, rootTs, kind, statusKey, broadcast, hasMute }: BotPost) =>
      begin(async (tx) => {
        await muteLock(tx, team);
        await tx`
          INSERT INTO bot_posts (team, channel, message_ts, user_id, root_ts, kind, status_key, broadcast, has_mute, created_at)
          SELECT ${team}, ${canonicalOf(tx, team, channel)}, ${messageTs}, ${user}, ${rootTs}, ${kind}, ${statusKey}, ${broadcast ? 1 : 0}, ${hasMute ? 1 : 0}, CAST(${now()} AS BIGINT) WHERE true
          ON CONFLICT (team, channel, message_ts) DO NOTHING`;
      }),
    markBotPostHasMute: (team: string, channel: string, messageTs: string) =>
      begin(async (tx) => {
        await muteLock(tx, team);
        await tx`UPDATE bot_posts SET has_mute = 1 WHERE team = ${team} AND message_ts = ${messageTs} AND ${sameCanonical(tx, team, tx`bot_posts.channel`, channel)}`;
      }),
    markReplyBroadcast: (team: string, channel: string, messageTs: string, table: RepliesTable = "bot_posts"): Promise<"marked" | "already" | "missing"> =>
      begin(async (tx) => {
        await muteLock(tx, team);
        const replies = tx(table);
        const updated = await tx<{ message_ts: string }[]>`
          UPDATE ${replies} SET broadcast = 1
          WHERE team = ${team} AND message_ts = ${messageTs} AND ${sameCanonical(tx, team, tx`${replies}.channel`, channel)} AND broadcast = 0
          RETURNING message_ts`;
        if (updated.length > 0) return "marked";
        const [existing] = await tx<{ message_ts: string }[]>`
          SELECT message_ts FROM ${replies}
          WHERE team = ${team} AND message_ts = ${messageTs} AND ${sameCanonical(tx, team, tx`${replies}.channel`, channel)}
          LIMIT 1`;
        return existing ? "already" : "missing";
      }),
    clearReplyBroadcast: (team: string, channel: string, messageTs: string, table: RepliesTable = "bot_posts") =>
      begin(async (tx) => {
        await muteLock(tx, team);
        const replies = tx(table);
        await tx`UPDATE ${replies} SET broadcast = 0 WHERE team = ${team} AND message_ts = ${messageTs} AND ${sameCanonical(tx, team, tx`${replies}.channel`, channel)}`;
      }),
    async botPostOf(team: string, channel: string, messageTs: string): Promise<RecordedBotPost | undefined> {
      const [row] = await sql<{ channel: string; user_id: string; root_ts: string; kind: BotPostKind; status_key: string | null; broadcast: unknown; has_mute: unknown; created_at: unknown }[]>`
        SELECT ${canonicalOf(sql, team, sql`bot_posts.channel`)} AS channel, user_id, root_ts, kind, status_key, broadcast, has_mute, created_at FROM bot_posts
        WHERE team = ${team} AND message_ts = ${messageTs} AND ${sameCanonical(sql, team, sql`bot_posts.channel`, channel)} AND created_at > CAST(${now() - statusLifetimeMs} AS BIGINT)
        LIMIT 1`;
      return row && { team, channel: row.channel, messageTs, user: row.user_id, rootTs: row.root_ts, kind: row.kind, statusKey: row.status_key, broadcast: Number(row.broadcast) === 1, hasMute: Number(row.has_mute) === 1, createdAt: Number(row.created_at) };
    },
    async liveStatusByTs(team: string, channel: string, statusTs: string): Promise<{ channel: string; user: string; rootTs: string; kind: "status" } | undefined> {
      const [row] = await sql<{ channel: string; user_id: string; root_ts: string }[]>`
        SELECT ${canonicalOf(sql, team, sql`mark_status.channel`)} AS channel, user_id, root_ts FROM mark_status
        WHERE team = ${team} AND status_ts = ${statusTs} AND state = 'live' AND ${sameCanonical(sql, team, sql`mark_status.channel`, channel)} AND expires_at > CAST(${now()} AS BIGINT)
        LIMIT 1`;
      return row && { channel: row.channel, user: row.user_id, rootTs: row.root_ts, kind: "status" };
    },
    recordAllowPost: ({ team, channel, messageTs, user, mode, rootTs, target }: AllowPost) =>
      begin(async (tx) => {
        await muteLock(tx, team);
        await tx`
          INSERT INTO allow_posts (team, channel, message_ts, user_id, mode, root_ts, target, created_at)
          SELECT ${team}, ${canonicalOf(tx, team, channel)}, ${messageTs}, ${user}, ${mode}, ${rootTs}, ${target}, CAST(${now()} AS BIGINT) WHERE true
          ON CONFLICT (team, channel, message_ts) DO NOTHING`;
      }),
    async allowPostOf(team: string, channel: string, messageTs: string): Promise<RecordedAllowPost | undefined> {
      const [row] = await sql<{ channel: string; user_id: string; mode: AllowMode; root_ts: string; target: string; created_at: unknown; broadcast: unknown }[]>`
        SELECT ${canonicalOf(sql, team, sql`allow_posts.channel`)} AS channel, user_id, mode, root_ts, target, created_at, broadcast FROM allow_posts
        WHERE team = ${team} AND message_ts = ${messageTs} AND ${sameCanonical(sql, team, sql`allow_posts.channel`, channel)} AND created_at > CAST(${now() - statusLifetimeMs} AS BIGINT)
        LIMIT 1`;
      return row && { team, channel: row.channel, messageTs, user: row.user_id, mode: row.mode, rootTs: row.root_ts, target: row.target, createdAt: Number(row.created_at), broadcast: Number(row.broadcast) === 1 };
    },
    deleteAllowPost: (team: string, channel: string, messageTs: string) =>
      begin(async (tx) => {
        await muteLock(tx, team);
        await tx`DELETE FROM allow_posts WHERE team = ${team} AND message_ts = ${messageTs} AND ${sameCanonical(tx, team, tx`allow_posts.channel`, channel)}`;
      }),
    async canonicalChannelOf(team: string, channel: string) {
      const [row] = await sql<{ channel: string }[]>`SELECT ${canonicalOf(sql, team, channel)} AS channel`;
      return row?.channel ?? channel;
    },
    deleteBotPost: (team: string, channel: string, messageTs: string) =>
      begin(async (tx) => {
        await muteLock(tx, team);
        await tx`DELETE FROM bot_posts WHERE team = ${team} AND message_ts = ${messageTs} AND ${sameCanonical(tx, team, tx`bot_posts.channel`, channel)}`;
      }),
    unmuteThread: (writer: MarkGate, place: ThreadPlace, unmuteKey: string) =>
      begin(async (tx): Promise<Unmuting> => {
        await muteLock(tx, place.team);
        const at = now();
        const [allowed] = await consentedMark(tx, writer, place.channel, at, isPostgres);
        if (!allowed) return "refused";
        const fresh = await tx`
          INSERT INTO unmute_keys (team, user_id, unmute_key, channel, thread_ts, applied_at)
          SELECT ${place.team}, ${place.user}, ${unmuteKey}, ${canonicalOf(tx, place.team, place.channel)}, ${place.rootTs}, CAST(${at} AS BIGINT) WHERE true
          ON CONFLICT (team, user_id, unmute_key) DO NOTHING
          RETURNING unmute_key`;
        if (fresh.length === 1) {
          await tx`UPDATE muted_threads SET muted = 0, epoch = CASE WHEN epoch + 1 > CAST(${at} AS BIGINT) THEN epoch + 1 ELSE CAST(${at} AS BIGINT) END, updated_at = CAST(${at} AS BIGINT) WHERE ${threadWhere(tx, place)} AND muted = 1`;
          return "unmuted";
        }
        const [row] = await tx<{ muted: unknown }[]>`SELECT muted FROM muted_threads WHERE ${threadWhere(tx, place)}`;
        return Number(row?.muted ?? 0) === 1 ? "remuted" : "unmuted";
      }),
    moveMutedChannel: (team: string, from: string, to: string, order: number) =>
      begin(async (tx): Promise<ChannelMove> => {
        await muteLock(tx, team, true);
        const at = now();
        const aliasOf = async (channel: string) => {
          const [row] = await tx<{ new_channel: string; event_order: unknown }[]>`SELECT new_channel, event_order FROM channel_aliases WHERE team = ${team} AND old_channel = ${channel}`;
          return row && { to: row.new_channel, order: Number(row.event_order) };
        };
        const fromAlias = await aliasOf(from);
        if (from === to || (fromAlias && fromAlias.order >= order)) return { moved: 0, to: fromAlias?.to ?? from };
        const [incoming] = await tx<{ max_order: unknown }[]>`SELECT MAX(event_order) AS max_order FROM channel_aliases WHERE team = ${team} AND new_channel = ${from}`;
        if (incoming?.max_order !== null && incoming?.max_order !== undefined && Number(incoming.max_order) > order) return { moved: 0, to: from };
        const toAlias = await aliasOf(to);
        const later = toAlias !== undefined && toAlias.order >= order;
        const target = later ? toAlias.to : to;
        const effectiveOrder = later ? toAlias.order : order;
        if (target === from) return { moved: 0, to: from };
        if (toAlias && !later) await tx`DELETE FROM channel_aliases WHERE team = ${team} AND old_channel = ${to}`;
        await tx`
          UPDATE channel_aliases SET new_channel = ${target}, updated_at = CAST(${at} AS BIGINT),
            event_order = CAST(${effectiveOrder} AS BIGINT)
          WHERE team = ${team} AND new_channel = ${from}`;
        await tx`
          INSERT INTO channel_aliases (team, old_channel, new_channel, event_order, updated_at) VALUES (${team}, ${from}, ${target}, CAST(${effectiveOrder} AS BIGINT), CAST(${at} AS BIGINT))
          ON CONFLICT (team, old_channel) DO UPDATE SET new_channel = EXCLUDED.new_channel, event_order = EXCLUDED.event_order, updated_at = EXCLUDED.updated_at`;
        await tx`UPDATE unmute_keys SET channel = ${target} WHERE team = ${team} AND channel = ${from}`;
        const merge = tx`
          ON CONFLICT (team, user_id, channel, thread_ts) DO UPDATE
            SET muted = CASE WHEN muted_threads.muted = 1 OR EXCLUDED.muted = 1 THEN 1 ELSE 0 END,
              epoch = CASE WHEN muted_threads.epoch >= EXCLUDED.epoch THEN muted_threads.epoch ELSE EXCLUDED.epoch END,
              updated_at = CASE WHEN muted_threads.updated_at >= EXCLUDED.updated_at THEN muted_threads.updated_at ELSE EXCLUDED.updated_at END`;
        const moved = isPostgres
          ? await tx`
              WITH moved AS (DELETE FROM muted_threads WHERE team = ${team} AND channel = ${from} RETURNING team, user_id, thread_ts, muted, epoch, updated_at)
              INSERT INTO muted_threads (team, user_id, channel, thread_ts, muted, epoch, updated_at)
              SELECT team, user_id, ${target}, thread_ts, muted, epoch, updated_at FROM moved
              ${merge}
              RETURNING thread_ts`
          : await tx`
              INSERT INTO muted_threads (team, user_id, channel, thread_ts, muted, epoch, updated_at)
              SELECT team, user_id, ${target}, thread_ts, muted, epoch, updated_at FROM muted_threads WHERE team = ${team} AND channel = ${from}
              ${merge}`.then(() => tx`DELETE FROM muted_threads WHERE team = ${team} AND channel = ${from} RETURNING thread_ts`);
        const grantMerge = tx`
          ON CONFLICT (team, user_id, channel, thread_ts) DO UPDATE
            SET allowed = CASE
                WHEN channel_post_grants.epoch > EXCLUDED.epoch THEN channel_post_grants.allowed
                WHEN EXCLUDED.epoch > channel_post_grants.epoch THEN EXCLUDED.allowed
                ELSE 0
              END,
              epoch = CASE WHEN channel_post_grants.epoch >= EXCLUDED.epoch THEN channel_post_grants.epoch ELSE EXCLUDED.epoch END,
              mute_epoch = CASE WHEN channel_post_grants.epoch >= EXCLUDED.epoch THEN channel_post_grants.mute_epoch ELSE EXCLUDED.mute_epoch END,
              updated_at = CASE
                WHEN channel_post_grants.epoch > EXCLUDED.epoch AND channel_post_grants.allowed = 1 THEN channel_post_grants.updated_at
                WHEN EXCLUDED.epoch > channel_post_grants.epoch AND EXCLUDED.allowed = 1 THEN EXCLUDED.updated_at
                WHEN channel_post_grants.updated_at >= EXCLUDED.updated_at THEN channel_post_grants.updated_at
                ELSE EXCLUDED.updated_at
              END`;
        const postMerge = tx`
          ON CONFLICT (team, channel, message_ts) DO UPDATE
            SET broadcast = CASE WHEN bot_posts.broadcast = 1 OR EXCLUDED.broadcast = 1 THEN 1 ELSE 0 END,
              has_mute = CASE WHEN bot_posts.has_mute = 1 OR EXCLUDED.has_mute = 1 THEN 1 ELSE 0 END`;
        const allowPostMerge = tx`
          ON CONFLICT (team, channel, message_ts) DO UPDATE
            SET broadcast = CASE WHEN allow_posts.broadcast = 1 OR EXCLUDED.broadcast = 1 THEN 1 ELSE 0 END`;
        if (isPostgres) {
          await tx`
            WITH moved AS (DELETE FROM bot_posts WHERE team = ${team} AND channel = ${from} RETURNING team, message_ts, user_id, root_ts, kind, status_key, broadcast, has_mute, created_at)
            INSERT INTO bot_posts (team, channel, message_ts, user_id, root_ts, kind, status_key, broadcast, has_mute, created_at)
            SELECT team, ${target}, message_ts, user_id, root_ts, kind, status_key, broadcast, has_mute, created_at FROM moved
            ${postMerge}`;
          await tx`
            WITH moved AS (DELETE FROM allow_posts WHERE team = ${team} AND channel = ${from} RETURNING team, message_ts, user_id, mode, root_ts, target, created_at, broadcast)
            INSERT INTO allow_posts (team, channel, message_ts, user_id, mode, root_ts, target, created_at, broadcast)
            SELECT team, ${target}, message_ts, user_id, mode, root_ts, target, created_at, broadcast FROM moved
            ${allowPostMerge}`;
          await tx`
            WITH moved AS (DELETE FROM channel_post_grants WHERE team = ${team} AND channel = ${from} RETURNING team, user_id, thread_ts, allowed, epoch, mute_epoch, updated_at)
            INSERT INTO channel_post_grants (team, user_id, channel, thread_ts, allowed, epoch, mute_epoch, updated_at)
            SELECT team, user_id, ${target}, thread_ts, allowed, epoch, mute_epoch, updated_at FROM moved
            ${grantMerge}`;
        } else {
          await tx`
            INSERT INTO bot_posts (team, channel, message_ts, user_id, root_ts, kind, status_key, broadcast, has_mute, created_at)
            SELECT team, ${target}, message_ts, user_id, root_ts, kind, status_key, broadcast, has_mute, created_at FROM bot_posts WHERE team = ${team} AND channel = ${from}
            ${postMerge}`;
          await tx`DELETE FROM bot_posts WHERE team = ${team} AND channel = ${from}`;
          await tx`
            INSERT INTO allow_posts (team, channel, message_ts, user_id, mode, root_ts, target, created_at, broadcast)
            SELECT team, ${target}, message_ts, user_id, mode, root_ts, target, created_at, broadcast FROM allow_posts WHERE team = ${team} AND channel = ${from}
            ${allowPostMerge}`;
          await tx`DELETE FROM allow_posts WHERE team = ${team} AND channel = ${from}`;
          await tx`
            INSERT INTO channel_post_grants (team, user_id, channel, thread_ts, allowed, epoch, mute_epoch, updated_at)
            SELECT team, user_id, ${target}, thread_ts, allowed, epoch, mute_epoch, updated_at FROM channel_post_grants WHERE team = ${team} AND channel = ${from}
            ${grantMerge}`;
          await tx`DELETE FROM channel_post_grants WHERE team = ${team} AND channel = ${from}`;
        }
        const sameThread = tx`muted_threads.team = channel_post_grants.team AND muted_threads.user_id = channel_post_grants.user_id AND muted_threads.channel = channel_post_grants.channel AND muted_threads.thread_ts = channel_post_grants.thread_ts`;
        await tx`
          UPDATE channel_post_grants SET allowed = 0, epoch = ${nextEpoch(tx, at)}, updated_at = CAST(${at} AS BIGINT)
          WHERE team = ${team} AND channel = ${target} AND allowed = 1
            AND (EXISTS (SELECT 1 FROM muted_threads WHERE ${sameThread} AND muted_threads.muted = 1)
              OR channel_post_grants.mute_epoch <> COALESCE((SELECT muted_threads.epoch FROM muted_threads WHERE ${sameThread}), 0)
              OR channel_post_grants.updated_at <= CAST(${at - statusLifetimeMs} AS BIGINT))`;
        return { moved: moved.length, to: target };
      }),
    sweep,
    close: () => sql.close({ timeout: 0 }).catch(() => undefined),
  };

  function sweep(): Promise<void> {
    if (sweeping) {
      sweepAgain ??= sweeping.then(() => {
        sweepAgain = undefined;
        return sweep();
      });
      return sweepAgain;
    }
    sweeping = failOpen(sql`DELETE FROM marks WHERE claimed_at <= CAST(${now() - markLifetimeMs} AS BIGINT)`, [])
      .then(() => failOpen(sql`DELETE FROM shortcut_marks WHERE claimed_at <= CAST(${now() - markLifetimeMs} AS BIGINT)`, []))
      .then(() => failOpen(sql`DELETE FROM allow_marks WHERE claimed_at <= CAST(${now() - markLifetimeMs} AS BIGINT)`, []))
      .then(() => failOpen(sql`DELETE FROM mark_status WHERE expires_at <= CAST(${now()} AS BIGINT)`, []))
      .then(() => failOpen(sql`DELETE FROM muted_threads WHERE updated_at <= CAST(${now() - statusLifetimeMs} AS BIGINT)`, []))
      .then(() => failOpen(sql`DELETE FROM unmute_keys WHERE applied_at <= CAST(${now() - statusLifetimeMs} AS BIGINT)`, []))
      .then(() => failOpen(sweepOld("mute_clicks", "applied_at"), []))
      .then(() => failOpen(sweepOld("channel_aliases", "updated_at"), []))
      .then(() => failOpen(sweepOld("bot_posts", "created_at"), []))
      .then(() => failOpen(sweepOld("channel_post_grants", "updated_at"), []))
      .then(() => failOpen(sweepOld("allow_posts", "created_at"), []))
      .then(() => undefined)
      .finally(() => (sweeping = undefined));
    return sweeping;
  }
}

export type Store = Awaited<ReturnType<typeof openStore>>;
