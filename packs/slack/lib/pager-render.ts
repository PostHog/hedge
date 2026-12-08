import { prFactLines, type PrFacts } from "./pager-facts.ts";
import { redactSecrets } from "../../base/hooks/secret-guard.ts";
import { stopsReads, type Said, type SlackReads } from "./slack-read.ts";

export type FactsFor = (visible: string) => Promise<PrFacts>;
export type Mentioned = { channel: string; ts: string; threadTs?: string; channelName: string };
export type Recipient = { id: string; name: string; title: string };
type Line = { author: string; authorId?: string; ts: string; text: string };
type Conversation = { recipient: Recipient; channelName: string; ts: string; threadReply: boolean; head: Line[]; before: Line[]; after: Line[]; mentionText: string };

const byTs = (a: Said, b: Said) => Number(a.ts) - Number(b.ts);
const shown = (messages: Said[]) => messages.filter((message) => !/^<@[UW][A-Z0-9]+(?:\|[^>]*)?> has (?:joined|left) the channel$/.test(message.text));

const unlessReadsStop = <T>(fallback: T) => (error: unknown): T => {
  if (stopsReads(error)) throw error;
  return fallback;
};

export class Names {
  private readonly known = new Map<string, string>();
  private recipient?: Recipient;
  constructor(private readonly ownerId: string) {}

  async of(slack: Pick<SlackReads, "profile">, user: string): Promise<string | undefined> {
    if (!this.known.has(user)) {
      const profile = await slack.profile(user).catch(unlessReadsStop(undefined));
      if (!profile) return undefined;
      this.known.set(user, profile.name);
    }
    return this.known.get(user);
  }

  async owner(slack: Pick<SlackReads, "profile">): Promise<Recipient> {
    if (this.recipient) return this.recipient;
    const profile = await slack.profile(this.ownerId).catch(unlessReadsStop(undefined));
    const recipient = { id: this.ownerId, name: profile?.name ?? this.ownerId, title: profile?.title ?? "" };
    if (profile) this.recipient = recipient;
    return recipient;
  }
}

async function around(slack: SlackReads, mention: Mentioned, until: number): Promise<{ before: Said[]; after: Said[] }> {
  if (mention.threadTs) {
    const thread = shown(await slack.thread(mention.channel, mention.threadTs));
    return { before: thread.filter((message) => Number(message.ts) <= Number(mention.ts)).slice(-25), after: thread.filter((message) => Number(message.ts) > Number(mention.ts)) };
  }
  const own = await slack.thread(mention.channel, mention.ts);
  const earlier = (await slack.channel(mention.channel, String(Number(mention.ts) - 3 * 3600), mention.ts, { limit: 15, most: 1 })).messages;
  const channel = (await slack.channel(mention.channel, mention.ts, String(until))).messages;
  const all = [...new Map(shown([...earlier, ...own, ...channel]).map((message) => [message.ts, message])).values()].sort(byTs);
  return { before: all.filter((message) => Number(message.ts) <= Number(mention.ts)).slice(-25), after: all.filter((message) => Number(message.ts) > Number(mention.ts)) };
}

async function incidentHead(slack: SlackReads, mention: Mentioned): Promise<Said[]> {
  if (!mention.channelName.startsWith("inc-")) return [];
  const date = /^inc-(\d{4}-\d{2}-\d{2})/.exec(mention.channelName)?.[1];
  const oldest = date ? String(Date.parse(`${date}T00:00:00Z`) / 1000 - 86_400) : "0";
  const read = await slack.channel(mention.channel, oldest, mention.ts, { limit: 100, most: 10 });
  if (!read.complete) return [];
  return shown(read.messages).slice(0, 8).filter((message) => Number(message.ts) < Number(mention.ts));
}

function clean(text: string): string {
  return text
    .replace(/<@([UW]\w+)\|([^>]+)>/g, "@$2")
    .replace(/<@([UW]\w+)>/g, "@$1")
    .replace(/<!subteam\^\w+\|?([^>]*)>/g, (_, label: string) => `@${label || "group"}`)
    .replace(/<(https?:\/\/[^|>]+)\|([^>]+)>/g, "$2 ($1)")
    .slice(0, 1500);
}

const oneLine = (text: string) => text.trim().replace(/\s*[\n\r\v\f\u0085\u2028\u2029]\s*/g, " / ");

function tagOf(message: Line, recipient: Recipient): string {
  if (message.authorId === recipient.id) return "(recipient)";
  return message.authorId ? `(other, ${message.authorId})` : "(other)";
}

async function conversation(slack: SlackReads, mention: Mentioned, checkpoint: number, names: Names): Promise<Conversation> {
  const until = Number(mention.ts) + checkpoint * 60;
  const { before, after } = await around(slack, mention, until);
  const later = after.filter((message) => Number(message.ts) <= until).slice(0, 40);
  const head = await incidentHead(slack, mention).catch(unlessReadsStop<Said[]>([]));
  const line = (message: Said): Line => ({ author: message.author, authorId: message.user, ts: message.ts, text: redactSecrets(message.text) });
  return { recipient: await names.owner(slack), channelName: mention.channelName, ts: mention.ts, threadReply: !!mention.threadTs, head: head.map(line), before: before.map(line), after: later.map(line), mentionText: redactSecrets(before.find((message) => message.ts === mention.ts)?.text ?? "") };
}

export const minuteOf = (time: string) => /\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.exec(time)?.[0] ?? "";
const weekdays = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const stamp = (ts: string) => `${new Date(Number(ts) * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC`;
const fullStamp = (ts: string) => `${weekdays[new Date(Number(ts) * 1000).getUTCDay()]} ${stamp(ts)}`;

function headOf(talk: Conversation): Line[] {
  const beforeTs = new Set(talk.before.map((message) => message.ts));
  return talk.head.filter((message) => !beforeTs.has(message.ts));
}

function recipientPosts(talk: Conversation): { mine: number[]; since: number[] } {
  const by = (messages: Line[]) => messages.filter((message) => message.authorId === talk.recipient.id).map((message) => Number(message.ts));
  return { mine: by([...(talk.threadReply ? [] : headOf(talk)), ...talk.before]), since: by(talk.after) };
}

function render(talk: Conversation, checkpoint: number, facts?: PrFacts): string {
  const { recipient, ts } = talk;
  const head = headOf(talk);
  const line = (message: Line, mark = "") => `${mark}[${stamp(message.ts)}] ${tagOf(message, recipient)} ${oneLine(message.author)}: ${oneLine(clean(message.text))}`;
  const { mine, since } = recipientPosts(talk);
  return [
    `Recipient: ${recipient.name}${recipient.title ? ` (${recipient.title})` : ""}`,
    `Channel: #${talk.channelName}`,
    `Mention time: ${fullStamp(ts)}`,
    `Context: ${talk.threadReply ? "a reply inside a thread" : "a channel message; earlier channel messages shown for context"}`,
    "",
    ...(head.length ? ["--- Start of this incident channel ---", ...head.map((message) => line(message)), ""] : []),
    "--- Conversation up to and including the mention ---",
    ...talk.before.map((message) => line(message, message.ts === ts ? ">>> " : "")),
    `--- Messages in the ${checkpoint} minutes after the mention ---`,
    ...(talk.after.length ? talk.after.map((message) => line(message)) : ["(none)"]),
    "",
    `The message marked >>> is the one that @-mentions the recipient. It is now ${checkpoint} minutes later.`,
    mine.length
      ? `Fact: the recipient last posted in this conversation ${((Number(ts) - Math.max(...mine)) / 60).toFixed(0)} minutes before the mention.`
      : "Fact: the recipient has not posted in this conversation before the mention.",
    ...(facts ? prFactLines(facts, Number(ts) + checkpoint * 60) : []),
    since.length
      ? `Fact: the recipient posted ${((Math.min(...since) - Number(ts)) / 60).toFixed(0)} minutes after the mention.`
      : "Fact: the recipient has posted nothing after the mention.",
  ].join("\n");
}

export async function renderMention(slack: SlackReads, mention: Mentioned, checkpoint: number, names: Names, factsFor?: FactsFor): Promise<{ prompt: string; excerpt: string; recipientMinutes: string[] }> {
  const talk = await conversation(slack, mention, checkpoint, names);
  const facts = await factsFor?.([...talk.head, ...talk.before, ...talk.after].map((message) => message.text).join("\n"));
  const recipientMinutes = [...headOf(talk), ...talk.before, ...talk.after].filter((message) => message.authorId === talk.recipient.id).map((message) => minuteOf(stamp(message.ts)));
  return { prompt: render(talk, checkpoint, facts), excerpt: clean(talk.mentionText).replace(/\s+/g, " ").trim(), recipientMinutes };
}
