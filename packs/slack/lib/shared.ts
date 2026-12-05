import { confirmedKind, markOf } from "./marker.ts";
import { admitTrigger, handleTrigger, retryPending, type TriggerDeps } from "./trigger.ts";

export type Admission = { outcome: "ignored" | "rejected" | "duplicate" | "accepted"; work?: Promise<void> };

export async function sharedSource(deps: TriggerDeps & { botId: string }) {
  const { botId, ...rest } = deps;
  const auth = await deps.slack("auth.test", {});
  const paired = { team: String(auth.team_id), user: String(auth.user_id), botId };
  const trigger: TriggerDeps = { ...rest, owner: { ...deps.owner, slackUserId: paired.user }, paired };
  return {
    trigger,
    async admit(event: Record<string, unknown>): Promise<Admission> {
      const found = markOf(event, trigger.owner, paired);
      if (!found) return { outcome: "ignored" };
      const kind = await confirmedKind(found, trigger.owner, paired, trigger.slack);
      if (!kind) return { outcome: "rejected" };
      const marked = { kind, ...found };
      if (!admitTrigger(marked, trigger)) return { outcome: "duplicate" };
      return { outcome: "accepted", work: handleTrigger(marked, trigger) };
    },
    retry: () => retryPending(trigger),
  };
}
