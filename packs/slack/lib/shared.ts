import { confirmed, markOf, type Marked, type Paired } from "./marker.ts";
import { admitTrigger, checkTriggerState, handleTrigger, retryPending, syncFollowed, type Owner, type TriggerDeps } from "./trigger.ts";

export type Admission = { outcome: "accepted"; work: Promise<void> } | { outcome: "ignored" | "rejected" | "duplicate" };

function sourceOwner({ captureEmoji, ...owner }: Owner, paired: Paired, captures: boolean): Owner {
  return { ...owner, slackUserId: paired.user, ...(captures ? { captureEmoji } : {}) };
}

export function markSource({ paired, ...deps }: TriggerDeps & { paired: Paired }) {
  const trigger: TriggerDeps = { ...deps, paired, owner: sourceOwner(deps.owner, paired, !!deps.capture) };
  return {
    trigger,
    async admit(event: Record<string, unknown>, claim: () => Promise<boolean>, eventId?: string): Promise<Admission> {
      const found = markOf(event, trigger.owner, paired, trigger.now());
      if (!found) return { outcome: "ignored" };
      const at = `${found.channel}:${found.ts}`;
      const shown = await confirmed(found, trigger.owner, paired, trigger.slack);
      if (!shown) return trigger.log(`${at}: starts nothing: Slack does not show the owner's ${markName(found)} there`), { outcome: "rejected" };
      const { message, ...kept } = shown;
      checkTriggerState(trigger.statePath);
      if (!(await claim())) return trigger.log(`${at}: starts nothing: the router did not confirm that this connection holds the mark`), { outcome: "rejected" };
      const marked = { ...kept, ...found, ...(eventId ? { eventId } : {}) };
      const { admitted, released } = admitTrigger(marked, trigger, message.thread_ts);
      if (!admitted) return { outcome: "duplicate" };
      return { outcome: "accepted", work: Promise.all([handleTrigger(marked, trigger), released]).then(() => {}) };
    },
    retry: () => retryPending(trigger),
    sync: () => syncFollowed(trigger),
  };
}

const markName = ({ mark }: Marked) => (mark.marker === "reaction" ? `:${mark.emoji}:` : "mention");
