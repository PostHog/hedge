import type { Counts } from "./counts.ts";
import { keyOf, type Person } from "./routes.ts";
import type { SlackAnswer, SlackCall } from "./slack-api.ts";
import { openRetrySeconds } from "./shortcuts.ts";
import { shownLabel, slackText } from "./slack-text.ts";
import { mayHaveSent, quiet, writeBudgetMs } from "./writes.ts";

const copyNoticeLimits = { replacements: 3, windowMs: 10 * 60_000, quietMs: 24 * 60 * 60_000 };
const retrySecondsLimit = 3600;

const retryMsOf = (retryAfter: string | undefined) => {
  if (retryAfter === undefined || !/^\d+$/.test(retryAfter)) return openRetrySeconds.fallback * 1000;
  const seconds = Number(retryAfter);
  return seconds > retrySecondsLimit ? undefined : Math.max(openRetrySeconds.min, seconds) * 1000;
};

const pairedText = (label: string) =>
  `A hub named "${slackText(shownLabel(label))}" just paired with your Slack account in the shared Hedge app. Hedge did not choose this name: whoever started the pairing did. If you did not pair it, remove your authorization of the shared Hedge app on your workspace's Manage apps page, then pair your own hub again.`;
const copyText =
  "Two hubs keep taking turns on your Slack pairing with the shared Hedge app, so a copy of your hub's pairing may be in use somewhere else. A copy also holds a Slack token. If you did not make that copy, first remove your authorization of the shared Hedge app on your workspace's Manage apps page, then pair your trusted hub again: the new pairing stops every copy of the old one.";

type After = (ms: number, run: () => void) => () => void;
type NoticeOptions = { slack: SlackCall; counts: Counts; monotonic: () => number; after: After };
type CopyRecord = { replacedAt: number[]; warnedAt?: number; sending: boolean };

export function createNotices({ slack, counts, monotonic, after }: NoticeOptions) {
  const copies = new Map<string, CopyRecord>();
  const isRecent = (at: number | undefined, ms: number) => at !== undefined && monotonic() - at < ms;

  const post = (person: Person, text: string) => {
    const budget = new AbortController();
    const stop = after(writeBudgetMs, () => budget.abort());
    return slack("chat.postMessage", { channel: person.user, text, mrkdwn: "false", ...quiet }, budget.signal)
      .catch((): SlackAnswer => ({ ok: false, error: "ambiguous" }))
      .finally(stop);
  };

  const send = (person: Person, kind: string, text: string, done: (mayHaveSent: boolean) => void = () => undefined) => {
    const finish = (answer: SlackAnswer) => {
      counts.wrote(kind, answer.ok ? "ok" : "failed");
      done(mayHaveSent(answer));
    };
    void post(person, text).then((answer) => {
      if (answer.ok || answer.error !== "ratelimited") return finish(answer);
      counts.add("slackRateLimited");
      const retryMs = retryMsOf(answer.retryAfter);
      if (retryMs === undefined) return finish(answer);
      after(retryMs, () => void post(person, text).then(finish));
    });
  };

  return {
    paired(person: Person, label: string) {
      send(person, "pairingNotice", pairedText(label));
    },
    replaced(person: Person) {
      const key = keyOf(person);
      const record = copies.get(key) ?? { replacedAt: [], sending: false };
      copies.set(key, record);
      const isThird = record.replacedAt.length === copyNoticeLimits.replacements - 1 && isRecent(record.replacedAt[0], copyNoticeLimits.windowMs);
      record.replacedAt = [...record.replacedAt, monotonic()].slice(1 - copyNoticeLimits.replacements);
      if (!isThird || record.sending || isRecent(record.warnedAt, copyNoticeLimits.quietMs)) return;
      record.sending = true;
      send(person, "copyNotice", copyText, (sent) => {
        record.sending = false;
        if (sent) record.warnedAt = monotonic();
      });
    },
    sweep() {
      for (const [key, record] of copies) if (!record.sending && !isRecent(record.replacedAt.at(-1), copyNoticeLimits.windowMs) && !isRecent(record.warnedAt, copyNoticeLimits.quietMs)) copies.delete(key);
    },
  };
}
