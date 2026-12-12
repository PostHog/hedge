export type Os = "darwin" | "linux";
export type MachineRole = "mac" | "devbox" | "linux" | "hub";
export type AiPlan = "claude" | "codex" | "both";
export type Audience = "public" | "posthog";
export type SettingEntry = Record<string, string>;
export type SettingValue = string | number | boolean | SettingEntry[];

export const needValues = ["gh", "devbox", "always-on devbox", "hub", "coder", "posthog-org"] as const;
export type Need = (typeof needValues)[number];

export type Preset = { id: string; name: string; blurb: string; packs: string[]; hubPacks?: string[]; workflows: Record<string, boolean> };

export type PackSetting = {
  key: string;
  question: string;
  type: "string" | "number" | "boolean" | "choice" | "entries";
  fields?: EntryField[];
  default?: SettingValue;
  /** The answer setup preselects for a person by the machine's time zone, before default: the longest prefix of the zone wins, such as "Europe/" for Europe/Berlin. */
  defaultByTimeZone?: Record<string, SettingValue>;
  choices?: Array<{ value: SettingValue; label: string }>;
  optional?: true;
  ask?: "setup" | "never";
  secret?: false;
  /** The value when the profile sets context.repo and not this setting: {repo} is context.repo and {path} is context.path. It stays off while the profile sets unlessSet. */
  fromContext?: { value: string; unlessSet?: string };
};

export type EntryField = { key: string; question: string; optional?: true; unique?: true; fallback?: string };

export type Workflow = {
  id: string;
  name: string;
  sentence: string;
  needs?: Need[];
  /** Workflows that must be on for this one to be on. */
  requires?: string[];
  /** Workflows of the same pack that this one gives way to: it stays off while one of them is on. */
  yields?: string[];
  default: boolean;
  settings?: string[];
  offUntilSet?: string[];
  instructions?: string;
  risk?: string;
};

export type RuntimeMode = "full-access" | "auto" | "approval-required";

/**
 * The payload of T3's scheduledTasks.upsert. The enclosing PackJob's id and
 * schedule are the task's: the Jobs adapter owns the task as hedge:<job id>
 * and maps { every, at, weekday } to T3's interval or fixed_time trigger.
 */
export type T3Task = {
  prompt: string;
  projectSetting: string;
  modelRole: string;
  workspaceStrategy: "worktree";
  runtimeMode: RuntimeMode;
  /** Set by resolve from the projectSetting's value; packs leave it out. */
  project?: string;
};

/** Limits an item to some machines, plans, or one workflow. An item without a field fits every value. The role solo fits the only machine: it is not a devbox, the Hub pack is off, and the profile lists no devboxes. oncePerHedge keeps the item on one machine: the first Linux node the profile lists, else the hub, else the first member. A member is Linux unless the profile's systems records it as darwin. besideHub keeps the item on a member the profile lists beside its hub, a Mac only once the profile records it as darwin. */
/** unless: workflows of any pack that the item gives way to: it stays out of the plan while one of them is on. */
export type Scope = { on?: Os[]; roles?: Array<MachineRole | "solo">; oncePerHedge?: boolean; oncePerFleet?: boolean; notOnHub?: boolean; besideHub?: boolean; whenServed?: string; plans?: AiPlan[]; workflow?: string; unless?: string[] };

export const weekdays = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"] as const;

export type Weekday = (typeof weekdays)[number];

export type TimerSchedule = { every: "5m" | "15m" | "1h" | "1d"; at?: string; weekday?: undefined } | { every: "1w"; at?: string; weekday: Weekday };

/** every always makes the job a service that runs all the time: a systemd user service on Linux, a launchd agent kept alive on a Mac. */
export type PackJob = Scope & {
  id: string;
  command: string[];
  schedule: TimerSchedule | { every: "always"; at?: undefined };
  runner?: "os" | "t3";
  task?: T3Task;
  after?: string;
};

export type HumanStep = Scope & {
  id: string;
  say: string;
  command?: string;
  probe: string[];
  /** The command reads the keyboard, such as a sign-in that asks to paste a code: it runs in the foreground with the terminal, and the probe runs once it ends. */
  interactive?: true;
  /** A command that Hedge runs during apply when the probe fails, before it probes again. */
  repair?: string[];
  /** What a person does to remove what this step set, once it leaves this machine's plan. Doctor says it while the probe, or left when set, still passes. */
  undo?: string;
  /** Exits 0 while anything the step set is still on this machine. Doctor reads it instead of the probe once the step leaves the plan, for a probe that needs the pack's settings or its workflow. */
  left?: string[];
};

/** The exit code of a step's check that means it cannot tell yet, such as before the step's human step passes. Only an undo reads it. When Hedge decides whether to run a step, 3 fails like any other code. */
export const cannotTell = 3;

export type PackStep = Scope & {
  id: string;
  run: string[];
  /** Exits 0 when what the step sets holds, cannotTell (3) when it cannot tell yet, and any other code when it does not hold. */
  check?: string[];
  /** The id of a human step of the same pack that must pass before this step runs. */
  after?: string;
  /** Reverses what the step set. Hedge runs it while the check still holds, once the step leaves this machine's plan: its workflow or pack is off, or the machine no longer fits it. Hedge keeps the commands of each step that held in the machine's step ledger, so it can undo a step whose pack is gone from the profile. */
  undo?: string[];
  /** Exits 0 while anything the step set is still on this machine, and any other code once nothing is. An undo reads it instead of the check, for a check that also passes when the step has nothing to hold. */
  left?: string[];
};

/**
 * A T3 Code project script that runs when T3 makes a worktree of a project
 * whose folder matches one of projects: an absolute path or one under ~/,
 * where * stands for one folder name. The T3 adapter owns it as
 * hedge-<pack>-<id>.
 */
/** projectSetting names a setting whose value, a path, is one more project; resolve adds it to projects. */
export type T3ProjectScript = Scope & { id: string; name: string; command: string; projects: string[]; projectSetting?: string };

export type Provider = "claude" | "codex" | "t3";
/** after: the id of a human step or a check of the same pack that must pass before the entry is written. */
export type ConfigEntry = Scope & { provider: Provider; key: string; value: unknown; after?: string };

/** A service that every node reaches at 127.0.0.1:port; only a pack.ts declares one, because its credential is code. */
export type ServedService = Scope & { id: string; port: number; health: string; after?: string };

/** One entry of the service catalog, which every node computes from the same profile. */
export type CatalogEntry = { pack: string; id: string; port: number; health: string; after?: string; workflow?: string };

/** A file from the pack, linked at target under the home directory. */
export type PackFile = Scope & { path: string; target: string };

/** A Codex rules file of the pack. Hedge joins the ones that fit the machine and writes them as one plain file, .codex/rules/hedge-<pack>.rules, for a Codex plan only. */
export type CodexRules = Scope & { path: string };

export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

export type T3InstanceId = string;

/** One row of the model table: the model, effort, and service tier agents use for one kind of work. */
export type ModelRow = { role: string; work: string; provider: T3InstanceId; model: string; effort: Effort; serviceTier?: string };

export type GuideEntry = { guide: string; section?: string; path: string };

export type PackAlias = { name: string; workflows: string[] };

export type PackManifest = {
  schema: 1;
  name: string;
  aliases?: PackAlias[];
  settingPrefixes?: string[];
  onSite?: false;
  title?: string;
  summary: string;
  audience?: Audience;
  day?: string;
  cost?: string;
  risk?: string;
  requires?: string[];
  instructions?: string;
  guides?: GuideEntry[];
  skills?: string[];
  config?: ConfigEntry[];
  settings?: PackSetting[];
  workflows?: Workflow[];
  jobs?: PackJob[];
  human?: HumanStep[];
  steps?: PackStep[];
  checks?: PackCheck[];
  files?: PackFile[];
  codexRules?: CodexRules[];
  t3ProjectScripts?: T3ProjectScript[];
  handlers?: PackHandler[];
  served?: ServedService[];
  models?: Partial<Record<AiPlan, ModelRow[]>>;
  profileOrg?: string;
  /** The words each command of this pack takes first, such as list or start. Usage events name only these, never a free first argument such as a host. */
  subcommands?: Record<string, string[]>;
};

export const waitsForPerson = 4;

export type PackCheck = Scope & { id: string; run: string[]; say: string; todo?: string };

export const handlerSeams = ["review-bot", "heavy-route", "pr-command", "slack-capture", "secret-rows", "secret-providers", "proof-receipt"] as const;
export type HandlerSeam = (typeof handlerSeams)[number];

/** A script of the pack that a command of another pack hands its work to, such as the review bot behind hedge pr review, the heavy-route handler that decides where a hedge heavy command runs, the pr-command handler that runs the hedge pr subcommands a pack adds, the slack-capture handler that saves a Slack thread the owner reacts to, the secret-rows and secret-providers modules that declare the secret store's rows and their checks, or the proof-receipt handler that publishes the full proof receipt of hedge proof receipt. */
export type PackHandler = Scope & { seam: HandlerSeam; path: string; /** The hedge pr words a pr-command handler runs; hedge pr routes only these to it. */ subcommands?: string[] };

export type SourceRef = { name: string; repo: string; ref: string };

export const trustClasses = ["engine", "default", "profile", "team", "third-party"] as const;
export type TrustClass = (typeof trustClasses)[number];
export type SourceOrigin = { trustClass: TrustClass; repoKey: string; commitSha: string };

export type PackCode = {
  settingKey(handle: unknown): string;
  serviceId(handle: unknown): string;
  workflowId(handle: unknown): string;
  repairs: Record<string, (ctx: Context) => Promise<void>>;
  commands: Record<string, { run(args: string[], ctx: Context): Promise<number>; checkArgs?(args: string[]): Promise<string | undefined>; prepareHubArgs?(args: string[], io: HubIo): Promise<HubArgs | HubRefusal>; on?: "hub"; workflow?: string; subcommands?: string[] }>;
  services: Record<string, (ctx: Context) => Promise<void>>;
  credentials: Record<string, (ctx: Context, node: string) => Promise<string>>;
  checks: Record<string, (ctx: Context) => Promise<boolean>>;
  hubSecrets: Record<string, { workflow?: string; check(value: string): Promise<string | undefined> }>;
};

export type LoadedPack = { manifest: PackManifest; dir: string; code?: PackCode };

export type AvailableSource = { ref: SourceRef; dir: string; packs: LoadedPack[]; stale?: string; origin?: SourceOrigin };

export type FetchedSource = AvailableSource | { ref: SourceRef; error: string; gated?: { repoKey: string }; todo?: true };

export type ProfileFile = {
  schema: 1;
  engine: { repo: string; ref: string; channel: "release" | "track" };
  sources: SourceRef[];
  packs: string[];
  plan: AiPlan;
  settings: Record<string, SettingValue>;
  workflows: Record<string, boolean>;
  migrations?: string[];
  devboxes?: string[];
  /** The SSH name of the machine that runs the hub's items. */
  hub?: string;
  systems?: Record<string, Os>;
  overrides?: { config?: ConfigEntry[]; skills?: string[]; models?: ModelRow[] };
};

export type Profile = ProfileFile & { dir: string; aboutMe?: string };

export type SetupProgress = { done: string[]; draft?: Partial<ProfileFile>; inferred?: Record<string, SettingValue> };

/** coder: this machine is a Coder workspace. Saved once seen, because cron and services lack the Coder variables. name: this machine's SSH name, which the profile's hub names. */
export type ProfileSource = { repoKey: string; destination?: string; branch: string };

export type MachineFile = { schema: 1; role: MachineRole; os?: Os; name?: string; coder?: true; profileDir?: string; profileSource?: ProfileSource; devboxes?: string[]; t3Environments?: Record<string, string>; setup?: SetupProgress };

export type KnownMachine = MachineFile & { os: Os };

import type { Action, DesiredFile } from "../files/install.ts";
import type { Context, HubArgs, HubIo, HubRefusal } from "../sdk/index.ts";

export type { Action, DesiredFile };

export type Owned<T> = T & { pack: string };

export type ResolvedPack = { name: string; source: string; ref: string; available: boolean; reason?: string; origin?: SourceOrigin };

export type GatedSource = { source: string; repoKey: string; reason: string };

export type Quarantine = { packs: string[]; retiredPacks?: string[]; sources?: string[]; retired?: string[]; dirs: string[]; repoDirs?: string[]; keepDirs?: string[]; targets?: string[]; composite?: string[]; upstreams?: string[]; jobs: string[]; cronJobs?: string[]; serviceJobs?: string[]; taskJobs?: string[]; scripts: string[]; pruneOnly?: true };

export type ThirdPartySource = { source: string; dir: string; origin: SourceOrigin; destination?: string; skillsOnly?: true };

export type Plan = {
  machine: KnownMachine;
  /** The profile's hub, when it names one. */
  hub?: string;
  /** This machine runs the hub's items: it is the hub, or the only machine. */
  onHub?: boolean;
  /** This machine is a node that the profile names, not the hub: it reaches the hub's services through its forward and pulls its credentials from the hub. */
  reachesHub?: true;
  /** This machine pulls its credentials from the hub: a node that reaches the hub, or a Mac on a profile with a hub, which reaches the hub through its own tunnel. */
  pullsFromHub?: true;
  /** The engine whose launcher a leading hedge in a pack's commands runs. */
  engineRoot?: string;
  os: Os;
  ai: AiPlan;
  packs: ResolvedPack[];
  aliases?: Record<string, string>;
  workflows: Array<{ id: string; pack: string; active: boolean; reason?: string; unset?: string; needs?: string[]; adds?: Array<{ workflow: string; packs: string[] }> }>;
  files: DesiredFile[];
  config: Array<Owned<ConfigEntry>>;
  owners: Record<string, string>;
  jobs: Array<Owned<PackJob>>;
  human: Array<Owned<HumanStep>>;
  steps: Array<Owned<PackStep>>;
  undo?: Array<Owned<PackStep> & { prerequisite?: string[] }>;
  checks: Array<Owned<PackCheck>>;
  /** Every service the hub serves on its system, the same on every node, with its port. */
  catalog?: CatalogEntry[];
  t3ProjectScripts?: Array<Owned<T3ProjectScript>>;
  commands: Record<string, { pack: string; path: string; on?: "hub"; workflow?: string; subcommands?: string[] }>;
  handlers: Partial<Record<HandlerSeam, { pack: string; path: string; subcommands?: string[] }>>;
  models: ModelRow[];
  settings: Record<string, SettingValue>;
  unanswered: PackSetting[];
  ask: PackSetting[];
  dropped: Array<{ pack: string; item: string; reason: string; check?: string; shown?: true }>;
  repeatedHeadings?: Array<{ pack: string; guide: string; section: string; heading: string; owner: string }>;
  gated?: GatedSource[];
  unreachable?: Array<{ source: string; repoKey: string; destination?: string }>;
  thirdPartySources?: ThirdPartySource[];
  packSkills?: Record<string, string[]>;
  packComposite?: Record<string, string[]>;
  packUpstreams?: Record<string, string[]>;
  unloaded?: Array<{ source: string; reason: string }>;
  quarantine?: Quarantine;
};

export type Finding = { id: string; pack: string; say: string; repair?: "apply" | "human"; todo?: true };

export type Report = { ok: boolean; actions: Action[]; findings: Finding[]; humanLeft: Array<Owned<HumanStep>> };
