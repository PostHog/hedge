import { ackEmoji, confirmed, markOf, type Marked, type Paired } from "./marker.ts";
import type { SlackApi } from "./slack.ts";
import { admitTrigger, handleTrigger, keyOf, recordOnce, retryPending, syncFollowed, type Owner, type Trigger, type TriggerDeps } from "./trigger.ts";

export type Admission = { outcome: "accepted"; work: Promise<void> } | { outcome: "ignored" | "rejected" | "duplicate" };
export type ShadowAdmission = { outcome: "accepted" | "ignored" | "rejected" | "duplicate" };
type ShadowDeps = Pick<TriggerDeps, "owner" | "statePath" | "now" | "log" | "slack"> & { botId: string; captures: boolean };

async function pairing(slack: SlackApi, botId: string): Promise<Paired> {
  const auth = await slack("auth.test", {});
  return { team: String(auth.team_id), user: String(auth.user_id), botId };
}

function sourceOwner({ captureEmoji, ...owner }: Owner, paired: Paired, captures: boolean): Owner {
  return { ...owner, slackUserId: paired.user, ...(captures ? { captureEmoji } : {}) };
}

export function sharedSource({ paired, ...deps }: TriggerDeps & { paired: Paired }) {
  const trigger: TriggerDeps = { ...deps, paired, owner: sourceOwner(deps.owner, paired, !!deps.capture) };
  return {
    trigger,
    async admit(event: Record<string, unknown>, claim: () => Promise<boolean>, eventId?: string): Promise<Admission> {
      const found = markOf(event, trigger.owner, paired, trigger.now());
      if (!found) return { outcome: "ignored" };
      const at = `${found.channel}:${found.ts}`;
      const shown = await confirmed(found, trigger.owner, paired, trigger.slack);
      if (!shown) return trigger.log(`${at}: starts nothing: Slack does not show the owner's ${markName(found)} there`), { outcome: "rejected" };
      const { acked, message: _, ...kept } = shown;
      if (acked && kept.kind !== "capture") return trigger.log(`${at}: starts nothing: Slack shows the owner's :${ackEmoji}: from an earlier start there`), { outcome: "rejected" };
      if (!(await claim())) return trigger.log(`${at}: starts nothing: the router did not confirm that this connection holds the mark`), { outcome: "rejected" };
      const marked = { ...kept, ...found, ...(eventId ? { eventId } : {}) };
      const { admitted, released } = admitTrigger(marked, trigger);
      if (!admitted) return { outcome: "duplicate" };
      return { outcome: "accepted", work: Promise.all([handleTrigger(marked, trigger), released]).then(() => {}) };
    },
    retry: () => retryPending(trigger),
    sync: () => syncFollowed(trigger),
  };
}

const markName = ({ mark }: Marked) => (mark.marker === "reaction" ? `:${mark.emoji}:` : "mention");
const rememberedDeliveries = 10_000;
const deliveryOf = ({ channel, ts, mark }: Marked) => `${channel}:${ts}:${mark.at}:${mark.marker === "reaction" ? mark.emoji : "mention"}`;
const wouldStart: Record<Trigger["kind"], string> = { message: "a thread with this task", reaction: "a thread to find the cause", capture: "a capture" };

export async function shadowSource({ botId, owner, slack, log, now, statePath, captures }: ShadowDeps) {
  const paired = await pairing(slack, botId);
  const shadowOwner = sourceOwner(owner, paired, captures);
  const delivered = new Set<string>();
  const remember = (delivery: string) => {
    delivered.add(delivery);
    if (delivered.size > rememberedDeliveries) delivered.delete(delivered.values().next().value!);
  };
  return {
    async admit(event: Record<string, unknown>, ended?: AbortSignal): Promise<ShadowAdmission> {
      const found = markOf(event, shadowOwner, paired, now());
      if (!found) return { outcome: "ignored" };
      const delivery = deliveryOf(found);
      if (delivered.has(delivery)) return { outcome: "duplicate" };
      const shown = await confirmed(found, shadowOwner, paired, slack);
      ended?.throwIfAborted();
      if (delivered.has(delivery)) return { outcome: "duplicate" };
      if (!shown) {
        const { channel, ts } = found;
        remember(delivery);
        log(`${channel}:${ts}: would start nothing: Slack does not show the owner's ${markName(found)} there`);
        return { outcome: "rejected" };
      }
      const marked = { ...shown, ...found };
      const fresh = recordOnce(keyOf(marked), { statePath, now });
      remember(delivery);
      if (!fresh) return { outcome: "duplicate" };
      log(`${marked.channel}:${marked.ts}:${marked.kind}: would start ${wouldStart[marked.kind]}`);
      return { outcome: "accepted" };
    },
  };
}
