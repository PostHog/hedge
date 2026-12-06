import type { FetchedSource, LoadedPack, Plan, ProfileFile, SourceRef } from "../pack/types.ts";
import type { HumanStepsResult } from "../reconciler/apply.ts";
import { type DecidedOn, saveAnswers } from "../profile/profile.ts";
import type { Machine } from "../setup/commands.ts";

/** What hedge packs, hedge settings and hedge set work on: the profile on this machine and every pack its sources offer. */
export type ChangeContext = {
  profileDir: string;
  profile: ProfileFile;
  plan: Plan;
  /** The plan this machine would get from the profile with these answers. */
  preview(answers: Partial<ProfileFile>): Plan;
  sources: FetchedSource[];
  /** The sources as the profile file lists them, from the same read as profile. */
  savedSources: SourceRef[] | undefined;
  packs: LoadedPack[];
  machine: Machine;
  print(line: string): void;
  apply(): Promise<number>;
  humanLeft?: () => Promise<HumanStepsResult>;
};

/** Commits and pushes the change, then applies it here; other machines take it at their next update. */
export async function saveAndApply(context: ChangeContext, answers: Partial<ProfileFile>, what: string, decidedOn: Omit<DecidedOn, "profile"> = {}) {
  await saveAnswers(context.profileDir, answers, { push: true, decidedOn: { ...decidedOn, profile: context.profile } });
  context.print(`✓ Saved ${what} in your profile and pushed it.`);
  const code = await context.apply();
  if (code !== 0) return context.print("The change is saved. Fix what it says above, then run hedge apply."), code;
  context.print("This machine has it now. Your other machines pick it up at their next hedge update.");
  return 0;
}

export function manifests(context: Pick<ChangeContext, "packs">) {
  return context.packs.map((pack) => pack.manifest);
}

export function activePacks(context: Pick<ChangeContext, "plan" | "packs">) {
  const on = new Set(context.plan.packs.filter((pack) => pack.available).map((pack) => pack.name));
  return manifests(context).filter((manifest) => on.has(manifest.name));
}
