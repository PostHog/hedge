import { prFactLines, type PrFacts } from "./pager-facts.ts";
import { redactSecrets } from "../../base/hooks/secret-guard.ts";
import type { SlackApi } from "./slack.ts";
import { readMessages } from "./trigger.ts";

export type FactsFor = (visible: string) => Promise<PrFacts>;

export type SlackMessage = {
  user?: string; ts: string; text?: string; thread_ts?: string; subtype?: string; latest_reply?: string;
  bot_profile?: { name?: string }; username?: string;
  reactions?: Array<{ name: string; count: number }>;
  files?: Array<{ id?: string; name?: string; title?: string; mimetype?: string; size?: number }>;
  blocks?: Block[];
};
type Block = { type: string; text?: { text?: string }; fields?: Array<{ text?: string }>; elements?: Inline[] };
type Inline = {
  type: string; text?: string | { text?: string }; url?: string; user_id?: string; usergroup_id?: string; channel_id?: string; name?: string; range?: string;
  style?: { bold?: boolean; italic?: boolean; code?: boolean; strike?: boolean } | string; elements?: Inline[]; offset?: number;
};
export type Mentioned = { channel: string; ts: string; threadTs?: string; channelName: string };
export type Recipient = { id: string; name: string; title: string };
type Line = { author: string; authorId?: string; ts: string; text: string };
type Conversation = { recipient: Recipient; channelName: string; ts: string; threadReply: boolean; head: Line[]; before: Line[]; after: Line[]; mentionText: string };

const byTs = (a: SlackMessage, b: SlackMessage) => Number(a.ts) - Number(b.ts);
const shown = (messages: SlackMessage[]) => messages.filter((message) => message.subtype !== "channel_join" && message.subtype !== "channel_leave" && !(message.text ?? "").includes("has joined the channel"));
const mentionedUsers = (text: string) => [...text.matchAll(/<@(U\w+)>/g)].map((match) => match[1]!);

export class Names {
  private readonly known = new Map<string, string>();
  private recipient?: Recipient;
  constructor(private readonly slack: SlackApi, private readonly ownerId: string) {}

  async of(user: string): Promise<string> {
    if (!this.known.has(user)) {
      const profile = await this.slack("users.info", { user }).then((result) => result.user, () => undefined);
      this.known.set(user, profile?.real_name || profile?.profile?.display_name || user);
    }
    return this.known.get(user)!;
  }

  shown(user: string): string | undefined {
    return this.known.get(user);
  }

  async owner(): Promise<Recipient> {
    if (this.recipient) return this.recipient;
    const profile = await this.slack("users.info", { user: this.ownerId }).then((result) => result.user, () => undefined);
    const recipient = { id: this.ownerId, name: profile?.real_name || profile?.profile?.display_name || this.ownerId, title: profile?.profile?.title ?? "" };
    if (profile) this.recipient = recipient;
    return recipient;
  }
}

const readThread = (slack: SlackApi, channel: string, threadTs: string) => readMessages(slack, channel, threadTs) as Promise<SlackMessage[]>;

async function withMention(slack: SlackApi, mention: Mentioned, parentTs: string, messages: SlackMessage[]): Promise<SlackMessage[]> {
  if (messages.some((message) => message.ts === mention.ts)) return messages;
  const page = await slack("conversations.replies", { channel: mention.channel, ts: parentTs, oldest: mention.ts, latest: mention.ts, inclusive: "true", limit: "2" });
  const own = (page.messages as SlackMessage[] | undefined)?.find((message) => message.ts === mention.ts);
  return own ? [...messages, own].sort(byTs) : messages;
}

async function around(slack: SlackApi, mention: Mentioned, until: number): Promise<{ before: SlackMessage[]; after: SlackMessage[] }> {
  if (mention.threadTs) {
    const thread = await withMention(slack, mention, mention.threadTs, shown(await readThread(slack, mention.channel, mention.threadTs)).sort(byTs));
    return { before: thread.filter((message) => Number(message.ts) <= Number(mention.ts)).slice(-25), after: thread.filter((message) => Number(message.ts) > Number(mention.ts)) };
  }
  const earlier = await withMention(slack, mention, mention.ts, shown((await slack("conversations.history", { channel: mention.channel, oldest: String(Number(mention.ts) - 3 * 3600), latest: mention.ts, inclusive: "true", limit: "15" })).messages ?? []).sort(byTs));
  const replies = shown(await readThread(slack, mention.channel, mention.ts));
  const channel = shown((await slack("conversations.history", { channel: mention.channel, oldest: mention.ts, latest: String(until), limit: "200" })).messages ?? []);
  const after = [...new Map([...replies, ...channel].map((message) => [message.ts, message])).values()].filter((message) => Number(message.ts) > Number(mention.ts)).sort(byTs);
  return { before: earlier.slice(-25), after };
}

async function incidentHead(slack: SlackApi, mention: Mentioned): Promise<SlackMessage[]> {
  if (!mention.channelName.startsWith("inc-")) return [];
  const date = /^inc-(\d{4}-\d{2}-\d{2})/.exec(mention.channelName)?.[1];
  const oldest = date ? String(Date.parse(`${date}T00:00:00Z`) / 1000 - 86_400) : undefined;
  const messages: SlackMessage[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 10; page++) {
    const result = await slack("conversations.history", { channel: mention.channel, oldest, latest: mention.ts, limit: "200", cursor });
    messages.push(...(result.messages ?? []));
    cursor = result.response_metadata?.next_cursor || undefined;
    if (!cursor) break;
  }
  if (cursor) return [];
  return shown(messages).sort(byTs).slice(0, 8).filter((message) => Number(message.ts) < Number(mention.ts));
}

function inline(element: Inline): string {
  if (element.type === "link") return element.text ? `<${element.url}|${element.text}>` : `<${element.url}>`;
  if (element.type === "user") return `<@${element.user_id}>`;
  if (element.type === "usergroup") return `<!subteam^${element.usergroup_id}>`;
  if (element.type === "channel") return `<#${element.channel_id}>`;
  if (element.type === "emoji") return `:${element.name}:`;
  if (element.type === "broadcast") return `<!${element.range}>`;
  const text = typeof element.text === "string" ? element.text : "";
  if (!text.trim()) return text;
  const style = typeof element.style === "object" ? element.style : {};
  const mark = (style.code ? "`" : "") + (style.bold ? "*" : "") + (style.italic ? "_" : "") + (style.strike ? "~" : "");
  return `${mark}${text}${[...mark].reverse().join("")}`;
}

function richText(element: Inline): string {
  const inner = (element.elements ?? []).map((child) => (child.type.startsWith("rich_text") ? richText(child) : inline(child))).join("");
  if (element.type === "rich_text_list") return (element.elements ?? []).map((item, at) => `${element.style === "ordered" ? `${(element.offset ?? 0) + at + 1}.` : "•"} ${richText(item)}`).join("\n");
  if (element.type === "rich_text_preformatted") return `\`\`\`\n${inner}\n\`\`\``;
  if (element.type === "rich_text_quote") return `> ${inner}`;
  return inner;
}

function shownText(message: SlackMessage): string {
  const parts = (message.blocks ?? []).map((block) => {
    if (block.type === "rich_text") return (block.elements ?? []).map(richText).join("\n");
    if (block.type === "section") return [block.text?.text, ...(block.fields ?? []).map((field) => field.text)].filter(Boolean).join("\n");
    if (block.type === "header") return block.text?.text ?? "";
    if (block.type === "context") return (block.elements ?? []).map((element) => (typeof element.text === "string" ? element.text : "")).join(" ");
    if (block.type === "actions") return (block.elements ?? []).filter((element) => element.type === "button").map((element) => `${typeof element.text === "object" ? element.text.text : ""} button`).join(" ");
    return "";
  }).filter(Boolean);
  const fallback = message.blocks?.some((block) => block.type === "rich_text") ? [] : [message.text ?? ""];
  return [...new Set([...fallback, ...parts])].filter(Boolean).join("\n");
}

function body(message: SlackMessage): string {
  const parts = [shownText(message)];
  if (message.reactions?.length) parts.push(`Reactions: ${message.reactions.map((reaction) => `${reaction.name} (${reaction.count})`).join(", ")}`);
  if (message.files?.length) parts.push(`Files: ${message.files.map((file) => `${file.name ?? file.title ?? "file"} (ID: ${file.id}, ${file.mimetype ?? "unknown"}, ${((file.size ?? 0) / 1024).toFixed(1)} KB)`).join(", ")}`);
  return parts.filter(Boolean).join("\n");
}

function clean(text: string, names: Names): string {
  return text
    .replace(/<@(U\w+)\|([^>]+)>/g, "@$2")
    .replace(/<@(U\w+)>/g, (_, user: string) => `@${names.shown(user) ?? user}`)
    .replace(/<!subteam\^\w+\|?([^>]*)>/g, (_, label: string) => `@${label || "group"}`)
    .replace(/<(https?:\/\/[^|>]+)\|([^>]+)>/g, "$2 ($1)")
    .slice(0, 1500);
}

async function conversation(slack: SlackApi, mention: Mentioned, checkpoint: number, names: Names): Promise<Conversation> {
  const until = Number(mention.ts) + checkpoint * 60;
  const { before, after } = await around(slack, mention, until);
  const later = after.filter((message) => Number(message.ts) <= until).slice(0, 40);
  const head = await incidentHead(slack, mention).catch((): SlackMessage[] => []);
  const users = new Set([...head, ...before, ...later].flatMap((message) => [message.user, ...mentionedUsers(message.text ?? "")]).filter((user): user is string => !!user));
  await Promise.all([...users].map((user) => names.of(user)));
  const line = (message: SlackMessage): Line => ({ author: message.user ? names.shown(message.user)! : message.bot_profile?.name ?? message.username ?? "bot", authorId: message.user, ts: message.ts, text: redactSecrets(body(message)) });
  return { recipient: await names.owner(), channelName: mention.channelName, ts: mention.ts, threadReply: !!mention.threadTs, head: head.map(line), before: before.map(line), after: later.map(line), mentionText: redactSecrets(before.find((message) => message.ts === mention.ts)?.text ?? "") };
}

const weekdays = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const stamp = (ts: string) => `${new Date(Number(ts) * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC`;
const fullStamp = (ts: string) => `${weekdays[new Date(Number(ts) * 1000).getUTCDay()]} ${stamp(ts)}`;

function render(talk: Conversation, checkpoint: number, names: Names, facts?: PrFacts): string {
  const { recipient, ts } = talk;
  const beforeTs = new Set(talk.before.map((message) => message.ts));
  const head = talk.head.filter((message) => !beforeTs.has(message.ts));
  const line = (message: Line, mark = "") => `${mark}[${stamp(message.ts)}] ${message.author}: ${clean(message.text, names)}`;
  const mine = [...(talk.threadReply ? [] : head), ...talk.before].filter((message) => message.authorId === recipient.id).map((message) => Number(message.ts));
  return [
    `Recipient: ${recipient.name}${recipient.title ? ` (${recipient.title})` : ""}`,
    `Channel: #${talk.channelName}`,
    `Mention time: ${fullStamp(ts)}`,
    `Context: ${talk.threadReply ? "a reply inside a thread" : "a channel message; earlier channel messages shown for context"}`,
    "",
    ...(head.length ? ["--- Start of this incident channel ---", ...head.map((message) => line(message)), ""] : []),
    "--- Conversation up to and including the mention ---",
    ...talk.before.map((message) => line(message, message.ts === ts ? ">>> " : "")),
    `--- Messages in the ${checkpoint} minutes after the mention (the recipient has not replied yet) ---`,
    ...(talk.after.length ? talk.after.map((message) => line(message)) : ["(none)"]),
    "",
    `The message marked >>> is the one that @-mentions the recipient. It is now ${checkpoint} minutes later and the recipient has not replied.`,
    mine.length
      ? `Fact: the recipient last posted in this conversation ${((Number(ts) - Math.max(...mine)) / 60).toFixed(0)} minutes before the mention.`
      : "Fact: the recipient has not posted in this conversation before the mention.",
    ...(facts ? prFactLines(facts, Number(ts) + checkpoint * 60) : []),
  ].join("\n");
}

export async function renderMention(slack: SlackApi, mention: Mentioned, checkpoint: number, names: Names, factsFor?: FactsFor): Promise<{ prompt: string; excerpt: string }> {
  const talk = await conversation(slack, mention, checkpoint, names);
  const facts = await factsFor?.([...talk.head, ...talk.before, ...talk.after].map((message) => message.text).join("\n"));
  return { prompt: render(talk, checkpoint, names, facts), excerpt: clean(talk.mentionText, names).replace(/\s+/g, " ").trim() };
}
