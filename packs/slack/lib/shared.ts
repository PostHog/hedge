import { confirmedKind, markOf, type Paired } from "./marker.ts";
import { admitTrigger, handleTrigger, retryPending, type Recheck, type TriggerDeps } from "./trigger.ts";

export type Admission = { outcome: "ignored" | "rejected" | "duplicate" | "accepted"; work?: Promise<void> };

export async function sharedSource({ botId, ...deps }: TriggerDeps & { botId: string }) {
  const auth = await deps.slack("auth.test", {});
  const paired: Paired = { team: String(auth.team_id), user: String(auth.user_id), botId };
  const trigger: TriggerDeps = { ...deps, owner: { ...deps.owner, slackUserId: paired.user } };
  const recheck: Recheck = async ({ channel, ts, kind, mark }) => {
    if (!mark || mark.team !== paired.team || mark.user !== paired.user) return { drop: "the hub paired with another Slack person since" };
    try {
      return (await confirmedKind({ channel, ts, mark }, trigger.owner, paired, trigger.slack)) === kind ? { go: true } : { drop: "the owner's mark is gone" };
    } catch (error) {
      return { wait: `could not check the owner's mark: ${(error as Error).message}` };
    }
  };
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
    retry: () => retryPending(trigger, recheck),
  };
}
