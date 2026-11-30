import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { haikuJudge, isFailure, type Call, type Judge } from "./pager-judge.ts";
import { Names, renderMention, type SlackMessage } from "./pager-render.ts";
import type { SlackApi } from "./slack.ts";

export type PagerSettings = { timeZone: string; from: number; until: number; ignoredUsers: string[]; ignoredChannels: string[] };
export type Page = (args: string[]) => Promise<{ code: number; output: string }>;
export type PagerDeps = { ownerId: string; settings: PagerSettings; stateDir: string; home: string; slack: SlackApi; now: () => number; log: (line: string) => void; page: Page; claude?: string };
export type Pager = { onEvent(event: Record<string, any>): Promise<void>; check(): Promise<void> };

type Tracked = { channel: string; ts: string; threadTs?: string; user: string; channelName: string; author?: string; permalink?: string; done: number[]; paged?: true; finished?: true };
type State = { mentions: Record<string, Tracked>; lastPage: Record<string, { at: number; ts: string }>; channels: Record<string, string> };
type Step = "next" | "finished";

const minute = 60_000;
const judgedAt = [5, 15, 30];
const answerLastAt = 60;
const keepFor = 3 * 86_400_000;
const dedupeFor = 3 * 3_600_000;
const votesToPage = 2;

export function inPagingHours(now: number, { timeZone, from, until }: Pick<PagerSettings, "timeZone" | "from" | "until">): boolean {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone, weekday: "short", hour: "2-digit", hourCycle: "h23" }).formatToParts(new Date(now));
  const weekday = parts.find((part) => part.type === "weekday")?.value ?? "";
  const hour = Number(parts.find((part) => part.type === "hour")?.value);
  return !["Sat", "Sun"].includes(weekday) && hour >= from && hour < until;
}

export function mentionOf(event: Record<string, any>, ownerId: string, ignoredUsers: string[]) {
  if (event.type !== "message" || (event.subtype !== undefined && event.subtype !== "thread_broadcast")) return undefined;
  if (event.bot_id || typeof event.user !== "string" || event.user === ownerId || ignoredUsers.includes(event.user)) return undefined;
  if (!String(event.text ?? "").includes(`<@${ownerId}>`) && !String(event.text ?? "").includes(`<@${ownerId}|`)) return undefined;
  const threadTs = event.thread_ts && event.thread_ts !== event.ts ? String(event.thread_ts) : undefined;
  return { channel: String(event.channel), ts: String(event.ts), ...(threadTs ? { threadTs } : {}), user: event.user, channelType: event.channel_type as string | undefined };
}

const pageKey = (mention: Tracked) => `mention:${mention.channel}:${mention.ts}`;
const shortened = (text: string) => (text.length > 300 ? `${text.slice(0, 297)}...` : text);

function needsYou(mention: Tracked, excerpt: string, reason: string, minutes: number): string[] {
  const description = [`"${shortened(excerpt)}"`, "", `Why: ${reason}`, `No reply from you for ${minutes} min.`, `Open in Slack: ${mention.permalink}`].join("\n");
  return ["--key", pageKey(mention), "--title", `${mention.author} needs you in #${mention.channelName}`, "--description", description, "--source-url", mention.permalink!];
}

export function mentionPager(deps: PagerDeps): Pager {
  const statePath = join(deps.stateDir, "mention-pager.json");
  const logPath = join(deps.stateDir, "mention-pager.jsonl");
  const names = new Names(deps.slack, deps.ownerId);
  const judge: Judge = haikuJudge({ claude: deps.claude, home: deps.home, dir: join(deps.stateDir, "mention-pager-judge") });
  let checking = false;

  function readState(): State {
    try {
      const state = JSON.parse(readFileSync(statePath, "utf8")) as Partial<State>;
      return { mentions: state.mentions ?? {}, lastPage: state.lastPage ?? {}, channels: state.channels ?? {} };
    } catch {
      return { mentions: {}, lastPage: {}, channels: {} };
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
    appendFileSync(logPath, `${JSON.stringify({ at: new Date(deps.now()).toISOString(), ...entry })}\n`);
  }

  const about = (mention: Tracked) => ({ channel: mention.channel, channelName: mention.channelName, ts: mention.ts, ...(mention.permalink ? { permalink: mention.permalink } : {}), ...(mention.author ? { author: mention.author } : {}) });
  const change = (mention: Tracked, fields: Partial<Tracked>) => updateState((state) => void Object.assign(state.mentions[`${mention.channel}:${mention.ts}`] ?? {}, fields));

  async function channelName(channel: string, channelType?: string): Promise<string> {
    if (channelType === "im") return "direct message";
    const known = readState().channels[channel];
    if (known) return known;
    const name = await deps.slack("conversations.info", { channel }).then((result) => result.channel?.name as string | undefined, (error: Error) => void deps.log(`mention pager: no name for ${channel}: ${error.message}`));
    if (!name) return channel;
    updateState((state) => void (state.channels[channel] = name));
    return name;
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

  async function sendPage(mention: Tracked, checkpoint: number, args: string[]): Promise<Step> {
    const last = readState().lastPage[mention.channel];
    if (last && last.ts !== mention.ts && deps.now() - last.at < dedupeFor) return record({ kind: "suppressed", ...about(mention), checkpoint, after: last.ts }), "finished";
    if (!inPagingHours(deps.now(), deps.settings)) return record({ kind: "quiet", ...about(mention), checkpoint }), "finished";
    const sent = await deps.page(args);
    record({ kind: "paged", ...about(mention), checkpoint, code: sent.code, output: sent.output });
    deps.log(`mention pager: paged (${sent.code}) for ${mention.permalink}: ${sent.output}`);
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
    const answered = await ownerAnswer(mention);
    if (answered !== undefined) {
      record({ kind: "answered", ...about(mention), minutes: Number(((answered - Number(mention.ts)) / 60).toFixed(1)) });
      if (!mention.paged) return "finished";
      const resolved = await deps.page(["--key", pageKey(mention), "--resolve"]);
      record({ kind: "resolved", ...about(mention), code: resolved.code, output: resolved.output });
      return "finished";
    }
    if (mention.paged) return "next";
    const { prompt, excerpt } = await renderMention(deps.slack, mention, checkpoint, names);
    const calls: Call[] = await judge(prompt);
    const pages = calls.filter((call) => !isFailure(call) && call.page);
    record({ kind: "check", ...about(mention), checkpoint, votes: pages.length, calls });
    return pages.length >= votesToPage ? sendPage(mention, checkpoint, needsYou(mention, excerpt, (pages[0] as { reason: string }).reason, checkpoint)) : "next";
  }

  async function checkMention(key: string, mention: Tracked): Promise<void> {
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
        if (step === "finished" || checkpoint === answerLastAt || (checkpoint === judgedAt.at(-1) && !entry.paged)) entry.finished = true;
        return entry;
      });
      if (!current || current.finished) return;
      Object.assign(mention, current);
    }
  }

  return {
    async onEvent(event) {
      const found = mentionOf(event, deps.ownerId, deps.settings.ignoredUsers);
      if (!found) return;
      const key = `${found.channel}:${found.ts}`;
      if (readState().mentions[key]) return;
      const name = await channelName(found.channel, found.channelType);
      if (deps.settings.ignoredChannels.includes(name)) return;
      const { channelType: _, ...mention } = found;
      const added = updateState((state): Tracked | undefined => (state.mentions[key] ? undefined : (state.mentions[key] = { ...mention, channelName: name, done: [] })));
      if (added) record({ kind: "mention", ...about(added), author: await names.of(found.user) });
    },
    async check() {
      if (checking) return;
      checking = true;
      try {
        updateState((state) => {
          for (const [key, mention] of Object.entries(state.mentions)) if (deps.now() - Number(mention.ts) * 1000 > keepFor) delete state.mentions[key];
        });
        for (const [key, mention] of Object.entries(readState().mentions)) if (!mention.finished) await checkMention(key, mention);
      } finally {
        checking = false;
      }
    },
  };
}
