import { join } from "node:path";
import { loadPacks } from "../pack/manifest.ts";
import { cachedSource, fetchSource, withoutUserinfo } from "../pack/sources.ts";
import type { AiPlan, AvailableSource, FetchedSource, KnownMachine, PackSetting, Plan, Preset, Profile, SetupProgress, SourceRef } from "../pack/types.ts";
import { asDevbox, divergedFromOrigin, loadMachine, loadProfile, saveMachine, thisMachine } from "../profile/profile.ts";
import { resolve } from "../reconciler/resolve.ts";
import { defaultPlan, defaultSources, engineRepo, sameRepo, sameSource, teamRefs } from "./defaults.ts";
import { FlagError, hasPicks, parseSetupFlags, type SetupFlags } from "./flags.ts";
import { answered, packList, packsStep, picksFrom, title, plansStep, settingSteps, settingsFrom, skippable, waitsForTeams, type Catalog, type Draft, type QuestionContext } from "./questions.ts";
import { realMachine, type Machine } from "./commands.ts";
import { humanStep, optionalStep, packSignIn, type HumanContext, type SignIn } from "./human.ts";
import { devboxQuestion, devboxSteps, hubSteps, overSsh, profileForBox, type DevboxContext } from "./devbox.ts";
import { preflight } from "./preflight.ts";
import { doneScreen, finalCheck, firstPrompt, repoName, runsByItself } from "./done.ts";
import { readTimings, usableSeconds } from "../commands/triage-record.ts";
import { existingProfile, fetchOrigin, profileSteps, saveSettings, takeFetched } from "./profile.ts";
import { runSteps, type Step } from "./runner.ts";
import { chatgptSignIn, claudeSignIn, githubSignIn } from "./signins.ts";
import { Stopped, type Terminal } from "./terminal.ts";
import { openTimings } from "./timings.ts";

export type SetupOptions = {
  home: string;
  engineRoot: string;
  platform: NodeJS.Platform;
  terminal: Terminal;
  machine?: Partial<Machine>;
  fetchSource?: (ref: SourceRef, cacheRoot: string) => Promise<FetchedSource>;
  /** Runs hedge apply with this profile, leaving the skipped steps (pack/id) for a later apply, and prints its report. */
  apply?: (profileDir: string, skip?: string[]) => Promise<number>;
  /** Runs hedge doctor with this profile and prints its report. */
  doctor?: (profileDir: string) => Promise<number>;
  /** This machine's IANA time zone, which picks a setting's time-zone default. */
  timeZone?: string;
  /** The environment the standalone check reads, and that tells a Coder workspace apart. */
  env?: Record<string, string | undefined>;
  clock?: { now(): number };
  foundTeams?: (repos: string[]) => void;
  scrub?: (text: string) => string;
};

/** Steps that run again when the command changes an answer: the profile saves it, apply puts it on this machine, and the check confirms it. */
const answersChanged = ["profile", "apply", "apply-codex", "check"];

const checked = (done: string[] = []) => done.some((id) => id === "check" || id.startsWith("check:"));

export const sourceCache = (home: string) => join(home, ".local", "share", "hedge", "sources");

class SetupStop extends Error {
  constructor(
    message: string,
    readonly code: number,
  ) {
    super(`hedge setup: ${message}`);
  }
}

const withoutPlaces = (error: string) => error.replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s'"]+|(?<![\w.~-])[~.]*\/[^\s'"]+|\b[\w.-]+@[\w.-]+:[^\s'"]+/gi, "<place>");
const teamSourceFailed = (ref: SourceRef, error: string) => new SetupStop(`the team source ${withoutUserinfo(ref.repo)} from --team could not be loaded (${withoutPlaces(error)}). Setup saved and pushed nothing for it. Check the name in your team's setup command and that your GitHub account can read ${withoutUserinfo(ref.repo)}, then run it again.`, 1);

const otherTeamRepo = (held: SourceRef, flag: SourceRef) => new SetupStop(`your profile takes the source ${held.name} from another repo, so setup did not switch it to ${withoutUserinfo(flag.repo)} from --team. Change that source in your profile's hedge.json first, then run hedge setup again. Setup changed nothing in your profile.`, 2);

export async function setup(args: string[], options: SetupOptions): Promise<number> {
  const clock = options.clock ?? Date;
  let waits = 0;
  const terminal: Terminal = { ...options.terminal, ask: (prompt) => (waits++, options.terminal.ask(prompt)) };
  let flags: SetupFlags;
  try {
    flags = parseSetupFlags(args);
  } catch (error) {
    if (!(error instanceof FlagError)) throw error;
    terminal.print(`hedge setup: ${error.message}`);
    return 2;
  }
  const enginePacks = (await loadPacks(options.engineRoot)).map((pack) => pack.manifest.name);
  if (flags.team && enginePacks.includes(flags.team.name)) {
    terminal.print(`hedge setup: --team ${withoutUserinfo(flags.team.repo)}: the source name ${flags.team.name} is the name of a Hedge pack. Ask your team for a source whose owner has another name.`);
    return 2;
  }
  const machine: KnownMachine = thisMachine(await loadMachine(options.home), options.platform, options.env ?? process.env);
  const unfinished = Boolean(machine.setup?.done.length) && !checked(machine.setup?.done);
  const box: Machine = { ...realMachine, ...options.machine };
  if (machine.profileDir) await fastForward(box, options.home, machine.profileDir, terminal.print);
  const progress = { done: machine.setup?.done ?? [], draft: machine.profileDir ? profileDraft(await loadProfile(machine.profileDir)) : withInferred(machine.setup ?? { done: [] }) };
  const savedUnderOtherName = flags.team && savedEntry(teamRefs(progress.draft.sources), flags.team);
  if (savedUnderOtherName) flags.team = savedUnderOtherName;
  else if (flags.team) {
    const held = teamRefs(progress.draft.sources).find((ref) => ref.name === flags.team!.name && !sameSource(ref)(flags.team!));
    if (held) return terminal.print(otherTeamRepo(held, flags.team).message), 2;
  }
  const catalog = await loadCatalog(options.engineRoot, teamsOf(progress.draft, flags.team), options.home);
  const remember = () => saveMachine(options.home, { ...machine, setup: machine.profileDir ? { done: progress.done } : { done: progress.done, ...withoutInferred(progress.draft) } });
  const answer = async (fields: Draft) => {
    Object.assign(progress.draft, fields);
    await remember();
  };
  const fetchTeam = (ref: SourceRef) => (options.fetchSource ?? fetchSource)(ref, sourceCache(options.home));
  const joinsTeam = flags.team !== undefined && !teamRefs(progress.draft.sources).some(sameSource(flags.team));
  const fromFlag = (ref: SourceRef) => flags.team !== undefined && sameSource(ref)(flags.team) && ref.ref === flags.team.ref;
  const joinTeams = async () => {
    for (const ref of catalog.teams) {
      let source = catalog.sources.find((loaded) => sameSource(ref)(loaded.ref) && loaded.ref.ref === ref.ref);
      if (!source) {
        const fetched = await fetchTeam(ref);
        if ("error" in fetched && fromFlag(ref)) throw teamSourceFailed(ref, fetched.error);
        if ("error" in fetched) {
          terminal.print(`  · The ${ref.name} pack could not be fetched (${withoutPlaces(fetched.error)}). Setup goes on without it.`);
          continue;
        }
        source = fetched;
      }
      if (fromFlag(ref) && !source.packs.length) throw teamSourceFailed(ref, "it has no packs");
      if (fromFlag(ref) && source.servedRef) throw teamSourceFailed(ref, `only ${source.servedRef} loads, not ${ref.ref}`);
      if (!catalog.sources.includes(source)) catalog.add(source);
      const sources = progress.draft.sources ?? defaultSources;
      if (sources.some(sameSource(ref))) continue;
      const ticked = source.packs.map((pack) => pack.manifest.name).filter((name) => !flags.remove.includes(name));
      const picked = progress.draft.packs ? { packs: [...new Set([...progress.draft.packs, ...ticked])] } : {};
      await answer({ sources: [...sources.filter((kept) => kept.name !== ref.name), ref], ...picked });
      terminal.print(`  ✓ Your team's source ${withoutUserinfo(ref.repo)} is loaded, so the ${packList(source.packs.map((pack) => pack.manifest.name), catalog)} pack is ticked`);
    }
    catalog.teamsKnown = true;
  };
  if (joinsTeam && !machine.profileDir) progress.done = progress.done.filter((id) => id !== "github");
  try {
    if (progress.done.includes("github")) await joinTeams();
  } catch (error) {
    if (!(error instanceof SetupStop)) throw error;
    terminal.print(error.message);
    return error.code;
  }
  try {
    const saved = progress.draft;
    const picked = picksFrom(flags, catalog, saved);
    const fromFlags = settingsFrom(flags, catalog);
    const reopened = [
      ...(hasPicks(flags) && JSON.stringify(picked) !== JSON.stringify({ packs: saved.packs, workflows: saved.workflows ?? {} }) ? ["packs"] : []),
      ...(flags.plan && flags.plan !== saved.plan ? ["plans"] : []),
      ...(joinsTeam ? answersChanged : []),
    ];
    if (reopened.length || Object.entries(fromFlags).some(([key, value]) => saved.settings?.[key] !== value)) reopened.push(...answersChanged);
    progress.done = progress.done.filter((id) => !reopened.some((step) => id === step || id.startsWith(`${step}:`)));
    if (Object.keys(fromFlags).length && !waitsForTeams(flags, catalog) && (flags.team === undefined || catalog.teamsKnown)) {
      Object.assign(progress.draft, answered(progress.draft, fromFlags));
      await remember();
    }
  } catch (error) {
    if (!(error instanceof FlagError)) throw error;
    terminal.print(`hedge setup: ${error.message}`);
    return 2;
  }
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
    answer,
  };
  const human: HumanContext = { terminal, machine: box, nonInteractive: flags.nonInteractive, chat: flags.chat, waited: () => void waits++ };
  const addTeamSources = async () => {
    const before = structuredClone(progress.draft);
    try {
      await joinTeams();
      if (!machine.profileDir && (await startFromExisting())) {
        catalog.teams = teamsOf(progress.draft, flags.team);
        await joinTeams();
        if (hasPicks(flags)) await answer(picksFrom(flags, catalog, progress.draft));
      }
      picksFrom(flags, catalog, progress.draft);
      const fromFlags = settingsFrom(flags, catalog);
      if (Object.keys(fromFlags).length) await context.answer(answered(progress.draft, fromFlags));
    } catch (error) {
      if (error instanceof SetupStop || error instanceof FlagError) {
        for (const key of Object.keys(progress.draft)) delete progress.draft[key as keyof Draft];
        await answer(before);
      }
      throw error;
    }
  };
  const startFromExisting = async () => {
    const existing = await existingProfile(box, options.home, catalog.packs.map((pack) => pack.manifest), progress.draft.packs ?? catalog.teamPacks);
    if (!existing) return false;
    options.foundTeams?.(teamRefs(existing.sources).map((ref) => withoutUserinfo(ref.repo)));
    const savedUnderItsName = flags.team && savedEntry(existing.sources, flags.team);
    if (savedUnderItsName) flags.team = savedUnderItsName;
    const held = flags.team && existing.sources.find((ref) => ref.name === flags.team!.name && !sameSource(ref)(flags.team!));
    if (held) throw otherTeamRepo(held, flags.team!);
    const joined = flags.team && !existing.sources.some(sameSource(flags.team)) ? (catalog.sources.find((source) => fromFlag(source.ref))?.packs ?? []).map((pack) => pack.manifest.name).filter((name) => !flags.remove.includes(name)) : [];
    const saved = { ...profileDraft(existing), packs: [...new Set([...existing.packs, ...joined])] };
    const sources = [...existing.sources, ...(progress.draft.sources ?? []).filter((ref) => !existing.sources.some((kept) => kept.name === ref.name || sameRepo(kept)(ref)))];
    await context.answer({ ...saved, plan: flags.plan ?? progress.draft.plan ?? saved.plan, sources, settings: { ...existing.settings, ...progress.draft.settings } });
    return true;
  };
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
    async saved(dir) {
      machine.profileDir = dir;
      await remember();
    },
  });
  const applyProfile = async (skip: string[]) => {
    if (!machine.profileDir || !options.apply) throw new Error("no profile to apply yet");
    if ((await options.apply(machine.profileDir, skip)) !== 0) throw new Error("hedge apply could not set up this machine. Fix what it says above, then run hedge setup again.");
    const applied = await loadMachine(options.home);
    if (applied) Object.assign(machine, { role: applied.role }, applied.name ? { name: applied.name } : {});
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
        const outcome = await step.run();
        if (outcome !== "unanswered" && machine.profileDir) await saveSettings(box, machine.profileDir, progress.draft.settings ?? {});
        return outcome;
      },
    }),
    steps: (host, plan) => {
      const hub = hubSteps(host, { terminal, machine: box, profileDir: machine.profileDir, unsettled });
      return [hub.register, ...devboxSteps(host, { terminal, machine: box, nonInteractive: flags.nonInteractive, chat: flags.chat, waited: human.waited, plan: plan.ai, models: plan.models, profile: () => profileForBox(box, machine.profileDir) }), hub.link];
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
  const steps = () => [...setupSteps(context, machine, options, human, addTeamSources, (codexOnly) => [...profile(), ...applySteps(appliedWhole ? [] : codexOnly)], devbox), later(check())];
  const log = openTimings(options.home, clock.now(), unfinished);
  const scrub = options.scrub ?? ((text: string) => text);
  const timings = { ...log, record: (step: Parameters<typeof log.record>[0]) => log.record({ ...step, id: scrub(step.id), title: scrub(step.title), ...(step.error ? { error: scrub(step.error) } : {}) }) };
  try {
    const result = await runSteps(steps, {
      terminal,
      clock,
      waits: () => waits,
      record: (step) => timings.record(step),
      async usable(later) {
        await timings.usable(clock.now());
        if (later.length) terminal.print(`\n✓ Ready to use. Start a new thread in T3 Code now. Setup goes on with: ${later.join(", ")}.`);
      },
      done: progress.done,
      async save(done) {
        progress.done = done.filter((id) => !unsettled.has(id));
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
    return 0;
  } catch (error) {
    if (error instanceof FlagError) {
      terminal.print(`hedge setup: ${error.message}`);
      return 2;
    }
    if (error instanceof SetupStop) {
      terminal.print(error.message);
      return error.code;
    }
    if (!(error instanceof Stopped)) throw error;
    const next = steps().find((step) => !progress.done.includes(step.id));
    terminal.print("");
    terminal.print(`Stopped. Run hedge setup again to pick up${next ? ` at ${next.title}` : ""}.`);
    return 130;
  }
}

type Devbox = { question: Step; pushed(step: Step): Step; steps(host: string, plan: { ai: DevboxContext["plan"]; models: DevboxContext["models"] }): Step[] };

function planFor(context: QuestionContext, machine: KnownMachine) {
  const draft = context.draft.packs ? context.draft : { ...context.draft, ...picksFrom(context.flags, context.catalog) };
  const profile = draftProfile(draft, context.defaultPlan);
  const fetched = new Set(context.catalog.sources.map((source) => source.ref.name));
  return { profile, plan: resolve(profile, machine, [...context.catalog.sources, ...profile.sources.filter((ref) => !fetched.has(ref.name)).map(notFetched)]) };
}

function setupSteps(context: QuestionContext, machine: KnownMachine, options: SetupOptions, human: HumanContext, signedIn: () => Promise<void>, machineSteps: (codexOnly: string[]) => Step[], devbox: Devbox): Step[] {
  const { profile, plan } = planFor(context, machine);
  const box = human.machine;
  const teamPacks = context.catalog.teams.map((ref) => ref.name);
  const sshDevbox = !profile.packs.some((pack) => teamPacks.includes(pack)) && (machine.role === "mac" || machine.role === "linux");
  const waitsForSignIns = !human.nonInteractive || human.chat === true;
  const devboxAsked = !sshDevbox || machine.devboxes !== undefined || context.flags.devbox !== undefined;
  const codexOnly = plan.ai === "both" && waitsForSignIns ? plan.steps.filter((step) => step.plans && !step.plans.includes("claude")).map((step) => `${step.pack}/${step.id}`) : [];
  const devboxAsk = sshDevbox && machine.devboxes?.length ? planFor(context, asDevbox(machine)).plan.ask.filter((setting) => !plan.ask.some((asked) => asked.key === setting.key)) : [];
  return [
    bootstrapStep(context.terminal, box.has, options.platform),
    humanStep(githubSignIn(box, signedIn), human),
    packsStep(context),
    plansStep(context),
    ...settingSteps(context, plan.ask),
    ...machineSteps(codexOnly),
    ...plan.human.map((step) => humanStep(packSignIn(step, plan.steps, human, plan.engineRoot), human)).map((step) => (devboxAsked ? later(step) : step)),
    ...(sshDevbox ? [devbox.question] : []),
    ...settingSteps(context, devboxAsk).map(devbox.pushed),
    ...(plan.ai === "codex" ? [] : [humanStep(claudeSignIn(box), human)]),
    ...(plan.ai === "claude" ? [] : [chatgptStep(chatgptSignIn(box, plan.models), human, plan)].map((step) => (plan.ai === "both" ? later(step) : step))),
    ...(sshDevbox ? (machine.devboxes ?? []).flatMap((host) => devbox.steps(host, plan)).map(later) : []),
  ];
}

const later = (step: Step): Step => ({ ...step, later: true });

const proxyServesCodex = "With own-account balancing on, Codex goes through the proxy on the hub once it holds one of your ChatGPT subscriptions, so setup does not need this sign-in. Codex here needs it only until then.";

function chatgptStep(signIn: SignIn, human: HumanContext, plan: Plan): Step {
  const balanced = plan.workflows.some((workflow) => workflow.id === "own-account-balancing" && workflow.active);
  return balanced ? optionalStep(signIn, human, proxyServesCodex) : humanStep(signIn, human);
}

async function fastForward(box: Machine, home: string, dir: string, print: (line: string) => void) {
  const unreached = await fetchOrigin(box, home, dir);
  if (unreached !== undefined) return print(`  · Your profile's origin could not be reached (${unreached}). Setup goes on with the copy in ${dir}.`);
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

function savedEntry(sources: SourceRef[], flag: SourceRef) {
  return sources.find(sameSource(flag)) ?? sources.find(sameRepo(flag));
}

function teamsOf(draft: Draft, flag: SourceRef | undefined) {
  const saved = teamRefs(draft.sources);
  return !flag || saved.some(sameSource(flag)) ? saved : [...saved, flag];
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
    engine: { repo: engineRepo, ref: "main", channel: "release" },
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
  const presets = (await Bun.file(join(engineRoot, "presets.json")).json()) as Preset[];
  const engine: AvailableSource = { ref: { name: "engine", repo: engineRepo, ref: "main" }, dir: engineRoot, packs: await loadPacks(engineRoot) };
  const catalog: Catalog = {
    presets,
    sources: [engine],
    packs: [...engine.packs],
    teamPacks: [],
    teams: team,
    teamsKnown: false,
    add(source) {
      for (const replaced of catalog.sources.filter((loaded) => loaded !== engine && !catalog.teams.some((ref) => sameSource(ref)(loaded.ref) && ref.ref === loaded.ref.ref) && (loaded.ref.name === source.ref.name || sameRepo(loaded.ref)(source.ref)))) {
        catalog.sources.splice(catalog.sources.indexOf(replaced), 1);
        for (const pack of replaced.packs) {
          catalog.packs.splice(catalog.packs.indexOf(pack), 1);
          catalog.teamPacks.splice(catalog.teamPacks.indexOf(pack.manifest.name), 1);
        }
      }
      catalog.sources.push(source);
      catalog.packs.push(...source.packs);
      catalog.teamPacks.push(...source.packs.map((pack) => pack.manifest.name));
    },
  };
  for (const ref of team) {
    const cached = await cachedSource(ref, sourceCache(home));
    if (!("error" in cached) && cached.packs.length && !cached.servedRef) catalog.add(cached);
  }
  return catalog;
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
