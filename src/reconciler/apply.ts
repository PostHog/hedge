import { spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { install, ownedTargets, plan as planFiles } from "../files/install.ts";
import { packName } from "../pack/manifest.ts";
import { cannotTell, waitsForPerson } from "../pack/types.ts";
import type { Action, CatalogEntry, Finding, HumanStep, Owned, PackCheck, Plan, Report, SourceOrigin } from "../pack/types.ts";
import { engineCommand } from "./engine-command.ts";
import { changeLedger, currentNames, ledgerKey, readLedger, renameLedger, undoVariable, type Ledger, type LedgerStep } from "./ledger.ts";
import { hublessReason, listedPack } from "./resolve.ts";
import { nextOwners, ownerKey, pruneOnly, quarantinedTargets, quarantineOf, readOwners, releasedOwners, sameDestination, saveOwners, type JobRunner, type Owner } from "./quarantine.ts";
import { collectDeclaredUpstreams, disableQuarantinedUpstreams, isUpstreamDeclaration } from "./gateway-upstreams.ts";
import type { Vouch } from "../pack/source-gate.ts";
import { wholeRoutes } from "../adapters/provider-config/proxy-route.ts";
import { withLegacyNames } from "../legacy.ts";

export type AdapterContext = { home: string; dryRun: boolean; adopt: string[]; adoptFrom?: string[] };
export type AdapterResult = { actions: Action[]; findings: Finding[]; blocked?: boolean; failed?: boolean; lingering?: boolean; unconfirmed?: boolean; unreachedRunners?: JobRunner[] };
export type Adapter = {
  name: "files" | "config" | "jobs" | "identity" | "t3" | "fleet";
  /** The targets that --adopt may name for this adapter. */
  targets(plan: Plan): string[];
  apply(plan: Plan, context: AdapterContext): Promise<AdapterResult>;
};
export type Runner = (command: string[], env?: Record<string, string>) => Promise<number>;
/** Fills this machine's credential for each served service: the hub issues its own, and a node pulls its own from the hub. Reports what failed. */
export type Issuer = (entries: CatalogEntry[], node: string) => Promise<Finding[]>;

export const filesGroup = "hedge";

const pruning: Array<Adapter["name"]> = ["files", "config", "jobs", "t3"];

/** Files the private Fleet wrote that a pack now replaces, which --adopt-from removes while they are unchanged. */
const retiredTargets = [".codex/rules/fleet.rules"];

/**
 * Files keeps whatever it cannot safely change: a local edit or an unmanaged
 * file (a conflict), and during a source outage every file it would replace or
 * remove, because the plan lacks the unreachable packs' parts. Held files keep
 * their ownership record, so a later apply still knows them.
 */
export const filesAdapter: Adapter = {
  name: "files",
  targets: (plan) => plan.files.map((file) => file.target),
  async apply(plan, { home, dryRun, adopt, adoptFrom = [] }) {
    const own = adopt.filter((target) => plan.files.some((file) => file.target === target));
    const choices = { adopt: own, release: adoptFrom, retire: retiredTargets };
    const first = await planFiles(home, plan.files, filesGroup, choices);
    const outage = unreachable(plan);
    const released = await quarantinedTargets(home, filesGroup, plan.quarantine);
    const parked = outage.length ? first.filter((action) => (action.operation === "remove" || action.operation === "replace") && !released.has(action.target)) : [];
    const kept = first.filter((action) => action.operation === "conflict" && !action.owner);
    const claimed = first.filter((action) => action.operation === "conflict" && action.owner);
    if (claimed.length) return { actions: [...claimed, ...kept], findings: [...claimFindings(claimed), ...keptFindings(kept)], blocked: true };
    const hold = [...kept, ...parked].map((action) => action.target);
    const heldConflicts = kept.filter((action) => released.has(action.target));
    const findings = [
      ...keptFindings(kept),
      ...heldConflicts.map((action) => ({ id: `quarantine:${action.target}`, pack: "engine", say: `${action.target} still holds edits from a held source (${action.reason}). Replace or remove it, then run hedge apply.`, repair: "human" as const, todo: true as const })),
      ...retiredFindings(first),
    ];
    if (parked.length && !plan.quarantine?.pruneOnly) {
      findings.push({ id: "outage", pack: "engine", say: `Left ${parked.map((action) => action.target).join(", ")} as they are until ${outage.join(", ")} can be fetched.`, repair: "apply" });
    }
    const preview = hold.length ? await planFiles(home, plan.files, filesGroup, { ...choices, hold }) : first;
    const failed = heldConflicts.length > 0 ? { failed: true } : {};
    if (dryRun) {
      for (const action of preview.filter((item) => ["create", "replace", "remove"].includes(item.operation))) {
        findings.push({ id: `files:${action.target}`, pack: "engine", say: `${action.target} needs to ${action.operation === "create" ? "be created" : action.operation === "replace" ? "be updated" : "be removed"}.`, repair: "apply" });
      }
      return { actions: [...preview, ...kept], findings, ...failed };
    }
    const { actions } = await install(home, plan.files, filesGroup, { ...choices, hold });
    return { actions: [...actions, ...kept], findings, ...failed };
  },
};

function keptFindings(kept: Action[]): Finding[] {
  return kept.map((action) => ({
      id: `kept:${action.target}`,
      pack: "engine",
      say: `Kept your ${action.target} (${action.reason}). Run hedge apply --adopt ${action.target} to take Hedge's version.`,
  }));
}

function retiredFindings(actions: Action[]): Finding[] {
  return actions.filter((action) => action.operation === "keep" && action.reason).map((action) => ({ id: `kept:${action.target}`, pack: "engine", say: `Kept your ${action.target}: ${action.reason}. Remove it once you no longer need it.` }));
}

function claimFindings(claimed: Action[]): Finding[] {
  const owners = Map.groupBy(claimed, (action) => action.owner!);
  return [...owners].map(([owner, actions]) => ({
    id: `owner:${owner}`,
    pack: "engine",
    say: `Another Hedge setup keeps ${actions.length} of the files your profile writes, such as ${actions[0]!.target}, under the name ${owner} in ~/.local/state/hedge/state.json. Run hedge apply --adopt-from ${owner} to take them over. Hedge backs up that state and each file or linked folder it replaces in ~/.local/state/hedge/backups. A linked folder moves whole, with everything in it.`,
    repair: "human",
  }));
}

type FetchFn = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
type ApplyOptions = { home: string; dryRun?: boolean; adopt?: string[]; adoptFrom?: string[]; skip?: string[]; adapters?: Adapter[]; run?: Runner; issue?: Issuer; progress?: (line: string) => void; vouch?: Vouch; fetch?: FetchFn };
type Checked = Array<[Owned<PackCheck>, number]>;

/** Skipped steps, named pack/id, wait for a later apply: this run neither runs nor undoes them. */
export async function apply(plan: Plan, options: ApplyOptions): Promise<Report> {
  return (await reconcile(plan, options)).report;
}

async function reconcile(given: Plan, options: ApplyOptions): Promise<{ report: Report; checks: Checked }> {
  const context = { home: options.home, dryRun: options.dryRun ?? false, adopt: options.adopt ?? [], adoptFrom: options.adoptFrom ?? [] };
  const adapters = options.adapters ?? [filesAdapter];
  const owners = await readOwners(options.home);
  const revokedInfo = await revokedOwners(given, owners, options.vouch);
  const revoked = revokedInfo.keys;
  const quarantined = quarantineOf(given, owners, options.home, revoked);
  const plan: Plan = quarantined.quarantine ? { ...given, quarantine: quarantined.quarantine } : given;
  const report: Report = { ok: true, actions: [], findings: [], humanLeft: [] };
  report.findings.push(...sourceFindings(plan, revokedInfo.entries));
  const unrecorded = () => {
    if (!quarantined.unknown.length) return;
    report.ok = false;
    report.findings.push(...quarantined.unknown.map((source) => ({ id: `source:unrecorded:${source}`, pack: "engine", say: `Hedge holds ${source}, but this machine has no record of the packs it set up, so their provider settings, MCP servers, jobs, and T3 Code scripts may still be active. Remove what ${source} added by hand, or run hedge apply once every source can be fetched and every setting is answered.`, todo: true as const })));
  };
  let lingering = false;
  let unconfirmed = false;
  let gatewaysDone = false;
  let gatewayFailed = false;
  const unreachedRunners = new Set<JobRunner>();
  let pendingGateways: { names: string[]; targets: string[]; unreadable: string[] } | undefined;
  let failedUpstreams: string[] = [...(owners?.pendingUpstreams ?? [])];
  const snapshotGateways = async () => {
    if (!plan.quarantine || pendingGateways) return;
    const targets = await quarantinedTargets(options.home, filesGroup, plan.quarantine);
    const declared = await collectDeclaredUpstreams(options.home, targets);
    pendingGateways = {
      names: [...new Set([...(plan.quarantine.upstreams ?? []), ...declared.names])].sort(),
      targets: declared.targets,
      unreadable: declared.unreadable,
    };
  };
  const persistPendingUpstreams = async () => {
    if (context.dryRun || !failedUpstreams.length) return;
    const base = owners ?? { version: 1 as const, packs: {}, jobs: {}, scripts: {} };
    const merged = [...new Set([...(base.pendingUpstreams ?? []), ...failedUpstreams])].sort();
    await saveOwners(options.home, { ...base, pendingUpstreams: merged }, owners);
  };
  const disableGateways = async () => {
    if (!plan.quarantine) return false;
    if (gatewaysDone) return gatewayFailed;
    await snapshotGateways();
    gatewaysDone = true;
    const skipTargets = new Set<string>([...(pendingGateways?.targets ?? []), ...(await quarantinedTargets(options.home, filesGroup, plan.quarantine))]);
    if (!plan.unreachable?.length) {
      const wantedFiles = new Set(plan.files.map((file) => file.target));
      for (const entry of await ownedTargets(options.home, filesGroup)) {
        if (isUpstreamDeclaration(entry.target) && !wantedFiles.has(entry.target)) skipTargets.add(entry.target);
      }
    }
    const outcome = await disableQuarantinedUpstreams(options.home, pendingGateways?.names ?? [], pendingGateways?.unreadable ?? [], { dryRun: context.dryRun, skipTargets, ...(options.fetch ? { fetch: options.fetch } : {}) });
    report.actions.push(...outcome.actions);
    report.findings.push(...outcome.findings);
    if (outcome.failed) {
      gatewayFailed = true;
      lingering = true;
      report.ok = false;
      failedUpstreams = [...new Set([...(owners?.pendingUpstreams ?? []), ...(pendingGateways?.names ?? [])])].sort();
      await persistPendingUpstreams();
    } else {
      failedUpstreams = [];
    }
    return gatewayFailed;
  };
  const reportHeldLedger = async (ledger: Ledger, seenSteps: ReadonlySet<string> = new Set(), seenHuman: ReadonlySet<string> = new Set()) => {
    if (!options.vouch) return;
    const heldSet = new Set(plan.quarantine?.packs ?? []);
    const gatedRepos = new Set((plan.gated ?? []).map((source) => source.repoKey));
    const matchesHeld = (row: { pack: string; origin?: SourceOrigin }) =>
      heldSet.has(row.pack) || (row.origin?.trustClass === "third-party" && gatedRepos.has(row.origin.repoKey));
    for (const step of ledger.steps) {
      if (!matchesHeld(step) || seenSteps.has(ledgerKey(step))) continue;
      const unvouched = await provenance(step, options.vouch);
      if (unvouched) {
        report.ok = false;
        report.findings.push(unvouched);
      }
    }
    for (const step of ledger.human) {
      if (!matchesHeld(step) || seenHuman.has(ledgerKey(step))) continue;
      const unvouched = await provenance(step, options.vouch);
      if (unvouched) {
        report.ok = false;
        report.findings.push(unvouched);
      }
    }
  };
  const prune = async () => {
    if (!plan.quarantine) return;
    unrecorded();
    await reportHeldLedger(currentNames(await readLedger(options.home), packOf(plan)));
    await snapshotGateways();
    const pruned = pruneOnly(plan, plan.quarantine);
    const failed: string[] = [];
    for (const adapter of adapters.filter((each) => pruning.includes(each.name))) {
      const result: AdapterResult = await adapter.apply(pruned, { ...context, adopt: [], adoptFrom: [] }).catch((error: unknown) => ({
        actions: [],
        findings: [{ id: `source:quarantine:${adapter.name}`, pack: "engine", say: `The ${adapter.name} part failed while turning off held sources: ${error instanceof Error ? error.message : String(error)}.`, repair: "human" as const, todo: true as const }],
        failed: true,
      }));
      report.actions.push(...result.actions);
      report.findings.push(...result.findings);
      if (result.failed || result.blocked) failed.push(adapter.name);
      if (result.lingering) {
        lingering = true;
        report.ok = false;
      }
    }
    if (await disableGateways()) failed.push("mcp-gateway");
    if (failed.length) {
      report.ok = false;
      const held = [...plan.quarantine.packs, ...(plan.quarantine.retiredPacks ?? [])].join(", ") || plan.quarantine.sources?.join(", ") || "(none recorded)";
      report.findings.push({ id: "source:quarantine", pack: "engine", say: `Hedge could not turn off all that held sources set up: the ${failed.join(", ")} part failed. Their packs ${held} may still be active there. Run hedge apply again.`, todo: true });
      await persistPendingUpstreams();
    } else if (!context.dryRun && owners && !lingering) {
      const released = releasedOwners(owners, plan.quarantine.packs, plan.quarantine.sources ?? [], plan.quarantine.retired ?? [], plan.quarantine.retiredPacks ?? []);
      const writtenComposite = new Set(pruned.files.map((file) => file.target));
      if (writtenComposite.size && given.packComposite) {
        for (const pack of given.packs) {
          if (!pack.available || !pack.origin) continue;
          const targets = (given.packComposite[pack.name] ?? []).filter((target) => writtenComposite.has(target));
          if (!targets.length) continue;
          const destination = given.thirdPartySources?.find((source) => source.source === pack.source)?.destination;
          const prevOwner = released.packs[pack.name];
          if (!prevOwner) {
            released.packs[pack.name] = { source: pack.source, ...pack.origin, ...(destination ? { destination } : {}) };
          } else if (prevOwner.repoKey !== pack.origin.repoKey || prevOwner.commitSha !== pack.origin.commitSha) {
            if (prevOwner.trustClass === "third-party") {
              const prior = released.retired ?? [];
              const entry = { ...prevOwner, pack: pack.name };
              if (!prior.some((item) => item.source === entry.source && item.pack === entry.pack && ownerKey(item) === ownerKey(entry))) {
                released.retired = [...prior, entry];
              }
            }
            released.packs[pack.name] = { source: pack.source, ...pack.origin, ...(destination ? { destination } : {}) };
          }
          const prev = released.composite?.[pack.name] ?? [];
          released.composite = { ...released.composite, [pack.name]: [...new Set([...prev, ...targets])].sort() };
        }
      }
      await saveOwners(options.home, released, owners);
    }
  };
  const adoptable = new Set(adapters.flatMap((adapter) => adapter.targets(plan)));
  const unknown = context.adopt.filter((target) => !adoptable.has(target));
  if (unknown.length) {
    await prune();
    throw new Error(`nothing to adopt at ${unknown.join(", ")}: no part of your profile writes it${todoLines(report.findings)}`);
  }
  report.findings.push(...packFindings(plan), ...hubFindings(plan), ...waitingFindings(plan), ...neededFindings(plan), ...repeatFindings(plan), ...shownDrops(plan));
  if (plan.unanswered.length) {
    report.ok = false;
    report.findings.push(...plan.unanswered.map((setting) => ({ id: `unanswered:${setting.key}`, pack: setting.key.split(".")[0] ?? "", say: `${setting.question} Answer it with hedge set ${setting.key}=<value>.`, repair: "human" as const })));
    await prune();
    return { report, checks: [] };
  }
  await snapshotGateways();
  const run = viaEngine(plan, options.run ?? spawnRunner(options.home, plan.machine.profileDir));
  const node = plan.onHub || plan.pullsFromHub ? plan.machine.name : undefined;
  const issue = !context.dryRun && node && options.issue ? (ready: CatalogEntry[]) => options.issue!(ready, node) : undefined;
  const gated = await gate(plan, run, !context.dryRun, issue).catch(async (error: unknown) => {
    const from = report.findings.length;
    await disableGateways().catch(() => {});
    await persistPendingUpstreams().catch(() => {});
    const todos = todoLines(report.findings.slice(from));
    if (!todos) throw error;
    throw new Error(`${String((error as Error)?.message ?? error)}${todos}`);
  });
  if (!context.dryRun) {
    for (const step of gated.repaired) {
      if (!step.undo) continue;
      const origin = originOf(plan, step.pack);
      await changeLedger(options.home, "human", ledgerKey(step), { pack: step.pack, id: step.id, probe: step.left ?? step.probe, undo: step.undo, ...(origin ? { origin } : {}) });
    }
  }
  report.findings.push(...gated.issued, ...gated.failed.map((step) => humanFinding(step, context.dryRun)));
  if (!context.dryRun && gated.failed.some(repairedByHedge)) report.ok = false;
  const afterSteps = adapters.filter((adapter) => adapter.name === "config");
  const configure = async () => {
    const checks: Checked = [];
    const runChecks = async (items: Plan["checks"]) => {
      for (const item of items) checks.push([item, await run(item.run)]);
      report.findings.push(...checks.filter(([item, code]) => code !== 0 && items.includes(item)).map(([item, code]) => checkFinding(item, code)));
    };
    const gates = plan.checks.filter((check) => plan.config.some((entry) => entry.pack === check.pack && entry.after === check.id));
    await runChecks(gates);
    const passing = (entry: Plan["config"][number]) => checks.some(([item, code]) => item.pack === entry.pack && item.id === entry.after && code === 0);
    const waiting = plan.config.filter((entry) => waitsForCheck(plan, entry));
    const kept = plan.config.filter((entry) => (waiting.includes(entry) ? passing(entry) : gated.plan.config.includes(entry)));
    const routes = wholeRoutes(kept, plan.config.filter((entry) => !kept.includes(entry)));
    const configured = { ...gated.plan, config: routes.config, dropped: [...gated.plan.dropped, ...waiting.filter((entry) => !passing(entry)).map(droppedConfig), ...routes.dropped] };
    for (const adapter of afterSteps) {
      const result = await adapter.apply(configured, context);
      report.actions.push(...result.actions);
      report.findings.push(...result.findings);
      if (result.failed || result.blocked || result.lingering) report.ok = false;
      if (result.lingering) lingering = true;
      if (result.unconfirmed) unconfirmed = true;
    }
    await runChecks(plan.checks.filter((check) => check.todo && !gates.includes(check)));
    return { report, checks };
  };
  for (const adapter of adapters.filter((each) => !afterSteps.includes(each))) {
    const result = await adapter.apply(gated.plan, context).catch(async (error: unknown) => {
      const from = report.findings.length;
      await disableGateways().catch(() => {});
      await persistPendingUpstreams().catch(() => {});
      const also = await configure().then(() => undefined, (second: unknown) => second);
      const todos = todoLines(report.findings.slice(from));
      if (also === undefined && !todos) throw error;
      throw new Error(`${String((error as Error)?.message ?? error)}${also === undefined ? "" : ` Hedge also could not set your provider settings: ${String((also as Error)?.message ?? also)}`}${todos}`);
    });
    report.actions.push(...result.actions);
    report.findings.push(...result.findings);
    if (result.failed || result.lingering) report.ok = false;
    if (result.lingering) lingering = true;
    if (result.unconfirmed) unconfirmed = true;
    for (const runner of result.unreachedRunners ?? []) unreachedRunners.add(runner);
    if (!result.blocked) continue;
    report.ok = false;
    if (!context.dryRun) return await prune(), { report, checks: [] };
  }
  await disableGateways();
  const before = context.dryRun ? currentNames(await readLedger(options.home), packOf(plan)) : await renameLedger(options.home, packOf(plan));
  const record = async (key: string, step?: LedgerStep) => {
    if (!context.dryRun) await changeLedger(options.home, "steps", key, step);
  };
  const failed = new Set<string>();
  const undo = async (items: UndoItem[]) => {
    for (const { step, cause } of items) {
      if (failed.has(step.pack)) continue;
      const unvouched = await provenance(step, options.vouch);
      if (unvouched) {
        report.findings.push(unvouched);
        continue;
      }
      const undoing = undoRunner(run, step);
      const holds = await undoHeld(step, undoing);
      if (holds === "no") {
        await record(ledgerKey(step));
        continue;
      }
      if (holds !== "yes") {
        report.findings.push(undoFinding(step, cause, holds));
        if (holds === "unknown" && step.pack === "base") report.ok = false;
        continue;
      }
      const target = `step ${step.pack}/${step.id}`;
      if (context.dryRun) {
        report.actions.push({ target, operation: "remove", reason: `hedge apply would undo it: ${because(step, cause)}` });
        continue;
      }
      if ((await undoing(step.undo)) === 0 && !heldCodes.includes(await undoing(step.check))) {
        await record(ledgerKey(step));
        report.actions.push({ target, operation: "remove", reason: because(step, cause) });
        continue;
      }
      report.findings.push({ id: `undo:${step.id}`, pack: step.pack, say: `Hedge could not undo step ${step.id} of the ${step.pack} pack, ${whose(cause)}. The next hedge apply tries again.`, repair: "apply" });
      if (step.pack === "base") report.ok = false;
    }
  };
  const skipped = new Set(options.skip ?? []);
  const items = undoItems(plan, before.steps).filter((item) => !skipped.has(ledgerKey(item.step)));
  await undo(items.filter((item) => item.cause === "pack"));
  const waits = waiter(plan, run);
  const existingSteps = new Map(before.steps.map((step) => [ledgerKey(step), step]));
  const held = async (step: Plan["steps"][number], executed: boolean) => {
    if (!step.undo || !step.check) return;
    const key = ledgerKey(step);
    const prev = existingSteps.get(key);
    const next = ledgerStep(plan, step);
    if (!executed && prev && (prev.origin ? !Bun.deepEquals(prev.origin, next.origin) : Boolean(options.vouch))) return;
    await record(key, next);
  };
  const passes = async (step: Plan["steps"][number]) => step.check !== undefined && (await run(step.check)) === 0;
  for (const step of context.dryRun ? [] : plan.steps) {
    if (skipped.has(`${step.pack}/${step.id}`) || failed.has(step.pack) || (await waits(step))) continue;
    if (await passes(step)) {
      await held(step, false);
      continue;
    }
    options.progress?.(`  … ${step.pack}: ${step.id}`);
    const ran = (await run(step.run)) === 0;
    const holds = await passes(step);
    if (holds) await held(step, true);
    if (ran && (holds || !step.check)) continue;
    failed.add(step.pack);
    report.findings.push({ id: `step:${step.id}`, pack: step.pack, say: ran ? `Step ${step.id} of the ${step.pack} pack ran, but does not pass its check.` : `Step ${step.id} of the ${step.pack} pack failed.`, repair: "apply" });
    report.ok = false;
  }
  const existingHuman = new Map(before.human.map((step) => [ledgerKey(step), step]));
  for (const step of context.dryRun ? [] : plan.human) {
    const origin = originOf(plan, step.pack);
    const key = ledgerKey(step);
    const prev = existingHuman.get(key);
    if (!gated.repaired.has(step) && prev && (prev.origin ? !Bun.deepEquals(prev.origin, origin) : Boolean(options.vouch))) continue;
    if (step.undo && (gated.passed.includes(step) || (await run(step.probe)) === 0)) await changeLedger(options.home, "human", key, { pack: step.pack, id: step.id, probe: step.left ?? step.probe, undo: step.undo, ...(origin ? { origin } : {}) });
  }
  for (const step of context.dryRun ? [] : leftHuman(plan, before)) {
    const unvouched = await provenance(step, options.vouch);
    if (unvouched) {
      report.findings.push(unvouched);
      continue;
    }
    if (!heldCodes.includes(await run(step.probe, { [undoVariable]: ledgerKey(step) }))) await changeLedger(options.home, "human", ledgerKey(step));
  }
  await undo(items.filter((item) => item.cause !== "pack"));
  await reportHeldLedger(before, new Set(items.map((item) => ledgerKey(item.step))), new Set(leftHuman(plan, before).map(ledgerKey)));
  if (plan.quarantine && unreachable(plan).length) unrecorded();
  const done = await configure();
  if (!context.dryRun) {
    const incomplete = !report.ok || lingering;
    const keepPacks = incomplete ? (plan.quarantine?.packs ?? []) : [];
    const keepSources = incomplete ? (plan.quarantine?.sources ?? []) : [];
    const keepUnknown = [...new Set([...(owners?.unknown ?? []), ...quarantined.unknown])];
    await saveOwners(options.home, nextOwners(given, owners, keepPacks, keepSources, revoked, incomplete, unreachedRunners, keepUnknown, unconfirmed || unreachedRunners.size > 0, failedUpstreams), owners);
  }
  return done;
}

type RevokedOwner = { key: string; source: string; commitSha: string; reason: string; retired?: true };

async function revokedOwners(plan: Plan, owners: Awaited<ReturnType<typeof readOwners>>, vouch: Vouch | undefined): Promise<{ keys: Set<string>; entries: RevokedOwner[] }> {
  const keys = new Set<string>();
  const entries = new Map<string, RevokedOwner>();
  if (!vouch || !owners) return { keys, entries: [] };
  const active = new Set((plan.thirdPartySources ?? []).map((item) => ownerKey(item.origin)));
  const retained = (owner: Owner, packName?: string) =>
    (plan.unreachable ?? []).some((source) => sameDestination(owner, source)) ||
    (plan.thirdPartySources ?? []).some((source) => source.source === owner.source || source.origin.repoKey === owner.repoKey) ||
    plan.packs.some((pack) => pack.available && (pack.name === packName || (pack.origin?.trustClass === "third-party" && (pack.source === owner.source || pack.origin.repoKey === owner.repoKey))));
  const checked = new Map<string, { ok: true } | { ok: false; reason: string }>();
  const inspect = async (owner: Owner, retired: boolean, packName?: string) => {
    if (owner.trustClass !== "third-party") return;
    if (!retired && !retained(owner, packName)) return;
    const key = ownerKey(owner);
    if (active.has(key)) return;
    let verdict = checked.get(key);
    if (!verdict) {
      verdict = await vouch(owner);
      checked.set(key, verdict);
    }
    if (verdict.ok) return;
    keys.add(key);
    const id = `${owner.source}\0${key}`;
    if (!entries.has(id)) entries.set(id, { key, source: owner.source, commitSha: owner.commitSha, reason: verdict.reason, ...(retired ? { retired: true } : {}) });
  };
  for (const [name, owner] of Object.entries(owners.packs)) await inspect(owner, false, name);
  for (const owner of Object.values(owners.sources ?? {})) await inspect(owner, false);
  for (const owner of owners.retired ?? []) await inspect(owner, true, owner.pack);
  return { keys, entries: [...entries.values()] };
}

function sourceFindings(plan: Plan, revoked: RevokedOwner[]): Finding[] {
  const gatedNames = new Set((plan.gated ?? []).map((source) => source.source));
  const gated = (plan.gated ?? []).map((source) => {
    const packs = plan.quarantine?.packs.filter((pack) => !plan.packs.some((item) => item.available && item.name === pack)) ?? [];
    return { id: `source:held:${source.source}`, pack: "engine", say: `${source.reason}.${packs.length ? ` Hedge turns off the ${packs.join(", ")} ${packs.length === 1 ? "pack" : "packs"} it set up from that source.` : ""}`, todo: true as const };
  });
  const outageNames = new Set((plan.unreachable ?? []).map((source) => source.source));
  const dropped = revoked
    .filter((entry) => !gatedNames.has(entry.source) && (outageNames.has(entry.source) || entry.retired))
    .map((entry) => ({ id: `source:revoked:${entry.source}`, pack: "engine", say: `Hedge turns off what ${entry.source} set up at ${entry.commitSha.slice(0, 12)}: ${entry.reason}.`, todo: true as const }));
  const unloaded = (plan.unloaded ?? []).map((source) => ({ id: `source:unloaded:${source.source}`, pack: "engine", say: `The pack source ${source.source} did not load: ${source.reason}.`, todo: true as const }));
  return [...gated, ...dropped, ...unloaded];
}

export const todoLines = (findings: Finding[]) => findings.filter((finding) => finding.todo).map((finding) => `\nTo do: ${finding.say}`).join("");

const waitsForCheck = (plan: Plan, entry: Plan["config"][number]) => entry.after !== undefined && !plan.human.some((step) => step.pack === entry.pack && step.id === entry.after);

const droppedConfig = (entry: Plan["config"][number]): Plan["dropped"][number] => ({ pack: entry.pack, item: `config ${entry.provider}:${entry.key}`, reason: `check ${entry.after} does not pass`, check: entry.after });

export type HumanStepsResult = { failing: Array<Owned<HumanStep>>; unchecked: Array<Owned<HumanStep>> };

const probeTimeoutMs = 5_000;

export async function humanStepsLeft(
  plan: Plan,
  options: { home: string; run?: Runner; timeoutMs?: number; sleep?: (ms: number) => Promise<void> },
): Promise<HumanStepsResult> {
  if (!plan.human.length) return { failing: [], unchecked: [] };
  const limitMs = options.timeoutMs ?? probeTimeoutMs;
  const env = withLegacyNames({ ...Bun.env, HOME: options.home, ...(plan.machine.profileDir ? { HEDGE_PROFILE_DIR: plan.machine.profileDir } : {}) });
  const active = new Set<() => void>();
  const onSignal = (signal: NodeJS.Signals) => {
    for (const stop of active) stop();
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    process.kill(process.pid, signal);
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  try {
    const results = await Promise.all(
      plan.human.map(async (step): Promise<{ step: Owned<HumanStep>; state: "ok" | "failing" | "unchecked" }> => {
        const command = engineCommand(step.probe, plan.engineRoot);
        if (options.run) {
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            const deadline = options.sleep
              ? options.sleep(limitMs).then(() => ({ timedOut: true as const }))
              : new Promise<{ timedOut: true }>((resolve) => {
                  timer = setTimeout(() => resolve({ timedOut: true }), limitMs);
                });
            const outcome = await Promise.race([
              options.run(command).then((code) => ({ timedOut: false as const, code })),
              deadline,
            ]);
            if (outcome.timedOut) return { step, state: "unchecked" };
            return { step, state: outcome.code === 0 ? "ok" : "failing" };
          } catch {
            return { step, state: "failing" };
          } finally {
            if (timer !== undefined) clearTimeout(timer);
          }
        }
        if (!command.length) return { step, state: "failing" };
        const state = await new Promise<"ok" | "failing" | "unchecked">((resolve) => {
          let settled = false;
          let child: ReturnType<typeof spawn> | undefined;
          let timer: ReturnType<typeof setTimeout> | undefined;
          const stop = () => {
            if (child?.pid !== undefined) {
              try {
                process.kill(process.platform === "win32" ? child.pid : -child.pid, "SIGKILL");
              } catch {}
            }
            try {
              child?.kill("SIGKILL");
            } catch {}
            child?.unref();
          };
          const finish = (outcome: "ok" | "failing" | "unchecked") => {
            if (settled) return;
            settled = true;
            active.delete(stop);
            if (timer !== undefined) clearTimeout(timer);
            resolve(outcome);
          };
          try {
            child = spawn(command[0]!, command.slice(1), { stdio: "ignore", env, detached: process.platform !== "win32" });
          } catch {
            finish("failing");
            return;
          }
          active.add(stop);
          const onTimeout = () => {
            if (settled) return;
            stop();
            finish("unchecked");
          };
          if (options.sleep) void options.sleep(limitMs).then(onTimeout);
          else timer = setTimeout(onTimeout, limitMs);
          child.once("error", () => finish("failing"));
          child.once("exit", (code) => finish(code === 0 ? "ok" : "failing"));
        });
        return { step, state };
      }),
    );
    return {
      failing: results.filter((item) => item.state === "failing").map((item) => item.step),
      unchecked: results.filter((item) => item.state === "unchecked").map((item) => item.step),
    };
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
}

export async function check(plan: Plan, options: { home: string; adapters?: Adapter[]; run?: Runner; vouch?: Vouch }): Promise<Report> {
  const run = viaEngine(plan, options.run ?? spawnRunner(options.home, plan.machine.profileDir));
  const { report, checks } = await reconcile(plan, { ...options, dryRun: true });
  for (const item of plan.checks) {
    if (report.findings.some((finding) => finding.id === `check:${item.id}` && finding.pack === item.pack)) continue;
    const code = checks.find(([ran]) => ran === item)?.[1] ?? (await run(item.run));
    if (code !== 0) report.findings.push(checkFinding(item, code));
  }
  const waits = waiter(plan, run);
  for (const step of plan.steps) {
    if (await waits(step)) continue;
    if (step.check && (await run(step.check)) !== 0) report.findings.push({ id: `step:${step.id}`, pack: step.pack, say: `Step ${step.id} of the ${step.pack} pack does not pass its check.`, repair: "apply" });
  }
  const ledger = currentNames(await readLedger(options.home), packOf(plan));
  for (const { step, cause } of undoItems(plan, ledger.steps)) {
    if (report.actions.some((action) => action.target === `step ${step.pack}/${step.id}`)) report.findings.push({ id: `undo:${step.id}`, pack: step.pack, say: `${stillHolds(step, cause)} Run hedge apply to undo it.`, repair: "apply" });
  }
  report.findings.push(...(await leftByHand(plan, ledger, run, options.vouch)), ...secretsLeft(plan, options.home));
  for (const step of plan.human) {
    const reported = report.findings.some((finding) => finding.id === `human:${step.id}` && finding.pack === step.pack);
    if (!reported && (await run(step.probe)) === 0) continue;
    report.humanLeft.push(step);
    if (!reported) report.findings.push(humanFinding(step, true));
  }
  if (report.findings.some((finding) => finding.repair || finding.id.startsWith("kept:"))) report.ok = false;
  return report;
}

function checkFinding(item: Owned<PackCheck>, code: number): Finding {
  const id = `check:${item.id}`;
  return code === waitsForPerson && item.todo ? { id, pack: item.pack, say: item.todo, todo: true } : { id, pack: item.pack, say: item.say, repair: "apply" };
}

const repairedByHedge = (step: HumanStep) => step.repair !== undefined && !step.command;

function humanFinding(step: Owned<HumanStep>, repairStillToRun: boolean): Finding {
  return { id: `human:${step.id}`, pack: step.pack, say: step.command ? `${step.say} Run: ${step.command}` : step.say, repair: repairStillToRun && repairedByHedge(step) ? "apply" : "human" };
}

/** Tests each check once, running a Hedge repair first when a human step's probe fails and repairs are on, then drops the items whose check fails. It tests the checks that served services wait for first, which only the hub can, and fills their credentials, so a repair that reads a credential sees it in the same apply. */
async function gate(plan: Plan, run: Runner, repair: boolean, issue?: (ready: CatalogEntry[]) => Promise<Finding[]>): Promise<{ plan: Plan; failed: Array<Owned<HumanStep>>; passed: Array<Owned<HumanStep>>; repaired: Set<Owned<HumanStep>>; issued: Finding[] }> {
  const tested = new Map<Owned<HumanStep>, boolean>();
  const repaired = new Set<Owned<HumanStep>>();
  const probe = async (step: Owned<HumanStep>) => {
    if ((await run(step.probe)) === 0) return true;
    const fixed = repair && step.repair !== undefined && (await run(step.repair)) === 0 && (await run(step.probe)) === 0;
    if (fixed) repaired.add(step);
    return fixed;
  };
  const passes = async (step: Owned<HumanStep> | undefined) => {
    if (!step) return false;
    if (!tested.has(step)) tested.set(step, await probe(step));
    return tested.get(step)!;
  };
  const checkOf = (pack: string, id: string) => plan.human.find((step) => step.pack === pack && step.id === id);
  const ready: CatalogEntry[] = [];
  for (const entry of plan.catalog ?? []) if (!entry.after || plan.pullsFromHub || (await passes(checkOf(entry.pack, entry.after)))) ready.push(entry);
  const issued = issue ? await issue(ready) : [];
  if (repair) for (const step of plan.human) if (step.repair) await passes(step);
  const jobs: Plan["jobs"] = [];
  const dropped: Plan["dropped"] = [];
  for (const job of plan.jobs) {
    if (!job.after || (await passes(plan.human.find((step) => step.pack === job.pack && step.id === job.after)))) jobs.push(job);
    else dropped.push({ pack: job.pack, item: `job ${job.id}`, reason: `check ${job.after} does not pass`, check: job.after });
  }
  const config: Plan["config"] = [];
  for (const entry of plan.config) {
    if (waitsForCheck(plan, entry)) continue;
    if (!entry.after || (await passes(checkOf(entry.pack, entry.after)))) config.push(entry);
    else dropped.push(droppedConfig(entry));
  }
  const failed = [...tested].filter(([, passed]) => !passed).map(([step]) => step);
  const passed = [...tested].filter(([, passed]) => passed).map(([step]) => step);
  return { plan: { ...plan, jobs, config, dropped: [...plan.dropped, ...dropped] }, failed, passed, repaired, issued };
}

type Cause = { workflow: string } | "pack" | "plan";
type UndoItem = { step: LedgerStep; cause: Cause };
type Held = "yes" | "no" | "waits" | "unsure" | "unknown";

const heldCodes = [0, cannotTell];

const originOf = (plan: Plan, pack: string) => plan.packs.find((item) => item.name === pack)?.origin;

function ledgerStep(plan: Plan, step: Plan["steps"][number]): LedgerStep {
  const prerequisite = step.after ? plan.human.find((human) => human.pack === step.pack && human.id === step.after)?.probe : undefined;
  const origin = originOf(plan, step.pack);
  return { pack: step.pack, id: step.id, check: step.left ?? step.check!, undo: step.undo!, ...(step.after ? { after: step.after } : {}), ...(prerequisite ? { prerequisite } : {}), ...(origin ? { origin } : {}) };
}

async function provenance(row: { pack: string; id: string; origin?: SourceOrigin }, vouch: Vouch | undefined): Promise<Finding | undefined> {
  if (!vouch) return undefined;
  const hold = (why: string): Finding => ({ id: `undo:${row.id}`, pack: row.pack, say: `Hedge runs no command of step ${row.id} of the ${row.pack} pack to undo it: ${why}. Undo what it set by hand if you no longer want it.`, todo: true });
  if (!row.origin) return hold("the step ledger names no source it came from");
  const vouched = await vouch(row.origin);
  return vouched.ok ? undefined : hold(vouched.reason);
}

/** The steps to undo: those whose workflow is off while their pack is on, and those the ledger holds that left the plan, except in a pack the profile lists but cannot load. A step the ledger holds is undone with the commands it had when it last held. */
function undoItems(plan: Plan, ledger: LedgerStep[]): UndoItem[] {
  const recorded = new Map(ledger.map((step) => [ledgerKey(step), step]));
  const fromPlan = (plan.undo ?? []).map((step) => ({ step: recorded.get(ledgerKey(step)) ?? { ...ledgerStep(plan, step), ...(step.prerequisite ? { prerequisite: step.prerequisite } : {}) }, cause: { workflow: step.workflow! } }));
  const planned = new Set([...plan.steps, ...(plan.undo ?? [])].map(ledgerKey));
  const listed = new Set(plan.packs.map((pack) => pack.name));
  const unloaded = new Set(plan.packs.filter((pack) => !pack.available).map((pack) => pack.name));
  const fromLedger = ledger.filter((step) => !planned.has(ledgerKey(step)) && !unloaded.has(step.pack)).map((step) => ({ step, cause: listed.has(step.pack) ? ("plan" as const) : ("pack" as const) }));
  return [...fromPlan, ...fromLedger];
}

const because = (step: LedgerStep, cause: Cause) => (cause === "pack" ? `the ${step.pack} pack is off` : cause === "plan" ? "this machine no longer plans it" : `workflow ${cause.workflow} is off`);
const whose = (cause: Cause) => (cause === "pack" ? "which is off" : cause === "plan" ? "now that this machine no longer plans it" : `whose workflow ${cause.workflow} is off`);
const though = (cause: Cause) => (cause === "pack" ? "the pack is off" : cause === "plan" ? "this machine no longer plans it" : `its workflow ${cause.workflow} is off`);

function stillHolds(step: LedgerStep, cause: Cause) {
  const what = `step ${step.id} of the ${step.pack} pack`;
  if (cause === "pack") return `The ${step.pack} pack is off, but ${what} still holds what it set.`;
  if (cause === "plan") return `This machine no longer plans ${what}, but it still holds what it set.`;
  return `The workflow ${cause.workflow} is off, but ${what} still holds what it set.`;
}

/** The human steps of the ledger that left the plan, except in a pack the profile lists but cannot load. */
function leftHuman(plan: Plan, ledger: Ledger) {
  const planned = new Set(plan.human.map(ledgerKey));
  const unloaded = new Set(plan.packs.filter((pack) => !pack.available).map((pack) => pack.name));
  return ledger.human.filter((step) => !planned.has(ledgerKey(step)) && !unloaded.has(step.pack));
}

/** The human steps of the ledger that left the plan and whose probe still passes, each with what a person does to remove it. */
async function leftByHand(plan: Plan, ledger: Ledger, run: Runner, vouch: Vouch | undefined): Promise<Finding[]> {
  const listed = new Set(plan.packs.map((pack) => pack.name));
  const findings: Finding[] = [];
  for (const step of leftHuman(plan, ledger)) {
    const unvouched = await provenance(step, vouch);
    if (unvouched) {
      findings.push(unvouched);
      continue;
    }
    if ((await run(step.probe, { [undoVariable]: ledgerKey(step) })) !== 0) continue;
    const cause = listed.has(step.pack) ? `This machine no longer plans the ${step.id} step of the ${step.pack} pack.` : `The ${step.pack} pack is off.`;
    findings.push({ id: `left:${step.id}`, pack: step.pack, say: `${cause} ${step.undo}` });
  }
  return findings;
}

/** A note for each folder of pack secrets whose pack is off: Hedge keeps them, because a credential is costly to make again. */
function secretsLeft(plan: Plan, home: string): Finding[] {
  const on = new Set(plan.packs.map((pack) => pack.name));
  const folder = join(home, ".config/hedge/secrets");
  const packs = existsSync(folder) ? readdirSync(folder, { withFileTypes: true }).filter((entry) => entry.isDirectory() && packName.test(entry.name) && !on.has(entry.name)).map((entry) => entry.name) : [];
  return packs.sort().map((pack) => ({ id: `secrets:${pack}`, pack, say: `The ${pack} pack is off. Its secrets stay in ~/.config/hedge/secrets/${pack}. Delete that folder when you no longer need them.` }));
}

async function undoHeld(step: LedgerStep, run: Runner): Promise<Held> {
  const code = await run(step.check);
  if (!heldCodes.includes(code)) return "no";
  const waits = step.after !== undefined && !(step.prerequisite && (await run(step.prerequisite)) === 0);
  if (code === 0) return waits ? "waits" : "yes";
  return waits ? "unsure" : "unknown";
}

function undoFinding(step: LedgerStep, cause: Cause, held: Exclude<Held, "yes" | "no">): Finding {
  const id = `undo:${step.id}`;
  if (held === "unknown") return { id, pack: step.pack, say: `Hedge cannot tell whether step ${step.id} of the ${step.pack} pack still holds what it set, though ${though(cause)}.`, repair: "apply" };
  const say = `Step ${step.id} of the ${step.pack} pack waits for ${step.after} before Hedge can undo it.`;
  return held === "waits" ? { id, pack: step.pack, say, repair: "human" } : { id, pack: step.pack, say };
}

/** Whether a pack step still waits for its human step. Each human step is probed once, when its first waiting step comes up, so earlier steps can install what the probe runs. */
function waiter(plan: Plan, run: Runner) {
  const passed = new Map<string, boolean>();
  return async (step: Plan["steps"][number]) => {
    if (!step.after) return false;
    const key = `${step.pack}:${step.after}`;
    if (!passed.has(key)) {
      const human = plan.human.find((item) => item.pack === step.pack && item.id === step.after);
      passed.set(key, human ? (await run(human.probe)) === 0 : false);
    }
    return !passed.get(key);
  };
}

/** The sources whose packs or skills this plan lacks because they could not be fetched. */
function unreachable(plan: Plan) {
  const packs = plan.packs.filter((pack) => !pack.available && pack.reason?.startsWith("not found; unreachable")).map((pack) => `the ${pack.name} pack`);
  const skills = plan.dropped.filter((item) => item.reason === "its source is unreachable").map((item) => `${item.item} of ${item.pack}`);
  return [...packs, ...skills];
}

const packOf = (plan: Plan) => (name: string) => listedPack(plan, name);

function waitingFindings(plan: Plan): Finding[] {
  return plan.workflows.filter((workflow) => workflow.unset).map((workflow) => ({ id: `waits:${workflow.id}`, pack: workflow.pack, say: `Workflow ${workflow.id} stays off until you set ${workflow.unset}. Set it with hedge set ${workflow.unset}=<value>.` }));
}

function neededFindings(plan: Plan): Finding[] {
  return plan.workflows.flatMap((workflow) => (workflow.needs ? [{
    id: `needs:${workflow.id}`,
    pack: workflow.pack,
    say: neededSay(plan, workflow.id, workflow.needs, workflow.adds ?? []),
    todo: true as const,
  }] : []));
}

function neededSay(plan: Plan, id: string, needs: string[], adds: Array<{ workflow: string; packs: string[] }>): string {
  const off = needs.filter((need) => plan.workflows.find((workflow) => workflow.id === need)?.reason === "turned off");
  const turnOn = off.length ? ` Turn it on with hedge packs --workflows ${off.map((need) => `${need}=on`).join(",")}.` : "";
  const addPack = adds.map(({ workflow, packs }) => ` Workflow ${workflow} is in ${packs.length > 1 ? `one of the packs ${packs.join(", ")}` : `the ${packs[0]} pack`}, which your profile leaves out. Add it and turn the workflow on with hedge packs --add ${packs.length > 1 ? "<pack>" : packs[0]} --workflows ${workflow}=on.`).join("");
  const where = plan.hub && !plan.onHub ? `hedge apply here and on your hub ${plan.hub}, and do what their To do lines name, such as a sign-in that only the hub shows` : "hedge apply and do what its To do lines name, such as a sign-in";
  return `Workflow ${id} is on in your profile but stays off until workflow ${needs.join(", ")} runs.${turnOn}${addPack} Then run ${where}.`;
}

function packFindings(plan: Plan): Finding[] {
  return plan.packs
    .filter((pack) => !pack.available || pack.reason)
    .map((pack) => ({ id: `pack:${pack.name}`, pack: pack.name, say: pack.available ? `The ${pack.name} pack uses its last fetched files: ${pack.reason}` : `The ${pack.name} pack is not applied: ${pack.reason}` }));
}

function shownDrops(plan: Plan): Finding[] {
  return plan.dropped.filter((item) => item.shown).map((item) => ({ id: `dropped:${item.item}`, pack: item.pack, say: `Hedge leaves out the ${item.item}: ${item.reason}.` }));
}

function repeatFindings(plan: Plan): Finding[] {
  return (plan.repeatedHeadings ?? []).map((entry) => ({
    id: `repeats:${entry.guide}:${entry.section}:${entry.heading}`,
    pack: entry.pack,
    say: `Section "${entry.section}" of the ${entry.pack} pack repeats the heading "${entry.heading}" of ${entry.owner} in ~/.agents/guides/${entry.guide}.md. Agents then read two versions of one rule. Keep only what the guide does not say, under a heading of its own, or change the rule with a setting.`,
    todo: true as const,
  }));
}

function hubFindings(plan: Plan): Finding[] {
  const left = plan.dropped.filter((item) => item.reason === hublessReason).length;
  if (!left) return [];
  const items = left === 1 ? "1 item that runs" : `${left} items that run`;
  return [{ id: "hubless", pack: "engine", say: `Your profile lists devboxes but names no hub, so this machine leaves out ${items} on the hub. Run hedge hub here on the machine that should be the hub.` }];
}

function viaEngine(plan: Plan, run: Runner): Runner {
  return (command, env) => run(engineCommand(command, plan.engineRoot), env);
}

/** Names the step in HEDGE_UNDO, so a nested hedge runs the command of a pack that is off, but only for this step's undo, check and prerequisite. */
const undoRunner = (run: Runner, step: LedgerStep): Runner => (command) => run(command, { [undoVariable]: ledgerKey(step) });

/** Runs commands with the plan's home directory as HOME, so a step installs into the home it applies to, and with the plan's profile, so a nested hedge reads the profile this run applies or checks. */
function spawnRunner(home: string, profileDir: string | undefined): Runner {
  return async (command, env = {}) => {
    try {
      return await Bun.spawn(command, { stdout: "ignore", stderr: "ignore", env: withLegacyNames({ ...Bun.env, HOME: home, ...(profileDir ? { HEDGE_PROFILE_DIR: profileDir } : {}), ...env }) }).exited;
    } catch {
      return 127;
    }
  };
}
