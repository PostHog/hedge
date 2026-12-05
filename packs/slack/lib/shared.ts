import { confirmed, markOf, type Paired } from "./marker.ts";
import { admitTrigger, handleTrigger, retryPending, type TriggerDeps } from "./trigger.ts";

export type Admission = { outcome: "ignored" | "rejected" | "duplicate" | "accepted"; work?: Promise<void> };

export async function sharedSource({ botId, ...deps }: TriggerDeps & { botId: string }) {
  const auth = await deps.slack("auth.test", {});
  const paired: Paired = { team: String(auth.team_id), user: String(auth.user_id), botId };
  const { captureEmoji, ...owner } = deps.owner;
  const trigger: TriggerDeps = { ...deps, paired, owner: { ...owner, slackUserId: paired.user, ...(deps.capture ? { captureEmoji } : {}) } };
  return {
    trigger,
    async admit(event: Record<string, unknown>): Promise<Admission> {
      const found = markOf(event, trigger.owner, paired, trigger.now());
      if (!found) return { outcome: "ignored" };
      const shown = await confirmed(found, trigger.owner, paired, trigger.slack);
      if (!shown) return { outcome: "rejected" };
      const marked = { ...shown, ...found };
      if (!admitTrigger(marked, trigger)) return { outcome: "duplicate" };
      return { outcome: "accepted", work: handleTrigger(marked, trigger) };
    },
    retry: () => retryPending(trigger),
  };
}
