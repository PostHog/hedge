import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { prFacts } from "./pager-facts.ts";
import { haikuJudge, isFailure, type Call, type Judge, type Verdict } from "./pager-judge.ts";
import { redactSecrets } from "../../base/hooks/secret-guard.ts";
import { mentionSearch } from "./pager-poll.ts";
import { minuteOf, Names, renderMention } from "./pager-render.ts";
import { SearchFailure, StateNotSaved, saving, type Found, type SlackMcp } from "./pager-search.ts";
import { AccountUnchecked, lostThisMinute, signInOf, slackReads, type Said, type SlackReads } from "./slack-read.ts";

export type PagerSettings = { timeZone: string; from: number; until: number; ignoredUsers: string[]; ignoredChannels: string[]; alertChannels: string[]; githubLogin: string; githubRepo: string };
export type Page = (args: string[]) => Promise<{ code: number; output: string }>;
export type PagerDeps = { ownerId: string; settings: PagerSettings; stateDir: string; home: string; slackMcp: SlackMcp; now: () => number; log: (line: string) => void; page: Page; claude?: string; gh?: string };
export type Pager = { check(): Promise<void> };

type Tracked = { channel: string; ts: string; threadTs?: string; user: string; channelName: string; author?: string; permalink?: string; done: number[]; private?: true; pageTried?: true; sentAt?: number; paged?: true; checkedAt?: number; answered?: number; resolved?: true; finished?: true };
type State = { mentions: Record<string, Tracked> };
type Legacy = { lastPage?: Record<string, { at?: unknown; ts?: unknown } | null> };
type Held = { by: "author-in-channel" | "author" | "hour"; after: string };
type Step = "next" | "finished" | "retry";
type Session = ReturnType<typeof sessionOf>;
type Reads = SlackReads & { intact(): boolean };

const minute = 60_000;
const judgedAt = [5, 15, 30];
const keepFor = 3 * 86_400_000;
const hour = 3_600_000;
const dedupeFor = 3 * hour;
const pagesPerHour = 3;
const votesToPage = 2;
const lateBy = 5 * minute;
const answerEvery = 2 * minute;
const searchLeadIn = 15 * minute;
const outageAfter = 10;
const readsLast = 600;

const memberIdPattern = /^[UW][A-Z0-9]+$/;

export function pagerSettingsProblem({ timeZone, from, until, ignoredUsers, githubLogin, githubRepo }: PagerSettings): string | undefined {
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone });
  } catch {
    return "slack.pagerTimeZone is not a time zone such as Europe/Berlin. Set it with hedge set slack.pagerTimeZone=<zone>.";
  }
  if (![from, until].every((hour) => Number.isInteger(hour) && hour >= 0 && hour <= 24) || from >= until) return "slack.pagerFrom and slack.pagerUntil are not whole hours from 0 to 24 with the start first.";
  const bad = ignoredUsers.filter((user) => !memberIdPattern.test(user));
  if (bad.length) return "slack.pagerIgnoredUsers holds a value that is not a Slack member ID such as U012ABCDEF.";
  if (githubLogin && !/^[A-Za-z0-9-]+$/.test(githubLogin)) return "slack.pagerGithubLogin is not a GitHub login.";
  if (githubRepo && !/^[A-Za-z0-9-]+\/[\w.-]+$/.test(githubRepo)) return "slack.pagerGithubRepo is not an owner/repo such as octo-org/octo-repo.";
  return undefined;
}

export function inPagingHours(now: number, { timeZone, from, until }: Pick<PagerSettings, "timeZone" | "from" | "until">): boolean {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone, weekday: "short", hour: "2-digit", hourCycle: "h23" }).formatToParts(new Date(now));
  const weekday = parts.find((part) => part.type === "weekday")?.value ?? "";
  const hour = Number(parts.find((part) => part.type === "hour")?.value);
  return !["Sat", "Sun"].includes(weekday) && hour >= from && hour < until;
}

const pageKey = (mention: Tracked) => `mention:${mention.channel}:${mention.ts}`;
const shortened = (text: string) => (text.length > 300 ? `${text.slice(0, 297)}...` : text);

type Shown = { key: string; who: string; where: string; link: string; said?: string; why?: string };

const overruledWhy = "Haiku read that you answered, but no message of yours shows it.";

function shownOf(mention: Tracked, said?: string, why?: string): Shown {
  const told = { key: pageKey(mention), who: mention.author && mention.author !== mention.user ? `${mention.author} (${mention.user})` : mention.user, link: mention.permalink! };
  return mention.private ? { ...told, where: "a private conversation" } : { ...told, where: `#${mention.channelName}`, ...(said !== undefined ? { said } : {}), ...(why !== undefined ? { why } : {}) };
}

function pageArgs({ key, link }: Shown, title: string, lines: string[]): string[] {
  return ["--key", key, `--title=${redactSecrets(title)}`, `--description=${redactSecrets([...lines, `Open in Slack: ${link}`].join("\n"))}`, "--source-url", link];
}

function needsYou(shown: Shown, minutes: number): string[] {
  const told = shown.said === undefined ? [] : [`"${shortened(shown.said)}"`, "", `Why: ${shown.why}`];
  return pageArgs(shown, `Mention in ${shown.where}`, [`From: ${shown.who}`, ...told, `No reply from you for ${minutes} min.`]);
}

function couldNotJudge(shown: Shown, minutes: number): string[] {
  return pageArgs(shown, `Pager could not judge a mention in ${shown.where}`, [`${shown.who} mentioned you, and too few checks of it answered at +${minutes} min, so read it yourself.`]);
}

const permalinkOf = (mention: Tracked) => `https://slack.com/archives/${mention.channel}/p${mention.ts.replace(".", "")}${mention.threadTs ? `?thread_ts=${mention.threadTs}&cid=${mention.channel}` : ""}`;

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
const slackCode = (error: unknown) => /^slack (\w+): (?:execution_failed: )?([a-z_]+)/.exec(messageOf(error));
const gone = new Set(["channel_not_found", "not_in_channel", "thread_not_found", "message_not_found", "is_archived"]);
const fromSlack = (error: unknown) => error instanceof SearchFailure || (error as Error)?.name === "TimeoutError" || /^(Cannot reach the MCP gateway|The MCP gateway|slack \w+:) /.test(messageOf(error));
const countsAsOutage = (error: unknown) => !(error instanceof StateNotSaved) && !(error instanceof AccountUnchecked) && (!!signInOf(error) || !gone.has(slackCode(error)?.[2] ?? ""));
const worstOf = (errors: unknown[]) => errors.find(signInOf) ?? errors.find(countsAsOutage) ?? errors[0];

function reasonOf(error: unknown): string {
  const code = slackCode(error);
  if (code) return `Slack answered ${code[1]} with ${code[2]}`;
  if (/^slack \w+:/.test(messageOf(error))) return `Slack answered ${/^slack (\w+):/.exec(messageOf(error))![1]} with an error the pager does not know`;
  if (fromSlack(error) || error instanceof StateNotSaved || error instanceof AccountUnchecked) return messageOf(error);
  return `the pager failed with ${(error as Error)?.name ?? "an error"}`;
}

function sessionOf(open: SlackMcp) {
  let opened: ReturnType<SlackMcp> | undefined;
  const ready = () => (opened ??= open());
  return {
    ready,
    call: async (tool: string, args: Record<string, unknown>) => (await ready()).call(tool, args),
    close: async () => void (await opened?.then((route) => route.close(), () => undefined)),
  };
}

type Note = (entry: Record<string, unknown>, line: string) => void;

class OtherAccount extends Error {}


function healthOf(note: Note) {
  let failures = 0;
  let lost = false;
  return {
    ok() {
      if (lost || failures >= outageAfter) note({ kind: "recovered" }, "mention pager: Slack reads through the MCP gateway work again");
      failures = 0;
      lost = false;
    },
    failed(error: unknown) {
      const code = signInOf(error);
      failures += 1;
      if (code && !lost) note({ kind: "sign-in-lost", code }, `mention pager: the Slack bridge lost its sign-in (${code}), so the pager cannot read Slack and pages nothing. On the hub, run: hedge mcp-gateway slack-bridge sign-in`);
      if (!code && failures === outageAfter) note({ kind: "outage", failures, error: reasonOf(error) }, `mention pager: ${failures} reads of Slack through the MCP gateway failed in a row, so the pager cannot see mentions or answers and pages nothing: ${reasonOf(error)}. On the hub, run: hedge mcp-gateway doctor`);
      lost ||= !!code;
    },
  };
}

export function mentionPager(deps: PagerDeps): Pager {
  const statePath = join(deps.stateDir, "mention-pager.json");
  const logPath = join(deps.stateDir, "mention-pager.jsonl");
  const names = new Names(deps.ownerId);
  const judge: Judge = haikuJudge({ claude: deps.claude, home: deps.home, dir: join(deps.stateDir, "mention-pager-judge") });
  const busy = new Set<string>();
  const note: Note = (entry, line) => {
    deps.log(line);
    try {
      record(entry);
    } catch (error) {
      deps.log(`mention pager: the log could not keep the last line: ${(error as Error).message}`);
    }
  };
  let otherAccount = false;
  let generation = 0;
  const health = healthOf(note);
  const search = mentionSearch({
    ownerId: deps.ownerId, ignoredUsers: deps.settings.ignoredUsers, keptFor: keepFor, stateDir: deps.stateDir, now: deps.now, track: (found) => track(found),
    polling: (now) => inPagingHours(now, deps.settings) || inPagingHours(now + searchLeadIn, deps.settings),
  });

  function readState(): State {
    try {
      const state = JSON.parse(readFileSync(statePath, "utf8")) as Partial<State> & Legacy;
      const mentions = Object.fromEntries(Object.entries(state.mentions ?? {}).filter(([, mention]: [string, unknown]) => !!mention && typeof mention === "object"));
      for (const [channel, page] of Object.entries(state.lastPage ?? {})) {
        if (typeof page?.at !== "number" || typeof page.ts !== "string") continue;
        const paged = mentions[`${channel}:${page.ts}`];
        if (paged) paged.sentAt = Math.max(paged.sentAt ?? 0, page.at);
      }
      return { mentions };
    } catch {
      return { mentions: {} };
    }
  }

  function updateState<T>(change: (state: State) => T): T {
    const state = readState();
    const result = change(state);
    saving(() => {
      mkdirSync(deps.stateDir, { recursive: true, mode: 0o700 });
      writeFileSync(`${statePath}.tmp`, `${JSON.stringify(state)}\n`, { mode: 0o600 });
      renameSync(`${statePath}.tmp`, statePath);
    });
    return result;
  }

  function record(entry: Record<string, unknown>): void {
    saving(() => {
      mkdirSync(deps.stateDir, { recursive: true, mode: 0o700 });
      appendFileSync(logPath, `${redactSecrets(JSON.stringify({ at: new Date(deps.now()).toISOString(), ...entry }))}\n`);
    });
  }

  const about = (mention: Tracked) => ({ channel: mention.channel, channelName: mention.channelName, ts: mention.ts, ...(mention.permalink ? { permalink: mention.permalink } : {}), ...(mention.author ? { author: mention.author } : {}) });
  const keyOf = (mention: Tracked) => `${mention.channel}:${mention.ts}`;
  const stored = (mention: Tracked): Tracked | undefined => readState().mentions[keyOf(mention)];
  const change = (mention: Tracked, fields: Partial<Tracked>) => updateState((state) => void Object.assign(state.mentions[keyOf(mention)] ?? {}, fields));
  const awaitsResolve = (mention: Tracked) => !!mention.pageTried && mention.answered !== undefined && !mention.resolved;
  const listed = (list: string[], mention: { channel: string; channelName: string }) => list.includes(mention.channelName) || list.includes(mention.channel);
  const ignored = (channel: string, name: string) => listed(deps.settings.ignoredChannels, { channel, channelName: name });
  const alertChannel = (mention: Tracked) => listed(deps.settings.alertChannels, mention);
  const dueAt = (mention: Tracked, checkpoint: number) => Number(mention.ts) * 1000 + checkpoint * minute;
  const answerDue = (mention: Tracked) => !!mention.pageTried && deps.now() - (mention.checkedAt ?? 0) >= answerEvery;
  const checkpointDue = (mention: Tracked) => !mention.paged && judgedAt.some((checkpoint) => !mention.done.includes(checkpoint) && deps.now() >= dueAt(mention, checkpoint));
  const unfinished = (mention: Tracked) => !mention.finished && !awaitsResolve(mention);
  const readsNow = (mention: Tracked) => unfinished(mention) && !busy.has(mention.channel) && (answerDue(mention) || checkpointDue(mention));

  function track(found: Found[]): void {
    const fresh = found.filter((hit) => deps.now() - Number(hit.ts) * 1000 <= keepFor);
    const added = updateState((state) => fresh.flatMap((hit) => {
      const key = `${hit.channel}:${hit.ts}`;
      if (state.mentions[key] || ignored(hit.channel, hit.label)) return [];
      return [(state.mentions[key] = {
        channel: hit.channel, ts: hit.ts, ...(hit.threadTs ? { threadTs: hit.threadTs } : {}), user: hit.author, channelName: hit.label || (hit.channel.startsWith("D") ? "direct message" : hit.channel),
        permalink: hit.permalink, ...(hit.private ? { private: true as const } : {}), done: [],
      })];
    }));
    for (const mention of added) record({ kind: "mention", ...about(mention) });
  }

  function answered(mention: Tracked, at: number): void {
    const first = updateState((state) => {
      const entry = state.mentions[keyOf(mention)];
      if (!entry || entry.answered !== undefined) return false;
      entry.answered = at;
      if (!entry.pageTried) entry.finished = true;
      return true;
    });
    if (first) record({ kind: "answered", ...about(mention), minutes: Number(((at - Number(mention.ts)) / 60).toFixed(1)) });
  }

  async function resolve(mention: Tracked): Promise<void> {
    const resolved = await deps.page(["--key", pageKey(mention), "--resolve"]);
    record({ kind: "resolved", ...about(mention), code: resolved.code, output: resolved.output });
    if (resolved.code === 0) change(mention, { resolved: true, finished: true });
  }

  async function ownerAnswer(slack: SlackReads, mention: Tracked): Promise<number | undefined> {
    const posted = (messages: Said[]) => messages.filter((message) => message.user === deps.ownerId).map((message) => message.ts);
    const reads = [
      () => slack.postedBy(deps.ownerId, mention.channel, Math.floor(Number(mention.ts))),
      () => slack.channel(mention.channel, mention.ts, String(deps.now() / 1000 + readsLast), { most: 1 }).then((read) => posted(read.messages)),
      () => slack.thread(mention.channel, mention.threadTs ?? mention.ts).then(posted),
    ];
    const settled: Array<{ ok: string[] } | { error: unknown }> = [];
    for (const read of reads) settled.push(await read().then((ok) => ({ ok }), (error: unknown) => ({ error })));
    const until = deps.now() / 1000;
    const times = settled.flatMap((read) => ("ok" in read ? read.ok : [])).map(Number).filter((ts) => ts > Number(mention.ts) && ts <= until);
    const errors = settled.flatMap((read) => ("error" in read ? [read.error] : []));
    const lost = errors.find(signInOf);
    if (times.length && lost) answered(mention, Math.min(...times));
    if (times.length && !lost) return Math.min(...times);
    if (errors.length) throw worstOf(errors);
    return undefined;
  }

  function heldBack(mentions: Record<string, Tracked>, mention: Tracked): Held | undefined {
    const within = (span: number) => Object.values(mentions).filter((other) => other.sentAt !== undefined && keyOf(other) !== keyOf(mention) && deps.now() - other.sentAt < span);
    const sameChannel = within(dedupeFor).find((other) => other.channel === mention.channel && other.user === mention.user);
    if (sameChannel) return { by: "author-in-channel", after: sameChannel.ts };
    const sameAuthor = within(hour).find((other) => other.user === mention.user);
    if (sameAuthor) return { by: "author", after: sameAuthor.ts };
    const lastHour = within(hour);
    return lastHour.length >= pagesPerHour ? { by: "hour", after: lastHour.at(-1)!.ts } : undefined;
  }

  function claim(mention: Tracked): Held | "quiet" | "untracked" | undefined {
    return updateState((state) => {
      const entry = state.mentions[keyOf(mention)];
      if (!entry) return "untracked";
      const held = heldBack(state.mentions, mention);
      if (held) return held;
      if (!inPagingHours(deps.now(), deps.settings)) return "quiet";
      Object.assign(entry, { pageTried: true, sentAt: deps.now() });
      return undefined;
    });
  }

  async function sendPage(mention: Tracked, checkpoint: number, kind: "needs-you" | "could-not-judge", args: string[]): Promise<Step> {
    const held = claim(mention);
    if (held === "untracked") return "finished";
    if (held === "quiet") return record({ kind: "quiet", ...about(mention), checkpoint, page: kind }), "next";
    if (held) return record({ kind: "suppressed", ...about(mention), checkpoint, page: kind, ...held }), "next";
    const sent = await deps.page(args);
    record({ kind: "paged", ...about(mention), checkpoint, page: kind, code: sent.code, output: sent.output });
    deps.log(redactSecrets(`mention pager: paged (${sent.code}) for ${mention.permalink}: ${sent.output}`));
    if (sent.code !== 0) return "next";
    updateState((state) => {
      const entry = state.mentions[`${mention.channel}:${mention.ts}`];
      if (entry) entry.paged = true;
    });
    return "next";
  }

  async function checkAt(slack: Reads, mention: Tracked, checkpoint: number): Promise<Step> {
    if (mention.channelName === mention.channel && !mention.private && !mention.pageTried) return record({ kind: "unnamed", ...about(mention) }), "finished";
    if (!mention.author || mention.author === mention.user) mention.author = await names.of(slack, mention.user);
    mention.permalink ??= permalinkOf(mention);
    change(mention, { author: mention.author, permalink: mention.permalink });
    const posted = await ownerAnswer(slack, mention);
    if (posted !== undefined) answered(mention, posted);
    if (mention.paged || posted !== undefined) return posted === undefined ? "next" : "finished";
    if (deps.now() > dueAt(mention, checkpoint) + lateBy) return record({ kind: "late", ...about(mention), checkpoint }), "next";
    const { githubLogin: login, githubRepo: repo } = deps.settings;
    const factsFor = login && repo ? (visible: string) => prFacts({ login, repo, gh: deps.gh, stateDir: deps.stateDir, now: deps.now, log: deps.log }, visible) : undefined;
    const { prompt, excerpt, recipientMinutes } = await renderMention(slack, mention, checkpoint, names, factsFor);
    if (!slack.intact()) throw new AccountUnchecked(lostThisMinute);
    const calls: Call[] = await judge(redactSecrets(prompt), (failure, attempt) => {
      record({ kind: "failure", ...about(mention), checkpoint, attempt, ...failure });
      return slack.intact();
    });
    if (!slack.intact()) throw new AccountUnchecked(lostThisMinute);
    const verdicts = calls.filter((call): call is Verdict => !isFailure(call));
    const overruled = verdicts.filter((call) => !call.page && call.recipient_answered && call.page_if_unanswered && !recipientMinutes.includes(minuteOf(call.recipient_answer_at) || "none"));
    const pages = verdicts.filter((call) => call.page || overruled.includes(call));
    record({ kind: "check", ...about(mention), checkpoint, votes: pages.length, ...(overruled.length ? { overruled: overruled.length } : {}), calls });
    const paging = pages.length >= votesToPage;
    if (!paging) {
      if (verdicts.length >= votesToPage) return "next";
      record({ kind: "unjudged", ...about(mention), checkpoint });
      deps.log(`mention pager: too few checks answered at +${checkpoint} for ${mention.permalink}`);
      if (!alertChannel(mention)) return "next";
    }
    const since = await ownerAnswer(slack, mention);
    if (since !== undefined) answered(mention, since);
    if (since !== undefined || stored(mention)?.answered !== undefined) return "finished";
    if (!slack.intact()) throw new AccountUnchecked(lostThisMinute);
    return paging
      ? sendPage(mention, checkpoint, "needs-you", needsYou(shownOf(mention, redactSecrets(excerpt), pages.find((call) => call.page)?.reason ?? overruledWhy), checkpoint))
      : sendPage(mention, checkpoint, "could-not-judge", couldNotJudge(shownOf(mention), checkpoint));
  }

  async function watchAnswer(slack: SlackReads, mention: Tracked): Promise<boolean> {
    if (!answerDue(mention)) return false;
    change(mention, { checkedAt: deps.now() });
    const posted = await ownerAnswer(slack, mention).catch(async (error: unknown) => {
      const latest = stored(mention);
      if (latest && awaitsResolve(latest)) await resolve(latest);
      throw error;
    });
    health.ok();
    if (posted === undefined) return false;
    answered(mention, posted);
    await resolve(mention);
    return true;
  }

  function failed(mention: Tracked, error: unknown, checkpoint?: number): void {
    if (countsAsOutage(error)) health.failed(error);
    note({ kind: "error", ...about(mention), ...(checkpoint ? { checkpoint } : {}), error: reasonOf(error) }, `mention pager: ${keyOf(mention)}${checkpoint ? ` at +${checkpoint}` : ""}: ${reasonOf(error)}`);
  }

  async function checkMention(slack: Reads, key: string, mention: Tracked): Promise<void> {
    if (awaitsResolve(mention)) return resolve(mention);
    if (mention.pageTried && ((await watchAnswer(slack, mention).catch((error) => failed(mention, error))) || mention.paged)) return;
    for (const checkpoint of judgedAt) {
      if (mention.done.includes(checkpoint) || deps.now() < dueAt(mention, checkpoint)) continue;
      const step = await checkAt(slack, mention, checkpoint).then((step) => (health.ok(), step), (error): Step => {
        failed(mention, error, checkpoint);
        return deps.now() <= dueAt(mention, checkpoint) + lateBy ? "retry" : "next";
      });
      if (step === "retry") return;
      const current = updateState((state) => {
        const entry = state.mentions[key];
        if (!entry) return undefined;
        entry.done.push(checkpoint);
        if (step === "finished" || (checkpoint === judgedAt.at(-1) && !entry.pageTried)) entry.finished = true;
        return entry;
      });
      if (current && awaitsResolve(current)) return resolve(current);
      if (!current || current.finished) return;
      Object.assign(mention, current);
    }
  }

  async function sameAccount(slack: SlackReads): Promise<void> {
    const mine = generation;
    const caller = await slack.caller();
    if (caller !== deps.ownerId) {
      generation++;
      if (!otherAccount) note({ kind: "other-account" }, "mention pager: the Slack bridge is signed in as another Slack account than the pager's owner, so the pager reads nothing and pages nothing. On the hub, sign the Slack bridge in again as the owner: hedge mcp-gateway slack-bridge sign-in");
      otherAccount = true;
      throw new OtherAccount();
    }
    if (generation !== mine) throw new AccountUnchecked(lostThisMinute);
    if (otherAccount) note({ kind: "owner-account" }, "mention pager: the Slack bridge is signed in as the owner again, so the pager reads Slack again");
    otherAccount = false;
  }

  async function checkedAccount(slack: SlackReads): Promise<boolean> {
    try {
      await sameAccount(slack);
      return true;
    } catch (error) {
      return refused(error);
    }
  }

  async function refused(refusal: unknown): Promise<boolean> {
    if (refusal instanceof OtherAccount || refusal instanceof AccountUnchecked) return false;
    if (signInOf(refusal)) generation++;
    if (countsAsOutage(refusal)) health.failed(refusal);
    note({ kind: "account-check-failed", error: reasonOf(refusal) }, `mention pager: the pager could not check which Slack account the bridge is signed in as, so it reads nothing now: ${reasonOf(refusal)}`);
    return false;
  }

  function guarded(session: Session, mine: number) {
    let lost = false;
    const intact = () => !lost && generation === mine;
    const call = async (tool: string, args: Record<string, unknown>) => {
      if (!intact()) throw new AccountUnchecked(lostThisMinute);
      try {
        const response = await session.call(tool, args);
        if (!intact()) throw new AccountUnchecked(lostThisMinute);
        return response;
      } catch (error) {
        if (signInOf(error) && !lost) {
          lost = true;
          generation++;
        }
        throw error;
      }
    };
    return { ...session, call, intact };
  }

  async function searched(session: ReturnType<typeof guarded>, at: number): Promise<void> {
    const ran = await search(session, at).catch((error: unknown) => {
      if (countsAsOutage(error)) health.failed(error);
      note({ kind: "search-failed", error: reasonOf(error) }, `mention pager: the mention search failed: ${reasonOf(error)}`);
      return false;
    });
    if (ran) health.ok();
  }

  async function eachChannel(entries: Array<[string, Tracked]>, each: (key: string, mention: Tracked) => Promise<void>): Promise<void> {
    const channels = [...new Set(entries.map(([, mention]) => mention.channel))].filter((channel) => !busy.has(channel));
    await Promise.all(channels.map(async (channel) => {
      busy.add(channel);
      try {
        for (const [key, mention] of entries) if (mention.channel === channel) await each(key, mention);
      } finally {
        busy.delete(channel);
      }
    }));
  }

  return {
    async check() {
      const mine = generation;
      const at = deps.now();
      updateState((state) => {
        for (const [key, mention] of Object.entries(state.mentions)) if (deps.now() - Number(mention.ts) * 1000 > keepFor) delete state.mentions[key];
      });
      await eachChannel(Object.entries(readState().mentions).filter(([, mention]) => awaitsResolve(mention)), (_, mention) => resolve(mention));
      if (generation !== mine || (!search.due(at) && !Object.values(readState().mentions).some(readsNow))) return;
      const session = sessionOf(deps.slackMcp);
      try {
        if (!(await checkedAccount(slackReads(session)))) return;
        const reads = guarded(session, mine);
        const slack = { ...slackReads(reads), intact: reads.intact };
        await searched(reads, at);
        await eachChannel(Object.entries(readState().mentions).filter(([, mention]) => unfinished(mention)), (key, mention) => checkMention(slack, key, mention));
      } finally {
        await session.close();
      }
    },
  };
}
