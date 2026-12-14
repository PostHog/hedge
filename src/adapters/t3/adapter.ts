import { existsSync, statSync } from "node:fs";
import { userInfo } from "node:os";
import type { Finding, Plan } from "../../pack/types.ts";
import type { Adapter, AdapterResult } from "../../reconciler/apply.ts";
import type { T3Tasks } from "../jobs/adapter.ts";
import { sourceOutage } from "../provider-config/adapter.ts";
import { quarantinedPack } from "../../reconciler/quarantine.ts";
import { withLock } from "../provider-config/store.ts";
import { skipOtherHome, spawnRunner, type CommandRunner } from "../run.ts";
import type { T3Rpc, T3Server } from "./port.ts";
import { onUserBus, reconcileClaudeToken, reconcileService, reconcileTimeZone, timeZoneSetting, type Environment, type Wait } from "./service.ts";
import { reconcileScripts, settingProblems, waitingScripts } from "./scripts.ts";
import { localT3Server } from "./session.ts";
import { hasHeldT3Settings, reconcileSettings, settingsFields, settingsTarget } from "./settings.ts";
import { activeProjects, expandHome, realPath, t3Tasks } from "./tasks.ts";

export { recordTarget, settingsTarget } from "./settings.ts";

export type T3Options = { run?: CommandRunner; wait?: Wait; accountHome?: () => Promise<string | undefined>; server?: T3Server; user?: string; uid?: number; env?: Environment; zoneInfo?: string };
export type T3Adapter = Adapter & { tasks(): Promise<T3Tasks | undefined> };

type Link = { environmentId: string; label: string; status: "reachable" | "unreachable" | "expired"; lastError: string | null };

const finding = (id: string, say: string, repair?: Finding["repair"]): Finding => ({ id: `t3:${id}`, pack: "engine", say, ...(repair ? { repair } : {}) });

export function t3Adapter(options: T3Options = {}): T3Adapter {
  const run = onUserBus(options.run ?? spawnRunner, options.env ?? process.env, options.uid ?? process.getuid?.() ?? 0);
  const server = options.server ?? localT3Server;
  const user = options.user ?? userInfo().username;
  const wait = options.wait ?? Bun.sleep;
  let live: { home: string; plan: Plan } | undefined;
  return {
    name: "t3",
    targets: (plan) => (settingsFields(plan).length ? [settingsTarget] : []),
    async apply(plan, { home, dryRun, adopt }) {
      live = undefined;
      const result: AdapterResult = { actions: [], findings: [] };
      const skipped = await skipOtherHome("t3", "T3 Code", home, options);
      if (skipped) {
        const heldPacks = [...(plan.quarantine?.packs ?? []), ...(plan.quarantine?.retiredPacks ?? [])];
        const hasHeld = Boolean(plan.quarantine?.scripts.length) || (heldPacks.length > 0 && (await hasHeldT3Settings(home, quarantinedPack(plan))));
        if (skipped.findings.length && hasHeld) {
          skipped.failed = true;
          skipped.lingering = true;
          skipped.findings = skipped.findings.map((item) => ({ ...item, todo: true as const }));
        }
        return skipped;
      }
      const reconcile = async () => {
        const settings = { adopt, dryRun, outage: sourceOutage(plan), released: quarantinedPack(plan) };
        const pruning = Boolean(plan.quarantine?.pruneOnly);
        const unreached = () => {
          if (!plan.quarantine?.scripts.length) return;
          result.lingering = true;
          result.failed = true;
          result.findings.push({ ...finding("held-scripts", `T3 Code is not running, so Hedge could not take off the worktree scripts of held packs: ${plan.quarantine.scripts.join(", ")}. The next hedge apply after T3 Code starts takes them off.`, "apply"), todo: true });
        };
        const seeded = !(await server.answering(home));
        if (seeded) merge(result, await reconcileSettings(plan, home, settings));
        if (pruning) {
          if (seeded) unreached();
          else if (!(await server.answering(home))) {
            merge(result, await reconcileSettings(plan, home, settings));
            unreached();
          } else {
            await server.session(home, async (rpc) => {
              merge(result, await reconcileSettings(plan, home, { ...settings, rpc }));
              await reconcileScripts(rpc, plan, home, dryRun, result);
            });
            live = { home, plan };
          }
          return result;
        }
        if (plan.os === "linux") await reconcileTimeZone(run, home, String(plan.settings[timeZoneSetting] ?? "").trim(), dryRun, result, options.zoneInfo);
        if (plan.os === "linux") await reconcileService(run, wait, user, dryRun, result);
        if (plan.os === "linux") await reconcileClaudeToken(run, home, options.env ?? process.env, dryRun, result);
        result.findings.push(...settingProblems(plan));
        const tracksThirdParty = () => plan.packs.some((pack) => pack.origin?.trustClass === "third-party") || Boolean(plan.thirdPartySources?.length) || Boolean(plan.quarantine);
        if (!(await server.answering(home))) {
          if (tracksThirdParty()) result.unconfirmed = true;
          if (!seeded) merge(result, await reconcileSettings(plan, home, settings));
          const waiting = [...new Set(taskProjects(plan).map((item) => item.path))];
          if (waiting.length) result.findings.push(finding("projects", `T3 Code is not running, so ${waiting.join(", ")} ${waiting.length === 1 ? "waits to be added as a project" : "wait to be added as projects"}. The next hedge apply after T3 Code starts adds ${waiting.length === 1 ? "it" : "them"}.`, "apply"));
          result.findings.push(...waitingScripts(plan));
          unreached();
          return result;
        }
        let settingsDone = false;
        try {
          await server.session(home, async (rpc) => {
            merge(result, await reconcileSettings(plan, home, { ...settings, rpc }));
            settingsDone = true;
            await reconcileProjects(rpc, plan, home, run, dryRun, result);
            await reconcileScripts(rpc, plan, home, dryRun, result);
            await checkLinks(rpc, result);
          });
          live = { home, plan };
        } catch (error) {
          if (tracksThirdParty()) result.unconfirmed = true;
          result.findings.push(finding("server", `T3 Code did not answer (${(error as Error).message}). Run hedge apply again.`, "apply"));
          const heldPacks = [...(plan.quarantine?.packs ?? []), ...(plan.quarantine?.retiredPacks ?? [])];
          if (!settingsDone && heldPacks.length && (await hasHeldT3Settings(home, settings.released))) {
            result.failed = true;
            result.lingering = true;
            result.findings.push({ ...finding("held-settings", `T3 Code did not answer, so Hedge could not turn off T3 Code settings for held packs: ${heldPacks.join(", ")}. The next hedge apply retries once T3 Code answers.`, "apply"), todo: true });
          }
          unreached();
        }
        return result;
      };
      return dryRun ? reconcile() : withLock(home, reconcile);
    },
    tasks: async () => (live ? t3Tasks(server, live.home, { plan: live.plan, run }) : undefined),
  };
}

function merge(into: AdapterResult, from: AdapterResult) {
  into.actions.push(...from.actions);
  into.findings.push(...from.findings);
  if (from.failed) into.failed = true;
  if (from.unconfirmed) into.unconfirmed = true;
}

type Owner = { who: string; off: string };
type Wanted = { path: string; owners: Owner[] };

const switchOf = (item: { pack: string; workflow?: string }) => (item.workflow ? `the ${item.workflow} workflow` : `the ${item.pack} pack`);
const listed = (words: string[]) => (words.length < 2 ? words.join("") : `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`);

function taskProjects(plan: Plan): Wanted[] {
  return plan.jobs.flatMap((job) => (job.runner === "t3" && job.task?.project ? [{ path: job.task.project, owners: [{ who: `the ${job.pack} pack's ${job.id} task`, off: switchOf(job) }] }] : []));
}

function scriptProjects(plan: Plan, home: string): Wanted[] {
  const folder = (path: string) => !path.includes("*") && existsSync(expandHome(home, path)) && statSync(expandHome(home, path)).isDirectory();
  return (plan.t3ProjectScripts ?? []).flatMap((script) => script.projects.filter(folder).map((path) => ({ path, owners: [{ who: `the ${script.pack} pack's ${script.name} script`, off: switchOf(script) }] })));
}

function wantedProjects(plan: Plan, home: string): Wanted[] {
  const byFolder = new Map<string, Wanted>();
  for (const item of [...taskProjects(plan), ...scriptProjects(plan, home)]) {
    const key = realPath(expandHome(home, item.path));
    byFolder.set(key, { path: item.path, owners: [...(byFolder.get(key)?.owners ?? []), ...item.owners] });
  }
  return [...byFolder.values()];
}

function addedNote(path: string, owners: Owner[]) {
  const who = owners.map((owner) => owner.who);
  const off = [...new Set(owners.map((owner) => owner.off))];
  return finding(`project:${path}`, `Hedge added the T3 project ${path}, because ${listed(who)} ${who.length === 1 ? "runs" : "run"} in it. To keep it removed, turn off ${listed(off)}.`);
}

async function reconcileProjects(rpc: T3Rpc, plan: Plan, home: string, run: CommandRunner, dryRun: boolean, result: AdapterResult) {
  const wanted = wantedProjects(plan, home);
  if (!wanted.length) return;
  const active = new Set((await activeProjects(rpc)).map((project) => realPath(project.workspaceRoot)));
  for (const { path, owners } of wanted.filter((item) => !active.has(realPath(expandHome(home, item.path))))) {
    if (dryRun) {
      result.findings.push(finding(`project:${path}`, `T3 Code needs the project ${path}.`, "apply"));
      continue;
    }
    const added = await run(["t3", "project", "add", expandHome(home, path)]);
    if (added.code === 0) {
      result.actions.push({ target: `t3 project ${path}`, operation: "create" });
      result.findings.push(addedNote(path, owners));
    } else if (added.code === 127) result.findings.push(finding(`project:${path}`, `Hedge cannot run t3 to add the project ${path}. Add the folder as a project in T3 Code, then run hedge apply.`, "human"));
    else result.findings.push(finding(`project:${path}`, `T3 Code did not add the project ${path} (exit ${added.code}). Check that the folder exists, then run hedge apply.`, "apply"));
  }
}

async function checkLinks(rpc: T3Rpc, result: AdapterResult) {
  let links: Link[];
  try {
    links = (await rpc.call<{ links: Link[] }>("peerLinks.list", {})).links;
  } catch (error) {
    return void result.findings.push(finding("links", `Hedge could not read T3 Code's linked environments (${(error as Error).message}).`));
  }
  for (const link of links) {
    if (link.status === "expired") result.findings.push(finding(`link:${link.environmentId}`, `The link to ${link.label} has expired. Link it again in T3 Code: Settings, Environments, Link environment.`, "human"));
    if (link.status === "unreachable") result.findings.push(finding(`link:${link.environmentId}`, `T3 Code cannot reach ${link.label}${link.lastError ? ` (${link.lastError})` : ""}. Check that it is on and online. If it stays unreachable, link it again in T3 Code.`));
  }
}
