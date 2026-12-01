import { optionalStringSetting, resolvedSettings } from "../../base/lib/settings.ts";
import { exemptList, isExempt, mergeGateRisk, mergeWordAt, namesLayer, realGateIO, type GateIO, type Layer, type MergeTarget, type Pull } from "../../guards/lib/merge-gate.ts";
import { fold, live, type DecisionState, type Env } from "./decision-ledger.ts";
import { runGh, type Gh } from "./gh.ts";
import { normalized } from "./proof-answers.ts";

export const keepOpenChoice = "Keep it open";
export const mergeUsage = "hedge pr merge takes <owner/repo#number> --head <full 40-character head sha>, in that order, and nothing else";

const target = /^([A-Za-z0-9][\w-]*\/(?!\.+#)[\w.-]+)#([1-9]\d{0,9})$/;

export function parseMerge(args: string[]): Layer {
  const [ref = "", flag, head = "", ...rest] = args;
  const named = target.exec(ref);
  if (!named || flag !== "--head" || !/^[0-9a-f]{40}$/.test(head) || rest.length) throw new Error(mergeUsage);
  return { repository: named[1]!, pr: Number(named[2]), head };
}

export type Merger = (layer: Layer, pull: Pull) => Promise<string>;

const refused = ({ repository, pr }: Layer, why: string) => new Error(`Hedge did not merge ${repository}#${pr}: ${why}`);
const usersLastMerge = (decisions: DecisionState[], layer: Layer) => decisions.findLast((decision) => live(decision) && decision.class === "merge" && decision.mark !== "🤖" && namesLayer(decision, layer));
const keepsOpen = (decision: DecisionState) => [keepOpenChoice, `${keepOpenChoice} (Recommended)`].map(normalized).includes(normalized(decision.answer.replace(/^\s*\d{4}-\d{2}-\d{2}\s+/, "")));

export async function prMerge(args: string[], io: GateIO, merge: Merger, person: string, exempt: string[]): Promise<string> {
  const layer = parseMerge(args);
  const pull = await io.pull(layer.repository, layer.pr);
  if (!pull?.open) throw refused(layer, "it is not an open pull request on GitHub");
  if (pull.head !== layer.head) throw refused(layer, `its head moved to ${pull.head}. Check that head, then name it with --head`);
  const events = await io.ledger();
  const decisions = fold(events);
  const last = usersLastMerge(decisions, layer);
  if (last && keepsOpen(last)) throw refused(layer, `${person} chose "${keepOpenChoice}" for it (${last.id}), which holds it until their newer "Merge" answer`);
  const mode = io.mode ? await io.mode(layer.repository, events) : "supervised";
  const askingThread = io.thread ?? "";
  if (mode !== "full" && !decisions.some((decision) => mergeWordAt(decision, layer, askingThread))) {
    throw refused(layer, `no grant. The thread runs in mode ${mode} for ${layer.repository} (hedge mode show), and ${person} chose no "Merge" on a merge card for it at ${layer.head} in this thread. An agent merges only in mode full or on that answer`);
  }
  const one: MergeTarget = { repository: layer.repository, pr: layer.pr, via: "hedge pr merge" };
  const risk = await mergeGateRisk(isExempt(layer.repository, exempt) ? { targets: [], exempt: [one] } : { targets: [one] }, { ...io, ledger: async () => events }, person);
  if (risk) throw new Error(risk);
  return merge(layer, pull);
}

type Rule = { type?: string; parameters?: { allowed_merge_methods?: string[] } };
type Repository = { allow_merge_commit?: boolean; allow_squash_merge?: boolean; allow_rebase_merge?: boolean };
const methods = ["merge", "squash", "rebase"] as const;

export function mergeShape(rules: Rule[], repository: Repository): { queue: true } | { method: (typeof methods)[number] } {
  if (rules.some((rule) => rule.type === "update")) return { queue: true };
  const allowed = { merge: repository.allow_merge_commit, squash: repository.allow_squash_merge, rebase: repository.allow_rebase_merge };
  const lists = rules.flatMap((rule) => rule.type === "pull_request" && rule.parameters?.allowed_merge_methods ? [rule.parameters.allowed_merge_methods] : []);
  const method = methods.find((one) => allowed[one] !== false && lists.every((list) => list.includes(one)));
  if (!method) throw new Error("the repository and its rules allow no merge method");
  return { method };
}

export const ghMerger = (gh: Gh): Merger => async ({ repository, pr, head }, pull) => {
  const read = async (path: string) => JSON.parse(await gh(["api", path])) as unknown;
  const shape = mergeShape(await read(`repos/${repository}/rules/branches/${encodeURIComponent(pull.base)}`) as Rule[], await read(`repos/${repository}`) as Repository);
  if ("queue" in shape) {
    await gh(["api", `repos/${repository}/issues/${pr}/comments`, "-f", "body=/trunk merge"]);
    return `Posted /trunk merge on ${repository}#${pr} at ${head}: the Trunk merge queue takes it from here`;
  }
  await gh(["api", "-X", "PUT", `repos/${repository}/pulls/${pr}/merge`, "-f", `merge_method=${shape.method}`, "-f", `sha=${head}`]);
  return `Merged ${repository}#${pr} at ${head} with a ${shape.method} merge`;
};

export function mergeCommand(args: string[], home: string, env: Env): Promise<string> {
  parseMerge(args);
  const person = optionalStringSetting("guards.person", env)?.trim() || "the person who runs this machine";
  return prMerge(args, realGateIO(home, env), ghMerger(runGh), person, exemptList(resolvedSettings(env)["guards.merge-gate-exempt"]));
}
