import { resolvedSettings } from "../../base/lib/settings.ts";
import { gateSettings, hookGateIO, type GateSettings, type Where } from "../../guards/hooks/merge-gate.ts";
import { installedOwners } from "../../guards/lib/allowlist.ts";
import { chose, exemptList, isExempt, mergeCardAt, mergeCardIn, mergeGateRisk, namesLayer, type GateIO, type Layer, type MergeTarget, type Pull } from "../../guards/lib/merge-gate.ts";
import { fold, isUsers, keepOpenChoice, live, mergeCardChoice, type DecisionState, type Env, type LedgerEvent } from "./decision-ledger.ts";
import { runGh, type Gh } from "./gh.ts";

export const mergeUsage = "hedge pr merge takes <owner/repo#number> --head <full 40-character head sha>, in that order, and nothing else";

const target = /^([A-Za-z0-9][\w-]*)\/((?!\.+#)[\w.-]+)#([1-9]\d{0,9})$/;

export function parseMerge(args: string[]): Layer {
  const [ref = "", flag, head = "", ...rest] = args;
  const named = target.exec(ref);
  if (!named || flag !== "--head" || !/^[0-9a-f]{40}$/.test(head) || rest.length) throw new Error(mergeUsage);
  return { repository: `${named[1]}/${named[2]}`, pr: Number(named[3]), head };
}

export type Merger = (layer: Layer, pull: Pull) => Promise<() => Promise<string>>;
type Settings = Pick<GateSettings, "person" | "exempt" | "owners">;

const refused = ({ repository, pr }: Layer, why: string) => new Error(`Hedge did not merge ${repository}#${pr}: ${why}`);
const answered = (decision: DecisionState) => Date.parse(decision.at);

function once<A extends unknown[], R>(read: (...args: A) => Promise<R>) {
  const reads = new Map<string, Promise<R>>();
  return (...args: A) => {
    const key = JSON.stringify(args);
    if (!reads.has(key)) reads.set(key, read(...args));
    return reads.get(key)!;
  };
}

function ownerHold(decisions: DecisionState[], layer: Layer) {
  const users = decisions.filter((decision) => live(decision) && decision.class === "merge" && isUsers(decision) && namesLayer(decision, layer));
  return users.find((hold) => chose({ ...hold, answer: hold.answer.trim() }, keepOpenChoice) && !users.some((word) => mergeCardAt(word, layer) && answered(word) > answered(hold)));
}

export async function prMerge(args: string[], io: GateIO, merge: Merger, { person, exempt, owners }: Settings): Promise<string> {
  const layer = parseMerge(args);
  const owner = layer.repository.split("/")[0]!.toLowerCase();
  if (owners && !owners.has(owner)) throw refused(layer, `the GitHub owner list (the signed list where one is installed, else guards.owners) does not name ${owner}, so agents may not use its repositories`);
  const pull = await io.pull(layer.repository, layer.pr);
  if (!pull?.open) throw refused(layer, "it is not an open pull request on GitHub");
  if (pull.head !== layer.head) throw refused(layer, `its head moved to ${pull.head}. Check that head, then name it with --head`);
  const granted = async () => {
    const events = await io.ledger();
    const decisions = fold(events);
    const hold = ownerHold(decisions, layer);
    if (hold) throw refused(layer, `${person} chose "${keepOpenChoice}" for it (${hold.id}), which holds it until their newer "${mergeCardChoice}" on a merge card at this head`);
    const mode = io.mode ? await io.mode(layer.repository, events) : "supervised";
    const thread = io.thread;
    if (mode !== "full" && !(thread && decisions.some((decision) => mergeCardIn(decision, layer, thread)))) {
      throw refused(layer, `no grant. The thread runs in mode ${mode} for ${layer.repository} (hedge mode show), and ${person} chose no "${mergeCardChoice}" on a merge card for it at ${layer.head} in this T3 thread. An agent merges only in mode full or on that answer`);
    }
    return events;
  };
  await granted();
  const write = await merge(layer, pull);
  const one: MergeTarget = { repository: layer.repository, pr: layer.pr, via: "hedge pr merge" };
  const seen: string[] = [];
  const pullSeen = async (repository: string, pr: number) => {
    const read = await io.pull(repository, pr);
    if (repository === layer.repository && pr === layer.pr) seen.push(read?.open ? `${read.head} ${read.base}` : "closed");
    return read;
  };
  const github = { pull: once(pullSeen), pullFor: once(io.pullFor), isIssue: once(io.isIssue) };
  const gate = async (events: LedgerEvent[]) => {
    const risk = await mergeGateRisk(isExempt(layer.repository, exempt) ? { targets: [], exempt: [one] } : { targets: [one] }, { ...io, ...github, ledger: async () => events }, person);
    if (risk) throw new Error(risk);
  };
  await gate(await granted());
  if (seen.some((read) => read !== `${layer.head} ${pull.base}`)) throw refused(layer, "it changed on GitHub while Hedge checked it. Check it again");
  await gate(await granted());
  const now = await io.pull(layer.repository, layer.pr);
  if (!now?.open || now.head !== layer.head || now.base !== pull.base) throw refused(layer, "it changed on GitHub while Hedge checked it. Check it again");
  return write();
}

type Rule = { type?: string; parameters?: { allowed_merge_methods?: string[] } };
type Repository = { allow_merge_commit?: boolean; allow_squash_merge?: boolean; allow_rebase_merge?: boolean };
const methods = ["merge", "squash", "rebase"] as const;

function mergeMethod(rules: Rule[], repository: Repository) {
  const allowed = { merge: repository.allow_merge_commit, squash: repository.allow_squash_merge, rebase: repository.allow_rebase_merge };
  const lists = rules.flatMap((rule) => rule.type === "pull_request" && rule.parameters?.allowed_merge_methods ? [rule.parameters.allowed_merge_methods] : []);
  const linear = rules.some((rule) => rule.type === "required_linear_history");
  const method = methods.find((one) => allowed[one] !== false && !(linear && one === "merge") && lists.every((list) => list.includes(one)));
  if (!method) throw new Error("the repository and its rules allow no merge method");
  return method;
}

export const ghMerger = (gh: Gh): Merger => async ({ repository, pr, head }, pull) => {
  const base = encodeURIComponent(pull.base);
  const rules: Rule[] = [];
  for (let page = 1; ; page++) {
    const found: unknown = JSON.parse(await gh(["api", `repos/${repository}/rules/branches/${base}?per_page=100&page=${page}`]));
    if (!Array.isArray(found) || !found.every((rule) => typeof rule?.type === "string")) throw new Error(`GitHub did not answer the rules of ${pull.base} in ${repository} with a list of rules, so hedge pr merge cannot tell how ${pull.base} takes merges`);
    rules.push(...found);
    if (found.length < 100) break;
  }
  if (rules.some((rule) => rule.type === "merge_queue")) throw new Error(`${pull.base} takes merges only through GitHub's merge queue, which hedge pr merge does not enter`);
  if (rules.some((rule) => rule.type === "update")) {
    const trunk = await gh(["api", `repos/${repository}/contents/.trunk/trunk.yaml?ref=${base}`]).then((answer) => JSON.parse(answer)?.type === "file", (error: Error) => {
      if (/HTTP 404/.test(error.message)) return false;
      throw error;
    });
    if (!trunk) throw new Error(`only a merge queue may update ${pull.base}, and ${repository} has no .trunk/trunk.yaml there, so hedge pr merge knows no queue to enter`);
    return async () => {
      await gh(["api", `repos/${repository}/issues/${pr}/comments`, "-f", "body=/trunk merge"]);
      return `Posted /trunk merge on ${repository}#${pr} at ${head}: Trunk enqueues the head it finds then, so check the queue`;
    };
  }
  const method = mergeMethod(rules, JSON.parse(await gh(["api", `repos/${repository}`])) as Repository);
  return async () => {
    const result = JSON.parse(await gh(["api", "-X", "PUT", `repos/${repository}/pulls/${pr}/merge`, "-f", `merge_method=${method}`, "-f", `sha=${head}`])) as { merged?: boolean; message?: string };
    if (result.merged !== true) throw new Error(`GitHub did not merge ${repository}#${pr}: ${result.message ?? "no merge in its answer"}`);
    return `Merged ${repository}#${pr} at ${head} by the ${method} method`;
  };
};

export async function mergeCommand(args: string[], home: string, env: Env, gh: Gh = runGh, where: Pick<Where, "github" | "threads"> = {}, root = "/"): Promise<string> {
  const { repository } = parseMerge(args);
  const settings = gateSettings(home);
  const exempt = isExempt(repository, exemptList(resolvedSettings(env)["guards.merge-gate-exempt"])) ? settings.exempt : [];
  return prMerge(args, hookGateIO({ home, env, ...where }, settings), ghMerger(gh), { ...settings, exempt, owners: installedOwners(root) ?? settings.owners });
}
