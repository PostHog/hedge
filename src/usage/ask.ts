import { besideTheHub, loadMachine, loadProfile, thisMachine } from "../profile/profile.ts";
import { consentOf, markAsked, readInstall, usageDocs } from "./install.ts";

type Env = Record<string, string | undefined>;

/** A node beside the hub never asks and never reports; the hub's answer counts for it. */
export async function besideTheHubHere(home: string, env: Env, platform: NodeJS.Platform) {
  const saved = await loadMachine(home);
  if (!saved?.profileDir) return undefined;
  const machine = thisMachine(saved, platform, env);
  return besideTheHub(await loadProfile(saved.profileDir), machine.name, machine.os);
}

/** The ask shows once, on the hub or a single machine whose person never answered, and never on a node beside the hub. */
export async function takeShareUsageAsk(home: string, env: Env, platform: NodeJS.Platform, now: Date): Promise<string | undefined> {
  if (consentOf(home, env) !== undefined || readInstall(home).askedAt !== undefined) return undefined;
  if ((await besideTheHubHere(home, env, platform)) !== false) return undefined;
  if (!(await markAsked(home, now))) return undefined;
  return [
    "Hedge asks the person once whether to share anonymous usage with the Hedge team, and they have not answered yet.",
    "At a natural pause in this session, ask them with your question tool, and mark no option as recommended:",
    '"Share anonymous usage with the Hedge team?" with the options "Share" and "Do not share".',
    "Say in one line what each option means: Hedge sends setup events and one heartbeat a day from this machine, under a random install ID, with no names, prompts, code, or machine names, and PostHog drops the IP address once it adds a location.",
    "It is apart from the Usage events workflow, which sends to the person's own analytics project.",
    `Every event and field: ${usageDocs}`,
    "Then run hedge share-usage on or hedge share-usage off. When they skip the question, run neither: Hedge does not ask again on its own.",
  ].join("\n");
}
