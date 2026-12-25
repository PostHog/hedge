import { join } from "node:path";
import { identityAdapter } from "../adapters/identity/adapter.ts";
import { loadPacks } from "../pack/manifest.ts";
import { branchRef, cachedSource, fetchSource } from "../pack/sources.ts";
import { trustClassOf } from "../pack/source-gate.ts";
import type { AiPlan, AvailableSource, FetchedSource, KnownMachine, PackSetting, Plan, Profile, ProfileSource, SetupProgress, SourceRef } from "../pack/types.ts";
import { asDevbox, besideTheHub, divergedFromOrigin, loadMachine, loadProfile, saveMachine, thisMachine } from "../profile/profile.ts";
import { anchoredProfileSource } from "../profile/profile-source.ts";
import { heldNeeds, resolve } from "../reconciler/resolve.ts";
import { defaultEngine, defaultPlan, defaultSources, engineRepo, makesOwnDevbox } from "./defaults.ts";
import { FlagError, hasPicks, parseSettingValue, parseSetupFlags, type SetupFlags } from "./flags.ts";
import { answered, packList, packsStep, picksFrom, title, plansStep, settingSteps, settingsFrom, skippable, waitsForTeams, teamPicks, type Catalog, type Draft, type QuestionContext } from "./questions.ts";
import { realMachine, type Machine } from "./commands.ts";
import { inboxSteps } from "./inbox.ts";
import { humanStep, optionalStep, packSignIn, type HumanContext, type SignIn } from "./human.ts";
import { devboxQuestion, devboxSteps, hubSteps, overSsh, profileForBox } from "./devbox.ts";
import { preflight } from "./preflight.ts";
import { doneScreen, finalCheck, firstPrompt, repoName, runsByItself } from "./done.ts";
import { readTimings, usableSeconds } from "../commands/triage-record.ts";
import { existingProfile, fetchOrigin, ownerSetting, profileSteps, protectConfiguredProfile, refuseLinks, saveSettings, takeFetched } from "./profile.ts";
import { runSteps, type Step } from "./runner.ts";
import { chatgptSignIn, claudeSignIn, githubSignIn, memberSources, teamSources } from "./signins.ts";
import { Stopped, type Terminal } from "./terminal.ts";
import { openTimings } from "./timings.ts";
import { consentStepId, setupUsage, startedId } from "./share-usage.ts";
import type { Send } from "../usage/batch.ts";
import { doNotTrack, engineVersion, packFacts, roleOf, saveConsent } from "../usage/install.ts";

export type SetupOptions = {
  home: string;
  engineRoot: string;
  platform: NodeJS.Platform;
  terminal: Terminal;
  machine?: Partial<Machine>;
  fetchSource?: (ref: SourceRef, cacheRoot: string) => Promise<FetchedSource>;
  /** Runs hedge apply with this profile, leaving the skipped steps (pack/id) for a later apply, and prints its report. */
  apply?: (profileDir: string, skip?: string[]) => Promise<number>;
  signs?: (plan: Plan) => Promise<unknown>;
  /** Runs hedge doctor with this profile and prints its report. */
  doctor?: (profileDir: string) => Promise<number>;
  /** This machine's IANA time zone, which picks a setting's time-zone default. */
  timeZone?: string;
  /** The environment the standalone check reads, and that tells a Coder workspace apart. */
  env?: Record<string, string | undefined>;
  clock?: { now(): number };
  send?: Send;
};

/** Steps that run again when the command changes an answer: the profile saves it, apply puts it on this machine, and the check confirms it. */
const answersChanged = ["profile", "apply", "apply-codex", "check"];

const isStepOf = (id: string, steps: string[]) => steps.some((step) => id === step || id.startsWith(`${step}:`));
const reopen = (done: string[], steps: string[]) => done.filter((id) => !isStepOf(id, steps));
const askedAgain = ["packs", "plans", "setting", "inbox"];

const checked = (done: string[] = []) => done.some((id) => id === "check" || id.startsWith("check:"));

export const sourceCache = (home: string) => join(home, ".local", "share", "hedge", "sources");

export async function setup(args: string[], options: SetupOptions): Promise<number> {
  const env = options.env ?? process.env;
  if (doNotTrack(env)) await saveConsent(options.home, "off", env, Bun.sleep).catch(() => undefined);
  const clock = options.clock ?? Date;
  let waits = 0;
  const terminal: Terminal = { ...options.terminal, ask: (prompt) => (waits++, options.terminal.ask(prompt)) };
  let flags: SetupFlags;
  const catalog = await loadCatalog(options.engineRoot, [], options.home);
  try {
    flags = parseSetupFlags(args);
    if (env.GH_HOST && env.GH_HOST.toLowerCase() !== "github.com") throw new FlagError("Hedge setup needs GH_HOST to match github.com before checking profile permissions.");
    const raw = flags.set[ownerSetting];
    if (raw !== undefined) {
      const setting = catalog.packs.flatMap((pack) => pack.manifest.settings ?? []).find((item) => item.key === ownerSetting);
      if (!setting) throw new FlagError(`--set ${ownerSetting}: no pack has this setting`);
      flags.set[ownerSetting] = String(parseSettingValue(setting, raw));
    }
  } catch (error) {
    if (!(error instanceof FlagError)) throw error;
    terminal.print(`hedge setup: ${error.message}`);
    return 2;
  }
  const machine: KnownMachine = thisMachine(await loadMachine(options.home), options.platform, options.env ?? process.env);
  const unfinished = Boolean(machine.setup?.done.length) && !checked(machine.setup?.done);
  const box: Machine = { ...realMachine, ...options.machine };
  const human: HumanContext = { terminal, machine: box, nonInteractive: flags.nonInteractive, chat: flags.chat, waited: () => void waits++ };
  let cached = false;
  const requireRefresh = () => {
    if (cached) throw new Error("Hedge could not refresh your profile. Run setup again when connected before saving changes.");
  };
  if (machine.profileDir) {
    const dir = machine.profileDir;
    const verify = () => protectConfiguredProfile(box, dir, flags.set[ownerSetting]);
    const origin = await verify();
    const editing = hasPicks(flags) || flags.plan || Object.keys(flags.set).length || !machine.setup?.done.includes("profile");
    if (origin === "sign-in" && (!editing || (flags.nonInteractive && !flags.chat))) {
      cached = true;
      terminal.print(`  · GitHub could not verify the profile account. Setup goes on with the copy in ${dir}.`);
    } else if (origin !== "local") {
      if (origin === "sign-in") {
        const signIn = humanStep(githubSignIn(box, async () => {}), human);
        if (await signIn.run() === "unanswered") return 2;
        if (await verify() !== "verified") throw new Error("GitHub could not verify the profile account. Run hedge setup again.");
      }
      const unreached = await fetchOrigin(box, options.home, dir);
      if (unreached === undefined) await fastForward(box, dir);
      else if (origin === "sign-in") throw new Error(`Could not refresh the profile after sign-in: ${unreached}`);
      else {
        cached = true;
        terminal.print(`  · Your profile's origin could not be reached (${unreached}). Setup goes on with the copy in ${dir}.`);
      }
    }
    refuseLinks(dir, `Your profile in ${dir}`);
  }
  const savedProfile = machine.profileDir ? await loadProfile(machine.profileDir) : undefined;
  const progress = { done: (machine.setup?.done ?? []).filter((id) => id !== consentStepId), draft: savedProfile ? profileDraft(savedProfile) : withInferred(machine.setup ?? { done: [] }) };
  const profileSource = machine.profileDir ? await anchoredProfileSource(machine.profileSource, machine.profileDir) : machine.profileSource;
  if (profileSource) machine.profileSource = profileSource;
  await addCachedTeams(catalog, teamRefs(progress.draft, profileSource), options.home);
  const doneAtStart = [...progress.done];
  const kept = () => (machine.profileDir ? progress.done.filter((id) => progress.done.includes("profile") || doneAtStart.includes(id) || !isStepOf(id, askedAgain)) : progress.done);
  const remember = () => saveMachine(options.home, { ...machine, setup: machine.profileDir ? { done: kept() } : { done: progress.done, ...withoutInferred(progress.draft) } });
  const fetchTeam = async (ref: SourceRef): Promise<FetchedSource> => ({ ...(await (options.fetchSource ?? fetchSource)(branchRef(ref), sourceCache(options.home))), ref });
  if (progress.done.includes("github")) {
    catalog.teamsKnown = true;
    for (const ref of teamRefs(progress.draft, profileSource)) {
      if (catalog.sources.some((source) => source.ref.name === ref.name)) continue;
      const fetched = await fetchTeam(ref);
      if ("error" in fetched) terminal.print(`  · The ${ref.name} pack could not be fetched (${fetched.error}). Setup goes on without it.`);
      else catalog.add(fetched);
    }
  }
  try {
    const saved = progress.draft;
    const picked = picksFrom(flags, catalog, saved);
    const fromFlags = settingsFrom(flags, catalog);
    const reopened = [
      ...(hasPicks(flags) && JSON.stringify(picked) !== JSON.stringify({ packs: saved.packs, workflows: saved.workflows ?? {} }) ? ["packs"] : []),
      ...(flags.plan && flags.plan !== saved.plan ? ["plans"] : []),
    ];
    if (reopened.length || Object.entries(fromFlags).some(([key, value]) => saved.settings?.[key] !== value)) reopened.push(...answersChanged);
    progress.done = reopen(progress.done, reopened);
    if (Object.keys(fromFlags).length && !waitsForTeams(flags, catalog)) {
      Object.assign(progress.draft, answered(progress.draft, fromFlags));
      await remember();
    }
  } catch (error) {
    if (!(error instanceof FlagError)) throw error;
    terminal.print(`hedge setup: ${error.message}`);
    return 2;
  }
  const usage = setupUsage({
    home: options.home,
    env,
    send: options.send ?? fetch,
    terminal,
    ...(flags.shareUsage ? { answer: flags.shareUsage } : {}),
    ...(flags.visit ? { visit: flags.visit } : {}),
    nonInteractive: flags.nonInteractive,
    besideHub: savedProfile !== undefined && besideTheHub(savedProfile, machine.name, machine.os),
    resumed: progress.done.includes(startedId),
    facts: async () => ({ role: roleOf(machine.profileDir ? await loadProfile(machine.profileDir).catch(() => ({})) : {}, machine), os: machine.os, engineVersion: engineVersion(options.engineRoot) }),
    now: () => new Date(clock.now()),
    async mark(started) {
      progress.done = withStarted(progress.done.filter((id) => id !== startedId), started);
      await remember();
    },
  });
  const appliedWhole = checked(progress.done) && !progress.done.includes("apply-codex");
  const planDefault = defaultPlan(box);
  const context: QuestionContext = {
    terminal,
    flags,
    catalog,
    draft: progress.draft,
    defaultPlan: planDefault,
    timeZone: options.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
    draftMayBeBehind: Boolean(machine.profileDir),
    async answer(fields) {
      Object.assign(progress.draft, fields);
      await remember();
    },
  };
  const addTeamSources = async () => {
    for (const ref of await memberSources(box)) {
      if (catalog.sources.some((source) => source.ref.name === ref.name)) continue;
      const fetched = await fetchTeam(ref);
      if ("error" in fetched) {
        terminal.print(`  · You are in the ${ref.repo.split("/")[0]} org, but its pack could not be fetched (${fetched.error}). Setup goes on without it.`);
        continue;
      }
      catalog.add(fetched);
      const ticked = teamPicks(fetched.packs.map((pack) => pack.manifest.name), catalog, flags.remove);
      const picked = progress.draft.packs ? { packs: [...new Set([...progress.draft.packs, ...ticked])] } : {};
      await context.answer({ sources: [...(progress.draft.sources ?? defaultSources), ref], ...picked });
      terminal.print(`  ✓ You are in the ${ref.repo.split("/")[0]} org, so the ${packList(fetched.packs.map((pack) => pack.manifest.name), catalog)} pack is ticked`);
    }
    catalog.teamsKnown = true;
    if (!machine.profileDir) await startFromExisting();
    picksFrom(flags, catalog, progress.draft);
    const fromFlags = settingsFrom(flags, catalog);
    if (Object.keys(fromFlags).length) await context.answer(answered(progress.draft, fromFlags));
  };
  const startFromExisting = async () => {
    const existing = await existingProfile(box, options.home, catalog.packs.map((pack) => pack.manifest), progress.draft.packs ?? catalog.teamPacks, flags.set[ownerSetting] ?? progress.draft.settings?.[ownerSetting]);
    if (!existing) return;
    const saved = profileDraft(existing);
    const sources = [...existing.sources, ...(progress.draft.sources ?? []).filter((ref) => !existing.sources.some((kept) => kept.name === ref.name))];
    await context.answer({ ...saved, ...(hasPicks(flags) ? picksFrom(flags, catalog, saved) : {}), plan: flags.plan ?? progress.draft.plan ?? saved.plan, sources, settings: { ...existing.settings, ...progress.draft.settings } });
  };
  const signs = options.signs ?? ((plan: Plan) => identityAdapter({ engineRoot: options.engineRoot }).apply(plan, { home: options.home, dryRun: false, adopt: [] }));
  const profile = () => profileSteps({
    terminal,
    machine: box,
    home: options.home,
    engineRoot: options.engineRoot,
    nonInteractive: flags.nonInteractive,
    draft: progress.draft,
    defaultPlan: planDefault,
    ...(machine.profileDir ? { current: machine.profileDir } : {}),
    packs: () => catalog.packs.map((pack) => pack.manifest),
    answer: context.answer,
    signCommits: () => signs(planFor(context, machine).plan),
    async saved(dir, source) {
      machine.profileDir = dir;
      machine.profileSource = source;
      await remember();
    },
    async adopted(dir, source) {
      machine.profileDir = dir;
      machine.profileSource = source;
      progress.done = reopen(progress.done, askedAgain);
      await remember();
    },
  });
  const applyProfile = async (skip: string[]) => {
    if (!machine.profileDir || !options.apply) throw new Error("no profile to apply yet");
    if ((await options.apply(machine.profileDir, skip)) !== 0) throw new Error("hedge apply could not set up this machine. Fix what it says above, then run hedge setup again.");
    const applied = await loadMachine(options.home);
    if (applied) Object.assign(machine, { role: applied.role }, applied.name ? { name: applied.name } : {}, applied.profileSource ? { profileSource: applied.profileSource } : {});
  };
  const applySteps = (codexOnly: string[]): Step[] => {
    const title = machine.role === "mac" ? "Set up this Mac" : "Set up this machine";
    const first: Step = {
      id: "apply",
      title,
      minutes: 3,
      kind: "auto",
      async run() {
        terminal.print(`▶ ${title}: hedge apply installs your packs`);
        await applyProfile(codexOnly);
      },
    };
    const codex: Step = {
      id: "apply-codex",
      title: "Install Codex",
      minutes: 1,
      kind: "auto",
      async run() {
        terminal.print("▶ Install Codex: hedge apply installs what only Codex needs");
        await applyProfile([]);
      },
    };
    return codexOnly.length ? [first, later(codex)] : [first];
  };
  const question = devboxQuestion({
    terminal,
    home: options.home,
    flag: flags.devbox,
    nonInteractive: flags.nonInteractive,
    async answer(host) {
      if (host) await preflight(overSsh(box, host), host, { rerun: host === flags.devbox ? `hedge setup --devbox ${host}` : "hedge setup", profileUrl: (await profileForBox(box, machine.profileDir)).url });
      machine.devboxes = host ? [host] : [];
      await remember();
    },
  });
  const unsettled = new Set<string>();
  const devbox: Devbox = {
    question,
    pushed: (step) => ({
      ...step,
      async run() {
        requireRefresh();
        const outcome = await step.run();
        if (outcome !== "unanswered" && machine.profileDir) await saveSettings(box, machine.profileDir, progress.draft.settings ?? {});
        return outcome;
      },
    }),
    steps: (host, plan, packs) => {
      const hub = hubSteps(host, { terminal, machine: box, profileDir: machine.profileDir, unsettled });
      if (!progress.done.includes(hub.register.id)) requireRefresh();
      return [hub.register, ...devboxSteps(host, { localMachine: machine, terminal, packs, machine: box, nonInteractive: flags.nonInteractive, chat: flags.chat, waited: human.waited, plan: plan.ai, models: plan.models, profile: () => profileForBox(box, machine.profileDir) }), hub.link];
    },
  };
  const check = () =>
    finalCheck({
      terminal,
      machine: box,
      home: options.home,
      env: options.env ?? process.env,
      devboxes: machine.devboxes ?? [],
      doctor: () => (machine.profileDir && options.doctor ? options.doctor(machine.profileDir) : Promise.resolve(1)),
    });
  const topology: Topology = { ...savedProfile, devboxes: [...(savedProfile?.devboxes ?? []), ...(machine.devboxes ?? [])] };
  const steps = () => [...usage.steps(), ...setupSteps(context, machine, topology, options, human, addTeamSources, (codexOnly) => [...profile(), ...applySteps(appliedWhole ? [] : codexOnly)], devbox), later(check())];
  if (steps().some((step) => step.id === "inbox" && !progress.done.includes(step.id))) progress.done = reopen(progress.done, answersChanged);
  if (!progress.done.includes("profile")) requireRefresh();
  const timings = openTimings(options.home, clock.now(), unfinished);
  let failedStep: string | undefined;
  try {
    await usage.begin();
    const result = await runSteps(steps, {
      terminal,
      clock,
      waits: () => waits,
      record(step) {
        if (step.outcome === "failed") failedStep = step.id;
        return timings.record(step);
      },
      async usable(later) {
        await timings.usable(clock.now());
        if (later.length) terminal.print(`\n✓ Ready to use. Start a new thread in T3 Code now. Setup goes on with: ${later.join(", ")}.`);
      },
      done: progress.done,
      async save(done) {
        progress.done = withStarted(done.filter((id) => !unsettled.has(id)), usage.started());
        await remember();
      },
    });
    if (result.unanswered.length) return printNeeds(terminal, steps(), result.unanswered, catalog.packs.flatMap((pack) => pack.manifest.settings ?? [])), 2;
    const { profile, plan } = planFor(context, machine);
    const summary = {
      role: machine.role,
      packs: plan.packs.filter((pack) => pack.available && pack.name !== "base").map((pack) => title(pack.name, catalog.packs)),
      devboxes: machine.devboxes ?? [],
      profileRepo: repoName((await profileForBox(box, machine.profileDir)).url),
      runsByItself: runsByItself(
        plan,
        catalog.packs.map((pack) => pack.manifest),
        (machine.devboxes ?? []).map((host) => ({ host, plan: planFor(context, asDevbox(machine)).plan })),
      ),
      firstPrompt: firstPrompt(profile.packs, options.home, profile.plan),
      usableSeconds: usableSeconds(readTimings(options.home)),
    };
    for (const line of doneScreen(summary)) terminal.print(line);
    await usage.finished(packFacts(plan, profile.sources));
    return 0;
  } catch (error) {
    if (error instanceof FlagError) {
      terminal.print(`hedge setup: ${error.message}`);
      return 2;
    }
    if (!(error instanceof Stopped)) {
      await usage.failed(failedStep, usesTeamPack(context, machine));
      throw error;
    }
    const next = steps().find((step) => !kept().includes(step.id));
    terminal.print("");
    terminal.print(`Stopped. Run hedge setup again to pick up${next ? ` at ${next.title}` : ""}.`);
    return 130;
  } finally {
    await usage.flush();
  }
}

const withStarted = (done: string[], started: boolean) => (started && !done.includes(startedId) ? [...done, startedId] : done);

function usesTeamPack(context: QuestionContext, machine: KnownMachine) {
  try {
    const { profile, plan } = planFor(context, machine);
    return packFacts(plan, profile.sources).posthog_team_pack;
  } catch {
    return false;
  }
}

type Topology = Pick<Profile, "hub" | "devboxes" | "systems">;

type Devbox = { question: Step; pushed(step: Step): Step; steps(host: string, plan: Plan, packs: string[]): Step[] };

function planFor(context: QuestionContext, machine: KnownMachine) {
  const draft = context.draft.packs ? context.draft : { ...context.draft, ...picksFrom(context.flags, context.catalog) };
  const profile = draftProfile(draft, context.defaultPlan);
  const fetched = new Set(context.catalog.sources.map((source) => source.ref.name));
  return { profile, plan: resolve(profile, machine, [...context.catalog.sources, ...profile.sources.filter((ref) => !fetched.has(ref.name)).map(notFetched)]) };
}

function setupSteps(context: QuestionContext, machine: KnownMachine, topology: Topology, options: SetupOptions, human: HumanContext, signedIn: () => Promise<void>, machineSteps: (codexOnly: string[]) => Step[], devbox: Devbox): Step[] {
  const { profile, plan } = planFor(context, machine);
  const box = human.machine;
  const sshDevbox = !makesOwnDevbox(profile.packs) && (machine.role === "mac" || machine.role === "linux");
  const waitsForSignIns = !human.nonInteractive || human.chat === true;
  const devboxAsked = !sshDevbox || machine.devboxes !== undefined || context.flags.devbox !== undefined;
  const codexOnly = plan.ai === "both" && waitsForSignIns ? plan.steps.filter((step) => step.plans && !step.plans.includes("claude")).map((step) => `${step.pack}/${step.id}`) : [];
  const devboxAsk = sshDevbox && machine.devboxes?.length ? planFor(context, asDevbox(machine)).plan.ask.filter((setting) => !plan.ask.some((asked) => asked.key === setting.key)) : [];
  return [
    bootstrapStep(context.terminal, box.has, options.platform),
    humanStep(githubSignIn(box, signedIn), human),
    packsStep(context),
    plansStep(context),
    ...inboxSteps(context, plan, heldNeeds(topology, machine, new Set(profile.packs))),
    ...settingSteps(context, plan.ask),
    ...machineSteps(codexOnly),
    ...plan.human.map((step) => humanStep(packSignIn(step, plan.steps, human, plan.engineRoot), human)).map((step) => (devboxAsked ? later(step) : step)),
    ...(sshDevbox ? [devbox.question] : []),
    ...settingSteps(context, devboxAsk).map(devbox.pushed),
    ...(plan.ai === "codex" ? [] : [humanStep(claudeSignIn(box), human)]),
    ...(plan.ai === "claude" ? [] : [chatgptStep(chatgptSignIn(box, plan.models), human, plan)].map((step) => (plan.ai === "both" ? later(step) : step))),
    ...(sshDevbox ? (machine.devboxes ?? []).flatMap((host) => devbox.steps(host, plan, profile.packs)).map(later) : []),
  ];
}

const later = (step: Step): Step => ({ ...step, later: true });

const proxyServesCodex = "With own-account balancing on, Codex goes through the proxy on the hub once it holds one of your ChatGPT subscriptions, so setup does not need this sign-in. Codex here needs it only until then.";

function chatgptStep(signIn: SignIn, human: HumanContext, plan: Plan): Step {
  const balanced = plan.workflows.some((workflow) => workflow.id === "own-account-balancing" && workflow.active);
  return balanced ? optionalStep(signIn, human, proxyServesCodex) : humanStep(signIn, human);
}

async function fastForward(box: Machine, dir: string) {
  const failed = await takeFetched(box, dir);
  if (failed && Number((await box.exec(["git", "-C", dir, "rev-list", "--count", "@{upstream}..HEAD"])).output.trim()) > 0) throw new Error(divergedFromOrigin(dir));
  if (failed) throw new Error(`could not take the new commits of your profile in ${dir}: ${failed.output.trim().split("\n").at(-1)}. Run git -C ${dir} pull, then run hedge setup again.`);
}

function withInferred({ draft, inferred }: SetupProgress): Draft {
  if (!inferred) return { ...draft } as Draft;
  return { ...draft, settings: { ...inferred, ...draft?.settings }, inferred: Object.keys(inferred) };
}

function withoutInferred({ inferred, ...draft }: Draft): Pick<SetupProgress, "draft" | "inferred"> {
  if (!inferred?.length) return { draft };
  const settings = Object.entries(draft.settings ?? {});
  return { draft: { ...draft, settings: Object.fromEntries(settings.filter(([key]) => !inferred.includes(key))) }, inferred: Object.fromEntries(settings.filter(([key]) => inferred.includes(key))) };
}

function profileDraft(profile: Profile): Draft {
  return { packs: profile.packs, plan: profile.plan, settings: profile.settings, workflows: profile.workflows, sources: profile.sources };
}

function teamRefs(draft: Draft, profile: ProfileSource | undefined) {
  const exempt = { defaults: defaultSources, teams: teamSources.map((team) => team.source), ...(profile ? { profile } : {}) };
  return (draft.sources ?? []).filter((source) => ["team", "profile"].includes(trustClassOf(source, exempt)));
}

const t3FromTheApp = "T3 Code's t3 command is not on PATH. Open the T3 Code app once, so it writes its t3 command to ~/.t3/bin, put ~/.t3/bin on your PATH, then run hedge setup again.";

const installWithGetSh = (missing: string[]) => `${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} missing. Install ${missing.length === 1 ? "it" : "them"} with get.sh, then run hedge setup again.`;

function bootstrapStep(terminal: Terminal, has: Machine["has"], platform: SetupOptions["platform"]): Step {
  return {
    id: "bootstrap",
    title: "Install the basics",
    minutes: 4,
    kind: "auto",
    async run() {
      const missing = ["git", "gh", "bun"].filter((tool) => !has(tool));
      const appMissing = platform === "darwin" && !has("t3");
      if (platform !== "darwin" && !has("t3")) missing.push("t3");
      const problems = [...(missing.length ? [installWithGetSh(missing)] : []), ...(appMissing ? [t3FromTheApp] : [])];
      if (problems.length) throw new Error(problems.join(" "));
      terminal.print("  ✓ Git, gh, Bun and T3 Code are installed");
    },
  };
}

export function draftProfile(draft: Draft, plan: AiPlan): Profile {
  return {
    schema: 1,
    dir: "",
    engine: defaultEngine,
    sources: draft.sources ?? defaultSources,
    packs: draft.packs ?? [],
    plan: draft.plan ?? plan,
    settings: draft.settings ?? {},
    workflows: draft.workflows ?? {},
  };
}

function notFetched(ref: SourceRef): FetchedSource {
  return { ref, error: "not fetched during the questions" };
}

/** The engine's packs plus each team source this machine has fetched, such as an org's private pack. */
export async function loadCatalog(engineRoot: string, team: SourceRef[], home: string): Promise<Catalog> {
  const engine: AvailableSource = { ref: { name: "engine", repo: engineRepo, ref: "main" }, dir: engineRoot, packs: await loadPacks(engineRoot) };
  const catalog: Catalog = {
    sources: [engine],
    packs: [...engine.packs],
    teamPacks: [],
    teamsKnown: false,
    add(source) {
      catalog.sources.push(source);
      catalog.packs.push(...source.packs);
      catalog.teamPacks.push(...source.packs.map((pack) => pack.manifest.name));
    },
  };
  await addCachedTeams(catalog, team, home);
  return catalog;
}

async function addCachedTeams(catalog: Catalog, team: SourceRef[], home: string) {
  for (const ref of team) {
    const cached = await cachedSource(branchRef(ref), sourceCache(home));
    if (!("error" in cached)) catalog.add({ ...cached, ref });
  }
}

function printNeeds(terminal: Terminal, steps: Step[], open: string[], settings: PackSetting[]) {
  terminal.print("");
  terminal.print("hedge setup --non-interactive needs these answers and sign-ins. Add the answers to the command and run it again:");
  for (const step of steps.filter((item) => open.includes(item.id))) {
    if (step.kind === "question") terminal.print(`  ${setFlag(step, settings)}`);
    else terminal.print(`  ${step.title}: do it once in a terminal, then run hedge setup again`);
  }
}

function setFlag(step: Step, settings: PackSetting[]) {
  const key = step.id.replace(/^setting:/, "");
  const setting = settings.find((item) => item.key === key);
  const value = setting?.type === "choice" && setting.choices?.length ? setting.choices.map((choice) => String(choice.value)).join("|") : "value";
  return `--set ${key}=<${value}>   ${step.title}${setting && skippable(setting) ? ` Optional: --set ${key}= skips it.` : ""}`;
}
