import type { Counts } from "./counts.ts";
import type { Person } from "./routes.ts";
import type { SlackCall } from "./slack-api.ts";
import { shownLabel, slackText } from "./slack-text.ts";
import { quiet, writeBudgetMs } from "./writes.ts";

export const copyNoticeLimits = { replacements: 3, windowMs: 10 * 60_000, quietMs: 24 * 60 * 60_000 };

const pairedText = (label: string) =>
  `A hub named "${slackText(shownLabel(label))}" just paired with your Slack account in the shared Hedge app. Hedge did not choose this name: whoever started the pairing did. If you did not pair it, remove your authorization of the shared Hedge app on your workspace's Manage apps page, then pair your own hub again.`;
const copyText = "Two hubs keep taking turns on your Slack pairing with the shared Hedge app, so a copy of your hub's pairing may be in use somewhere else. If you did not make that copy, pair your hub again: the new pairing stops every copy of the old one.";

type After = (ms: number, run: () => void) => () => void;
type NoticeOptions = { slack: SlackCall; counts: Counts; monotonic: () => number; after: After };

const keyOf = ({ team, user }: Person) => JSON.stringify([team, user]);

export function createNotices({ slack, counts, monotonic, after }: NoticeOptions) {
  const replacements = new Map<string, number[]>();
  const copyNoticeAt = new Map<string, number>();
  const isRecent = (at: number, ms: number) => monotonic() - at < ms;

  const send = (person: Person, kind: string, text: string) => {
    const budget = new AbortController();
    const stop = after(writeBudgetMs, () => budget.abort());
    void slack("chat.postMessage", { channel: person.user, text, mrkdwn: "false", ...quiet }, budget.signal)
      .then((answer) => counts.wrote(kind, answer.ok ? "ok" : "failed"), () => counts.wrote(kind, "failed"))
      .finally(stop);
  };

  return {
    paired(person: Person, label: string) {
      send(person, "pairingNotice", pairedText(label));
    },
    replaced(person: Person) {
      const key = keyOf(person);
      const recent = [...(replacements.get(key) ?? []).filter((at) => isRecent(at, copyNoticeLimits.windowMs)), monotonic()];
      replacements.set(key, recent);
      const noticed = copyNoticeAt.get(key);
      if (recent.length < copyNoticeLimits.replacements || (noticed !== undefined && isRecent(noticed, copyNoticeLimits.quietMs))) return;
      copyNoticeAt.set(key, monotonic());
      send(person, "copyNotice", copyText);
    },
    sweep() {
      for (const [key, times] of replacements) if (!times.some((at) => isRecent(at, copyNoticeLimits.windowMs))) replacements.delete(key);
      for (const [key, at] of copyNoticeAt) if (!isRecent(at, copyNoticeLimits.quietMs)) copyNoticeAt.delete(key);
    },
  };
}
