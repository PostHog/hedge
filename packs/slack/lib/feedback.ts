import { defaultLinkHosts, ephemeralPartsLimit, renderEphemeral, slackText, type EphemeralPart } from "../../../slack-router/slack-text.ts";
import type { BotReaction, WriteAction } from "../../../slack-router/wire.ts";
import type { RouterWrite } from "./router-source.ts";
import type { SlackApi } from "./slack.ts";

export type Parts = EphemeralPart[];
export type Spot = { channel: string; ts: string; eventId?: string };
export type Feedback = { react(emoji: BotReaction): Promise<void>; unreact(emoji: BotReaction): Promise<void>; tell(thread: string | undefined, parts: Parts): Promise<void> };
type FeedbackDeps = { slack: SlackApi; owner: { slackUserId: string }; log: (line: string) => void; router?: { write: RouterWrite } };

const ownText = (text: string) => slackText(text).replaceAll("|", "¦");
const plainOf = (part: EphemeralPart) => ("url" in part ? part.label : part.text);
const fits = (parts: Parts) => renderEphemeral(parts, defaultLinkHosts) !== undefined;

export const ownMrkdwn = (parts: Parts) => parts.map((part) => ("url" in part ? `<${part.url}|${ownText(part.label)}>` : ownText(part.text))).join("");

function joined(parts: Parts): Parts {
  const merged: Parts = [];
  for (const part of parts) {
    const last = merged.at(-1);
    if (last && "text" in last && "text" in part) merged[merged.length - 1] = { text: last.text + part.text };
    else merged.push(part);
  }
  return merged.length > ephemeralPartsLimit ? [{ text: merged.map(plainOf).join("") }] : merged;
}

function shortened(parts: Parts): Parts {
  const kept: Parts = [];
  for (const part of parts) {
    if (fits([...kept, part, { text: "…" }])) {
      kept.push(part);
      continue;
    }
    const chars = [...plainOf(part)];
    let [low, high] = [0, chars.length];
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (fits([...kept, { text: `${chars.slice(0, middle).join("")}…` }])) low = middle;
      else high = middle - 1;
    }
    return joined([...kept, { text: `${chars.slice(0, low).join("")}…` }]);
  }
  return kept;
}

export function routerParts(parts: Parts): Parts {
  const safe = joined(parts.map((part) => ("url" in part && !fits([part]) ? { text: part.label } : part)));
  return fits(safe) ? safe : shortened(safe);
}

export function feedbackFor({ channel, ts, eventId }: Spot, key: string, { slack, owner, log, router }: FeedbackDeps): Feedback {
  if (!router) {
    const react = (method: "reactions.add" | "reactions.remove", name: string) => slack(method, { channel, timestamp: ts, name }).then(() => {}, (error) => log(`${key}: ${method} :${name}: failed: ${error}`));
    return {
      react: (emoji) => react("reactions.add", emoji),
      unreact: (emoji) => react("reactions.remove", emoji),
      tell: (thread, parts) => slack("chat.postEphemeral", { channel, user: owner.slackUserId, text: ownMrkdwn(parts), thread_ts: thread }).then(() => {}, (error) => log(`${key}: ephemeral reply failed: ${error}`)),
    };
  }
  const send = async (what: string, action: WriteAction) => {
    if (!eventId) return log(`${key}: ${what} not sent: the shared Slack app's bot writes only on a mark it handed over in the last 25 hours`);
    const written = await router.write(eventId, action);
    if (written && !written.ok) log(`${key}: ${what} failed: ${written.code}${written.unknown ? ", and Slack may have shown it" : ""}${written.message ? `: ${JSON.stringify(written.message)}` : ""}`);
  };
  return {
    react: (emoji) => send(`:${emoji}:`, { action: "react", emoji }),
    unreact: (emoji) => send(`removing :${emoji}:`, { action: "unreact", emoji }),
    tell: (_thread, parts) => send("the ephemeral reply", { action: "ephemeral", parts: routerParts(parts) }),
  };
}
