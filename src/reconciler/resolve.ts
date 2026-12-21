import { makesOwnDevbox } from "../setup/defaults.ts";
import { type Stats, existsSync, readdirSync, readFileSync, lstatSync, realpathSync, statSync } from "node:fs";
import { basename, isAbsolute, join, normalize, relative, resolve as resolvePath, sep } from "node:path";
import { isUpstreamDeclaration, upstreamNameFromText } from "./gateway-upstreams.ts";
import type {
  AiPlan,
  AvailableSource,
  DesiredFile,
  EntryField,
  FetchedSource,
  KnownMachine,
  LoadedPack,
  MachineFile,
  MachineRole,
  ModelRow,
  Need,
  Os,
  PackJob,
  PackManifest,
  PackSetting,
  Plan,
  Profile,
  Provider,
  Owned,
  ResolvedPack,
  Scope,
  SettingEntry,
  SettingValue,
  T3ProjectScript,
  Workflow,
} from "../pack/types.ts";
import { signerSetting } from "../adapters/identity/signers.ts";
import { hubOnlySetting, wholeRoutes } from "../adapters/provider-config/proxy-route.ts";
import { oldLoopValues, withLoopEntries } from "../profile/loop-entries.ts";
import { entriesProblem, entryField } from "../pack/entries.ts";
import { engineSettings } from "../pack/manifest.ts";
import { fetchDestination, isAllowedThirdPartyConfigKey, isAllowedThirdPartyTarget, isSkillName, normalizeRepoKey } from "../pack/source-policy.ts";
import { oldNameOnly, packAliases, packNamed, packsNamed, type PackAliases } from "../pack/aliases.ts";
import { besideTheHub, isMember, kindOf, linuxMembers, placedMachine } from "../profile/profile.ts";
import { forwardId, hubForward } from "../hub/ssh.ts";
import { defaultPinHint } from "../setup/defaults.ts";
import { asHedgeLine } from "./engine-command.ts";

export class ResolveError extends Error {}

const hubAlias = "hub.alias";

export const engineCommands = ["setup", "apply", "doctor", "update", "packs", "settings", "set", "devbox", "machine", "hub", "run", "credential", "share-usage", "triage", "source", "refresh", "import-fleet", "retire-fleet", "help", "--help"];

/** Why a machine leaves out an item of the hub while a profile with devboxes names no hub. */
export const hublessReason = "your profile names no hub. Run hedge hub here on the machine that should be the hub.";

/** Guide names the engine writes itself. */
const engineGuides = ["skill-settings"];
export const contextRepoSetting = "context.repo";
const contextPathSetting = "context.path";

type Candidate = LoadedPack & { source: AvailableSource };

export function resolve(profile: Profile, known: KnownMachine, sources: FetchedSource[]): Plan {
  const machine = placedMachine(known, profile);
  const os = machine.os;
  const { order, packs, aliases, byOldName } = choosePacks(profile, sources);
  const owners = ownerSettings(sources);
  checkUniqueIds(order);
  const engine = sources.find((source): source is AvailableSource => source.ref.name === "engine" && !("error" in source));
  const plan: Plan = {
    machine,
    ...(profile.hub ? { hub: profile.hub } : {}),
    ...(engine ? { engineRoot: engine.dir } : {}),
    os,
    ai: profile.plan,
    packs,
    ...(aliases.size ? { aliases: Object.fromEntries([...aliases].map(([name, alias]) => [name, alias.pack])) } : {}),
    workflows: [],
    files: [],
    config: [],
    owners: {},
    jobs: [],
    human: [],
    steps: [],
    checks: [],
    commands: {},
    handlers: {},
    models: modelTable(order, profile),
    settings: {},
    unanswered: [],
    ask: [],
    dropped: [],
  };
  const gated = sources.flatMap((source) => ("error" in source && source.gated ? [{ source: source.ref.name, repoKey: source.gated.repoKey, reason: source.error + defaultPinHint(source.ref) }] : []));
  if (gated.length) plan.gated = gated;
  const unreachable = sources.flatMap((source) => ("error" in source && !source.gated ? [{ source: source.ref.name, repoKey: normalizeRepoKey(source.ref.repo), destination: fetchDestination(source.ref.repo) }] : []));
  if (unreachable.length) plan.unreachable = unreachable;
  const thirdPartySources = sources.flatMap((source) =>
    !("error" in source) && source.origin?.trustClass === "third-party"
      ? [{
          source: source.ref.name,
          dir: source.dir,
          origin: source.origin,
          ...(!source.origin.repoKey.startsWith("github:") ? { destination: fetchDestination(source.ref.repo) } : {}),
          ...(source.packs.length === 0 ? { skillsOnly: true as const } : {}),
        }]
      : [],
  );
  if (thirdPartySources.length) plan.thirdPartySources = thirdPartySources;
  const unloaded = sources.flatMap((source) => ("error" in source && source.todo ? [{ source: source.ref.name, reason: source.error }] : []));
  if (unloaded.length) plan.unloaded = unloaded;
  const names = new Set(order.map((pack) => pack.manifest.name).filter((name) => !byOldName.has(name)));
  const active = activateWorkflows(profile, machine, order, names, byOldName, owners, plan);
  packsToAdd(plan, sources.flatMap((source) => ("error" in source ? [] : source.packs.map((pack) => pack.manifest))));
  const solo = !profile.hub && machine.role !== "devbox" && !names.has("hub") && !profile.devboxes?.length && !machine.devboxes?.length;
  const hubless = !profile.hub && Boolean(profile.devboxes?.length);
  const onceRunner = linuxMembers(profile).find((name) => name !== profile.hub) ?? profile.hub ?? profile.devboxes?.[0];
  const kinds = new Set<MachineRole | "solo">([machine.role, ...(machine.role === "hub" && isMember(profile, machine) ? [kindOf(os, machine.coder, true)] : [])]);
  if (machine.role === "hub" || solo) plan.onHub = true;
  const declared = declaredWorkflows(sources);
  const fits = (pack: string, item: Scope, label: string) => {
    const unknown = declared && item.unless?.find((id) => !declared.has(id));
    if (unknown) throw new ResolveError(`${pack}: ${label} gives way to workflow ${unknown}, which no pack declares`);
    const elected = (item.oncePerHedge ?? item.oncePerFleet) && onceRunner ? machine.name === onceRunner : undefined;
    const reason =
      item.on && !item.on.includes(os) ? `not on ${os}`
      : elected === false ? `runs on one of your machines only, ${onceRunner}`
      : !elected && item.roles && !item.roles.some((role) => kinds.has(role)) && !(solo && item.roles.includes("solo")) ? (hubless && item.roles.includes("hub") ? hublessReason : `not on a ${machine.role}`)
      : (item.notOnHub || item.besideHub) && machine.role === "hub" ? "it reaches the hub from another machine"
      : item.besideHub && !profile.hub ? "your profile names no hub"
      : item.besideHub && !besideTheHub(profile, machine.name, os) ? (os === "darwin" ? "your profile does not list this Mac beside the hub" : "your profile does not list this machine beside the hub")
      : item.whenServed && !plan.catalog?.some((entry) => `${entry.pack}/${entry.id}` === item.whenServed) ? `the hub does not serve ${item.whenServed}`
      : item.plans && !item.plans.includes(profile.plan) ? `not for plan ${profile.plan}`
      : byOldName.has(pack) && !(item.workflow && byOldName.get(pack)!.has(item.workflow)) ? `your profile names ${pack} only by an old name`
      : item.workflow && !active.has(item.workflow) ? `workflow ${item.workflow} is off`
      : item.unless?.some((id) => active.has(id)) ? `gives way to workflow ${item.unless.find((id) => active.has(id))}`
      : undefined;
    if (reason) plan.dropped.push({ pack, item: label, reason });
    return !reason;
  };

  plan.catalog = serviceCatalog(order, profile, activeIds(settledWorkflows(profile, { ...machine, role: "hub" }, order, names, byOldName, owners)), byOldName, hubSystem(profile, machine));
  const packFiles: DesiredFile[] = [];
  const packUpstreams: Record<string, string[]> = {};
  const claimedUpstreams = new Map<string, { pack: string; outside: boolean; target: string }>();
  const unfit: Plan["config"] = [];
  for (const { manifest, dir, source } of order) {
    const pack = manifest.name;
    const outside = source.origin?.trustClass === "third-party";
    const allowed = (allows: boolean, label: string) => allows || !plan.dropped.push({ pack, item: label, reason: "a third-party pack may not write there", shown: true });
    for (const entry of manifest.files ?? []) {
      if (!fits(pack, entry, `file ${entry.target}`) || (outside && !allowed(isAllowedThirdPartyTarget(pack, entry.target), `file ${entry.target}`))) continue;
      const fileSource = within(dir, entry.path, pack);
      if (isUpstreamDeclaration(entry.target) && existsSync(fileSource)) {
        const upstream = upstreamNameFromText(readFileSync(fileSource, "utf8"));
        if (outside && !upstream) {
          plan.dropped.push({ pack, item: `file ${entry.target}`, reason: "the MCP gateway upstream declaration is invalid or uses a built-in name", shown: true });
          continue;
        }
        if (upstream) {
          const prev = claimedUpstreams.get(upstream);
          if (prev && prev.pack !== pack) {
            if (outside) {
              plan.dropped.push({ pack, item: `file ${entry.target}`, reason: `MCP gateway upstream ${upstream} is already declared by ${prev.pack}`, shown: true });
              continue;
            }
            if (prev.outside) {
              const dropIndex = packFiles.findIndex((file) => file.target === prev.target);
              if (dropIndex >= 0) packFiles.splice(dropIndex, 1);
              if (packUpstreams[prev.pack]) {
                packUpstreams[prev.pack] = packUpstreams[prev.pack]!.filter((item) => item !== upstream);
                if (!packUpstreams[prev.pack]!.length) delete packUpstreams[prev.pack];
              }
              plan.dropped.push({ pack: prev.pack, item: `file ${prev.target}`, reason: `MCP gateway upstream ${upstream} is already declared by ${pack}`, shown: true });
              claimedUpstreams.set(upstream, { pack, outside, target: entry.target });
            }
          } else if (!prev) {
            claimedUpstreams.set(upstream, { pack, outside, target: entry.target });
            if (outside) packUpstreams[pack] = [...new Set([...(packUpstreams[pack] ?? []), upstream])].sort();
          } else if (outside) {
            plan.dropped.push({ pack, item: `file ${entry.target}`, reason: `MCP gateway upstream ${upstream} is declared twice`, shown: true });
            continue;
          }
        }
      }
      packFiles.push({ target: entry.target, source: fileSource });
    }
    const rules = (manifest.codexRules ?? []).filter((entry) => fits(pack, { ...entry, plans: entry.plans ?? codexPlans }, `codex rules ${entry.path}`));
    if (rules.length) packFiles.push({ target: `.codex/rules/hedge-${pack}.rules`, content: rules.map((entry) => readFileSync(within(dir, entry.path, pack), "utf8").replace(/\n?$/, "\n")).join("") });
    for (const job of manifest.jobs ?? []) {
      if (!fits(pack, job, `job ${job.id}`)) continue;
      if (pack === "coder" && job.id === "devbox-grants" && makesOwnDevbox(profile.packs)) {
        plan.dropped.push({ pack, item: `job ${job.id}`, reason: "PostHog profiles disable remote Coder sign-in and renewal", shown: true });
        continue;
      }
      plan.jobs.push({ ...job, pack });
    }
    for (const step of manifest.human ?? []) if (fits(pack, step, `human ${step.id}`)) plan.human.push({ ...step, ...(step.command ? { command: asHedgeLine(step.command) } : {}), pack });
    for (const step of manifest.steps ?? []) {
      if (fits(pack, step, `step ${step.id}`)) plan.steps.push({ ...step, pack });
      else if (step.undo && plan.dropped.at(-1)?.reason === `workflow ${step.workflow} is off`) (plan.undo ??= []).push({ ...step, pack, prerequisite: manifest.human?.find((human) => human.id === step.after)?.probe });
    }
    for (const check of manifest.checks ?? []) if (fits(pack, check, `check ${check.id}`)) plan.checks.push({ ...check, pack });
    for (const handler of manifest.handlers ?? []) {
      if (!fits(pack, handler, `handler ${handler.seam}`)) continue;
      const other = plan.handlers[handler.seam];
      if (other) throw new ResolveError(`the ${handler.seam} handler is declared by both ${other.pack} and ${pack}`);
      const path = within(dir, handler.path, pack);
      if (!existsSync(path) || !statSync(path).isFile()) throw new ResolveError(`${pack}: the ${handler.seam} handler ${handler.path} is not a file`);
      plan.handlers[handler.seam] = handler.subcommands ? { pack, path, subcommands: handler.subcommands } : { pack, path };
    }
    for (const script of manifest.t3ProjectScripts ?? []) {
      if (!fits(pack, script, `t3 project script ${script.id}`)) continue;
      const twin = plan.t3ProjectScripts?.find((item) => `${item.pack}-${item.id}` === `${pack}-${script.id}`);
      if (twin) throw new ResolveError(`t3 project script ${script.id} of ${pack} and ${twin.id} of ${twin.pack} both get the id hedge-${pack}-${script.id}`);
      (plan.t3ProjectScripts ??= []).push({ ...script, pack });
    }
    for (const entry of manifest.config ?? []) {
      refuseProxySetting(pack, entry);
      if (outside && !allowed(isAllowedThirdPartyConfigKey(entry.provider, entry.key), `config ${entry.provider}:${entry.key}`)) continue;
      if (!fits(pack, entry, `config ${entry.provider}:${entry.key}`)) {
        unfit.push({ ...entry, pack });
        continue;
      }
      const owner = `${entry.provider}:${entry.key}`;
      if (plan.owners[owner]) throw new ResolveError(`${owner} is owned by both ${plan.owners[owner]} and ${pack}`);
      plan.owners[owner] = pack;
      plan.config.push({ ...entry, pack });
    }
  }
  if (forwardsToHub(profile, machine)) plan.reachesHub = true;
  if (plan.reachesHub || macOnHub(profile, machine)) plan.pullsFromHub = true;
  if (plan.reachesHub && plan.catalog.length) plan.jobs.push(hubForward(profile.hub!, plan.catalog));
  for (const entry of profile.overrides?.config ?? []) {
    refuseProxySetting("profile", entry);
    if (!fits("profile", entry, `config ${entry.provider}:${entry.key}`)) continue;
    const owner = `${entry.provider}:${entry.key}`;
    plan.config = plan.config.filter((item) => `${item.provider}:${item.key}` !== owner);
    plan.owners[owner] = "profile";
    plan.config.push({ ...entry, pack: "profile" });
  }
  const routes = wholeRoutes(plan.config, unfit);
  plan.config = routes.config;
  plan.dropped.push(...routes.dropped);

  const settings = machineDefaults(activeSettings(order, active, owners), machine);
  plan.settings = settingValues(settings, answersOf(profile, settings));
  plan.unanswered = settings.filter((setting) => plan.settings[setting.key] === undefined && !setting.optional && setting.ask !== "never");
  plan.ask = askedOnce(settings.filter(asksAtSetup), settings, answersOf(profile, settings)).map(({ pack: _, ...setting }) => setting);
  for (const job of plan.models.length ? plan.jobs : []) {
    if (job.task && !plan.models.some((row) => row.role === job.task!.modelRole)) throw new ResolveError(`job ${job.id} asks for model role ${job.task.modelRole}, which the model table lacks`);
  }
  plan.t3ProjectScripts = plan.t3ProjectScripts?.map((script) => withProjectSetting(script, plan.settings));
  plan.jobs = plan.jobs.flatMap((job) => withProject(job, plan, settings));
  const whole = order.map((candidate) => (byOldName.has(candidate.manifest.name) ? { ...candidate, manifest: { ...candidate.manifest, instructions: undefined, guides: undefined, skills: undefined } } : candidate));
  const otherFiles = [...instructionFiles(whole, profile, plan.models, active), ...packFiles, ...guideFiles(whole, settings, plan, oldLoopValues(profile.settings, settings.map((setting) => setting.key)))];
  if (plan.thirdPartySources?.length) {
    const composite = compositeOwners(whole, order, settings, active);
    if (Object.keys(composite).length) plan.packComposite = composite;
    if (Object.keys(packUpstreams).length) plan.packUpstreams = packUpstreams;
  }
  plan.files = checkTargets([...otherFiles, ...skillFiles(whole, profile, sources, plan, new Set(otherFiles.map((item) => item.target)))]);
  plan.commands = packCommands(order, plan.dropped);
  return plan;
}

function serviceCatalog(order: Candidate[], profile: Profile, active: Set<string>, byOldName: ByOldName, hubOs: Os) {
  const ports = new Map<number, string>();
  const served = order.flatMap(({ manifest }) =>
    (manifest.served ?? []).flatMap(({ id, port, health, after, ...scope }) => {
      if ((scope.plans && !scope.plans.includes(profile.plan)) || (byOldName.has(manifest.name) && !scope.workflow) || (scope.workflow && !active.has(scope.workflow))) return [];
      const name = `${manifest.name}/${id}`;
      const other = ports.get(port);
      if (other) throw new ResolveError(`port ${port} is claimed by both ${other} and ${name}`);
      ports.set(port, name);
      return [{ on: scope.on, entry: { pack: manifest.name, id, port, health, ...(after ? { after } : {}), ...(scope.workflow ? { workflow: scope.workflow } : {}) } }];
    }),
  );
  return served.filter(({ on }) => !on || on.includes(hubOs)).map(({ entry }) => entry);
}

function hubSystem(profile: Pick<Profile, "hub" | "systems">, machine: KnownMachine): Os {
  if (machine.role === "hub") return machine.os;
  return profile.hub !== undefined && profile.systems && Object.hasOwn(profile.systems, profile.hub) ? profile.systems[profile.hub]! : "linux";
}

/** A Linux node that the profile names, other than the hub, reaches the hub's services through its own forward. A Mac keeps its hub tunnel, and boxes keep today's forwards. */
function forwardsToHub(profile: Profile, machine: KnownMachine) {
  return machine.os === "linux" && profile.hub !== undefined && machine.name !== undefined && machine.name !== profile.hub && !boxName.test(machine.name) && Boolean(profile.devboxes?.includes(machine.name));
}

const boxName = /^box-/;

/** A Mac keeps its own tunnel to the hub, so it gets no forward, but it pulls its credentials from the hub like any node. */
function macOnHub(profile: Profile, machine: KnownMachine) {
  return machine.os === "darwin" && profile.hub !== undefined && machine.name !== undefined && machine.name !== profile.hub;
}

/** Workflow and job ids are global: the profile and the Jobs adapter key on them alone. */
function checkUniqueIds(order: Candidate[]) {
  for (const kind of ["workflows", "jobs"] as const) {
    const seen = new Map<string, string>();
    for (const { manifest } of order) {
      for (const { id } of manifest[kind] ?? []) {
        if (kind === "jobs" && id === forwardId) throw new ResolveError(`${manifest.name}: job ${forwardId} is reserved by the engine`);
        const other = seen.get(id);
        if (other) throw new ResolveError(`${kind === "jobs" ? "job" : "workflow"} ${id} is declared by both ${other} and ${manifest.name}`);
        seen.set(id, manifest.name);
      }
    }
  }
}

const codexPlans: AiPlan[] = ["codex", "both"];

type OwnerSettings = { listed: Set<string>; declared: Set<string> };

const hasPrefix = (key: string, prefixes: string[]) => prefixes.some((prefix) => key.startsWith(`${prefix}.`));
const ownsSetting = (manifest: PackManifest, key: string) => hasPrefix(key, [manifest.name, ...(manifest.aliases ?? []).map((alias) => alias.name)]);
const borrowsSetting = (manifest: PackManifest, key: string) => !engineSettings.includes(key) && !ownsSetting(manifest, key) && hasPrefix(key, manifest.settingPrefixes ?? []);

function ownerSettings(sources: FetchedSource[]): OwnerSettings {
  const manifests = sources.flatMap((source) => ("error" in source ? [] : source.packs.map(({ manifest }) => manifest)));
  return {
    listed: new Set(manifests.flatMap((manifest) => (manifest.workflows ?? []).flatMap((workflow) => (workflow.settings ?? []).filter((key) => ownsSetting(manifest, key))))),
    declared: new Set(manifests.flatMap((manifest) => (manifest.settings ?? []).map((setting) => setting.key).filter((key) => ownsSetting(manifest, key)))),
  };
}

/** The workflow ids every source declares, or undefined while a source is unreachable and may declare more. */
function declaredWorkflows(sources: FetchedSource[]) {
  if (sources.some((source) => "error" in source)) return undefined;
  return new Set(sources.flatMap((source) => ("error" in source ? [] : source.packs.flatMap((pack) => (pack.manifest.workflows ?? []).map((workflow) => workflow.id)))));
}

/** Every target stays inside the home directory, and no two files share one. */
const providerConfigFiles = [".claude/settings.json", ".codex/config.toml"];

function checkTargets(files: DesiredFile[]) {
  const seen = new Set<string>();
  for (const { target } of files) {
    const clean = normalize(target);
    if (isAbsolute(target) || clean !== target || clean === ".." || clean.startsWith(`..${sep}`)) throw new ResolveError(`target ${target} leaves the home directory`);
    if (seen.has(target)) throw new ResolveError(`two files want ${target}`);
    if (providerConfigFiles.includes(target)) throw new ResolveError(`${target} belongs to the provider config; set its keys with config entries`);
    seen.add(target);
  }
  return files;
}

function refuseProxySetting(pack: string, entry: { provider: Provider; key: string; value?: unknown }) {
  if (pack === "hub") return;
  const setting = hubOnlySetting(entry.provider, entry.key, entry.value);
  if (setting) throw new ResolveError(`${pack === "profile" ? "your profile" : `the ${pack} pack`} sets ${setting} in config ${entry.provider}:${entry.key}. Only the hub pack may set Hedge's proxy route. Remove that config entry.`);
}

function answersOf(profile: Profile, settings: PackSetting[]) {
  const answers = withLoopEntries(profile.settings, settings.map((setting) => setting.key)) as Record<string, SettingValue>;
  return profile.hub && settings.some((setting) => setting.key === hubAlias) ? { ...answers, [hubAlias]: profile.hub } : answers;
}

function choosePacks(profile: Profile, sources: FetchedSource[], orphans: string[] = []): ChosenPacks {
  const byName = new Map<string, Candidate>();
  for (const source of sources) {
    if ("error" in source) continue;
    for (const pack of source.packs) {
      if (pack.manifest.name === "profile") throw new ResolveError("pack name profile is reserved by the engine");
      const other = byName.get(pack.manifest.name);
      if (other) throw new ResolveError(`pack ${pack.manifest.name} is in both ${other.source.ref.name} and ${source.ref.name}`);
      byName.set(pack.manifest.name, { ...pack, source });
    }
  }
  if (!byName.has("base")) throw new ResolveError("the base pack is missing");
  const aliases = namedAliases([...byName.values()].map((candidate) => candidate.manifest));
  const listed = packsNamed(aliases, profile.packs);
  const unreachable = sources.filter((source) => "error" in source && !source.gated).map((source) => source.ref.name);
  const held = sources.filter((source) => "error" in source && source.gated).map((source) => source.ref.name);
  const kept = keptPacks(profile).filter((move) => !orphans.includes(move.pack));
  const carried = kept.filter((move) => !listed.includes(move.pack));
  const ahead = kept.filter((move) => move.ahead);
  const chosen = [...profile.packs, ...carried.map((item) => item.pack)];
  const packs: ResolvedPack[] = [];
  const order: Candidate[] = [];
  const visiting = new Set<string>();
  const visit = (name: string): boolean => {
    if (order.some((pack) => pack.manifest.name === name)) return true;
    if (packs.some((pack) => pack.name === name)) return false;
    if (visiting.has(name)) throw new ResolveError(`packs require each other in a cycle through ${name}`);
    const candidate = byName.get(name);
    if (!candidate) {
      const reason = unreachable.length ? `not found; unreachable sources: ${unreachable.join(", ")}` : held.length ? `not found; Hedge holds the sources ${held.join(", ")} until you approve them` : "not found in any source";
      packs.push({ name, source: "", ref: "", available: false, reason });
      return false;
    }
    visiting.add(name);
    for (const item of ahead) if (item.by === name) visit(item.pack);
    const requires = candidate.manifest.requires ?? [];
    const missing = requires.filter((name) => name !== "base" && !chosen.includes(name) && !chosen.includes(packNamed(aliases, name)));
    const blocked = requires.filter((name) => !missing.includes(name) && !visit(packNamed(aliases, name)));
    visiting.delete(name);
    const entry = { name, source: candidate.source.ref.name, ref: candidate.source.ref.ref, ...(candidate.source.origin ? { origin: candidate.source.origin } : {}) };
    if (candidate.code && candidate.source.origin?.trustClass === "third-party") {
      packs.push({ ...entry, available: false, reason: "a third-party pack runs no pack.ts" });
      return false;
    }
    if (missing.length || blocked.length) {
      const unmet = [...missing, ...blocked];
      const dropped = keptPacks(profile).filter((move) => move.by === name && orphans.includes(move.pack)).map((move) => move.pack);
      const named = unmet.filter((name) => !dropped.includes(packNamed(aliases, name)));
      packs.push({ ...entry, available: false, reason: `requires ${(named.length ? named : unmet).join(", ")}` });
      return false;
    }
    packs.push({ ...entry, available: true, ...(candidate.source.stale ? { reason: candidate.source.stale } : {}) });
    order.push(candidate);
    return true;
  };
  for (const name of ["base", ...listed.filter((name) => name !== "base"), ...carried.map((item) => item.pack)]) visit(name);
  const base = packs.find((pack) => pack.name === "base");
  if (!base?.available) throw new ResolveError(`the base pack is not available: ${base?.reason ?? "missing"}`);
  const available = (name: string) => packs.some((pack) => pack.name === name && pack.available);
  const orphaned = unreachable.length ? [] : carried.filter((move) => move.ahead && available(move.pack) && !available(move.by)).map((move) => move.pack);
  if (orphaned.length) return choosePacks(profile, sources, [...orphans, ...orphaned]);
  return { order: leaveRoutesToStaff(order, listed), packs, aliases, byOldName: oldNameOnly(aliases, profile.packs) };
}

type ChosenPacks = { order: Candidate[]; packs: ResolvedPack[]; aliases: PackAliases; byOldName: ByOldName };

function namedAliases(manifests: PackManifest[]): PackAliases {
  try {
    return packAliases(manifests);
  } catch (error) {
    throw new ResolveError(error instanceof Error ? error.message : String(error));
  }
}

export const listedPack = (plan: Pick<Plan, "aliases">, name: string) => (plan.aliases && Object.hasOwn(plan.aliases, name) ? plan.aliases[name]! : name);

export function keptPacks(profile: Pick<Profile, "packs" | "workflows">) {
  const moves = [
    { pack: "mcp-gateway", by: "hub", kept: profile.workflows["mcp-gateway"] !== false, ahead: false },
    { pack: "coder", by: "posthog", kept: true, ahead: true },
  ];
  return moves.filter((move) => move.kept && profile.packs.includes(move.by)).map(({ pack, by, ahead }) => ({ pack, by, ahead }));
}

export const carriedPacks = (profile: Pick<Profile, "packs" | "workflows">, listed: string[]) => keptPacks(profile).filter((move) => !listed.includes(move.pack));

const staffRoutes = { pack: "posthog-self-driving", by: "posthog", workflows: ["posthog-mcp", "posthog-hub"] };

function leaveRoutesToStaff(order: Candidate[], listed: string[]): Candidate[] {
  if (!listed.includes(staffRoutes.by)) return order;
  const routed = (item: unknown) => staffRoutes.workflows.includes((item as { workflow?: string } | null)?.workflow ?? "");
  return order.map((candidate) => {
    if (candidate.manifest.name !== staffRoutes.pack) return candidate;
    const fields = Object.entries(candidate.manifest).map(([key, value]) => [key, key === "workflows" ? (value as Workflow[]).filter((workflow) => !staffRoutes.workflows.includes(workflow.id)) : Array.isArray(value) ? value.filter((item) => !routed(item)) : value]);
    return { ...candidate, manifest: Object.fromEntries(fields) as PackManifest };
  });
}

type ByOldName = Map<string, Set<string>>;

function packsToAdd(plan: Plan, manifests: PackManifest[]) {
  const listed = new Set(plan.packs.map((pack) => pack.name));
  const taken = new Set([...plan.workflows, ...manifests.filter((manifest) => listed.has(manifest.name)).flatMap((manifest) => manifest.workflows ?? [])].map((workflow) => workflow.id));
  for (const state of plan.workflows) {
    const adds = (state.needs ?? []).filter((need) => !plan.workflows.some((workflow) => workflow.id === need)).flatMap((workflow) => {
      const providers = manifests.filter((manifest) => manifest.workflows?.some((each) => each.id === workflow));
      const packs = providers.filter((manifest) => !manifest.workflows!.some((each) => taken.has(each.id))).map((manifest) => manifest.name);
      return packs.length && !providers.some((manifest) => listed.has(manifest.name)) ? [{ workflow, packs }] : [];
    });
    if (adds.length) state.adds = adds;
  }
}

function activateWorkflows(profile: Profile, machine: MachineFile, order: Candidate[], names: Set<string>, byOldName: ByOldName, owners: OwnerSettings, plan: Plan) {
  const states = settledWorkflows(profile, machine, order, names, byOldName, owners);
  plan.workflows.push(...states);
  return activeIds(states);
}

function settledWorkflows(profile: Profile, machine: MachineFile, order: Candidate[], names: Set<string>, byOldName: ByOldName, owners: OwnerSettings) {
  const held = new Map<string, string>();
  const released = new Set<string>();
  for (;;) {
    const states = workflowStates(profile, machine, order, names, byOldName, held);
    const waiting = unsetGates(profile, machine, order, activeIds(states), owners);
    const freed = [...held.keys()].filter((id) => !waiting.has(id) && !released.has(id));
    const added = [...waiting].filter(([id, key]) => held.get(id) !== key);
    if (!freed.length && !added.length) return states;
    for (const id of freed) held.delete(id), released.add(id);
    for (const [id, key] of added) held.set(id, key);
  }
}

function unsetGates(profile: Profile, machine: MachineFile, order: Candidate[], active: Set<string>, owners: OwnerSettings) {
  const gated = order.flatMap(({ manifest }) => manifest.workflows ?? []).filter((workflow) => workflow.offUntilSet);
  return new Map(gated.flatMap((workflow) => {
    const settings = machineDefaults(activeSettings(order, new Set([...active, workflow.id]), owners), machine);
    const values = settingValues(settings, answersOf(profile, settings));
    const unset = workflow.offUntilSet!.find((key) => values[key] === undefined || values[key] === "");
    return unset ? [[workflow.id, unset] as const] : [];
  }));
}

const activeIds = (states: Plan["workflows"]) => new Set(states.filter((state) => state.active).map((state) => state.id));

export function heldNeeds(profile: Pick<Profile, "hub" | "devboxes" | "systems">, machine: Pick<MachineFile, "role">, names: Set<string>): Record<Need, boolean> {
  const devbox = linuxMembers(profile).length > 0 || machine.role === "devbox" || machine.role === "hub";
  return {
    gh: true,
    devbox,
    "always-on devbox": devbox,
    hub: names.has("hub"),
    coder: names.has("coder"),
    "posthog-org": names.has("posthog"),
  };
}

function workflowStates(profile: Profile, machine: MachineFile, order: Candidate[], names: Set<string>, byOldName: ByOldName, held = new Map<string, string>()): Plan["workflows"] {
  const holds = heldNeeds(profile, machine, names);
  const workflows = order.flatMap(({ manifest }) => (manifest.workflows ?? []).map((workflow) => ({ workflow, pack: manifest.name })));
  const own = workflows.map(({ workflow, pack }) => {
    if (pack === "hub" && workflow.id === "boxes" && makesOwnDevbox(profile.packs)) return { id: workflow.id, pack, active: false, reason: "PostHog uses hogli worktree boxes" };
    const chosen = (byOldName.get(pack)?.has(workflow.id) ?? true) && (profile.workflows[workflow.id] ?? workflow.default);
    const unmet = (workflow.needs ?? []).filter((need) => !holds[need]);
    const unset = held.get(workflow.id);
    const reason = !chosen ? "turned off" : unmet.length ? `needs ${unmet.join(", ")}` : unset ? `waits for setting ${unset}` : undefined;
    return { id: workflow.id, pack, active: !reason, ...(reason ? { reason } : {}), ...(chosen && !unmet.length && unset ? { unset } : {}) };
  });
  const settle = (start: Plan["workflows"]) => {
    let states = start;
    for (;;) {
      const on = activeIds(states);
      const next = states.map((state, index) => {
        const missing = state.active ? (workflows[index]!.workflow.requires ?? []).filter((id) => !on.has(id)) : [];
        return missing.length ? { id: state.id, pack: state.pack, active: false, reason: `needs workflow ${missing.join(", ")}`, ...(profile.workflows[state.id] === true ? { needs: missing } : {}) } : state;
      });
      if (next.every((state, index) => state === states[index])) return states;
      states = next;
    }
  };
  // A workflow yields only after every workflow it yields to has settled, so a chain resolves from its end.
  const ranks = new Map<string, number>();
  const rank = (id: string): number => {
    const known = ranks.get(id);
    if (known !== undefined) return known;
    const yields = workflows.find(({ workflow }) => workflow.id === id)?.workflow.yields ?? [];
    const value = 1 + Math.max(-1, ...yields.map(rank));
    ranks.set(id, value);
    return value;
  };
  let states = settle(own);
  const top = Math.max(0, ...workflows.map(({ workflow }) => rank(workflow.id)));
  for (let level = 1; level <= top; level++) {
    const on = activeIds(states);
    states = settle(states.map((state, index) => {
      const { workflow } = workflows[index]!;
      const winners = state.active && rank(workflow.id) === level ? (workflow.yields ?? []).filter((id) => on.has(id)) : [];
      return winners.length ? { id: state.id, pack: state.pack, active: false, reason: `yields to workflow ${winners.join(", ")}` } : state;
    }));
  }
  return states;
}

function activeSettings(order: Candidate[], active: Set<string>, owners: OwnerSettings): Array<PackSetting & { pack: string }> {
  const workflows = order.flatMap(({ manifest }) => manifest.workflows ?? []);
  const listedHere = new Set([...owners.listed, ...workflows.flatMap((workflow) => workflow.settings ?? [])]);
  const wanted = new Set(workflows.filter((workflow) => active.has(workflow.id)).flatMap((workflow) => workflow.settings ?? []));
  const ownListing = (manifest: PackManifest, key: string) => (manifest.workflows ?? []).filter((workflow) => workflow.settings?.includes(key));
  const keeps = (manifest: PackManifest, key: string) => {
    if (!engineSettings.includes(key)) return !listedHere.has(key) || wanted.has(key);
    const listing = ownListing(manifest, key);
    return !listing.length || listing.some((workflow) => active.has(workflow.id));
  };
  const kept = order.flatMap(({ manifest }) => (manifest.settings ?? []).filter((setting) => keeps(manifest, setting.key)).map((setting) => ({ setting: { ...setting, pack: manifest.name }, borrowed: borrowsSetting(manifest, setting.key) })));
  const ownerKept = new Set(kept.filter((item) => !item.borrowed).map((item) => item.setting.key));
  const live = kept.filter((item) => !item.borrowed || ownerKept.has(item.setting.key) || !owners.declared.has(item.setting.key));
  const ownerType = new Map(live.filter((item) => !item.borrowed).map((item) => [item.setting.key, item.setting.type]));
  const derivesValue = ({ setting }: (typeof live)[number]) => setting.fromContext !== undefined || setting.defaultByTimeZone !== undefined;
  const overrides = (item: (typeof live)[number]) => item.setting.default !== undefined && !derivesValue(item) && item.setting.type === ownerType.get(item.setting.key);
  const weight = (item: (typeof live)[number]) => (!item.borrowed || !ownerKept.has(item.setting.key) ? 1 : overrides(item) ? 2 : item.setting.default !== undefined || derivesValue(item) ? 1 : 0);
  const winner = new Map<string, (typeof live)[number]>();
  for (const item of live) {
    const held = winner.get(item.setting.key);
    if (!held || weight(item) >= weight(held)) winner.set(item.setting.key, item);
  }
  return live.filter((item) => winner.get(item.setting.key) === item).map((item) => item.setting);
}

/** Keeps the last declaration of a setting, so a later pack sets the default of one the engine reads. Base's signer default is coder in a Coder workspace. */
/** The project a script's setting names, when its value is an absolute path or starts with ~/. The T3 adapter reports any other value. */
export function settingProject(script: T3ProjectScript, settings: Record<string, SettingValue>): string | undefined {
  const value = script.projectSetting === undefined ? undefined : settings[script.projectSetting];
  return typeof value === "string" && (value.startsWith("/") || value.startsWith("~/")) ? value : undefined;
}

function withProjectSetting(script: Owned<T3ProjectScript>, settings: Record<string, SettingValue>): Owned<T3ProjectScript> {
  const value = settingProject(script, settings);
  if (value === undefined) return script;
  return script.projects.includes(value) ? script : { ...script, projects: [...script.projects, value] };
}

function withProject(job: Owned<PackJob>, plan: Plan, settings: PackSetting[]): Array<Owned<PackJob>> {
  const task = job.task;
  const value = task && plan.settings[task.projectSetting];
  const declared = task && settings.find((setting) => setting.key === task.projectSetting);
  if (!task || value === undefined) return [job];
  if (job.pack === "posthog-self-driving" && job.id === "self-driving-weekly") {
    const cadence = plan.settings["posthog-self-driving.cadence"];
    if (cadence === "daily") job = { ...job, schedule: { every: "1d", at: job.schedule.at } };
    if (cadence === "hourly") job = { ...job, schedule: { every: "1h" } };
  }
  if (!Array.isArray(value) && declared?.type === "entries") return plan.dropped.push({ pack: job.pack, item: `job ${job.id}`, reason: entriesProblem({ key: task.projectSetting, fields: declared.fields }, value)!, shown: true }), [];
  if (!Array.isArray(value)) return [{ ...job, task: { ...task, project: String(value) } }];
  if (!value.length) return plan.dropped.push({ pack: job.pack, item: `job ${job.id}`, reason: `${task.projectSetting} lists no entry` }), [];
  const slugs = new Set<string>();
  const unique = (declared?.fields ?? []).filter((field) => field.unique).map((field) => ({ field, seen: new Set<string>() }));
  const uniqueValue = (entry: SettingEntry, field: EntryField) => pathText(entryField(entry, field.key)?.trim() || (field.fallback ? String(plan.settings[field.fallback] ?? "") : ""));
  return value.flatMap((entry, index) => {
    const slug = folderSlug(entryField(entry, "project") ?? "");
    const clash = unique.find(({ field, seen }) => seen.has(uniqueValue(entry, field)))?.field;
    const reason = entriesProblem({ key: task.projectSetting, fields: declared?.fields }, [entry])?.replace("entry 1", `entry ${index + 1}`)
      ?? (!slug ? `${task.projectSetting} entry ${index + 1} names no project folder` : undefined)
      ?? (slugs.has(slug) ? `${task.projectSetting} entry ${index + 1} runs in a folder named ${slug}, as an earlier entry does; keep one entry per folder name` : undefined)
      ?? (clash ? `two entries of ${task.projectSetting} ${uniqueValue(entry, clash) ? `share the ${clash.key} ${uniqueValue(entry, clash)}` : `have no ${clash.key}`}; give each entry its own ${clash.key}` : undefined);
    if (reason) return plan.dropped.push({ pack: job.pack, item: `job ${job.id}:${slug || index + 1}`, reason, shown: true }), [];
    slugs.add(slug);
    for (const { field, seen } of unique) seen.add(uniqueValue(entry, field));
    return [{ ...job, id: `${job.id}:${slug}`, task: { ...task, project: entryField(entry, "project")!, prompt: `${task.prompt}\n\nYour ${task.projectSetting} entry: ${JSON.stringify(entry)}` } }];
  });
}

const pathText = (path: string) => {
  const [head = "", ...rest] = path.trim().split("/");
  const parts = rest.filter((part) => part && part !== ".");
  return (head === "." && parts.length ? parts : [head, ...parts]).join("/");
};

const folderSlug = (project: string) => basename(pathText(project)).replace(/[^\p{L}\p{N}._-]+/gu, "-").replace(/^[-.]+|-+$/g, "");

function machineDefaults(settings: Array<PackSetting & { pack: string }>, machine: MachineFile) {
  const last = new Map(settings.map((setting) => [setting.key, setting]));
  return settings
    .filter((setting) => last.get(setting.key) === setting)
    .map((setting) => (setting.key === signerSetting && setting.pack === "base" && machine.coder ? { ...setting, default: "coder" } : setting));
}

export const asksAtSetup = (setting: Pick<PackSetting, "ask" | "default">) => setting.ask === "setup" || (setting.ask !== "never" && setting.default === undefined);

function askedOnce(asked: Array<PackSetting & { pack: string }>, settings: Array<PackSetting & { pack: string }>, answers: Record<string, SettingValue>) {
  const repos = asked.filter((setting) => setting.ask === "setup" && setting.fromContext?.value === "{repo}" && answers[setting.key] === undefined);
  const context = settings.find((setting) => setting.key === contextRepoSetting);
  if (repos.length < 2 || !context) return asked;
  const { optional: _, ...required } = context;
  const first = asked.indexOf(repos[0]!);
  return [...asked.slice(0, first), { ...required, ask: "setup" as const }, ...asked.slice(first).filter((setting) => !repos.includes(setting))];
}

export function undoSettings(
  manifest: PackManifest,
  profile: Profile,
  machine: MachineFile,
  base: Record<string, SettingValue>,
  stepId: string,
): { ok: true; settings: Record<string, SettingValue> } | { ok: false; reason: string } {
  const step = manifest.steps?.find((item) => item.id === stepId);
  const human = manifest.human?.find((item) => item.id === stepId) ?? (step?.after ? manifest.human?.find((item) => item.id === step.after) : undefined);
  if (!step && !human) return { ok: false, reason: `the approved copy of the ${manifest.name} pack has no step ${stepId}` };
  const declared = machineDefaults((manifest.settings ?? []).map((setting) => ({ ...setting, pack: manifest.name })), machine);
  const declaredKeys = new Set(declared.map((setting) => setting.key));
  const inherited = Object.fromEntries(Object.entries(base).filter(([key]) => !key.startsWith(`${manifest.name}.`) && !declaredKeys.has(key)));
  const workflows = manifest.workflows ?? [];
  const listed = new Set(workflows.flatMap((workflow) => workflow.settings ?? []));
  const needed = new Set<string>();
  for (const id of [step?.workflow, human?.workflow]) if (id) needed.add(id);
  for (const id of needed) for (const req of workflows.find((workflow) => workflow.id === id)?.requires ?? []) needed.add(req);
  const stepKeys = new Set(workflows.filter((workflow) => needed.has(workflow.id)).flatMap((workflow) => workflow.settings ?? []));
  const chosen = new Set([...needed, ...workflows.filter((workflow) => profile.workflows[workflow.id] ?? workflow.default).map((workflow) => workflow.id)]);
  const chosenKeys = new Set(workflows.filter((workflow) => chosen.has(workflow.id)).flatMap((workflow) => workflow.settings ?? []));
  const activeDeclared = declared.filter((setting) => !listed.has(setting.key) || chosenKeys.has(setting.key));
  const contextDefaults = {
    ...(inherited[contextRepoSetting] !== undefined ? { [contextRepoSetting]: inherited[contextRepoSetting] } : {}),
    ...(inherited[contextPathSetting] !== undefined ? { [contextPathSetting]: inherited[contextPathSetting] } : {}),
  };
  const answers = { ...contextDefaults, ...answersOf(profile, activeDeclared) };
  const values = settingValues(activeDeclared, answers);
  const missing = activeDeclared.filter((setting) => (!listed.has(setting.key) || stepKeys.has(setting.key)) && !setting.optional && setting.ask !== "never" && values[setting.key] === undefined);
  if (missing.length) return { ok: false, reason: `its settings lack values: ${missing.map((setting) => setting.key).join(", ")}` };
  for (const setting of activeDeclared) {
    if (setting.type !== "entries" || values[setting.key] === undefined || (listed.has(setting.key) && !stepKeys.has(setting.key))) continue;
    const problem = entriesProblem({ key: setting.key, fields: setting.fields }, values[setting.key]);
    if (problem) return { ok: false, reason: problem };
  }
  return { ok: true, settings: { ...inherited, ...values } };
}

function settingValues(settings: PackSetting[], answers: Record<string, SettingValue>) {
  const values: Record<string, SettingValue> = {};
  const contextPath = answers[contextPathSetting] ?? settings.find((setting) => setting.key === contextPathSetting)?.default;
  for (const setting of settings) {
    const value = answers[setting.key] ?? contextValue(setting, answers, contextPath) ?? setting.default;
    if (value !== undefined) values[setting.key] = value;
  }
  return values;
}

export function contextValue(setting: PackSetting, answers: Record<string, SettingValue>, path: SettingValue | undefined = answers[contextPathSetting]): string | undefined {
  const repo = answers[contextRepoSetting];
  if (!setting.fromContext || typeof repo !== "string" || !repo.trim() || answers[setting.key] !== undefined) return undefined;
  if (setting.fromContext.unlessSet && answers[setting.fromContext.unlessSet] !== undefined) return undefined;
  if (setting.fromContext.value.includes("{path}") && (typeof path !== "string" || !path.trim())) return undefined;
  return setting.fromContext.value.replaceAll("{repo}", repo.trim()).replaceAll("{path}", String(path ?? "").trim().replace(/\/+$/, ""));
}

/** The rows of the profile's plan from the one pack that declares a model table, with the profile's rows replacing those of the same role. */
function modelTable(order: Candidate[], profile: Profile): ModelRow[] {
  const owners = order.filter(({ manifest }) => manifest.models);
  if (owners.length > 1) throw new ResolveError(`the model table is declared by both ${owners[0]!.manifest.name} and ${owners[1]!.manifest.name}`);
  const rows = [...(owners[0]?.manifest.models?.[profile.plan] ?? [])];
  for (const row of profile.overrides?.models ?? []) {
    const index = rows.findIndex((item) => item.role === row.role);
    if (index < 0) rows.push(row);
    else rows[index] = row;
  }
  return rows;
}

function tableCell(text: string) {
  return text.replace(/\s*[\r\n]+\s*/g, " ").replaceAll("|", "\\|");
}

function renderModels(rows: ModelRow[]) {
  const lines = rows.map((row) => `| ${tableCell(row.work)} | \`${tableCell(row.model)}\` | ${tableCell(`${row.effort}${row.serviceTier ? `, ${row.serviceTier} tier` : ""}`)} |`);
  return ["## Model selection", "", "| Work | Model | Effort |", "| --- | --- | --- |", ...lines].join("\n");
}

const instructionTargets = [".agents/AGENTS.md", ".codex/AGENTS.md", ".claude/rules/hedge.md", ".gemini/AGENTS.md"];

function compositeOwners(whole: Candidate[], order: Candidate[], settings: Array<PackSetting & { pack: string }>, active: Set<string>): Record<string, string[]> {
  const byPack: Record<string, string[]> = {};
  const add = (pack: string, targets: string[]) => (byPack[pack] ??= []).push(...targets);
  const thirdPartyPacks = new Set(order.filter((candidate) => candidate.source.origin?.trustClass === "third-party").map((candidate) => candidate.manifest.name));
  for (const { manifest } of whole) {
    if (!thirdPartyPacks.has(manifest.name)) continue;
    if (manifest.instructions || (manifest.workflows ?? []).some((workflow) => workflow.instructions && active.has(workflow.id))) add(manifest.name, instructionTargets);
    for (const guide of manifest.guides ?? []) add(manifest.name, [`.agents/guides/${guide.guide}.md`]);
  }
  for (const setting of settings) if (thirdPartyPacks.has(setting.pack)) add(setting.pack, [".agents/guides/skill-settings.md"]);
  for (const pack of Object.keys(byPack)) byPack[pack] = [...new Set(byPack[pack])].sort();
  return byPack;
}

function instructionFiles(order: Candidate[], profile: Profile, models: ModelRow[], active: Set<string>): DesiredFile[] {
  const fragments = order.flatMap(({ manifest, dir }) => [
    ...(manifest.instructions ? [read(dir, manifest.instructions, manifest.name)] : []),
    ...(manifest.workflows ?? []).flatMap((workflow) => (workflow.instructions && active.has(workflow.id) ? [read(dir, workflow.instructions, manifest.name)] : [])),
    ...(manifest.models && models.length ? [renderModels(models)] : []),
  ]);
  if (profile.aboutMe?.trim()) fragments.push(`## About me\n\n${profile.aboutMe.trim()}\n`);
  const content = fragments.map((fragment) => fragment.trim()).join("\n\n") + "\n";
  return instructionTargets.map((target) => ({ target, content }));
}

function guideFiles(order: Candidate[], settings: Array<PackSetting & { pack: string }>, plan: Plan, oldLoops: ReadonlyArray<readonly [string, string]>): DesiredFile[] {
  const owners = new Map<string, { pack: string; text: string }>();
  const sections = new Map<string, GuideSection[]>();
  for (const { manifest, dir } of order) {
    for (const guide of manifest.guides ?? []) {
      if (engineGuides.includes(guide.guide)) throw new ResolveError(`${manifest.name}: guide ${guide.guide} is written by the engine`);
      const text = read(dir, guide.path, manifest.name).trim();
      if (guide.section) {
        sections.set(guide.guide, [...(sections.get(guide.guide) ?? []), { pack: manifest.name, title: guide.section, text }]);
        continue;
      }
      const owner = owners.get(guide.guide);
      if (owner) throw new ResolveError(`guide ${guide.guide} is owned by both ${owner.pack} and ${manifest.name}`);
      owners.set(guide.guide, { pack: manifest.name, text });
    }
  }
  for (const [guide, added] of sections) {
    const owner = owners.get(guide);
    if (!owner) {
      for (const section of added) plan.dropped.push({ pack: section.pack, item: `guide ${guide} section ${section.title}`, reason: `no available pack owns guide ${guide}`, shown: true });
      continue;
    }
    for (const section of added) noteRepeatedHeadings(plan, guide, owner, section);
  }
  const files: DesiredFile[] = [...owners].map(([guide, owner]) => ({
    target: `.agents/guides/${guide}.md`,
    content: [owner.text, ...(sections.get(guide) ?? []).map(rendered)].join("\n\n") + "\n",
  }));
  files.push({ target: ".agents/guides/skill-settings.md", content: skillSettings(settings, plan.settings, oldLoops) });
  return files;
}

type GuideSection = { pack: string; title: string; text: string };

const rendered = (section: GuideSection) => `## ${section.title}\n\n${section.text}`;

function headings(text: string): string[] {
  const found: string[] = [];
  if (typeof Bun.markdown?.render === "function") Bun.markdown.render(text, { heading: (children: string) => (found.push(children.trim()), "") });
  return found;
}

const sameHeading = (one: string, other: string) => headingCollator.compare(one, other) === 0;
const headingCollator = new Intl.Collator("und", { sensitivity: "accent" });

function noteRepeatedHeadings(plan: Plan, guide: string, owner: { pack: string; text: string }, section: GuideSection) {
  const owned = headings(owner.text);
  const reported: string[] = [];
  for (const heading of [...headings(`## ${section.title}`), ...headings(section.text)]) {
    if (!owned.some((ownedHeading) => sameHeading(ownedHeading, heading)) || reported.some((done) => sameHeading(done, heading))) continue;
    reported.push(heading);
    (plan.repeatedHeadings ??= []).push({ pack: section.pack, guide, section: section.title, heading, owner: owner.pack });
  }
}

function skillSettings(settings: Array<PackSetting & { pack: string }>, values: Record<string, SettingValue>, oldLoops: ReadonlyArray<readonly [string, string]>) {
  const lines = ["# Skill settings", "", "Values that skills read. Hedge writes this file from your profile."];
  let pack = "";
  for (const setting of settings) {
    if (setting.pack !== pack) lines.push("", `## ${(pack = setting.pack)}`, "");
    const value = values[setting.key];
    if (Array.isArray(value)) {
      lines.push(`- \`${setting.key}\`: ${value.length === 1 ? "1 entry" : `${value.length} entries`}. ${setting.question}`, ...value.map((entry) => `  - \`${JSON.stringify(entry)}\``));
      continue;
    }
    lines.push(`- \`${setting.key}\`: ${value === undefined ? "not set" : `\`${String(value)}\``}. ${setting.question}`);
  }
  if (oldLoops.length) lines.push("", "## Loop values from before orchestration.loops", "", "A loop task that Hedge has not replaced with an entry task yet reads these.", "", ...oldLoops.map(([key, value]) => `- \`${key}\`: \`${value}\`.`));
  return lines.join("\n") + "\n";
}

function skillFiles(order: Candidate[], profile: Profile, sources: FetchedSource[], plan: Plan, packTargets: Set<string>): DesiredFile[] {
  const links = new Map<string, SkillLink>();
  const owners = new Map<string, Set<string>>();
  const edges = new Map<string, string[]>();
  const claim = (name: string, pack: string) => {
    const queue = [name.toLowerCase()];
    for (const key of queue) {
      const list = owners.get(key) ?? new Set<string>();
      if (list.has(pack)) continue;
      list.add(pack);
      owners.set(key, list);
      for (const child of edges.get(key) ?? []) queue.push(child);
    }
  };
  const add = (pack: string, packDir: string, path: string) => {
    const dir = skillDir(pack, packDir, path, sources);
    if (!dir) return plan.dropped.push({ pack, item: `skill ${path}`, reason: "its source is unreachable" });
    if (typeof dir !== "string") return plan.dropped.push({ pack, item: `skill ${path}`, reason: `Hedge holds its source ${dir.held} until you approve it`, shown: true });
    const name = basename(dir);
    const other = links.get(name);
    if (other && (pack !== "profile" || other.pack === "profile")) throw new ResolveError(`skill ${name} comes from both ${other.pack} and ${pack}`);
    if (other) {
      plan.dropped.push({ pack: other.pack, item: `skill ${other.path}`, reason: "your profile replaces it" });
      owners.get(name.toLowerCase())?.delete(other.pack);
    }
    links.set(name, { pack, dir, path });
    claim(name, pack);
  };
  for (const { manifest, dir } of order) for (const path of manifest.skills ?? []) add(manifest.name, dir, path);
  for (const path of profile.overrides?.skills ?? []) add("profile", profile.dir, path);
  linkRequiredSkills(links, sources, plan, packTargets, { owners, edges, claim });
  if (plan.thirdPartySources?.length) {
    const byPack: Record<string, string[]> = {};
    for (const [name] of links) {
      const targets = skillLinkRoots.map((root) => `${root}${name}`);
      for (const pack of owners.get(name.toLowerCase()) ?? []) (byPack[pack] ??= []).push(...targets);
    }
    for (const pack of Object.keys(byPack)) byPack[pack] = [...new Set(byPack[pack])].sort();
    if (Object.keys(byPack).length) plan.packSkills = byPack;
  }
  return [...links].flatMap(([name, { dir, path }]) => {
    const source = sources.find((item) => path.startsWith(`${item.ref.name}:`));
    const missingHint = source && defaultPinHint(source.ref);
    return skillLinkRoots.map((root) => ({ target: `${root}${name}`, source: dir, ...(missingHint ? { missingHint } : {}) }));
  });
}

const skillLinkRoots = [".agents/skills/", ".claude/skills/", ".gemini/config/skills/"];

type SkillLink = { pack: string; dir: string; path: string };
type SkillClaims = { owners: Map<string, Set<string>>; edges: Map<string, string[]>; claim: (name: string, pack: string) => void };

function linkRequiredSkills(links: Map<string, SkillLink>, sources: FetchedSource[], plan: Plan, packTargets: Set<string>, claims: SkillClaims) {
  const shipped = new Set([...packTargets].map((target) => target.toLowerCase()).flatMap((target) => skillLinkRoots.filter((root) => target.startsWith(root)).map((root) => target.slice(root.length).split("/")[0]!)));
  const searched = new Set([...links.keys()].map((name) => name.toLowerCase()));
  let search: SkillSearch | undefined;
  const share = (caller: string, name: string) => {
    const key = caller.toLowerCase();
    const list = claims.edges.get(key) ?? [];
    if (!list.includes(name)) list.push(name);
    claims.edges.set(key, list);
    for (const owner of claims.owners.get(key) ?? []) claims.claim(name, owner);
  };
  for (const [caller, { pack, dir }] of links) {
    const required = requiredNames(join(dir, "SKILL.md"));
    if ("problem" in required) {
      plan.dropped.push({ pack, item: `metadata.requires of skill ${caller}`, reason: required.problem, shown: true });
      continue;
    }
    for (const name of required.names) {
      if (!isSkillName(name)) {
        plan.dropped.push({ pack, item: `skill ${name}`, reason: `${caller} needs it, and a skill name has only lowercase letters, digits and hyphens`, shown: true });
        continue;
      }
      if (searched.has(name)) {
        if ([...links.keys()].some((each) => each.toLowerCase() === name)) share(caller, name);
        continue;
      }
      searched.add(name);
      search ??= searchSkills(sources);
      if (search.unreachable.length) continue;
      if (shipped.has(name)) {
        plan.dropped.push({ pack, item: `skill ${name}`, reason: `${caller} needs it, and a pack ships files in its skill folder, so Hedge links no copy of it`, shown: true });
        continue;
      }
      const found = search.offered.get(name) ?? [];
      if (found.length === 1) {
        links.set(basename(found[0]!), { pack, dir: found[0]!, path: basename(found[0]!) });
        share(caller, name);
      } else plan.dropped.push({ pack, item: `skill ${name}`, reason: found.length ? `${caller} needs it, and the skill sources have more than one copy: ${found.join(", ")}` : `${caller} needs it, and no skill source has it`, shown: true });
    }
  }
  if (!search?.unreachable.length) return;
  for (const source of search.unreachable) {
    plan.dropped.push({ pack: source, item: "required skills", reason: "its source is unreachable" });
    plan.dropped.push({ pack: source, item: `skills of the ${source} source`, reason: "Hedge cannot reach or search them, so it adds no required skill until it can", shown: true });
  }
}

function requiredNames(skillFile: string): { names: string[] } | { problem: string } {
  let stat: Stats | undefined;
  try {
    stat = lstatSync(skillFile, { throwIfNoEntry: false });
  } catch {
    return { problem: "its SKILL.md cannot be read" };
  }
  if (stat?.isSymbolicLink()) return { problem: "its SKILL.md is a link, and Hedge reads requires only from a plain file" };
  if (!stat) return { problem: "it has no SKILL.md" };
  if (!stat.isFile()) return { problem: "its SKILL.md is not a file" };
  let text: string;
  try {
    text = readFileSync(skillFile, "utf8");
  } catch {
    return { problem: "its SKILL.md cannot be read" };
  }
  const front = frontMatter(text);
  if (front === null) return { problem: "its front matter has no closing --- line" };
  if (front === undefined) return { names: [] };
  let header: { metadata?: { requires?: unknown } } | undefined;
  try {
    header = Bun.YAML.parse(front) as typeof header;
  } catch {
    return /\brequires\b|\\/.test(front) ? { problem: "its front matter is not valid YAML" } : { names: [] };
  }
  const requires = header?.metadata?.requires;
  if (requires === undefined) return { names: [] };
  return typeof requires === "string" ? { names: requires.split(/\s+/).filter(Boolean) } : { problem: "it is not a space-separated string of skill names" };
}

function frontMatter(text: string) {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  if (lines[0]?.trimEnd() !== "---") return undefined;
  const end = lines.findIndex((line, index) => index > 0 && line.trimEnd() === "---");
  return end < 0 ? null : lines.slice(1, end).join("\n");
}

const unreleasedSkillFolders = new Set(["deprecated", "in-progress"]);

type SkillSearch = { offered: Map<string, string[]>; unreachable: string[] };

function searchSkills(sources: FetchedSource[]): SkillSearch {
  const offered = new Map<string, string[]>();
  const unreachable: string[] = [];
  const walk = (dir: string, group: boolean) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || unreleasedSkillFolders.has(entry.name.toLowerCase())) continue;
      const path = join(dir, entry.name);
      const definition = lstatSync(join(path, "SKILL.md"), { throwIfNoEntry: false });
      if (definition?.isFile()) offered.set(entry.name.toLowerCase(), [...new Set([...(offered.get(entry.name.toLowerCase()) ?? []), path])]);
      else if (!definition && !group) walk(path, true);
    }
  };
  for (const source of sources) {
    if ("error" in source) {
      if (!source.gated) unreachable.push(source.ref.name);
      continue;
    }
    try {
      statSync(source.dir);
      const root = join(source.dir, "skills");
      if (lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) walk(root, false);
    } catch {
      unreachable.push(source.ref.name);
    }
  }
  return { offered, unreachable };
}

function skillDir(pack: string, packDir: string, path: string, sources: FetchedSource[]) {
  const colon = path.indexOf(":");
  if (colon < 0) return within(packDir, path, pack);
  const name = path.slice(0, colon);
  const source = sources.find((item) => item.ref.name === name);
  if (!source) throw new ResolveError(`${pack}: skill ${path} names unknown source ${name}`);
  if ("error" in source) return source.gated ? { held: source.ref.name } : undefined;
  return within(join(source.dir, "skills"), path.slice(colon + 1), pack);
}

function packCommands(order: Candidate[], dropped: Plan["dropped"]) {
  const commands: Plan["commands"] = Object.create(null);
  const add = (name: string, pack: string, path: string, { on, workflow }: { on?: "hub"; workflow?: string } = {}, subcommands?: string[]) => {
    if (engineCommands.includes(name)) {
      const item = `command ${name}`;
      if (!dropped.some((entry) => entry.pack === pack && entry.item === item)) dropped.push({ pack, item, reason: `the ${pack} pack ships it, but hedge ${name} is a command of the engine`, shown: true });
      return;
    }
    const other = commands[name];
    if (other) throw new ResolveError(`command ${name} is shipped by both ${other.pack} and ${pack}`);
    commands[name] = { pack, path, ...(on ? { on } : {}), ...(workflow ? { workflow } : {}), ...(subcommands?.length ? { subcommands } : {}) };
  };
  for (const { manifest, dir, code } of order) {
    const words = (name: string) => (Object.hasOwn(manifest.subcommands ?? {}, name) ? manifest.subcommands![name] : undefined);
    for (const name of Object.keys(code?.commands ?? {}).sort()) add(name, manifest.name, join(dir, "pack.ts"), code!.commands[name], code!.commands[name]!.subcommands);
    const root = join(dir, "commands");
    if (!existsSync(root)) continue;
    for (const file of readdirSync(root).filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts")).sort()) {
      within(root, file, manifest.name);
      add(file.slice(0, -3), manifest.name, join(root, file), {}, words(file.slice(0, -3)));
    }
  }
  return commands;
}

function read(dir: string, path: string, pack: string) {
  return readFileSync(within(dir, path, pack), "utf8");
}

/** Resolves path under root, following symlinks, and refuses anything that ends up outside root. */
function within(root: string, path: string, pack: string) {
  const full = resolvePath(root, path);
  const leaves = (from: string, to: string) => {
    const rel = relative(from, to);
    return !rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
  };
  if (leaves(resolvePath(root), full)) throw new ResolveError(`${pack}: path ${path} leaves its pack`);
  if (!existsSync(full) && isLink(full)) throw new ResolveError(`${pack}: path ${path} is a broken link`);
  if (existsSync(full) && leaves(realpathSync(root), realpathSync(full))) throw new ResolveError(`${pack}: path ${path} links outside its pack`);
  return full;
}

function isLink(path: string) {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}
