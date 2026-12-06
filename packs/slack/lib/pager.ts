import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { prFacts } from "./pager-facts.ts";
import { haikuJudge, isFailure, type Call, type Judge } from "./pager-judge.ts";
import { redactSecrets } from "../../base/hooks/secret-guard.ts";
import { Names, renderMention, type SlackMessage } from "./pager-render.ts";
import type { SlackMcp } from "./pager-search.ts";
import { mentionShadow } from "./pager-shadow.ts";
import type { SlackApi } from "./slack.ts";

export type PagerSettings = { timeZone: string; from: number; until: number; ignoredUsers: string[]; ignoredChannels: string[]; githubLogin: string; githubRepo: string };
export type Page = (args: string[]) => Promise<{ code: number; output: string }>;
export type PagerDeps = { ownerId: string; settings: PagerSettings; stateDir: string; home: string; slack: SlackApi; now: () => number; log: (line: string) => void; page: Page; claude?: string; gh?: string; slackMcp?: SlackMcp };
export type Pager = { onEvent(event: Record<string, any>): Promise<void>; check(): Promise<void> };

type Tracked = { channel: string; ts: string; threadTs?: string; user: string; channelName: string; author?: string; permalink?: string; done: number[]; private?: true; pageTried?: true; paged?: true; checkedAt?: number; answered?: number; resolved?: true; finished?: true };
type State = { mentions: Record<string, Tracked>; lastPage: Record<string, { at: number; ts: string }> };
type Step = "next" | "finished";

const minute = 60_000;
const judgedAt = [5, 15, 30];
const answerLastAt = 60;
const keepFor = 3 * 86_400_000;
const dedupeFor = 3 * 3_600_000;
const votesToPage = 2;
const lateBy = 5 * minute;
const answerEvery = 30 * minute;
const searchLeadIn = 15 * minute;
const humanPosts = [undefined, "thread_broadcast", "file_share", "me_message"];
const alertWords = new Set(["alert", "alerts", "security", "incident", "incidents"]);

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

const isAlertChannel = (name: string) => name.startsWith("inc-") || name.split(/[-_]/).some((word) => alertWords.has(word));

export function inPagingHours(now: number, { timeZone, from, until }: Pick<PagerSettings, "timeZone" | "from" | "until">): boolean {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone, weekday: "short", hour: "2-digit", hourCycle: "h23" }).formatToParts(new Date(now));
  const weekday = parts.find((part) => part.type === "weekday")?.value ?? "";
  const hour = Number(parts.find((part) => part.type === "hour")?.value);
  return !["Sat", "Sun"].includes(weekday) && hour >= from && hour < until;
}

export function mentionOf(event: Record<string, any>, ownerId: string, ignoredUsers: string[]) {
  if (event.type !== "message" || !humanPosts.includes(event.subtype)) return undefined;
  if (event.bot_id || typeof event.user !== "string" || event.user === ownerId || ignoredUsers.includes(event.user)) return undefined;
  if (!String(event.text ?? "").includes(`<@${ownerId}>`) && !String(event.text ?? "").includes(`<@${ownerId}|`)) return undefined;
  const threadTs = event.thread_ts && event.thread_ts !== event.ts ? String(event.thread_ts) : undefined;
  return { channel: String(event.channel), ts: String(event.ts), ...(threadTs ? { threadTs } : {}), user: event.user, channelType: event.channel_type as string | undefined };
}

const pageKey = (mention: Tracked) => `mention:${mention.channel}:${mention.ts}`;
const shortened = (text: string) => (text.length > 300 ? `${text.slice(0, 297)}...` : text);

const whereOf = (mention: Tracked) => (mention.private ? "a private conversation" : `#${mention.channelName}`);

function needsYou(mention: Tracked, excerpt: string, reason: string, minutes: number): string[] {
  const told = mention.private ? [] : [`"${shortened(excerpt)}"`, "", `Why: ${reason}`];
  const description = [...told, `No reply from you for ${minutes} min.`, `Open in Slack: ${mention.permalink}`].join("\n");
  return ["--key", pageKey(mention), `--title=${redactSecrets(`${mention.author} needs you in ${whereOf(mention)}`)}`, `--description=${redactSecrets(description)}`, "--source-url", mention.permalink!];
}

function couldNotJudge(mention: Tracked, minutes: number): string[] {
  const description = [`${mention.author} mentioned you, and too few checks of it answered at +${minutes} min, so read it yourself.`, `Open in Slack: ${mention.permalink}`].join("\n");
  return ["--key", pageKey(mention), `--title=${redactSecrets(`Pager could not judge a mention in ${whereOf(mention)}`)}`, `--description=${redactSecrets(description)}`, "--source-url", mention.permalink!];
}

export function mentionPager(deps: PagerDeps): Pager {
  const statePath = join(deps.stateDir, "mention-pager.json");
  const logPath = join(deps.stateDir, "mention-pager.jsonl");
  const names = new Names(deps.slack, deps.ownerId);
  const judge: Judge = haikuJudge({ claude: deps.claude, home: deps.home, dir: join(deps.stateDir, "mention-pager-judge") });
  const busy = new Set<string>();
  const sending = new Set<string>();
  const searchInShadow = deps.slackMcp && mentionShadow({
    ownerId: deps.ownerId, ignoredUsers: deps.settings.ignoredUsers, keptFor: keepFor, stateDir: deps.stateDir, slackMcp: deps.slackMcp, now: deps.now, log: deps.log, record: (entry) => record(entry),
    polling: (now) => inPagingHours(now, deps.settings) || inPagingHours(now + searchLeadIn, deps.settings),
    ignored: (found) => ignored(found.channel, found.label),
  });

  function readState(): State {
    try {
      const state = JSON.parse(readFileSync(statePath, "utf8")) as Partial<State>;
      return { mentions: state.mentions ?? {}, lastPage: state.lastPage ?? {} };
    } catch {
      return { mentions: {}, lastPage: {} };
    }
  }

  function updateState<T>(change: (state: State) => T): T {
    const state = readState();
    const result = change(state);
    mkdirSync(deps.stateDir, { recursive: true, mode: 0o700 });
    writeFileSync(`${statePath}.tmp`, `${JSON.stringify(state)}\n`, { mode: 0o600 });
    renameSync(`${statePath}.tmp`, statePath);
    return result;
  }

  function record(entry: Record<string, unknown>): void {
    mkdirSync(deps.stateDir, { recursive: true, mode: 0o700 });
    appendFileSync(logPath, `${redactSecrets(JSON.stringify({ at: new Date(deps.now()).toISOString(), ...entry }))}\n`);
  }

  const about = (mention: Tracked) => ({ channel: mention.channel, channelName: mention.channelName, ts: mention.ts, ...(mention.permalink ? { permalink: mention.permalink } : {}), ...(mention.author ? { author: mention.author } : {}) });
  const keyOf = (mention: Tracked) => `${mention.channel}:${mention.ts}`;
  const change = (mention: Tracked, fields: Partial<Tracked>) => updateState((state) => void Object.assign(state.mentions[keyOf(mention)] ?? {}, fields));
  const awaitsResolve = (mention: Tracked) => !!mention.pageTried && mention.answered !== undefined && !mention.resolved;
  const ignored = (channel: string, name: string) => deps.settings.ignoredChannels.includes(name) || deps.settings.ignoredChannels.includes(channel);

  async function channelName(channel: string, channelType?: string): Promise<string> {
    if (channelType === "im") return "direct message";
    const name = await deps.slack("conversations.info", { channel }).then((result) => result.channel?.name as string | undefined, (error: Error) => void deps.log(`mention pager: no name for ${channel}: ${error.message}`));
    return name ?? channel;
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

  async function ownerAnswer(mention: Tracked): Promise<number | undefined> {
    const until = deps.now() / 1000;
    const posted = (messages: SlackMessage[]) => messages.filter((message) => message.user === deps.ownerId && Number(message.ts) > Number(mention.ts) && Number(message.ts) <= until).map((message) => Number(message.ts));
    const threadTs = mention.threadTs ?? mention.ts;
    const replies = async (ts: string) => posted((await deps.slack("conversations.replies", { channel: mention.channel, ts, oldest: mention.ts, limit: "200" })).messages ?? []);
    const times = await replies(threadTs);
    const history = ((await deps.slack("conversations.history", { channel: mention.channel, oldest: String(Number(mention.ts) - 86_400), latest: String(until), limit: "200" })).messages ?? []) as SlackMessage[];
    times.push(...posted(history));
    for (const parent of history.filter((message) => message.ts !== threadTs && Number(message.latest_reply ?? 0) > Number(mention.ts)).slice(0, 20)) times.push(...(await replies(parent.ts)));
    return times.length ? Math.min(...times) : undefined;
  }

  async function sendPage(mention: Tracked, checkpoint: number, kind: "needs-you" | "could-not-judge", args: string[]): Promise<Step> {
    const last = readState().lastPage[mention.channel];
    if (last && last.ts !== mention.ts && deps.now() - last.at < dedupeFor) return record({ kind: "suppressed", ...about(mention), checkpoint, page: kind, after: last.ts }), "next";
    if (!inPagingHours(deps.now(), deps.settings)) return record({ kind: "quiet", ...about(mention), checkpoint, page: kind }), "next";
    change(mention, { pageTried: true });
    sending.add(keyOf(mention));
    const sent = await deps.page(args).finally(() => sending.delete(keyOf(mention)));
    record({ kind: "paged", ...about(mention), checkpoint, page: kind, code: sent.code, output: sent.output });
    deps.log(redactSecrets(`mention pager: paged (${sent.code}) for ${mention.permalink}: ${sent.output}`));
    if (sent.code !== 0) return "next";
    updateState((state) => {
      state.lastPage[mention.channel] = { at: deps.now(), ts: mention.ts };
      const entry = state.mentions[`${mention.channel}:${mention.ts}`];
      if (entry) entry.paged = true;
    });
    return "next";
  }

  async function checkAt(mention: Tracked, checkpoint: number): Promise<Step> {
    mention.author ??= await names.of(mention.user);
    mention.permalink ??= String((await deps.slack("chat.getPermalink", { channel: mention.channel, message_ts: mention.ts })).permalink);
    change(mention, { author: mention.author, permalink: mention.permalink });
    if (mention.channelName === mention.channel && !mention.pageTried) {
      mention.channelName = await channelName(mention.channel);
      change(mention, { channelName: mention.channelName });
      if (ignored(mention.channel, mention.channelName)) return record({ kind: "ignored", ...about(mention) }), "finished";
    }
    const posted = await ownerAnswer(mention);
    if (posted !== undefined) answered(mention, posted);
    if (mention.paged || checkpoint === answerLastAt || posted !== undefined) return posted === undefined ? "next" : "finished";
    if (deps.now() > Number(mention.ts) * 1000 + checkpoint * minute + lateBy) return record({ kind: "late", ...about(mention), checkpoint }), "next";
    const { githubLogin: login, githubRepo: repo } = deps.settings;
    const factsFor = login && repo ? (visible: string) => prFacts({ login, repo, gh: deps.gh, stateDir: deps.stateDir, now: deps.now, log: deps.log }, visible) : undefined;
    const { prompt, excerpt } = await renderMention(deps.slack, mention, checkpoint, names, factsFor);
    const calls: Call[] = await judge(redactSecrets(prompt), (failure, attempt) => record({ kind: "failure", ...about(mention), checkpoint, attempt, ...failure }));
    const pages = calls.filter((call) => !isFailure(call) && call.page);
    record({ kind: "check", ...about(mention), checkpoint, votes: pages.length, calls });
    const paging = pages.length >= votesToPage;
    if (!paging) {
      if (calls.filter((call) => !isFailure(call)).length >= votesToPage) return "next";
      record({ kind: "unjudged", ...about(mention), checkpoint });
      deps.log(`mention pager: too few checks answered at +${checkpoint} for ${mention.permalink}`);
      if (!isAlertChannel(mention.channelName)) return "next";
    }
    const since = await ownerAnswer(mention).catch((error: Error) => void deps.log(`mention pager: no answer read before the page: ${error.message}`));
    if (since !== undefined) answered(mention, since);
    if (since !== undefined || readState().mentions[keyOf(mention)]?.answered !== undefined) return "finished";
    return paging
      ? sendPage(mention, checkpoint, "needs-you", needsYou(mention, redactSecrets(excerpt), (pages[0] as { reason: string }).reason, checkpoint))
      : sendPage(mention, checkpoint, "could-not-judge", couldNotJudge(mention, checkpoint));
  }

  async function watchAnswer(mention: Tracked): Promise<void> {
    if (deps.now() - (mention.checkedAt ?? 0) < answerEvery) return;
    change(mention, { checkedAt: deps.now() });
    const posted = await ownerAnswer(mention);
    if (posted === undefined) return;
    answered(mention, posted);
    await resolve(mention);
  }

  async function checkMention(key: string, mention: Tracked): Promise<void> {
    if (awaitsResolve(mention)) return resolve(mention);
    if (mention.pageTried && mention.done.includes(answerLastAt)) return watchAnswer(mention).catch((error: Error) => deps.log(`mention pager: ${key}: ${error.message}`));
    for (const checkpoint of [...judgedAt, answerLastAt]) {
      if (mention.done.includes(checkpoint) || deps.now() < Number(mention.ts) * 1000 + checkpoint * minute) continue;
      const step = await checkAt(mention, checkpoint).catch((error: Error): Step => {
        record({ kind: "error", ...about(mention), checkpoint, error: error.message });
        deps.log(`mention pager: ${key} at +${checkpoint}: ${error.message}`);
        return "next";
      });
      const current = updateState((state) => {
        const entry = state.mentions[key];
        if (!entry) return undefined;
        entry.done.push(checkpoint);
        if (checkpoint === answerLastAt) entry.checkedAt = deps.now();
        if (step === "finished" || (checkpoint === judgedAt.at(-1) && !entry.pageTried)) entry.finished = true;
        return entry;
      });
      if (current && awaitsResolve(current)) return resolve(current);
      if (!current || current.finished) return;
      Object.assign(mention, current);
    }
  }

  return {
    async onEvent(event) {
      if (event.type === "message" && event.user === deps.ownerId && humanPosts.includes(event.subtype)) {
        const open = Object.values(readState().mentions).filter((mention) => mention.channel === event.channel && Number(mention.ts) < Number(event.ts) && mention.answered === undefined);
        for (const mention of open) answered(mention, Number(event.ts));
        await Promise.all(open.filter((mention) => mention.pageTried && !sending.has(keyOf(mention))).map(resolve));
        return;
      }
      const found = mentionOf(event, deps.ownerId, deps.settings.ignoredUsers);
      if (!found) return;
      const key = `${found.channel}:${found.ts}`;
      if (readState().mentions[key]) return;
      const name = await channelName(found.channel, found.channelType);
      if (ignored(found.channel, name)) return;
      const { channelType, ...mention } = found;
      const hidden = ["group", "im", "mpim"].includes(channelType ?? "") ? { private: true as const } : {};
      const added = updateState((state): Tracked | undefined => (state.mentions[key] ? undefined : (state.mentions[key] = { ...mention, ...hidden, channelName: name, done: [] })));
      if (added) record({ kind: "mention", ...about(added), author: await names.of(found.user) });
    },
    async check() {
      updateState((state) => {
        for (const [key, mention] of Object.entries(state.mentions)) if (deps.now() - Number(mention.ts) * 1000 > keepFor) delete state.mentions[key];
      });
      const open = Object.entries(readState().mentions).filter(([, mention]) => !mention.finished || awaitsResolve(mention));
      const channels = [...new Set(open.map(([, mention]) => mention.channel))].filter((channel) => !busy.has(channel));
      const shadow = searchInShadow?.(() => Object.values(readState().mentions).filter((mention) => !ignored(mention.channel, mention.channelName)));
      await Promise.all([shadow, ...channels.map(async (channel) => {
        busy.add(channel);
        try {
          for (const [key, mention] of open) if (mention.channel === channel) await checkMention(key, mention);
        } finally {
          busy.delete(channel);
        }
      })]);
    },
  };
}
