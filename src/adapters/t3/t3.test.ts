import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ConfigEntry, ModelRow, Owned, PackJob, Plan, T3ProjectScript } from "../../pack/types.ts";
import { apply, check } from "../../reconciler/apply.ts";
import { readOwners, saveOwners } from "../../reconciler/quarantine.ts";
import { tempDirs } from "../../testing/git.ts";
import { engineAdapters } from "../index.ts";
import type { HedgeTask } from "../jobs/adapter.ts";
import { jobsAdapter } from "../jobs/adapter.ts";
import type { CommandRunner } from "../run.ts";
import { t3Adapter } from "./adapter.ts";
import type { T3Rpc, T3Server } from "./port.ts";
import weeklyAnswer from "./fixtures/weekly-task.json";
import { t3Tasks } from "./tasks.ts";

const temp = tempDirs();
afterEach(() => temp.cleanup());

const settingsFile = ".t3/userdata/settings.json";
const desktopFile = ".t3/userdata/desktop-settings.json";
const engine = "/opt/fleet-engine";
const project = "/work/app";
const fastModel = { instanceId: "codex", model: "gpt-fast" };

const entry = (key: string, value: unknown, pack = "base"): Owned<ConfigEntry> => ({ provider: "t3", key, value, pack });

const loop: Owned<PackJob> = {
  id: "quality-loop",
  pack: "orchestration",
  command: [],
  schedule: { every: "1d", at: "02:30" },
  runner: "t3",
  task: { prompt: "Run the quality-loop skill.", projectSetting: "orchestration.loopProject", modelRole: "implementation", workspaceStrategy: "worktree", runtimeMode: "full-access", project },
};

const wantedTask: HedgeTask = {
  id: "hedge:quality-loop",
  title: "Hedge: quality-loop",
  prompt: "Run the quality-loop skill.",
  enabled: true,
  schedule: { type: "fixed_time", timeOfDay: "02:30" },
  project,
  modelRole: "implementation",
  workspaceStrategy: "worktree",
  runtimeMode: "full-access",
};

function plan(os: "darwin" | "linux", config: Array<Owned<ConfigEntry>>, jobs: Array<Owned<PackJob>> = [], models: ModelRow[] = []): Plan {
  return {
    machine: { schema: 1, role: os === "darwin" ? "mac" : "devbox", os },
    os,
    ai: "both",
    packs: [{ name: "base", source: "engine", ref: "main", available: true }],
    workflows: [],
    files: [],
    config,
    owners: {},
    jobs,
    human: [],
    steps: [],
    checks: [],
    commands: {},
    handlers: {},
    settings: {},
    unanswered: [],
    ask: [],
    dropped: [],
    models,
  };
}

const base = [entry("defaultThreadEnvMode", "worktree"), entry("sidebarAutoSettleAfterDays", 3), entry("storageCleanup", { worktreeOnMerge: true, logsAfterDays: 14 })];

const read = (home: string, target: string) => JSON.parse(readFileSync(join(home, target), "utf8"));
const write = (home: string, target: string, value: unknown) => {
  mkdirSync(join(home, target, ".."), { recursive: true });
  writeFileSync(join(home, target), `${JSON.stringify(value, null, 2)}\n`);
};
const backups = (home: string) => (existsSync(join(home, ".local/state/hedge/backups")) ? readdirSync(join(home, ".local/state/hedge/backups")) : []);

type Link = { environmentId: string; label: string; status: "reachable" | "unreachable" | "expired"; lastError: string | null };
type StoredTask = Record<string, unknown> & { id: string; enabled: boolean };

/** As T3 Code serves settings before it folds its old fields: projectScriptOverrides is a view derived from projectSettingsOverrides. */
function withLegacyView(settings: Record<string, unknown>) {
  const copy = structuredClone(settings);
  const entries = copy.projectSettingsOverrides as Record<string, { defaultProjectScripts?: unknown }> | undefined;
  if (copy.projectSettingsFolded || !entries) return copy;
  return { ...copy, projectScriptOverrides: Object.fromEntries(Object.entries(entries).flatMap(([id, entry]) => (entry.defaultProjectScripts === undefined ? [] : [[id, entry.defaultProjectScripts]]))) };
}

const t3Slug = (value: unknown) => typeof value === "string" && value.length <= 64 && /^[a-zA-Z][a-zA-Z0-9_-]*$/.test(value);

function asT3StoresInstance({ driver, displayName, accentColor, usageAccess, environment, enabled, config }: Record<string, unknown>) {
  const known = Object.fromEntries(Object.entries({ driver, displayName, accentColor, usageAccess, environment, enabled, config }).filter(([, value]) => value !== undefined));
  if (typeof config !== "object" || config === null || typeof (config as { enabled?: unknown }).enabled !== "boolean") return known;
  const { enabled: configEnabled, ...rest } = config as Record<string, unknown>;
  return { ...known, enabled: enabled === false || configEnabled === false ? false : (enabled ?? configEnabled), config: rest };
}

function fakeServer(options: { up?: boolean; settings?: Record<string, unknown>; links?: Link[]; projects?: string[]; ignorePatch?: boolean; refuseInstances?: string[] } = {}) {
  const defaults = { defaultThreadEnvMode: "local", sidebarAutoSettleAfterDays: 7, storageCleanup: { worktreeOnMerge: false, logsAfterDays: 30, browserArtifactsAfterDays: 7 }, defaultModelSelection: fastModel };
  const state = {
    up: options.up ?? true,
    settings: { ...defaults, ...options.settings } as Record<string, unknown>,
    projects: (options.projects ?? []).map((root, index) => ({ id: `project-${index}`, title: root, workspaceRoot: root, deletedAt: null as string | null, scripts: [] as unknown[] })),
    tasks: new Map<string, StoredTask>(),
    links: options.links ?? [],
    ignorePatch: options.ignorePatch ?? false,
    refuseInstances: options.refuseInstances ?? [],
    closeAfterUpsert: false,
    closed: false,
  };
  const calls: Array<{ tag: string; payload: unknown }> = [];
  const rpc: T3Rpc = {
    async call<T>(tag: string, payload: unknown) {
      calls.push({ tag, payload });
      if (state.closed) throw new Error("T3 RPC connection closed");
      if (tag === "server.getConfig") return { settings: withLegacyView(state.settings) } as T;
      if (tag === "server.updateSettings") {
        const { patch: { projectSettingsOverrides: entries, ...patch }, providerInstanceMutation: mutation } = payload as { patch: Record<string, unknown>; providerInstanceMutation?: { operation: "upsert"; instanceId: string; instance: Record<string, unknown> } };
        if (mutation && !(t3Slug(mutation.instanceId) && t3Slug(mutation.instance.driver))) throw new Error("T3 RPC request failed: providerInstanceMutation is not a valid provider instance");
        if (mutation && state.refuseInstances.includes(mutation.instanceId)) throw new Error(`T3 RPC request failed: write-managed-setting providerInstances.${mutation.instanceId}`);
        if (state.ignorePatch) return structuredClone(state.settings) as T;
        Object.assign(state.settings, patch);
        if (mutation?.operation === "upsert") state.settings.providerInstances = { ...(state.settings.providerInstances as object), [mutation.instanceId]: asT3StoresInstance(mutation.instance) };
        if (mutation) state.closed = state.closeAfterUpsert;
        if (entries) {
          const merged = { ...(state.settings.projectSettingsOverrides as Record<string, object>), ...(entries as Record<string, object>) };
          state.settings.projectSettingsOverrides = Object.fromEntries(Object.entries(merged).filter(([, entry]) => Object.keys(entry).length));
        }
        return structuredClone(state.settings) as T;
      }
      if (tag === "peerLinks.list") return { links: state.links } as T;
      if (tag === "scheduledTasks.upsert") {
        const input = payload as StoredTask;
        const task = { ...input, threadId: null, lastRunStatus: "never", runCount: 0 };
        state.tasks.set(input.id, task);
        return { task } as T;
      }
      if (tag === "scheduledTasks.setEnabled") {
        const { id, enabled } = payload as { id: string; enabled: boolean };
        state.tasks.set(id, { ...state.tasks.get(id)!, enabled });
        return { task: state.tasks.get(id) } as T;
      }
      throw new Error(`unknown RPC ${tag}`);
    },
    async first<T>(tag: string, payload: unknown) {
      calls.push({ tag, payload });
      if (tag === "scheduledTasks.subscribe") return { tasks: [...state.tasks.values()] } as T;
      throw new Error(`unknown stream ${tag}`);
    },
    async get<T>(path: string) {
      calls.push({ tag: `GET ${path}`, payload: undefined });
      if (path === "/api/orchestration/shell") return { projects: state.projects, threads: [] } as T;
      throw new Error(`unknown path ${path}`);
    },
  };
  const server: T3Server = { answering: async () => state.up, session: (_home, work) => work(rpc) };
  const tags = () => calls.map((call) => call.tag);
  return { state, calls, tags, server };
}

type Machine = { home?: string; bus?: { runtime: string; address: string }; t3?: boolean; service?: "installed" | "not installed" | "unavailable"; manager?: boolean; linger?: "yes" | "no" | ""; sudo?: boolean; originHead?: string; refs?: string[]; remotes?: string[]; gitBroken?: boolean; feed?: string; installFailures?: number; env?: Record<string, string>; reloadFailures?: number; restartFailures?: number; sudoRefusal?: string };

const releasesFeed = ["mobile-android-build%2F2.3.0%2Fabc", "v0.1.9-nightly.20990102.7", "v0.1.9-nightly.20990101.3"]
  .map((tag) => `<entry><link rel="alternate" type="text/html" href="https://github.com/pingdotgg/t3code/releases/tag/${tag}"/></entry>`)
  .join("\n");

function envOf(command: string[]) {
  const env: Record<string, string> = {};
  if (command[0] !== "env") return env;
  for (const word of command.slice(1)) {
    const assignment = word.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s);
    if (!assignment) break;
    env[assignment[1]!] = assignment[2]!;
  }
  return env;
}

function withoutBus(command: string[]) {
  const vars = envOf(command);
  return command[0] === "env" && ("XDG_RUNTIME_DIR" in vars || "DBUS_SESSION_BUS_ADDRESS" in vars) ? command.slice(1 + Object.keys(vars).length) : command;
}

type RunningService = { invocation: number; settings?: unknown; zone?: string; token?: string };

function runner(server: ReturnType<typeof fakeServer>, machine: Machine = {}) {
  const calls: string[] = [];
  const state = { t3: machine.t3 ?? true, service: machine.service ?? "installed", installFailures: machine.installFailures ?? 0, installerVersions: [] as string[], lingering: false };
  const systemd = { reloadFailures: machine.reloadFailures ?? 0, restartFailures: machine.restartFailures ?? 0, loaded: false, tokenInT3: false, starts: 1, unit: {} as { zone?: string; tokenFile?: string }, running: undefined as RunningService | undefined };
  const fromHome = (path: string) => (machine.home && existsSync(join(machine.home, path)) ? readFileSync(join(machine.home, path), "utf8") : undefined);
  const loadUnit = () => {
    const dropIns = machine.home ? join(machine.home, ".config/systemd/user/t3code.service.d") : undefined;
    const text = dropIns && existsSync(dropIns) ? readdirSync(dropIns).map((name) => readFileSync(join(dropIns, name), "utf8")).join("\n") : "";
    systemd.unit = { zone: /^Environment=TZ=(.*)$/m.exec(text)?.[1], tokenFile: /^EnvironmentFile=%h\/(.*)$/m.exec(text)?.[1] };
  };
  const startService = () => {
    systemd.starts++;
    const settings = fromHome(settingsFile);
    const token = systemd.unit.tokenFile ? fromHome(systemd.unit.tokenFile) : undefined;
    systemd.running = { invocation: systemd.starts, settings: settings ? JSON.parse(settings) : undefined, zone: systemd.unit.zone, token: token ? /^CLAUDE_CODE_OAUTH_TOKEN=(.*)$/m.exec(token)?.[1] : undefined };
  };
  const run: CommandRunner = async (whole) => {
    const busVars = envOf(whole);
    const command = withoutBus(whole);
    const line = command.join(" ");
    calls.push(line);
    const bus = machine.bus ?? { runtime: "/run/user/1000", address: "unix:path=/run/user/1000/bus" };
    const onBus = (busVars.XDG_RUNTIME_DIR ?? machine.env?.XDG_RUNTIME_DIR) === bus.runtime && (busVars.DBUS_SESSION_BUS_ADDRESS ?? machine.env?.DBUS_SESSION_BUS_ADDRESS) === bus.address;
    const managerRuns = machine.manager !== false || state.lingering;
    if ((line.startsWith("systemctl --user ") || line.startsWith("t3 service ")) && !(onBus && managerRuns)) return { code: 1, stdout: "", stderr: "Failed to connect to bus: No medium found" };
    if (command[0] === "t3" && !state.t3) return { code: 127, stdout: "" };
    if (line === "t3 --version") return { code: 0, stdout: "0.9.0-nightly\n" };
    if (command[0] === "curl" && command.at(-1) === "https://github.com/pingdotgg/t3code/releases.atom") return machine.feed === undefined ? { code: 0, stdout: releasesFeed } : machine.feed ? { code: 0, stdout: machine.feed } : { code: 22, stdout: "", stderr: "curl: (22) The requested URL returned error: 503" };
    if (line.includes("t3.codes/install.sh")) {
      state.installerVersions.push(envOf(command).T3CODE_VERSION ?? "unset");
      if (state.installFailures > 0) return state.installFailures--, { code: 1, stdout: "", stderr: "GET https://api.github.com/repos/pingdotgg/t3code/releases returned HTTP 403" };
      return (state.t3 = true), { code: 0, stdout: "" };
    }
    if (line === "t3 service status") {
      if (state.service === "unavailable") return { code: 0, stdout: "T3 Code service\n  Status: unavailable on this machine\n" };
      if (state.service === "not installed") return { code: 0, stdout: "T3 Code service\n  Status: not installed\n  Next: Run `t3 service install`.\n" };
      return { code: 0, stdout: "T3 Code service\n  Status: installed · t3@0.9.0\n" };
    }
    if (line === "t3 service install") return (state.service = "installed"), loadUnit(), startService(), { code: 0, stdout: "" };
    if (line === "systemctl --user show-environment") return { code: 0, stdout: "HOME=/home/octo\n" };
    if (line === "sudo -n loginctl enable-linger octo") return machine.sudo ? ((state.lingering = true), { code: 0, stdout: "" }) : { code: 1, stdout: "", stderr: machine.sudoRefusal ?? "sudo: a password is required\n" };
    if (line === "systemctl --user daemon-reload") {
      if (systemd.reloadFailures > 0) return systemd.reloadFailures--, { code: 1, stdout: "", stderr: "Failed to reload daemon" };
      return (systemd.loaded = true), loadUnit(), { code: 0, stdout: "" };
    }
    if (line === "systemctl --user try-restart t3code.service" || line === "systemctl --user restart t3code.service") {
      if (systemd.restartFailures > 0) return systemd.restartFailures--, { code: 1, stdout: "", stderr: "Job for t3code.service failed" };
      return startService(), (systemd.tokenInT3 = systemd.loaded), { code: 0, stdout: "" };
    }
    if (line === "systemctl --user show t3code.service --property=InvocationID --value") return { code: 0, stdout: `${String(systemd.starts).padStart(32, "0")}\n` };
    if (line === "loginctl show-user octo --property=Linger --value") return { code: 0, stdout: `${machine.linger ?? "yes"}\n` };
    if (command[0] === "t3" && command[1] === "project" && command[2] === "add") {
      server.state.projects.push({ id: `project-${server.state.projects.length}`, title: command[3]!, workspaceRoot: command[3]!, deletedAt: null, scripts: [] });
      return { code: 0, stdout: `Added project at ${command[3]}.\n` };
    }
    const originHead = "originHead" in machine ? machine.originHead : "origin/main";
    if (command[0] === "git" && machine.gitBroken) return { code: 128, stdout: "", stderr: "fatal: not a git repository" };
    if (command[0] === "git" && command.at(-1) === "remote") return { code: 0, stdout: (machine.remotes ?? ["origin"]).map((remote) => `${remote}\n`).join("") };
    if (command[0] === "git" && command.includes("symbolic-ref")) return originHead && command.at(-1) === `refs/remotes/${originHead.split("/")[0]}/HEAD` ? { code: 0, stdout: `${originHead}\n` } : { code: 128, stdout: "", stderr: `fatal: ref ${command.at(-1)} is not a symbolic ref` };
    if (command[0] === "git" && command.includes("rev-parse")) return (machine.refs ?? ["refs/remotes/origin/main"]).includes(command.at(-1)!.replace(/\^\{commit\}$/, "")) ? { code: 0, stdout: "abc\n" } : { code: 1, stdout: "" };
    return { code: 127, stdout: "" };
  };
  return { calls, state: Object.assign(state, { systemd }), run };
}

function setup(options: Parameters<typeof fakeServer>[0] = {}, machine: Machine = {}) {
  const server = fakeServer(options);
  const commands = runner(server, machine);
  const waits: number[] = [];
  const adapter = t3Adapter({ run: commands.run, server: server.server, user: "octo", uid: 1000, wait: async (ms) => void waits.push(ms), env: machine.env ?? {} });
  return { server, commands, adapter, waits };
}

function seed(target: Plan, home: string, options: { adopt?: string[] } = {}) {
  const stopped = fakeServer({ up: false });
  return t3Adapter({ run: runner(stopped).run, server: stopped.server, user: "octo", uid: 1000, env: {} }).apply(target, { home, dryRun: false, adopt: options.adopt ?? [] });
}

describe("T3 settings while T3 Code is stopped", () => {
  test("merges the pack keys and keeps every unknown key", async () => {
    const home = temp.make("home-");
    write(home, settingsFile, { addProjectBaseDirectory: "~/code", storageCleanup: { worktreeOnMerge: false, logsAfterDays: 14 }, keybindings: [{ key: "mod+k" }] });
    const result = await seed(plan("linux", base), home);
    expect(read(home, settingsFile)).toEqual({
      addProjectBaseDirectory: "~/code",
      keybindings: [{ key: "mod+k" }],
      storageCleanup: { worktreeOnMerge: false, logsAfterDays: 14 },
      defaultThreadEnvMode: "worktree",
      sidebarAutoSettleAfterDays: 3,
    });
    expect(result.findings).toContainEqual({ id: `kept:${settingsFile}`, pack: "engine", say: `Kept your storageCleanup in ${settingsFile}. Run hedge apply --adopt ${settingsFile} to take Hedge's value.` });
    expect(result.actions).toEqual([{ target: settingsFile, operation: "replace", reason: "set defaultThreadEnvMode, sidebarAutoSettleAfterDays" }]);
  });

  test("creates the file on a fresh machine, and a rerun writes nothing and does nothing", async () => {
    const home = temp.make("home-");
    const first = await seed(plan("linux", base), home);
    expect(first.actions.map((action) => [action.target, action.operation])).toEqual([[settingsFile, "create"]]);
    const text = readFileSync(join(home, settingsFile), "utf8");
    const saved = backups(home);
    const again = await seed(plan("linux", base), home);
    expect(again).toEqual({ actions: [], findings: [] });
    expect(readFileSync(join(home, settingsFile), "utf8")).toBe(text);
    expect(backups(home)).toEqual(saved);
  });

  test("keeps a key the user changed after Hedge set it", async () => {
    const home = temp.make("home-");
    await seed(plan("linux", base), home);
    write(home, settingsFile, { ...read(home, settingsFile), sidebarAutoSettleAfterDays: 10 });
    const result = await seed(plan("linux", [entry("defaultThreadEnvMode", "worktree"), entry("sidebarAutoSettleAfterDays", 5), base[2]!]), home);
    expect(read(home, settingsFile).sidebarAutoSettleAfterDays).toBe(10);
    expect(result.findings).toEqual([{ id: `kept:${settingsFile}`, pack: "engine", say: `Kept your sidebarAutoSettleAfterDays in ${settingsFile}. Run hedge apply --adopt ${settingsFile} to take Hedge's value.` }]);
    expect(result.actions).toEqual([]);
  });

  test("--adopt takes Hedge's value over the user's", async () => {
    const home = temp.make("home-");
    write(home, settingsFile, { defaultThreadEnvMode: "local" });
    await seed(plan("linux", base), home, { adopt: [settingsFile] });
    expect(read(home, settingsFile).defaultThreadEnvMode).toBe("worktree");
  });

  test("removes a key a pack drops, after a backup", async () => {
    const home = temp.make("home-");
    write(home, settingsFile, { theme: "dark" });
    await seed(plan("linux", base), home);
    const before = readFileSync(join(home, settingsFile), "utf8");
    const result = await seed(plan("linux", base.slice(0, 2)), home);
    expect(read(home, settingsFile)).toEqual({ theme: "dark", defaultThreadEnvMode: "worktree", sidebarAutoSettleAfterDays: 3 });
    expect(result.actions).toEqual([{ target: settingsFile, operation: "replace", reason: "remove storageCleanup" }]);
    const latest = backups(home).sort().at(-1)!;
    expect(readFileSync(join(home, ".local/state/hedge/backups", latest, settingsFile), "utf8")).toBe(before);
    expect(read(home, ".config/hedge/t3-settings.json")[settingsFile].map((field: { path: string[] }) => field.path)).toEqual([["defaultThreadEnvMode"], ["sidebarAutoSettleAfterDays"]]);
  });

  test("leaves the T3 Code app's update track to the app on a new Mac", async () => {
    const mac = temp.make("home-");
    write(mac, desktopFile, { mainWindowBounds: { x: 0, y: 0, width: 800, height: 600 }, updateChannel: "latest", updateChannelConfiguredByUser: false });
    const result = await seed(plan("darwin", base), mac);
    expect(read(mac, desktopFile)).toEqual({ mainWindowBounds: { x: 0, y: 0, width: 800, height: 600 }, updateChannel: "latest", updateChannelConfiguredByUser: false });
    expect(result.actions.map((action) => action.target)).toEqual([settingsFile]);
    const fresh = temp.make("home-");
    await seed(plan("darwin", base), fresh);
    expect(existsSync(join(fresh, desktopFile))).toBe(false);
    const linux = temp.make("home-");
    await seed(plan("linux", base), linux);
    expect(existsSync(join(linux, desktopFile))).toBe(false);
  });

  test("hedge apply on a Mac refuses to adopt the app's desktop settings, since Hedge no longer writes them", async () => {
    const home = temp.make("home-");
    const stopped = fakeServer({ up: false });
    const adapter = t3Adapter({ run: runner(stopped).run, server: stopped.server, user: "octo", uid: 1000, env: {} });
    await expect(apply(plan("darwin", base), { home, adapters: [adapter], adopt: [desktopFile] })).rejects.toThrow(`nothing to adopt at ${desktopFile}: no part of your profile writes it`);
    expect(existsSync(join(home, desktopFile))).toBe(false);
    expect((await apply(plan("darwin", base), { home, adapters: [adapter], adopt: [settingsFile] })).ok).toBe(true);
  });

  test("a Mac that Hedge set to the nightly track keeps that track after an apply, and Hedge still removes a settings.json key the profile drops", async () => {
    const home = temp.make("home-");
    await seed(plan("darwin", base), home);
    const record = ".config/hedge/t3-settings.json";
    const track = { updateChannel: "nightly", updateChannelConfiguredByUser: true };
    const desktop = { mainWindowBounds: { x: 0, y: 0, width: 800, height: 600 }, ...track };
    write(home, desktopFile, desktop);
    write(home, record, { ...read(home, record), [desktopFile]: [{ path: ["updateChannel"], value: "nightly", pack: "engine" }, { path: ["updateChannelConfiguredByUser"], value: true, pack: "engine" }] });
    const dropped = await seed(plan("darwin", base.slice(0, 2)), home);
    expect(dropped.actions).toEqual([{ target: settingsFile, operation: "replace", reason: "remove storageCleanup" }]);
    expect(read(home, settingsFile)).toEqual({ defaultThreadEnvMode: "worktree", sidebarAutoSettleAfterDays: 3 });
    expect(read(home, desktopFile)).toEqual(desktop);
    const next = await seed(plan("darwin", base.slice(0, 1)), home);
    expect(next.actions).toEqual([{ target: settingsFile, operation: "replace", reason: "remove sidebarAutoSettleAfterDays" }]);
    expect(read(home, settingsFile)).toEqual({ defaultThreadEnvMode: "worktree" });
    expect(read(home, desktopFile)).toEqual(desktop);
  });

  test("keeps T3's sparse copy of an owned setting while T3 is stopped, since a reset and a stripped default look the same", async () => {
    const home = temp.make("home-");
    const cleanup = (logsAfterDays: number) => entry("storageCleanup", { logsAfterDays, browserArtifactsAfterDays: null });
    await seed(plan("linux", [cleanup(14)]), home);
    write(home, settingsFile, { storageCleanup: { logsAfterDays: 14 } });
    const result = await seed(plan("linux", [cleanup(7)]), home);
    expect(read(home, settingsFile).storageCleanup).toEqual({ logsAfterDays: 14 });
    expect(result.findings).toEqual([{ id: `kept:${settingsFile}`, pack: "engine", say: `Kept your storageCleanup in ${settingsFile}. Run hedge apply --adopt ${settingsFile} to take Hedge's value.` }]);
  });

  test("adds a nested setting that the file lacks while T3 is stopped", async () => {
    const home = temp.make("home-");
    await seed(plan("linux", [entry("storageCleanup", { logsAfterDays: 14 })]), home);
    const result = await seed(plan("linux", [entry("storageCleanup", { logsAfterDays: 14, worktreeOnMerge: true })]), home);
    expect(read(home, settingsFile).storageCleanup).toEqual({ logsAfterDays: 14, worktreeOnMerge: true });
    expect(result.actions).toEqual([{ target: settingsFile, operation: "replace", reason: "set storageCleanup" }]);
  });

  test("writes no T3 setting through the Provider config record", async () => {
    const home = temp.make("home-");
    await seed(plan("linux", base), home);
    expect(existsSync(join(home, ".config/hedge/provider-fields.json"))).toBe(false);
  });
});

describe("T3 adapter with a running server", () => {
  test("patches only the changed keys through server.updateSettings, then reads them back", async () => {
    const home = temp.make("home-");
    const { server, adapter } = setup({ settings: { sidebarAutoSettleAfterDays: 3 } });
    const report = await apply(plan("linux", base), { home, adapters: [adapter] });
    const patch = server.calls.find((call) => call.tag === "server.updateSettings")?.payload;
    expect(patch).toEqual({ patch: { defaultThreadEnvMode: "worktree", storageCleanup: { worktreeOnMerge: true, logsAfterDays: 14 } } });
    expect(server.tags().slice(0, 3)).toEqual(["server.getConfig", "server.updateSettings", "server.getConfig"]);
    expect(existsSync(join(home, settingsFile))).toBe(false);
    expect(report.actions).toContainEqual({ target: "t3 settings", operation: "replace", reason: "set defaultThreadEnvMode, storageCleanup" });
    const again = await apply(plan("linux", base), { home, adapters: [adapter] });
    expect(server.tags().filter((tag) => tag === "server.updateSettings")).toHaveLength(1);
    expect(again.actions).toEqual([]);
  });

  test("retries a value T3 did not take on the next apply", async () => {
    const home = temp.make("home-");
    await seed(plan("linux", [entry("sidebarAutoSettleAfterDays", 3)]), home);
    const { server, adapter } = setup({ settings: { sidebarAutoSettleAfterDays: 3 }, ignorePatch: true });
    const refused = await apply(plan("linux", [entry("sidebarAutoSettleAfterDays", 5)]), { home, adapters: [adapter] });
    expect(refused.findings.map((finding) => finding.id)).toContain("t3:settings");
    server.state.ignorePatch = false;
    const retried = await apply(plan("linux", [entry("sidebarAutoSettleAfterDays", 5)]), { home, adapters: [adapter] });
    expect(server.calls.filter((call) => call.tag === "server.updateSettings")).toHaveLength(2);
    expect(server.state.settings.sidebarAutoSettleAfterDays).toBe(5);
    expect(retried.findings).toEqual([]);
  });

  test("retries a refused first adoption on the next plain apply", async () => {
    const home = temp.make("home-");
    write(home, settingsFile, { sidebarAutoSettleAfterDays: 3 });
    const { server, adapter } = setup({ settings: { sidebarAutoSettleAfterDays: 3 }, ignorePatch: true });
    const wanted = plan("linux", [entry("sidebarAutoSettleAfterDays", 5)]);
    const refused = await apply(wanted, { home, adapters: [adapter], adopt: [settingsFile] });
    expect(refused.findings.map((finding) => finding.id)).toContain("t3:settings");
    server.state.ignorePatch = false;
    const retried = await apply(wanted, { home, adapters: [adapter] });
    expect(server.state.settings.sidebarAutoSettleAfterDays).toBe(5);
    expect(retried.findings).toEqual([]);
  });

  test("keeps a nested setting the user reset to T3's default, though T3 left it out of the file", async () => {
    const home = temp.make("home-");
    await seed(plan("linux", [entry("storageCleanup", { logsAfterDays: 14, worktreeOnMerge: true })]), home);
    write(home, settingsFile, { storageCleanup: { logsAfterDays: 14 } });
    const { server, adapter } = setup({ settings: { storageCleanup: { worktreeOnMerge: false, logsAfterDays: 14, browserArtifactsAfterDays: 7 } } });
    const report = await apply(plan("linux", [entry("storageCleanup", { logsAfterDays: 7, worktreeOnMerge: true })]), { home, adapters: [adapter] });
    expect(server.tags()).not.toContain("server.updateSettings");
    expect(report.findings).toContainEqual({ id: `kept:${settingsFile}`, pack: "engine", say: `Kept your storageCleanup in ${settingsFile}. Run hedge apply --adopt ${settingsFile} to take Hedge's value.` });
  });

  test("treats a default T3 left out of the file as unchanged, and updates the setting", async () => {
    const home = temp.make("home-");
    await seed(plan("linux", [entry("storageCleanup", { logsAfterDays: 14, worktreeOnMerge: false })]), home);
    write(home, settingsFile, { storageCleanup: { logsAfterDays: 14 } });
    const { server, adapter } = setup({ settings: { storageCleanup: { worktreeOnMerge: false, logsAfterDays: 14, browserArtifactsAfterDays: 7 } } });
    const wanted = plan("linux", [entry("storageCleanup", { logsAfterDays: 7, worktreeOnMerge: false })]);
    const report = await apply(wanted, { home, adapters: [adapter] });
    expect(report.findings).toEqual([]);
    expect(server.state.settings.storageCleanup).toEqual({ logsAfterDays: 7, worktreeOnMerge: false });
    const again = await apply(wanted, { home, adapters: [adapter] });
    expect(again).toMatchObject({ actions: [], findings: [] });
    expect(server.tags().filter((tag) => tag === "server.updateSettings")).toHaveLength(1);
  });

  test("patches a nested setting T3 does not hold yet", async () => {
    const home = temp.make("home-");
    await seed(plan("linux", [entry("storageCleanup", { logsAfterDays: 14 })]), home);
    write(home, settingsFile, { storageCleanup: { logsAfterDays: 14 } });
    const { server, adapter } = setup({ settings: { storageCleanup: { worktreeOnMerge: false, logsAfterDays: 14, browserArtifactsAfterDays: 7 } } });
    await apply(plan("linux", [entry("storageCleanup", { logsAfterDays: 14, worktreeOnMerge: true })]), { home, adapters: [adapter] });
    expect(server.calls.find((call) => call.tag === "server.updateSettings")?.payload).toEqual({ patch: { storageCleanup: { logsAfterDays: 14, worktreeOnMerge: true } } });
  });

  test("reports a key T3 did not take", async () => {
    const home = temp.make("home-");
    const { adapter } = setup({ ignorePatch: true });
    const report = await apply(plan("linux", base.slice(0, 1)), { home, adapters: [adapter] });
    expect(report.findings).toContainEqual({ id: "t3:settings", pack: "engine", say: "T3 Code did not take defaultThreadEnvMode. Run hedge apply again; if it stays, set it in T3 Code's settings.", repair: "apply" });
  });

  test("adds a ~/ project once, under the user's home", async () => {
    const home = temp.make("home-");
    const { commands, adapter } = setup();
    const job = { ...loop, task: { ...loop.task!, project: "~/code" } };
    await apply(plan("linux", [], [job]), { home, adapters: [adapter] });
    const again = await apply(plan("linux", [], [job]), { home, adapters: [adapter] });
    expect(commands.calls.filter((line) => line.startsWith("t3 project add"))).toEqual([`t3 project add ${home}/code`]);
    expect(again.actions).toEqual([]);
  });

  test("adds each task project once with t3 project add", async () => {
    const home = temp.make("home-");
    const { commands, adapter } = setup();
    await apply(plan("linux", [], [loop]), { home, adapters: [adapter] });
    await apply(plan("linux", [], [loop]), { home, adapters: [adapter] });
    expect(commands.calls.filter((line) => line.startsWith("t3 project add"))).toEqual([`t3 project add ${project}`]);
  });

  test("hands the Jobs adapter a task client once the server answers", async () => {
    const home = temp.make("home-");
    const { server, commands, adapter } = setup();
    const jobs = jobsAdapter({ run: commands.run, engineRoot: engine, t3: adapter.tasks });
    await apply(plan("linux", [], [loop]), { home, adapters: [adapter, jobs] });
    expect(server.state.tasks.get("hedge:quality-loop")).toMatchObject({ projectId: "project-0", enabled: true });
    await apply(plan("linux", [], [loop]), { home, adapters: [adapter, jobs] });
    expect(server.tags().filter((tag) => tag === "scheduledTasks.upsert")).toHaveLength(1);
  });

  test("adds a weekly task with its weekday, and keeps it once T3 Code reads it back", async () => {
    const home = temp.make("home-");
    const { server, commands, adapter } = setup();
    const jobs = jobsAdapter({ run: commands.run, engineRoot: engine, t3: adapter.tasks });
    const weekly: Owned<PackJob> = { ...loop, id: "weekly", schedule: { every: "1w", at: "06:30", weekday: "monday" } };
    await apply(plan("linux", [], [weekly]), { home, adapters: [adapter, jobs] });
    const [answer] = weeklyAnswer.tasks;
    const { id, title, prompt, projectId, workspaceStrategy, modelSelection, schedule } = server.state.tasks.get("hedge:weekly")!;
    expect(schedule).toEqual(answer!.schedule);
    server.state.tasks.set("hedge:weekly", { ...answer!, id, title, prompt, projectId, workspaceStrategy, modelSelection });
    const again = await apply(plan("linux", [], [weekly]), { home, adapters: [adapter, jobs] });
    expect(again.actions).toEqual([]);
    expect(server.state.tasks.get("hedge:weekly")).toMatchObject({ nextRunAt: answer!.nextRunAt, schedule: answer!.schedule });
  });

  test("keeps the loop task from before entries on while T3 refuses its replacement in the same project, and turns it off once the replacement is in", async () => {
    const home = temp.make("home-");
    mkdirSync(join(home, "app"));
    const { server, commands, adapter } = setup({ projects: [join(home, "app")] });
    const once = jobsAdapter({ run: commands.run, engineRoot: engine, t3: adapter.tasks });
    await apply(plan("linux", [], [{ ...loop, task: { ...loop.task!, project: join(home, "app") } }]), { home, adapters: [adapter, once] });
    let refused = true;
    const refusing = async () => {
      const client = await adapter.tasks();
      return client && { ...client, upsert: async (task: HedgeTask) => (refused ? Promise.reject(new Error("T3 refused it")) : client.upsert(task)) };
    };
    const entries = plan("linux", [], [{ ...loop, id: "quality-loop:app", task: { ...loop.task!, project: "~/app" } }]);
    const jobs = jobsAdapter({ run: commands.run, engineRoot: engine, t3: refusing });
    const enabled = () => [...server.state.tasks.values()].filter((task) => task.enabled).map((task) => task.id);
    const first = await apply(entries, { home, adapters: [adapter, jobs] });
    expect(enabled()).toEqual(["hedge:quality-loop"]);
    expect(first.ok).toBe(false);
    expect(first.findings.map((finding) => finding.id)).toContain("task:quality-loop:app");
    refused = false;
    const retry = await apply(entries, { home, adapters: [adapter, jobs] });
    expect(enabled()).toEqual(["hedge:quality-loop:app"]);
    expect(retry.ok).toBe(true);
  });

  test("keeps the loop task from before entries on while T3 refuses its replacement in the project the profile moved it to, and leaves one task on after the retry", async () => {
    const home = temp.make("home-");
    mkdirSync(join(home, "app"));
    mkdirSync(join(home, "web"));
    const { server, commands, adapter } = setup({ projects: [join(home, "app"), join(home, "web")] });
    await apply(plan("linux", [], [{ ...loop, task: { ...loop.task!, project: join(home, "app") } }]), { home, adapters: [adapter, jobsAdapter({ run: commands.run, engineRoot: engine, t3: adapter.tasks })] });
    let refused = true;
    const refusing = async () => {
      const client = await adapter.tasks();
      return client && { ...client, upsert: async (task: HedgeTask) => (refused ? Promise.reject(new Error("T3 refused it")) : client.upsert(task)) };
    };
    const moved = plan("linux", [], [{ ...loop, id: "quality-loop:web", task: { ...loop.task!, project: "~/web" } }]);
    const jobs = jobsAdapter({ run: commands.run, engineRoot: engine, t3: refusing });
    const enabled = () => [...server.state.tasks.values()].filter((task) => task.enabled).map((task) => task.id);
    const first = await apply(moved, { home, adapters: [adapter, jobs] });
    expect(first.ok).toBe(false);
    expect(enabled()).toEqual(["hedge:quality-loop"]);
    refused = false;
    const retry = await apply(moved, { home, adapters: [adapter, jobs] });
    expect(retry.ok).toBe(true);
    expect(enabled()).toEqual(["hedge:quality-loop:web"]);
  });

  test("keeps the loop task from before entries on, and says why, while its entry is left out", async () => {
    const home = temp.make("home-");
    mkdirSync(join(home, "app"));
    const { server, commands, adapter } = setup({ projects: [join(home, "app")] });
    const jobs = jobsAdapter({ run: commands.run, engineRoot: engine, t3: adapter.tasks });
    await apply(plan("linux", [], [{ ...loop, task: { ...loop.task!, project: join(home, "app") } }]), { home, adapters: [adapter, jobs] });
    const leftOut = { ...plan("linux", []), dropped: [{ pack: "pull-requests", item: "job quality-loop:1", reason: "orchestration.loops entry 1 names no project folder", shown: true as const }] };
    const report = await apply(leftOut, { home, adapters: [adapter, jobs] });
    expect([...server.state.tasks.values()].filter((task) => task.enabled).map((task) => task.id)).toEqual(["hedge:quality-loop"]);
    expect(report.findings).toContainEqual({ id: "task:quality-loop", pack: "engine", say: "Hedge keeps the quality-loop task on, because no entry task replaces it: fix the entry that hedge apply leaves out." });
  });

  test("shows apply red while T3 refuses to turn off the loop task from before entries next to its replacement", async () => {
    const home = temp.make("home-");
    mkdirSync(join(home, "app"));
    const { server, commands, adapter } = setup({ projects: [join(home, "app")] });
    await apply(plan("linux", [], [{ ...loop, task: { ...loop.task!, project: join(home, "app") } }]), { home, adapters: [adapter, jobsAdapter({ run: commands.run, engineRoot: engine, t3: adapter.tasks })] });
    const refusing = async () => {
      const client = await adapter.tasks();
      return client && { ...client, setEnabled: async () => Promise.reject(new Error("T3 refused it")) };
    };
    const report = await apply(plan("linux", [], [{ ...loop, id: "quality-loop:app", task: { ...loop.task!, project: "~/app" } }]), { home, adapters: [adapter, jobsAdapter({ run: commands.run, engineRoot: engine, t3: refusing })] });
    expect([...server.state.tasks.values()].filter((task) => task.enabled).map((task) => task.id).sort()).toEqual(["hedge:quality-loop", "hedge:quality-loop:app"]);
    expect(report.ok).toBe(false);
    expect(report.findings).toContainEqual(expect.objectContaining({ id: "task:quality-loop", say: "Could not turn off the quality-loop task in T3 Code: T3 refused it" }));
  });

  test("gives no task client when no server answers", async () => {
    const home = temp.make("home-");
    const { adapter } = setup({ up: false });
    const report = await apply(plan("linux", base, [loop]), { home, adapters: [adapter] });
    expect(await adapter.tasks()).toBeUndefined();
    expect(read(home, settingsFile).defaultThreadEnvMode).toBe("worktree");
    expect(report.findings).toContainEqual({ id: "t3:projects", pack: "engine", say: `T3 Code is not running, so ${project} waits to be added as a project. The next hedge apply after T3 Code starts adds it.`, repair: "apply" });
  });

  test("reports expired and unreachable links without failing the apply", async () => {
    const home = temp.make("home-");
    const links: Link[] = [
      { environmentId: "env-1", label: "devbox-1", status: "reachable", lastError: null },
      { environmentId: "env-2", label: "devbox-2", status: "expired", lastError: null },
      { environmentId: "env-3", label: "devbox-3", status: "unreachable", lastError: "connect timeout" },
    ];
    const { adapter } = setup({ links });
    const report = await apply(plan("linux", []), { home, adapters: [adapter] });
    expect(report.ok).toBe(true);
    expect(report.findings).toEqual([
      { id: "t3:link:env-2", pack: "engine", say: "The link to devbox-2 has expired. Link it again in T3 Code: Settings, Environments, Link environment.", repair: "human" },
      { id: "t3:link:env-3", pack: "engine", say: "T3 Code cannot reach devbox-3 (connect timeout). Check that it is on and online. If it stays unreachable, link it again in T3 Code." },
    ]);
  });
});

describe("T3 provider instances", () => {
  const agy = entry("providerInstances.antigravity", { driver: "antigravity", enabled: true, config: { binaryPath: "~/.local/bin/agy" } }, "agents");
  const muse = entry("providerInstances.muse", { driver: "muse", enabled: true, config: { binaryPath: "~/.local/bin/muse" } }, "agents");
  const recovered = { driver: "claudeAgent", displayName: "Claude", config: { binaryPath: "/wrapper/claude" } };
  const instance = (home: string, driver: string, binary: string, enabled = true) => ({ driver, enabled, config: { binaryPath: join(home, ".local/bin", binary) } });
  const instancesOf = (server: ReturnType<typeof fakeServer>) => server.state.settings.providerInstances as Record<string, Record<string, unknown>>;

  test("turns on each declared instance with its own upsert, with ~/ under the user's home, and leaves the instances it did not declare", async () => {
    const home = temp.make("home-");
    const { server, adapter } = setup({ settings: { providerInstances: { claudeAgent: recovered } } });
    const report = await apply(plan("linux", [agy, muse]), { home, adapters: [adapter] });
    const antigravity = instance(home, "antigravity", "agy");
    const museOn = instance(home, "muse", "muse");
    expect(server.calls.filter((call) => call.tag === "server.updateSettings").map((call) => call.payload)).toEqual([
      { patch: {}, providerInstanceMutation: { operation: "upsert", instanceId: "antigravity", instance: antigravity } },
      { patch: {}, providerInstanceMutation: { operation: "upsert", instanceId: "muse", instance: museOn } },
    ]);
    expect(instancesOf(server)).toEqual({ claudeAgent: recovered, antigravity, muse: museOn });
    expect(report.actions).toContainEqual({ target: "t3 settings", operation: "replace", reason: "set providerInstances.antigravity, providerInstances.muse" });
    const again = await apply(plan("linux", [agy, muse]), { home, adapters: [adapter] });
    expect(again).toMatchObject({ ok: true, actions: [], findings: [] });
    expect(instancesOf(server)).toEqual({ claudeAgent: recovered, antigravity, muse: museOn });
  });

  test("keeps owning an instance the person named or let T3 read usage for, and keeps those fields when the pack changes it", async () => {
    const home = temp.make("home-");
    const { server, adapter } = setup();
    await apply(plan("linux", [agy]), { home, adapters: [adapter] });
    const shown = { displayName: "Gemini", accentColor: "#4285f4", usageAccess: "allowed" };
    server.state.settings.providerInstances = { antigravity: { ...instance(home, "antigravity", "agy"), ...shown } };
    expect(await check(plan("linux", [agy]), { home, adapters: [adapter] })).toMatchObject({ ok: true, findings: [] });
    expect(await apply(plan("linux", [agy]), { home, adapters: [adapter] })).toMatchObject({ ok: true, actions: [], findings: [] });
    const moved = entry("providerInstances.antigravity", { driver: "antigravity", enabled: true, config: { binaryPath: "~/.local/bin/agy2" } }, "agents");
    expect(await apply(plan("linux", [moved]), { home, adapters: [adapter] })).toMatchObject({ ok: true, actions: [{ target: "t3 settings", operation: "replace", reason: "set providerInstances.antigravity" }], findings: [] });
    expect(instancesOf(server).antigravity).toEqual({ ...instance(home, "antigravity", "agy2"), ...shown });
  });

  test("an instance whose profile sets its name and usage access takes the profile's values, and keeps the person's later change of them", async () => {
    const home = temp.make("home-");
    const { server, adapter } = setup();
    const named = entry("providerInstances.antigravity", { ...(agy.value as object), displayName: "Agy", usageAccess: "denied" }, "agents");
    await apply(plan("linux", [named]), { home, adapters: [adapter] });
    expect(instancesOf(server).antigravity).toEqual({ ...instance(home, "antigravity", "agy"), displayName: "Agy", usageAccess: "denied" });
    const renamed = entry("providerInstances.antigravity", { ...(agy.value as object), displayName: "Gemini", usageAccess: "allowed" }, "agents");
    expect(await apply(plan("linux", [renamed]), { home, adapters: [adapter] })).toMatchObject({ ok: true, findings: [] });
    expect(instancesOf(server).antigravity).toEqual({ ...instance(home, "antigravity", "agy"), displayName: "Gemini", usageAccess: "allowed" });
    server.state.settings.providerInstances = { antigravity: { ...instance(home, "antigravity", "agy"), displayName: "Mine", usageAccess: "allowed" } };
    expect((await apply(plan("linux", [renamed]), { home, adapters: [adapter] })).findings).toContainEqual(expect.objectContaining({ id: `kept:${settingsFile}` }));
    expect(instancesOf(server).antigravity).toMatchObject({ displayName: "Mine" });
  });

  test("an instance field of the person's named like a built-in object property keeps the instance theirs", async () => {
    const home = temp.make("home-");
    const { server, adapter } = setup();
    await apply(plan("linux", [agy]), { home, adapters: [adapter] });
    server.state.settings.providerInstances = { antigravity: { ...instance(home, "antigravity", "agy"), toString: "mine" } };
    expect((await check(plan("linux", [agy]), { home, adapters: [adapter] })).findings).toContainEqual(expect.objectContaining({ id: `kept:${settingsFile}` }));
  });

  test("leaves an instance that leaves the plan as it is in T3, and sets nothing when its pack comes back", async () => {
    const home = temp.make("home-");
    const { server, adapter } = setup({ settings: { providerInstances: { claudeAgent: recovered } } });
    await apply(plan("linux", [agy, muse]), { home, adapters: [adapter] });
    const dropped = await apply(plan("linux", [agy]), { home, adapters: [adapter] });
    expect(dropped).toMatchObject({ ok: true, actions: [], findings: [] });
    expect(instancesOf(server)).toEqual({ claudeAgent: recovered, antigravity: instance(home, "antigravity", "agy"), muse: instance(home, "muse", "muse") });
    expect(await apply(plan("linux", [agy, muse]), { home, adapters: [adapter] })).toMatchObject({ ok: true, actions: [], findings: [] });
  });

  test("turns off an instance of a held pack, retries while T3 refuses that, and turns it on again once the pack is back", async () => {
    const home = temp.make("home-");
    const { server, adapter } = setup();
    const on = instance(home, "antigravity", "agy");
    await apply(plan("linux", [agy]), { home, adapters: [adapter] });
    const held = { ...plan("linux", []), quarantine: { packs: ["agents"], dirs: [], jobs: [], scripts: [] } };

    server.state.refuseInstances = ["antigravity"];
    expect((await apply(held, { home, adapters: [adapter] })).ok).toBe(false);
    expect(instancesOf(server).antigravity).toEqual(on);

    server.state.refuseInstances = [];
    expect((await apply(held, { home, adapters: [adapter] })).ok).toBe(true);
    expect(instancesOf(server).antigravity).toEqual({ ...on, enabled: false });
    expect(await apply(plan("linux", []), { home, adapters: [adapter] })).toMatchObject({ ok: true, actions: [], findings: [] });
    expect(instancesOf(server).antigravity).toEqual({ ...on, enabled: false });

    expect(await apply(plan("linux", [agy]), { home, adapters: [adapter] })).toMatchObject({ ok: true, findings: [] });
    expect(instancesOf(server).antigravity).toEqual(on);

    const edited = { ...on, config: { binaryPath: "/opt/agy" } };
    server.state.settings.providerInstances = { antigravity: edited };
    await apply(held, { home, adapters: [adapter] });
    expect(instancesOf(server).antigravity).toEqual({ ...edited, enabled: false });
    await apply(plan("linux", [agy]), { home, adapters: [adapter] });
    expect(instancesOf(server).antigravity).toEqual({ ...edited, enabled: false });

    const stopped = temp.make("home-");
    const offline = setup({ up: false }).adapter;
    const written = () => (JSON.parse(readFileSync(join(stopped, settingsFile), "utf8")) as { providerInstances: Record<string, unknown> }).providerInstances.antigravity;
    for (const step of [plan("linux", [agy]), held, plan("linux", [])]) await apply(step, { home: stopped, adapters: [offline] });
    expect(written()).toEqual({ ...instance(stopped, "antigravity", "agy"), enabled: false });
    expect(await apply(plan("linux", [agy]), { home: stopped, adapters: [offline] })).toMatchObject({ ok: true, findings: [] });
    expect(written()).toEqual(instance(stopped, "antigravity", "agy"));
  });

  test("still owns an instance whose turn-off T3 refused, so a pack that comes back with a new value sets it", async () => {
    const home = temp.make("home-");
    const { server, adapter } = setup();
    await apply(plan("linux", [agy]), { home, adapters: [adapter] });
    server.state.refuseInstances = ["antigravity"];
    await apply({ ...plan("linux", []), quarantine: { packs: ["agents"], dirs: [], jobs: [], scripts: [] } }, { home, adapters: [adapter] });
    server.state.refuseInstances = [];
    const moved = entry("providerInstances.antigravity", { driver: "antigravity", enabled: true, config: { binaryPath: "~/.local/bin/agy2" } }, "agents");

    expect(await apply(plan("linux", [moved]), { home, adapters: [adapter] })).toMatchObject({ ok: true, findings: [] });
    expect(instancesOf(server).antigravity).toEqual(instance(home, "antigravity", "agy2"));
  });

  test("fails the apply when T3 refuses an instance, reports the one it took, and still owns that one on the next apply", async () => {
    const home = temp.make("home-");
    const { server, adapter } = setup({ refuseInstances: ["muse"] });
    const failed = await apply(plan("linux", [agy, muse]), { home, adapters: [adapter] });
    expect(failed.ok).toBe(false);
    expect(failed.actions).toContainEqual({ target: "t3 settings", operation: "replace", reason: "set providerInstances.antigravity" });
    expect(failed.findings).toContainEqual({ id: "t3:settings", pack: "engine", say: "T3 Code did not take providerInstances.muse. Run hedge apply again; if it stays, set it in T3 Code's settings.", repair: "apply" });
    expect(failed.findings).toContainEqual(expect.objectContaining({ id: "t3:server", say: expect.stringContaining("write-managed-setting providerInstances.muse") }));
    server.state.refuseInstances = [];
    const moved = entry("providerInstances.antigravity", { driver: "antigravity", enabled: true, config: { binaryPath: "~/.local/bin/agy2" } }, "agents");
    const retried = await apply(plan("linux", [moved, muse]), { home, adapters: [adapter] });
    expect(retried).toMatchObject({ ok: true, actions: [{ target: "t3 settings", operation: "replace", reason: "set providerInstances.antigravity, providerInstances.muse" }], findings: [] });
    expect(instancesOf(server)).toEqual({ antigravity: instance(home, "antigravity", "agy2"), muse: instance(home, "muse", "muse") });
  });

  test("owns an instance T3 acknowledged though the connection closes before Hedge reads it back, and fails the apply", async () => {
    const home = temp.make("home-");
    const { server, adapter } = setup();
    server.state.closeAfterUpsert = true;
    const lost = await apply(plan("linux", [agy]), { home, adapters: [adapter] });
    expect(lost.ok).toBe(false);
    expect(lost.actions).toContainEqual({ target: "t3 settings", operation: "replace", reason: "set providerInstances.antigravity" });
    expect(lost.findings).toContainEqual({ id: "t3:server", pack: "engine", say: "Hedge could not read back the settings T3 Code took (T3 RPC connection closed). Run hedge apply again.", repair: "apply" });
    server.state.closeAfterUpsert = false;
    server.state.closed = false;
    const moved = entry("providerInstances.antigravity", { driver: "antigravity", enabled: true, config: { binaryPath: "~/.local/bin/agy2" } }, "agents");
    const next = await apply(plan("linux", [moved]), { home, adapters: [adapter] });
    expect(next).toMatchObject({ ok: true, actions: [{ target: "t3 settings", operation: "replace", reason: "set providerInstances.antigravity" }], findings: [] });
    expect(instancesOf(server)).toEqual({ antigravity: instance(home, "antigravity", "agy2") });
  });

  test("reports and records only what T3 shows after a refused upsert, so it retries an update T3 ignored", async () => {
    const home = temp.make("home-");
    const { server, adapter } = setup();
    await apply(plan("linux", [agy]), { home, adapters: [adapter] });
    const moved = entry("providerInstances.antigravity", { driver: "antigravity", enabled: true, config: { binaryPath: "~/.local/bin/agy2" } }, "agents");
    server.state.ignorePatch = true;
    server.state.refuseInstances = ["muse"];
    const refused = await apply(plan("linux", [moved, muse]), { home, adapters: [adapter] });
    expect(refused.ok).toBe(false);
    expect(refused.actions).toEqual([]);
    expect(refused.findings).toContainEqual({ id: "t3:settings", pack: "engine", say: "T3 Code did not take providerInstances.antigravity, providerInstances.muse. Run hedge apply again; if it stays, set it in T3 Code's settings.", repair: "apply" });
    server.state.ignorePatch = false;
    server.state.refuseInstances = [];
    const retried = await apply(plan("linux", [moved, muse]), { home, adapters: [adapter] });
    expect(retried).toMatchObject({ ok: true, actions: [{ target: "t3 settings", operation: "replace", reason: "set providerInstances.antigravity, providerInstances.muse" }], findings: [] });
    expect(instancesOf(server)).toEqual({ antigravity: instance(home, "antigravity", "agy2"), muse: instance(home, "muse", "muse") });
  });

  test("keeps the user's instance as theirs when T3 refuses its adoption, so a later plain apply does not replace it", async () => {
    const home = temp.make("home-");
    const mine = instance(home, "antigravity", "agy-mine");
    write(home, settingsFile, { providerInstances: { antigravity: mine } });
    const { server, adapter } = setup({ settings: { providerInstances: { antigravity: mine } }, refuseInstances: ["antigravity"] });
    const refused = await apply(plan("linux", [agy]), { home, adapters: [adapter], adopt: [settingsFile] });
    expect(refused.ok).toBe(false);
    server.state.refuseInstances = [];
    const moved = entry("providerInstances.antigravity", { driver: "antigravity", enabled: true, config: { binaryPath: "~/.local/bin/agy2" } }, "agents");
    const report = await apply(plan("linux", [moved]), { home, adapters: [adapter] });
    expect(instancesOf(server)).toEqual({ antigravity: mine });
    expect(report.findings).toContainEqual({ id: `kept:${settingsFile}`, pack: "engine", say: `Kept your providerInstances.antigravity in ${settingsFile}. Run hedge apply --adopt ${settingsFile} to take Hedge's value.` });
  });

  test("lets go of an instance once its entry leaves the plan, so re-adding it with another value keeps the live one", async () => {
    const home = temp.make("home-");
    const { server, adapter } = setup();
    await apply(plan("linux", [agy]), { home, adapters: [adapter] });
    await apply(plan("linux", []), { home, adapters: [adapter] });
    write(home, settingsFile, { providerInstances: instancesOf(server) });
    const moved = entry("providerInstances.antigravity", { driver: "antigravity", enabled: true, config: { binaryPath: "~/.local/bin/agy2" } }, "agents");
    const report = await apply(plan("linux", [moved]), { home, adapters: [adapter] });
    expect(instancesOf(server)).toEqual({ antigravity: instance(home, "antigravity", "agy") });
    expect(report.findings).toContainEqual({ id: `kept:${settingsFile}`, pack: "engine", say: `Kept your providerInstances.antigravity in ${settingsFile}. Run hedge apply --adopt ${settingsFile} to take Hedge's value.` });
  });

  test("still owns an instance while the pack that declares it cannot be fetched", async () => {
    const home = temp.make("home-");
    const { server, adapter } = setup();
    await apply(plan("linux", [agy]), { home, adapters: [adapter] });
    const outage = plan("linux", []);
    outage.packs = [{ name: "agents", source: "agents", ref: "main", available: false, reason: "not found; unreachable source agents" }];
    await apply(outage, { home, adapters: [adapter] });
    write(home, settingsFile, { providerInstances: instancesOf(server) });
    const moved = entry("providerInstances.antigravity", { driver: "antigravity", enabled: true, config: { binaryPath: "~/.local/bin/agy2" } }, "agents");
    const report = await apply(plan("linux", [moved]), { home, adapters: [adapter] });
    expect(report).toMatchObject({ ok: true, actions: [{ target: "t3 settings", operation: "replace", reason: "set providerInstances.antigravity" }], findings: [] });
    expect(instancesOf(server)).toEqual({ antigravity: instance(home, "antigravity", "agy2") });
  });

  test("a dry run says which instances it would set, and changes nothing in T3", async () => {
    const home = temp.make("home-");
    const { server, adapter } = setup();
    await apply(plan("linux", [muse]), { home, adapters: [adapter] });
    const report = await apply(plan("linux", [agy]), { home, adapters: [adapter], dryRun: true });
    expect(report.findings).toEqual([{ id: "t3:settings", pack: "engine", say: "T3 Code needs these settings: providerInstances.antigravity.", repair: "apply" }]);
    expect(instancesOf(server)).toEqual({ muse: instance(home, "muse", "muse") });
  });

  test("takes a field a pack drops out of the live instance", async () => {
    const home = temp.make("home-");
    const { server, adapter } = setup();
    await apply(plan("linux", [agy]), { home, adapters: [adapter] });
    const report = await apply(plan("linux", [entry("providerInstances.antigravity", { driver: "antigravity", enabled: true }, "agents")]), { home, adapters: [adapter] });
    expect(instancesOf(server).antigravity).toEqual({ driver: "antigravity", enabled: true });
    expect(report.actions).toContainEqual({ target: "t3 settings", operation: "replace", reason: "set providerInstances.antigravity" });
  });

  test("keeps an instance the user changed in T3 after Hedge set it, a field they added included", async () => {
    const home = temp.make("home-");
    const { server, adapter } = setup();
    await apply(plan("linux", [agy, muse]), { home, adapters: [adapter] });
    const instances = instancesOf(server);
    instances.antigravity = { ...instances.antigravity, enabled: false };
    instances.muse = { ...instances.muse, config: { ...(instances.muse!.config as object), args: "--verbose" } };
    const report = await apply(plan("linux", [agy, muse]), { home, adapters: [adapter] });
    const museMine = instance(home, "muse", "muse");
    expect(instancesOf(server)).toEqual({ antigravity: instance(home, "antigravity", "agy", false), muse: { ...museMine, config: { ...museMine.config, args: "--verbose" } } });
    expect(report.findings).toContainEqual({ id: `kept:${settingsFile}`, pack: "engine", say: `Kept your providerInstances.antigravity, providerInstances.muse in ${settingsFile}. Run hedge apply --adopt ${settingsFile} to take Hedge's value.` });
  });

  test("writes the instance into the settings file while T3 Code is stopped, and leaves it there as it is once it leaves the plan", async () => {
    const home = temp.make("home-");
    write(home, settingsFile, { providerInstances: { claudeAgent: recovered } });
    await seed(plan("linux", [agy, muse]), home);
    const both = { claudeAgent: recovered, antigravity: instance(home, "antigravity", "agy"), muse: instance(home, "muse", "muse") };
    expect(read(home, settingsFile).providerInstances).toEqual(both);
    expect(await seed(plan("linux", [agy]), home)).toEqual({ actions: [], findings: [] });
    expect(read(home, settingsFile).providerInstances).toEqual(both);
    expect(await seed(plan("linux", [agy, muse]), home)).toEqual({ actions: [], findings: [] });
  });

  test("keeps the instance map when a whole-map record from an older engine gives way to keys of single instances", async () => {
    const home = temp.make("home-");
    const map = { antigravity: { driver: "antigravity", enabled: true }, claudeAgent: recovered };
    write(home, settingsFile, { providerInstances: map });
    write(home, ".config/hedge/t3-settings.json", { [settingsFile]: [{ path: ["providerInstances"], value: map, pack: "agents" }] });
    const result = await seed(plan("linux", [entry("providerInstances.antigravity", { driver: "antigravity", enabled: true }, "agents")]), home);
    expect(read(home, settingsFile).providerInstances).toEqual(map);
    expect(result).toEqual({ actions: [], findings: [] });
    await seed(plan("linux", []), home);
    expect(read(home, settingsFile).providerInstances).toEqual(map);
  });

  test("never removes the instance map for a whole-map record from an older engine, though no instance is left in the plan", async () => {
    const home = temp.make("home-");
    const map = { antigravity: { driver: "antigravity", enabled: true }, claudeAgent: recovered };
    write(home, settingsFile, { providerInstances: map, sidebarAutoSettleAfterDays: 3 });
    write(home, ".config/hedge/t3-settings.json", { [settingsFile]: [{ path: ["providerInstances"], value: map, pack: "agents" }] });
    await seed(plan("linux", []), home);
    expect(read(home, settingsFile)).toEqual({ providerInstances: map, sidebarAutoSettleAfterDays: 3 });
    await seed(plan("linux", []), home);
    expect(read(home, settingsFile)).toEqual({ providerInstances: map, sidebarAutoSettleAfterDays: 3 });
  });
});

describe("T3 project scripts", () => {
  const prepare: Owned<T3ProjectScript> = { id: "prepare", name: "Prepare worktree", command: "hedge prepare --fast", projects: ["/work/app"], pack: "team" };
  const lint = { id: "lint", name: "Lint", command: "pnpm lint", icon: "lint", runOnWorktreeCreate: false };
  const userSetup = { id: "setup", name: "Setup", command: "pnpm install", icon: "configure", runOnWorktreeCreate: true };
  const ours = { id: "hedge-team-prepare", name: "Prepare worktree", icon: "configure", command: "/bin/sh '/opt/fleet-engine/hedge' prepare --fast", runOnWorktreeCreate: true, async: false };
  const withScripts = (scripts: Array<Owned<T3ProjectScript>>, base = plan("linux", [])): Plan => ({ ...base, engineRoot: engine, t3ProjectScripts: scripts });
  const updates = (server: ReturnType<typeof fakeServer>) => server.tags().filter((tag) => tag === "server.updateSettings").length;

  test("puts a pack's script first on each matching project only, and removing the pack restores what the project inherited", async () => {
    const home = temp.make("home-");
    const { server, adapter } = setup({ projects: ["/work/app", "/work/other"], settings: { projectSettingsFolded: true, defaultProjectScripts: [lint], projectSettingsOverrides: { "project-0": { defaultAutoPull: true } } } });

    const added = await apply(withScripts([prepare]), { home, adapters: [adapter] });
    expect(server.state.settings.projectSettingsOverrides).toEqual({ "project-0": { defaultAutoPull: true, defaultProjectScripts: [ours, lint] } });
    expect(added.actions).toContainEqual({ target: "t3 project /work/app", operation: "replace", reason: "add script hedge-team-prepare" });

    await apply(withScripts([prepare]), { home, adapters: [adapter] });
    expect(updates(server)).toBe(1);

    const removed = await apply(withScripts([]), { home, adapters: [adapter] });
    expect(server.state.settings.projectSettingsOverrides).toEqual({ "project-0": { defaultAutoPull: true } });
    expect(removed.actions).toContainEqual({ target: "t3 project /work/app", operation: "replace", reason: "remove script hedge-team-prepare" });
  });

  test("removes the script that Hedge put on a project before the rename, whose id starts with fleet-", async () => {
    const home = temp.make("home-");
    const { server, adapter } = setup({ projects: ["/work/app"], settings: { projectSettingsFolded: true, defaultProjectScripts: [lint], projectSettingsOverrides: { "project-0": { defaultProjectScripts: [{ ...ours, id: "fleet-team-prepare" }, lint] } } } });

    await apply(withScripts([prepare]), { home, adapters: [adapter] });

    expect(server.state.settings.projectSettingsOverrides).toEqual({ "project-0": { defaultProjectScripts: [ours, lint] } });
  });

  test("chains the project's own worktree script after Hedge's, because T3 Code runs only the first, and leaves it in place", async () => {
    const home = temp.make("home-");
    const { server, adapter } = setup({ projects: ["/work/app"], settings: { projectSettingsOverrides: {} } });
    server.state.projects[0]!.scripts = [userSetup, lint];

    await apply(withScripts([prepare]), { home, adapters: [adapter] });
    expect(server.state.settings.projectSettingsOverrides).toEqual({ "project-0": { defaultProjectScripts: [{ ...ours, command: `(\n${ours.command}\n) && (\npnpm install\n)` }, userSetup, lint] } });

    await apply(withScripts([]), { home, adapters: [adapter] });
    expect(server.state.settings.projectSettingsOverrides).toEqual({});
  });

  test("chains commands that end in ; or & into a script the shell can run", async () => {
    const home = temp.make("home-");
    const { server, adapter } = setup({ projects: ["/work/app"], settings: { projectSettingsOverrides: {} } });
    server.state.projects[0]!.scripts = [{ ...userSetup, command: "pnpm install &" }];
    await apply(withScripts([{ ...prepare, command: "printf ready;" }, { ...prepare, id: "warm", command: "printf warm" }]), { home, adapters: [adapter] });
    const first = (server.state.settings.projectSettingsOverrides as Record<string, { defaultProjectScripts: Array<{ command: string }> }>)["project-0"]!.defaultProjectScripts[0]!;
    expect(first.command).toBe("(\nprintf ready;\n) && (\nprintf warm\n) && (\npnpm install &\n)");
    expect(Bun.spawnSync(["sh", "-n", "-c", first.command]).exitCode).toBe(0);
  });

  test("matches ~/ and * patterns under the user's home, and skips a deleted project", async () => {
    const home = temp.make("home-");
    const { server, adapter } = setup({ projects: [join(home, "dev/posthog"), join(home, "posthog-old"), join(home, "src/posthog")], settings: { projectSettingsOverrides: {} } });
    server.state.projects[2]!.deletedAt = "2026-11-01T00:00:00.000Z";
    await apply(withScripts([{ ...prepare, projects: ["~/*/posthog"] }]), { home, adapters: [adapter] });
    expect(Object.keys(server.state.settings.projectSettingsOverrides as object)).toEqual(["project-0"]);
  });

  test("keeps Hedge's script while a pack source cannot be fetched", async () => {
    const home = temp.make("home-");
    const { server, adapter } = setup({ projects: ["/work/app"], settings: { projectSettingsOverrides: {} } });
    await apply(withScripts([prepare]), { home, adapters: [adapter] });
    const outage = withScripts([]);
    outage.packs = [{ name: "team", source: "team", ref: "main", available: false, reason: "not found; unreachable source team" }];
    await apply(outage, { home, adapters: [adapter] });
    expect(updates(server)).toBe(1);
  });

  test("leaves a project as it is while one of two packs that put scripts on it cannot be fetched", async () => {
    const home = temp.make("home-");
    const { server, adapter } = setup({ projects: ["/work/app"], settings: { projectSettingsOverrides: {} } });
    const other = { ...prepare, pack: "other" };
    await apply(withScripts([prepare, other]), { home, adapters: [adapter] });
    const before = structuredClone(server.state.settings.projectSettingsOverrides);
    const outage = withScripts([prepare]);
    outage.packs = [{ name: "other", source: "other", ref: "main", available: false, reason: "not found; unreachable source other" }];
    await apply(outage, { home, adapters: [adapter] });
    expect(server.state.settings.projectSettingsOverrides).toEqual(before);
    expect(updates(server)).toBe(1);
  });

  test("skips a project setting that holds no usable path, and says how to fix it, without stopping the apply", async () => {
    const home = temp.make("home-");
    const { server, adapter } = setup({ projects: ["/work/app"], settings: { projectSettingsOverrides: {} } });
    const broken = withScripts([{ ...prepare, projectSetting: "team.checkout" }]);
    broken.settings = { "team.checkout": "app" };
    const report = await apply(broken, { home, adapters: [adapter] });
    expect(report.findings).toContainEqual({ id: "t3:script-setting:hedge-team-prepare", pack: "engine", say: 'The setting team.checkout is "app", not an absolute path or a path under ~/, so the worktree script hedge-team-prepare skips it. Fix it with hedge set team.checkout=<path>.', repair: "human" });
    expect(Object.keys(server.state.settings.projectSettingsOverrides as object)).toEqual(["project-0"]);
  });

  test("adds each existing folder a script names by plain path as a T3 project, so one apply puts the script on it", async () => {
    const home = temp.make("home-");
    mkdirSync(join(home, "app"), { recursive: true });
    mkdirSync(join(home, "work/*"), { recursive: true });
    const named = { ...prepare, projects: ["~/app", "~/missing", "~/work/*"] };
    const { server, commands, adapter } = setup({ settings: { projectSettingsFolded: true, projectSettingsOverrides: {} } });
    const report = await apply(withScripts([named]), { home, adapters: [adapter] });
    expect(commands.calls.filter((line) => line.startsWith("t3 project add"))).toEqual([`t3 project add ${home}/app`]);
    expect(report.actions).toContainEqual({ target: "t3 project ~/app", operation: "create" });
    expect(report.findings).toContainEqual({ id: "t3:project:~/app", pack: "engine", say: "Hedge added the T3 project ~/app, because the team pack's Prepare worktree script runs in it. To keep it removed, turn off the team pack." });
    expect(server.state.settings.projectSettingsOverrides).toEqual({ "project-0": { defaultProjectScripts: [ours] } });
    await apply(withScripts([named]), { home, adapters: [adapter] });
    expect(commands.calls.filter((line) => line.startsWith("t3 project add")).length).toBe(1);
  });

  test("adds back a script's project that a person removed in T3 Code, says which script keeps it, and then settles", async () => {
    const home = temp.make("home-");
    mkdirSync(join(home, "app"), { recursive: true });
    const named = { ...prepare, projects: ["~/app"] };
    const { server, adapter } = setup({ settings: { projectSettingsFolded: true, projectSettingsOverrides: {} } });
    await apply(withScripts([named]), { home, adapters: [adapter] });
    server.state.projects[0]!.deletedAt = "2026-11-10T00:00:00.000Z";

    const back = await apply(withScripts([named]), { home, adapters: [adapter] });
    expect(back.actions).toContainEqual({ target: "t3 project ~/app", operation: "create" });
    expect(back.findings).toContainEqual({ id: "t3:project:~/app", pack: "engine", say: "Hedge added the T3 project ~/app, because the team pack's Prepare worktree script runs in it. To keep it removed, turn off the team pack." });
    expect(server.state.settings.projectSettingsOverrides).toEqual({ "project-0": { defaultProjectScripts: [ours] }, "project-1": { defaultProjectScripts: [ours] } });

    const settled = await apply(withScripts([named]), { home, adapters: [adapter] });
    expect(settled.actions).toEqual([]);
    expect(server.state.projects.filter((item) => !item.deletedAt).map((item) => item.workspaceRoot)).toEqual([`${home}/app`]);
  });

  test("names the workflow that owns a script as the way to keep its project removed", async () => {
    const home = temp.make("home-");
    mkdirSync(join(home, "app"), { recursive: true });
    const { adapter } = setup({ settings: { projectSettingsFolded: true, projectSettingsOverrides: {} } });
    const report = await apply(withScripts([{ ...prepare, projects: ["~/app"], workflow: "worktrees" }]), { home, adapters: [adapter] });
    expect(report.findings).toContainEqual({ id: "t3:project:~/app", pack: "engine", say: "Hedge added the T3 project ~/app, because the team pack's Prepare worktree script runs in it. To keep it removed, turn off the worktrees workflow." });
  });

  test("names every script and task that needs a folder, so turning them all off keeps its project removed", async () => {
    const home = temp.make("home-");
    mkdirSync(join(home, "app"), { recursive: true });
    const { adapter } = setup({ settings: { projectSettingsFolded: true, projectSettingsOverrides: {} } });
    const lintApp: Owned<T3ProjectScript> = { id: "lint", name: "Lint", command: "pnpm lint", projects: ["~/app"], pack: "tools", workflow: "checks" };
    const job = { ...loop, task: { ...loop.task!, project: "~/app" } };
    const report = await apply(withScripts([{ ...prepare, projects: ["~/app"] }, lintApp], plan("linux", [], [job])), { home, adapters: [adapter] });
    expect(report.findings.filter((item) => item.id === "t3:project:~/app")).toEqual([{ id: "t3:project:~/app", pack: "engine", say: "Hedge added the T3 project ~/app, because the orchestration pack's quality-loop task, the team pack's Prepare worktree script and the tools pack's Lint script run in it. To keep it removed, turn off the orchestration pack, the team pack and the checks workflow." }]);
  });

  test("knows a script folder reached through a symlink as the project T3 lists under the other path", async () => {
    for (const [named, listed] of [["app", "real-app"], ["real-app", "app"]] as const) {
      const home = temp.make("home-");
      mkdirSync(join(home, "real-app"));
      symlinkSync(join(home, "real-app"), join(home, "app"));
      const { server, commands, adapter } = setup({ projects: [join(home, listed)], settings: { projectSettingsFolded: true, projectSettingsOverrides: {} } });
      await apply(withScripts([{ ...prepare, projects: [`~/${named}`] }]), { home, adapters: [adapter] });
      expect(commands.calls.filter((line) => line.startsWith("t3 project add"))).toEqual([]);
      expect(server.state.settings.projectSettingsOverrides).toEqual({ "project-0": { defaultProjectScripts: [ours] } });
    }
    const home = temp.make("home-");
    mkdirSync(join(home, "real-app"));
    symlinkSync(join(home, "real-app"), join(home, "app"));
    const { commands, adapter } = setup({ settings: { projectSettingsFolded: true, projectSettingsOverrides: {} } });
    await apply(withScripts([{ ...prepare, projects: ["~/app", "~/real-app"] }]), { home, adapters: [adapter] });
    expect(commands.calls.filter((line) => line.startsWith("t3 project add"))).toEqual([`t3 project add ${home}/real-app`]);
  });

  test("says a script of a held pack may linger while T3 Code is not running, in a full apply and in a prune", async () => {
    const home = temp.make("home-");
    const quarantine = { packs: ["team"], dirs: [], jobs: [], scripts: ["hedge-team-prepare"] };
    for (const held of [{ ...withScripts([]), quarantine }, { ...withScripts([]), quarantine: { ...quarantine, pruneOnly: true as const } }]) {
      const result = await setup({ up: false }).adapter.apply(held, { home, dryRun: false, adopt: [] });
      expect(result.lingering).toBe(true);
      expect(result.failed).toBe(true);
      expect(result.findings).toContainEqual({ id: "t3:held-scripts", pack: "engine", say: "T3 Code is not running, so Hedge could not take off the worktree scripts of held packs: hedge-team-prepare. The next hedge apply after T3 Code starts takes them off.", repair: "apply", todo: true });
    }
    const ignoring = setup({ projects: ["/work/app"], settings: { projectSettingsOverrides: { "project-0": { defaultProjectScripts: [ours] } } }, ignorePatch: true });
    expect((await ignoring.adapter.apply({ ...withScripts([]), quarantine }, { home, dryRun: false, adopt: [] })).failed).toBe(true);
    expect((await setup({ up: false }).adapter.apply(withScripts([]), { home, dryRun: false, adopt: [] })).lingering).toBeUndefined();

    const retryHome = temp.make("home-");
    const teamOrigin = { source: "team", trustClass: "third-party" as const, repoKey: "github:example/team", commitSha: "a".repeat(40) };
    await saveOwners(retryHome, { version: 1, packs: { team: teamOrigin }, jobs: {}, scripts: { "hedge-team-prepare": "team" } }, undefined);
    const heldPlan: Plan = {
      ...withScripts([]),
      gated: [{ source: "team", repoKey: teamOrigin.repoKey, reason: "revoked" }],
    };
    const first = await apply(heldPlan, { home: retryHome, adapters: [ignoring.adapter] });
    expect(first.ok).toBe(false);
    expect(ignoring.server.state.settings.projectSettingsOverrides).toEqual({ "project-0": { defaultProjectScripts: [ours] } });
    expect((await readOwners(retryHome))?.scripts).toEqual({ "hedge-team-prepare": "team" });

    const accepting = setup({ projects: ["/work/app"], settings: structuredClone(ignoring.server.state.settings) });
    const outagePlan: Plan = {
      ...heldPlan,
      packs: [...heldPlan.packs, { name: "other", source: "", ref: "", available: false, reason: "not found; unreachable sources: other" }],
      unreachable: [{ source: "other", repoKey: "github:example/other", destination: "github:example/other" }],
    };
    const second = await apply(outagePlan, { home: retryHome, adapters: [accepting.adapter] });
    expect(second.ok).toBe(true);
    expect(accepting.server.state.settings.projectSettingsOverrides).toEqual({});
    expect((await readOwners(retryHome))?.packs).toEqual({});
  });

  test("retains ownership of an enabled provider instance after its workflow turns off, and retries after a T3 session failure during another source outage", async () => {
    const home = temp.make("home-");
    const teamOrigin = { source: "team", trustClass: "third-party" as const, repoKey: "github:example/team", commitSha: "a".repeat(40) };
    const muse = { driver: "muse", enabled: true, config: { binaryPath: "/usr/local/bin/muse" } };
    const live = setup({ settings: {} });
    const withMuse: Plan = {
      ...plan("darwin", [{ provider: "t3", key: "providerInstances.muse", value: muse, pack: "team" }]),
      packs: [{ name: "base", source: "engine", ref: "main", available: true }, { name: "team", source: "team", ref: teamOrigin.commitSha, available: true, origin: teamOrigin }],
    };
    expect((await apply(withMuse, { home, adapters: [live.adapter] })).ok).toBe(true);
    expect((live.server.state.settings.providerInstances as Record<string, { enabled: boolean }>).muse?.enabled).toBe(true);

    const workflowOff: Plan = { ...withMuse, config: [] };
    expect((await apply(workflowOff, { home, adapters: [live.adapter] })).ok).toBe(true);
    expect((live.server.state.settings.providerInstances as Record<string, { enabled: boolean }>).muse?.enabled).toBe(true);

    const flaky = t3Adapter({
      server: {
        answering: async () => true,
        session: async () => {
          throw new Error("socket closed");
        },
      },
      run: async () => ({ code: 0, stdout: "" }),
      wait: async () => {},
    });
    const held: Plan = { ...plan("darwin", []), gated: [{ source: "team", repoKey: teamOrigin.repoKey, reason: "revoked" }] };
    const dropped = await apply(held, { home, adapters: [flaky] });
    expect(dropped.ok).toBe(false);
    expect((await readOwners(home))?.packs.team).toMatchObject({ commitSha: teamOrigin.commitSha });

    const refusing = setup({ settings: structuredClone(live.server.state.settings), ignorePatch: true });
    const refused = await apply(held, { home, adapters: [refusing.adapter] });
    expect(refused.ok).toBe(false);
    expect((refusing.server.state.settings.providerInstances as Record<string, { enabled: boolean }>).muse?.enabled).toBe(true);
    expect(JSON.parse(readFileSync(join(home, ".config/hedge/t3-settings.json"), "utf8"))[".t3/userdata/settings.json"]).toContainEqual({
      path: ["providerInstances", "muse"],
      value: null,
      pack: "team",
    });

    let reads = 0;
    const lostReadback = t3Adapter({
      server: {
        answering: async () => true,
        session: async (_home, fn) =>
          fn({
            call: async (tag: string) => {
              if (tag === "server.getConfig") {
                if (++reads > 1) throw new Error("readback lost");
                return { settings: structuredClone(live.server.state.settings) } as never;
              }
              return {} as never;
            },
          } as never),
      },
      run: async () => ({ code: 0, stdout: "" }),
      wait: async () => {},
    });
    expect((await apply(held, { home, adapters: [lostReadback] })).ok).toBe(false);
    expect(JSON.parse(readFileSync(join(home, ".config/hedge/t3-settings.json"), "utf8"))[".t3/userdata/settings.json"]).toContainEqual({
      path: ["providerInstances", "muse"],
      value: null,
      pack: "team",
    });

    const recovered = setup({ settings: structuredClone(live.server.state.settings) });
    const duringOutage: Plan = {
      ...held,
      packs: [...held.packs, { name: "other", source: "", ref: "", available: false, reason: "not found; unreachable sources: other" }],
      unreachable: [{ source: "other", repoKey: "github:example/other", destination: "github:example/other" }],
    };
    expect((await apply(duringOutage, { home, adapters: [recovered.adapter] })).ok).toBe(true);
    expect((recovered.server.state.settings.providerInstances as Record<string, { enabled: boolean }>).muse?.enabled).toBe(false);
    expect((await readOwners(home))?.packs.team).toBeUndefined();

    const lookupHome = temp.make("home-");
    expect((await apply(withMuse, { home: lookupHome, adapters: [setup({ settings: {} }).adapter] })).ok).toBe(true);
    const blind = t3Adapter({ server: setup({ settings: {} }).server.server, accountHome: async () => undefined, run: async () => ({ code: 0, stdout: "" }), wait: async () => {} });
    const blocked = await apply(held, { home: lookupHome, adapters: [blind] });
    expect(blocked.ok).toBe(false);
    expect(blocked.findings).toContainEqual(expect.objectContaining({ id: "t3:home", todo: true }));
    expect((await readOwners(lookupHome))?.packs.team).toMatchObject({ commitSha: teamOrigin.commitSha });

    const projHome = temp.make("home-");
    const projSettings = { providerInstances: { muse: { ...muse, enabled: false } }, projectSettingsOverrides: { "proj-1": { theme: "dark", providerInstances: { muse: { enabled: true } } } } };
    const projLive = setup({ settings: {} });
    expect((await apply(withMuse, { home: projHome, adapters: [projLive.adapter] })).ok).toBe(true);
    const projServer = setup({ settings: structuredClone(projSettings) });
    expect((await apply(held, { home: projHome, adapters: [projServer.adapter] })).ok).toBe(true);
    expect(projServer.server.state.settings.projectSettingsOverrides).toEqual({ "proj-1": { theme: "dark", providerInstances: { muse: { enabled: false } } } });

    const reuseHome = temp.make("home-");
    expect((await apply(withMuse, { home: reuseHome, adapters: [setup({ settings: {} }).adapter] })).ok).toBe(true);
    const editedMuse = { ...muse, displayName: "Custom", config: { binaryPath: "/custom/muse" } };
    const replacementMuse = { ...muse, config: { binaryPath: "/usr/local/bin/new-muse" } };
    const refusedServer = setup({ settings: { providerInstances: { muse: editedMuse } }, refuseInstances: ["muse"] });
    const replaced: Plan = { ...held, config: [{ provider: "t3", key: "providerInstances.muse", value: replacementMuse, pack: "profile" }] };
    expect((await apply(replaced, { home: reuseHome, adapters: [refusedServer.adapter] })).ok).toBe(false);
    expect((refusedServer.server.state.settings.providerInstances as Record<string, unknown>).muse).toEqual(editedMuse);
    const reuseServer = setup({ settings: { providerInstances: { muse: editedMuse }, projectSettingsOverrides: { "proj-1": { providerInstances: { muse: { enabled: true } } } } } });
    expect((await apply(replaced, { home: reuseHome, adapters: [reuseServer.adapter] })).ok).toBe(true);
    expect((reuseServer.server.state.settings.providerInstances as Record<string, unknown>).muse).toEqual({ ...replacementMuse, displayName: "Custom" });
    expect(reuseServer.server.state.settings.projectSettingsOverrides).toEqual({ "proj-1": { providerInstances: { muse: { enabled: false } } } });

    const retiredHome = temp.make("home-");
    const offlineAdapter = setup({ up: false }).adapter;
    expect((await apply(withMuse, { home: retiredHome, adapters: [offlineAdapter] })).ok).toBe(true);
    expect((await apply(plan("linux", []), { home: retiredHome, adapters: [offlineAdapter] })).ok).toBe(true);
    expect((await apply(held, { home: retiredHome, adapters: [offlineAdapter] })).ok).toBe(true);
    expect((read(retiredHome, settingsFile).providerInstances as Record<string, Record<string, unknown>>).muse?.enabled).toBe(false);
    expect((await apply(withMuse, { home: retiredHome, adapters: [offlineAdapter] })).ok).toBe(true);
    expect((read(retiredHome, settingsFile).providerInstances as Record<string, Record<string, unknown>>).muse?.enabled).toBe(true);

    const scriptHome = temp.make("home-");
    const v1 = { source: "team", trustClass: "third-party" as const, repoKey: "github:example/team", commitSha: "a".repeat(40) };
    const v2 = { ...v1, commitSha: "b".repeat(40) };
    const sLive = setup({ projects: ["/work/app"], settings: { projectSettingsOverrides: {} } });
    const withV1: Plan = { ...withScripts([prepare]), packs: [{ name: "base", source: "engine", ref: "main", available: true }, { name: "team", source: "team", ref: v1.commitSha, available: true, origin: v1 }] };
    expect((await apply(withV1, { home: scriptHome, adapters: [sLive.adapter] })).ok).toBe(true);
    const withV2: Plan = { ...withScripts([]), packs: [{ name: "base", source: "engine", ref: "main", available: true }, { name: "team", source: "team", ref: v2.commitSha, available: true, origin: v2 }] };
    expect((await apply(withV2, { home: scriptHome, adapters: [setup({ up: false }).adapter] })).ok).toBe(true);
    expect((await readOwners(scriptHome))?.retired).toEqual(expect.arrayContaining([expect.objectContaining({ commitSha: v1.commitSha, pack: "team" })]));
  });

  test("waits while T3 Code is not running, and doctor names the missing script without writing", async () => {
    const home = temp.make("home-");
    const stopped = await apply(withScripts([prepare]), { home, adapters: [setup({ up: false }).adapter] });
    expect(stopped.findings).toContainEqual({ id: "t3:scripts", pack: "engine", say: "T3 Code is not running, so the worktree script hedge-team-prepare waits. The next hedge apply after T3 Code starts adds it.", repair: "apply" });

    const { server, adapter } = setup({ projects: ["/work/app"], settings: { projectSettingsOverrides: {} } });
    const report = await check(withScripts([prepare]), { home, adapters: [adapter], run: async () => 0 });
    expect(report.findings).toContainEqual({ id: "t3:script:/work/app", pack: "engine", say: "T3 Code needs the worktree script hedge-team-prepare on /work/app.", repair: "apply" });
    expect(updates(server)).toBe(0);
  });

  test("asks for a newer T3 Code when the server keeps no project settings, and reports a script T3 did not take", async () => {
    const home = temp.make("home-");
    const old = await apply(withScripts([prepare]), { home, adapters: [setup({ projects: ["/work/app"] }).adapter] });
    expect(old.findings).toContainEqual({ id: "t3:scripts", pack: "engine", say: "This T3 Code keeps no project settings, so Hedge cannot add the worktree script hedge-team-prepare. Update T3 Code, then run hedge apply.", repair: "human" });

    const refused = await apply(withScripts([prepare]), { home, adapters: [setup({ projects: ["/work/app"], settings: { projectSettingsOverrides: {} }, ignorePatch: true }).adapter] });
    expect(refused.findings).toContainEqual({ id: "t3:script:/work/app", pack: "engine", say: "T3 Code did not take the worktree scripts for /work/app. Run hedge apply again.", repair: "apply" });
  });
});

describe("T3 tasks client", () => {
  test("maps upsert, list, and setEnabled to the scheduled-task RPCs", async () => {
    const home = temp.make("home-");
    const server = fakeServer({ projects: [project] });
    const { run } = runner(server);
    const client = t3Tasks(server.server, home, { plan: plan("linux", [], [loop]), run });
    await client.upsert(wantedTask);
    expect(server.calls.find((call) => call.tag === "scheduledTasks.upsert")?.payload).toEqual({
      id: "hedge:quality-loop",
      title: "Hedge: quality-loop",
      prompt: "Run the quality-loop skill.",
      enabled: true,
      schedule: { type: "fixed_time", timeOfDay: "02:30" },
      projectId: "project-0",
      workspaceStrategy: { type: "worktree", baseRef: "origin/main", startFromOrigin: true },
      modelSelection: fastModel,
      runtimeMode: "full-access",
      interactionMode: "default",
    });
    expect(await client.list()).toEqual([wantedTask]);
    expect(server.calls).toContainEqual({ tag: "scheduledTasks.subscribe", payload: {} });
    await client.setEnabled("hedge:quality-loop", false);
    expect(server.calls.at(-1)).toEqual({ tag: "scheduledTasks.setEnabled", payload: { id: "hedge:quality-loop", enabled: false } });
  });

  test("finds a task's project that T3 lists under the other side of a symlink, and lists the task unchanged", async () => {
    for (const [named, listed] of [["app", "real-app"], ["real-app", "app"]] as const) {
      const home = temp.make("home-");
      mkdirSync(join(home, "real-app"));
      symlinkSync(join(home, "real-app"), join(home, "app"));
      const server = fakeServer({ projects: [join(home, listed)] });
      const { run } = runner(server);
      const job = { ...loop, task: { ...loop.task!, project: `~/${named}` } };
      const client = t3Tasks(server.server, home, { plan: plan("linux", [], [job]), run });
      await client.upsert({ ...wantedTask, project: `~/${named}` });
      expect(server.state.tasks.get("hedge:quality-loop")?.projectId).toBe("project-0");
      expect(await client.list()).toEqual([{ ...wantedTask, project: `~/${named}` }]);
    }
  });

  test("lists a task whose model or workspace drifted as different, so Jobs updates it", async () => {
    const home = temp.make("home-");
    const server = fakeServer({ projects: [project] });
    const { run } = runner(server);
    const client = t3Tasks(server.server, home, { plan: plan("linux", [], [loop]), run });
    await client.upsert(wantedTask);
    const stored = server.state.tasks.get("hedge:quality-loop")!;
    server.state.tasks.set(stored.id, { ...stored, modelSelection: { instanceId: "claude", model: "big" } });
    expect((await client.list())[0]).not.toEqual(wantedTask);
  });

  test("lists a task whose worktree base drifted as different", async () => {
    const home = temp.make("home-");
    const server = fakeServer({ projects: [project] });
    const { run } = runner(server);
    const client = t3Tasks(server.server, home, { plan: plan("linux", [], [loop]), run });
    await client.upsert(wantedTask);
    const stored = server.state.tasks.get("hedge:quality-loop")!;
    expect(stored.workspaceStrategy).toEqual({ type: "worktree", baseRef: "origin/main", startFromOrigin: true });
    server.state.tasks.set(stored.id, { ...stored, workspaceStrategy: { type: "worktree", baseRef: "feature/old", startFromOrigin: false } });
    expect((await client.list())[0]).not.toEqual(wantedTask);
  });

  test("finds a project given as ~/ under the user's home", async () => {
    const home = temp.make("home-");
    const server = fakeServer({ projects: [join(home, "code")] });
    const { run } = runner(server);
    const job = { ...loop, task: { ...loop.task!, project: "~/code" } };
    const client = t3Tasks(server.server, home, { plan: plan("linux", [], [job]), run });
    await client.upsert({ ...wantedTask, project: "~/code" });
    expect(await client.list()).toEqual([{ ...wantedTask, project: "~/code" }]);
  });

  test("bases a worktree on the remote branch that exists when origin/HEAD is missing", async () => {
    const home = temp.make("home-");
    const server = fakeServer({ projects: [project] });
    const { run } = runner(server, { originHead: undefined, refs: ["refs/remotes/origin/master"] });
    const client = t3Tasks(server.server, home, { plan: plan("linux", [], [loop]), run });
    await client.upsert(wantedTask);
    expect(server.state.tasks.get("hedge:quality-loop")?.workspaceStrategy).toEqual({ type: "worktree", baseRef: "origin/master", startFromOrigin: true });
  });

  test("bases a worktree on the primary remote's default branch when there is no origin", async () => {
    const home = temp.make("home-");
    const server = fakeServer({ projects: [project] });
    const { run } = runner(server, { remotes: ["mirror", "backup"], originHead: "mirror/develop", refs: ["refs/remotes/mirror/develop", "refs/heads/main"] });
    const client = t3Tasks(server.server, home, { plan: plan("linux", [], [loop]), run });
    await client.upsert(wantedTask);
    expect(server.state.tasks.get("hedge:quality-loop")?.workspaceStrategy).toEqual({ type: "worktree", baseRef: "mirror/develop", startFromOrigin: true });
    expect(await client.list()).toEqual([wantedTask]);
  });

  test("lists an unchanged task as unchanged when git cannot read its project", async () => {
    const home = temp.make("home-");
    const server = fakeServer({ projects: [project] });
    const machine: Machine = {};
    const { run } = runner(server, machine);
    const client = t3Tasks(server.server, home, { plan: plan("linux", [], [loop]), run });
    await client.upsert(wantedTask);
    machine.gitBroken = true;
    expect(await client.list()).toEqual([wantedTask]);
  });

  test("refuses a task whose project has no main or master branch", async () => {
    const home = temp.make("home-");
    const server = fakeServer({ projects: [project] });
    const { run } = runner(server, { originHead: undefined, refs: [] });
    const client = t3Tasks(server.server, home, { plan: plan("linux", [], [loop]), run });
    expect(client.upsert(wantedTask)).rejects.toThrow(`${project} has no main or master branch to start worktrees from`);
    expect(server.state.tasks.size).toBe(0);
  });

  test.each([
    ["claude", { instanceId: "claudeAgent", model: "claude-opus-5-5", options: [{ id: "effort", value: "high" }] }],
    ["codex", { instanceId: "codex", model: "claude-opus-5-5", options: [{ id: "reasoningEffort", value: "high" }] }],
    ["antigravity", { instanceId: "antigravity", model: "claude-opus-5-5" }],
  ] as const)("runs a task on the %s model and effort the plan's model table gives its role", async (provider, selection) => {
    const home = temp.make("home-");
    const server = fakeServer({ projects: [project] });
    const { run } = runner(server);
    const models: ModelRow[] = [
      { role: "review", work: "Review", provider: "codex", model: "other", effort: "low" },
      { role: "implementation", work: "Implementation", provider, model: "claude-opus-5-5", effort: "high" },
    ];
    const client = t3Tasks(server.server, home, { plan: plan("linux", [], [loop], models), run });
    await client.upsert(wantedTask);
    expect(server.state.tasks.get("hedge:quality-loop")?.modelSelection).toEqual(selection);
    expect(await client.list()).toEqual([wantedTask]);
  });
});

describe("T3 on Linux", () => {
  test("installs the nightly t3 and its service when both are missing", async () => {
    const home = temp.make("home-");
    const { commands, adapter } = setup({}, { t3: false, service: "not installed" });
    const report = await apply(plan("linux", []), { home, adapters: [adapter] });
    const install = commands.calls.find((line) => line.includes("t3.codes/install.sh"))!;
    expect(install).toContain("T3CODE_CHANNEL=nightly");
    expect(commands.calls).toContain("t3 service install");
    expect(report.actions).toEqual([
      { target: "t3", operation: "create", reason: "nightly channel" },
      { target: "t3 service", operation: "create" },
    ]);
    const again = await apply(plan("linux", []), { home, adapters: [adapter] });
    expect(again.actions).toEqual([]);
  });

  test("fails apply when t3 service install fails, so get.sh runs apply again", async () => {
    const home = temp.make("home-");
    const server = fakeServer();
    const commands = runner(server, { service: "not installed" });
    const run: CommandRunner = async (command, options) => (withoutBus(command).join(" ") === "t3 service install" ? { code: 1, stdout: "" } : commands.run(command, options));
    const adapter = t3Adapter({ run, server: server.server, user: "octo", uid: 1000, wait: async () => {}, env: {} });
    const report = await apply(plan("linux", []), { home, adapters: [adapter] });
    expect(report.ok).toBe(false);
    expect(report.findings.map((finding) => finding.say)).toContain("t3 service install failed (exit 1). Run it yourself to see why, then run hedge apply.");
  });

  test("installs the newest nightly the release feed names, so the installer skips GitHub's rate-limited releases API", async () => {
    const { commands, adapter } = setup({}, { t3: false });
    const report = await apply(plan("linux", []), { home: temp.make("home-"), adapters: [adapter] });
    expect(commands.state.installerVersions).toEqual(["0.1.9-nightly.20990102.7"]);
    expect(report.actions).toContainEqual({ target: "t3", operation: "create", reason: "nightly channel" });
  });

  test("lets the installer find the version itself when the feed is down or names no nightly", async () => {
    for (const feed of ["", "<feed></feed>"]) {
      const { commands, adapter } = setup({}, { t3: false, feed });
      const report = await apply(plan("linux", []), { home: temp.make("home-"), adapters: [adapter] });
      expect(commands.state.installerVersions).toEqual([""]);
      expect(report.actions).toContainEqual({ target: "t3", operation: "create", reason: "nightly channel" });
    }
  });

  test("runs the installer up to three times, waiting longer before each new try, before it reports a failed install", async () => {
    const flaky = setup({}, { t3: false, installFailures: 2 });
    const report = await apply(plan("linux", []), { home: temp.make("home-"), adapters: [flaky.adapter] });
    expect(flaky.commands.state.installerVersions).toHaveLength(3);
    expect(flaky.waits).toEqual([1000, 2000]);
    expect(report.actions).toContainEqual({ target: "t3", operation: "create", reason: "nightly channel" });

    const down = setup({}, { t3: false, installFailures: 3 });
    const failed = await apply(plan("linux", []), { home: temp.make("home-"), adapters: [down.adapter] });
    expect(down.commands.state.installerVersions).toHaveLength(3);
    expect(failed.findings).toContainEqual({ id: "t3:cli", pack: "engine", say: "T3 Code did not install (exit 1). Run hedge apply again.", repair: "apply" });
  });

  test("writes Hedge's settings before it installs t3 or its service, so T3 Code's first start reads them", async () => {
    const home = temp.make("home-");
    const { commands, adapter } = setup({ up: false }, { home, t3: false, service: "not installed" });
    const report = await apply(plan("linux", base), { home, adapters: [adapter] });
    expect(commands.state.systemd.running?.settings).toEqual({ defaultThreadEnvMode: "worktree", sidebarAutoSettleAfterDays: 3, storageCleanup: { worktreeOnMerge: true, logsAfterDays: 14 } });
    expect(report.actions.map((action) => action.target)).toEqual([settingsFile, "t3", "t3 service"]);
  });

  test("reports lingering that is off in plain words, and still installs the service", async () => {
    const home = temp.make("home-");
    const { commands, adapter } = setup({}, { service: "not installed", linger: "no" });
    const report = await apply(plan("linux", []), { home, adapters: [adapter] });
    expect(commands.calls).toContain("t3 service install");
    expect(report.ok).toBe(true);
    expect(report.findings).toContainEqual({ id: "t3:linger", pack: "engine", say: "T3 Code stops when you log out, because lingering is off for octo. Run: sudo loginctl enable-linger octo", repair: "human" });
  });

  test("turns lingering on with sudo when it can, so T3 Code keeps running after you log out", async () => {
    const home = temp.make("home-");
    const { adapter } = setup({}, { linger: "no", sudo: true });
    const report = await apply(plan("linux", []), { home, adapters: [adapter] });
    expect(report.findings.map((item) => item.id)).not.toContain("t3:linger");
    expect(report.actions.map((action) => action.target)).toContain("t3 linger");
  });

  describe("base.t3TimeZone", () => {
    const dropInFile = ".config/systemd/user/t3code.service.d/hedge-timezone.conf";
    const zoned = (zone: string, os: "darwin" | "linux" = "linux"): Plan => ({ ...plan(os, []), settings: { "base.t3TimeZone": zone } });
    const zoneFindings = (report: { findings: { id: string; say: string; repair?: string }[] }) => report.findings.filter((item) => item.id === "t3:timezone");

    test("runs T3 Code's service in the zone it names from the next restart, and an empty value returns it to the machine's zone", async () => {
      const home = temp.make("home-");
      const { commands, adapter } = setup();
      const doctor = await check(zoned("Europe/Berlin"), { home, adapters: [adapter], run: async () => 0 });
      expect(zoneFindings(doctor)).toEqual([expect.objectContaining({ say: "T3 Code's service needs to run in Europe/Berlin.", repair: "apply" })]);
      expect(existsSync(join(home, dropInFile))).toBe(false);

      const report = await apply(zoned("Europe/Berlin"), { home, adapters: [adapter] });
      expect(readFileSync(join(home, dropInFile), "utf8")).toBe("[Service]\nEnvironment=TZ=Europe/Berlin\n");
      expect(report.actions).toContainEqual({ target: "t3 time zone", operation: "create" });
      expect(zoneFindings(report)[0]!.say).toStartWith("T3 Code runs in Europe/Berlin from its next restart");
      expect(commands.calls).toContain("systemctl --user daemon-reload");
      expect(commands.calls.filter((line) => line.includes("restart"))).toEqual([]);

      const again = await apply(zoned("Europe/Berlin"), { home, adapters: [adapter] });
      expect(again.actions).toEqual([]);
      expect(zoneFindings(again)).toEqual([]);

      const moved = await apply(zoned("America/New_York"), { home, adapters: [adapter] });
      expect(readFileSync(join(home, dropInFile), "utf8")).toBe("[Service]\nEnvironment=TZ=America/New_York\n");
      expect(moved.actions).toContainEqual({ target: "t3 time zone", operation: "replace" });

      const back = await apply(zoned(""), { home, adapters: [adapter] });
      expect(existsSync(join(home, dropInFile))).toBe(false);
      expect(back.actions).toContainEqual({ target: "t3 time zone", operation: "remove" });
    });

    test("without the setting, or on a Mac, writes no drop-in and reloads nothing", async () => {
      for (const target of [plan("linux", []), zoned("Europe/Berlin", "darwin")]) {
        const home = temp.make("home-");
        const { commands, adapter } = setup();
        const report = await apply(target, { home, adapters: [adapter] });
        expect(existsSync(join(home, dropInFile))).toBe(false);
        expect(commands.calls).not.toContain("systemctl --user daemon-reload");
        expect(zoneFindings(report)).toEqual([]);
      }
    });

    test("refuses a value that is not a time zone and keeps a drop-in it did not write", async () => {
      const home = temp.make("home-");
      const { adapter } = setup();
      for (const zone of ["Mars/Olympus_Mons", "europe/berlin", "Europe/Berlin\nExecStartPre=/bin/false"]) {
        const report = await apply(zoned(zone), { home, adapters: [adapter] });
        expect(zoneFindings(report)).toEqual([expect.objectContaining({ repair: "human", say: expect.stringContaining("is not a time zone") })]);
        expect(existsSync(join(home, dropInFile))).toBe(false);
      }
      mkdirSync(join(home, ".config/systemd/user/t3code.service.d"), { recursive: true });
      writeFileSync(join(home, dropInFile), "[Service]\nEnvironment=TZ=Asia/Tokyo\nNice=5\n");
      const report = await apply(zoned("Europe/Berlin"), { home, adapters: [adapter] });
      expect(readFileSync(join(home, dropInFile), "utf8")).toBe("[Service]\nEnvironment=TZ=Asia/Tokyo\nNice=5\n");
      expect(zoneFindings(report)).toEqual([expect.objectContaining({ repair: "human", say: expect.stringContaining("is not Hedge's") })]);
      await apply(zoned(""), { home, adapters: [adapter] });
      expect(readFileSync(join(home, dropInFile), "utf8")).toBe("[Service]\nEnvironment=TZ=Asia/Tokyo\nNice=5\n");
    });

    test("keeps a drop-in that an older Hedge wrote when the setting is empty, and never changes it", async () => {
      const home = temp.make("home-");
      const { commands, adapter } = setup();
      const older = "[Service]\nEnvironment=TZ=Europe/Berlin\n";
      mkdirSync(join(home, ".config/systemd/user/t3code.service.d"), { recursive: true });
      writeFileSync(join(home, dropInFile), older);
      const empty = await apply(zoned(""), { home, adapters: [adapter] });
      expect(readFileSync(join(home, dropInFile), "utf8")).toBe(older);
      expect(empty.actions.filter((action) => action.target === "t3 time zone")).toEqual([]);
      expect(zoneFindings(empty)).toEqual([]);
      const same = await apply(zoned("Europe/Berlin"), { home, adapters: [adapter] });
      expect(zoneFindings(same)).toEqual([]);
      const other = await apply(zoned("America/New_York"), { home, adapters: [adapter] });
      expect(readFileSync(join(home, dropInFile), "utf8")).toBe(older);
      expect(zoneFindings(other)).toEqual([expect.objectContaining({ repair: "human", say: expect.stringContaining("is not Hedge's") })]);
      await apply(zoned(""), { home, adapters: [adapter] });
      expect(readFileSync(join(home, dropInFile), "utf8")).toBe(older);
      expect(commands.calls).not.toContain("systemctl --user daemon-reload");
    });

    test("accepts a zone that only the system's zone files name, with the exact case", async () => {
      const zoneInfo = temp.make("zoneinfo-");
      mkdirSync(join(zoneInfo, "Etc"));
      writeFileSync(join(zoneInfo, "Etc/UTC"), "TZif");
      writeFileSync(join(zoneInfo, "GMT"), "TZif");
      for (const zone of ["Etc/UTC", "GMT"]) {
        const home = temp.make("home-");
        const commands = runner(fakeServer());
        const adapter = t3Adapter({ run: commands.run, server: fakeServer().server, user: "octo", uid: 1000, env: {}, zoneInfo });
        await apply(zoned(zone), { home, adapters: [adapter] });
        expect(readFileSync(join(home, dropInFile), "utf8")).toBe(`[Service]\nEnvironment=TZ=${zone}\n`);
      }
      for (const zone of ["etc/utc", "Etc", "Etc/../GMT"]) {
        const home = temp.make("home-");
        const commands = runner(fakeServer());
        const adapter = t3Adapter({ run: commands.run, server: fakeServer().server, user: "octo", uid: 1000, env: {}, zoneInfo });
        const report = await apply(zoned(zone), { home, adapters: [adapter] });
        expect(zoneFindings(report)).toEqual([expect.objectContaining({ say: expect.stringContaining("is not a time zone") })]);
        expect(existsSync(join(home, dropInFile))).toBe(false);
      }
    });

    test("sets the zone before T3 Code's service starts and before a token restart in the same apply", async () => {
      const home = temp.make("home-");
      const token = ["sk", "test", "claude", "zone"].join("-");
      const server = fakeServer();
      const commands = runner(server, { home, service: "not installed" });
      let first: RunningService | undefined;
      const run: CommandRunner = async (command) => {
        const result = await commands.run(command);
        first ??= commands.state.systemd.running;
        return result;
      };
      const adapter = t3Adapter({ run, server: server.server, user: "octo", uid: 1000, env: { CLAUDE_CODE_OAUTH_TOKEN: token } });
      await apply(zoned("Europe/Berlin"), { home, adapters: [adapter] });
      const running = commands.state.systemd.running;
      expect([first?.zone, running?.zone, running?.token]).toEqual(["Europe/Berlin", "Europe/Berlin", token]);
    });

    test("leaves the zone as it was when systemd does not reload, so the next apply tries again", async () => {
      const home = temp.make("home-");
      const { adapter } = setup({}, { reloadFailures: 1 });
      const failed = await apply(zoned("Europe/Berlin"), { home, adapters: [adapter] });
      expect(existsSync(join(home, dropInFile))).toBe(false);
      expect(failed.actions.filter((action) => action.target === "t3 time zone")).toEqual([]);
      expect(zoneFindings(failed)).toEqual([expect.objectContaining({ repair: "apply" })]);
      await apply(zoned("Europe/Berlin"), { home, adapters: [adapter] });
      expect(readFileSync(join(home, dropInFile), "utf8")).toBe("[Service]\nEnvironment=TZ=Europe/Berlin\n");
    });
  });

  describe("the session's Claude token", () => {
    const tokenFile = ".config/claude-env/oauth.env";
    const dropInFile = ".config/systemd/user/t3code.service.d/claude-token.conf";
    const dropInText = "[Service]\nEnvironmentFile=%h/.config/claude-env/oauth.env\n";
    const fakeToken = () => ["sk", "test", "claude", "A1b2.C3~d4+e5/f6="].join("-");
    const withToken = (machine: Machine = {}, extra: Record<string, string> = {}) => {
      const token = fakeToken();
      const env: Record<string, string> = { CLAUDE_CODE_OAUTH_TOKEN: token, ...extra };
      return { token, env, ...setup({}, { ...machine, env }) };
    };
    const restarts = (calls: string[]) => calls.filter((line) => line.includes("restart"));

    test("reaches T3 Code's service through a private file, with one restart", async () => {
      const home = temp.make("home-");
      const { token, commands, adapter } = withToken();
      const file = join(home, tokenFile);
      const elsewhere = join(home, "elsewhere");
      writeFileSync(elsewhere, "keep\n");
      mkdirSync(join(home, ".config/claude-env"), { recursive: true });
      symlinkSync(elsewhere, file);
      const report = await apply(plan("linux", []), { home, adapters: [adapter] });
      expect(commands.state.systemd.tokenInT3).toBe(true);
      expect(readFileSync(elsewhere, "utf8")).toBe("keep\n");
      expect(readFileSync(file, "utf8")).toBe(`CLAUDE_CODE_OAUTH_TOKEN=${token}\n`);
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(readFileSync(join(home, dropInFile), "utf8")).toBe(dropInText);
      expect(JSON.stringify(report)).not.toContain(token);
      await apply(plan("linux", []), { home, adapters: [adapter] });
      expect(restarts(commands.calls)).toEqual(["systemctl --user try-restart t3code.service"]);
      chmodSync(file, 0o644);
      await apply(plan("linux", []), { home, adapters: [adapter] });
      expect(statSync(file).mode & 0o777).toBe(0o600);
    });

    test("keeps the token folder private when it already exists or someone opens it later", async () => {
      const home = temp.make("home-");
      const { adapter } = withToken();
      const folder = join(home, ".config/claude-env");
      mkdirSync(folder, { recursive: true });
      chmodSync(folder, 0o755);
      await apply(plan("linux", []), { home, adapters: [adapter] });
      expect(statSync(folder).mode & 0o777).toBe(0o700);
      chmodSync(folder, 0o755);
      await apply(plan("linux", []), { home, adapters: [adapter] });
      expect(statSync(folder).mode & 0o777).toBe(0o700);
    });

    test.each([
      [".config/claude-env", "the token folder"],
      [".config/systemd", "the drop-in folder"],
    ])("refuses to write through a linked %s (%s) and says so", async (linked) => {
      const home = temp.make("home-");
      const shared = temp.make("shared-");
      const { token, commands, adapter } = withToken();
      mkdirSync(join(home, linked, ".."), { recursive: true });
      symlinkSync(shared, join(home, linked));
      const report = await apply(plan("linux", []), { home, adapters: [adapter] });
      expect(readdirSync(shared)).toEqual([]);
      expect(existsSync(join(home, ".config/claude-env/oauth.env"))).toBe(false);
      expect(restarts(commands.calls)).toEqual([]);
      expect(report.findings.find((item) => item.id === "t3:claude-token")?.repair).toBe("human");
      expect(JSON.stringify(report)).not.toContain(token);
    });

    test.each([
      ["a newline", (token: string) => `${token}\nANOTHER=1`],
      ["quotes", (token: string) => `"${token}"`],
      ["a space", (token: string) => `${token} more`],
    ])("refuses a token with %s, without echoing it", async (_shape, shape) => {
      const home = temp.make("home-");
      const token = shape(fakeToken());
      const { commands, adapter } = setup({}, { env: { CLAUDE_CODE_OAUTH_TOKEN: token } });
      const report = await apply(plan("linux", []), { home, adapters: [adapter] });
      expect(existsSync(join(home, ".config/claude-env"))).toBe(false);
      expect(existsSync(join(home, dropInFile))).toBe(false);
      expect(restarts(commands.calls)).toEqual([]);
      expect(report.findings.find((item) => item.id === "t3:claude-token")?.repair).toBe("human");
      expect(JSON.stringify(report)).not.toContain(fakeToken());
    });

    test("does not restart T3 Code from inside T3 Code, and the next apply outside it does", async () => {
      const home = temp.make("home-");
      const { token, env, commands, adapter } = withToken({}, { T3CODE_THREAD_ID: "thread-1" });
      const inside = await apply(plan("linux", []), { home, adapters: [adapter] });
      expect(readFileSync(join(home, tokenFile), "utf8")).toBe(`CLAUDE_CODE_OAUTH_TOKEN=${token}\n`);
      expect(restarts(commands.calls)).toEqual([]);
      expect(inside.findings.find((item) => item.id === "t3:claude-token")?.say).toContain("systemctl --user restart t3code.service");
      expect(JSON.stringify(inside)).not.toContain(token);
      const still = await apply(plan("linux", []), { home, adapters: [adapter] });
      expect(still.findings.map((item) => item.id)).toContain("t3:claude-token");
      delete env.T3CODE_THREAD_ID;
      const outside = await apply(plan("linux", []), { home, adapters: [adapter] });
      expect(commands.state.systemd.tokenInT3).toBe(true);
      expect(outside.findings.map((item) => item.id)).not.toContain("t3:claude-token");
    });

    test("needs no second restart when you restarted T3 Code yourself after the finding", async () => {
      const home = temp.make("home-");
      const { token, env, commands, adapter } = withToken({ home }, { T3CODE_THREAD_ID: "thread-1" });
      await apply(plan("linux", []), { home, adapters: [adapter] });
      const systemctl = (args: string[]) => commands.run(["env", "XDG_RUNTIME_DIR=/run/user/1000", "DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus", "systemctl", "--user", ...args]);
      const invocation = async () => (await systemctl(["show", "t3code.service", "--property=InvocationID", "--value"])).stdout;
      expect((await systemctl(["restart", "t3code.service"])).code).toBe(0);
      const restarted = await invocation();
      delete env.T3CODE_THREAD_ID;
      const report = await apply(plan("linux", []), { home, adapters: [adapter] });
      expect(commands.state.systemd.running?.token).toBe(token);
      expect(await invocation()).toBe(restarted);
      expect(report.findings.map((item) => item.id)).not.toContain("t3:claude-token");
    });

    test.each([
      ["reload", { reloadFailures: 1 }],
      ["restart", { restartFailures: 1 }],
    ])("reports a failed %s and tries again on the next apply until T3 Code has the token, then leaves the service alone", async (_step, failures) => {
      const home = temp.make("home-");
      const { token, commands, adapter } = withToken(failures);
      const failed = await apply(plan("linux", []), { home, adapters: [adapter] });
      expect(commands.state.systemd.tokenInT3).toBe(false);
      expect(failed.findings.find((item) => item.id === "t3:claude-token")?.repair).toBe("human");
      expect(JSON.stringify(failed)).not.toContain(token);
      const retried = await apply(plan("linux", []), { home, adapters: [adapter] });
      expect(commands.state.systemd.tokenInT3).toBe(true);
      expect(retried.findings.map((item) => item.id)).not.toContain("t3:claude-token");
      const before = commands.calls.length;
      await apply(plan("linux", []), { home, adapters: [adapter] });
      expect(commands.calls.slice(before).filter((line) => line.includes("t3code.service"))).toEqual([]);
    });

    test("leaves a drop-in it cannot read alone, and says so", async () => {
      const home = temp.make("home-");
      const { token, commands, adapter } = withToken();
      const theirs = "[Service]\nEnvironmentFile=%h/.config/hedge/box-claude-token.env\n";
      mkdirSync(join(home, ".config/systemd/user/t3code.service.d"), { recursive: true });
      writeFileSync(join(home, dropInFile), theirs);
      chmodSync(join(home, dropInFile), 0o000);
      const report = await apply(plan("linux", []), { home, adapters: [adapter] });
      chmodSync(join(home, dropInFile), 0o600);
      expect(readFileSync(join(home, dropInFile), "utf8")).toBe(theirs);
      expect(existsSync(join(home, tokenFile))).toBe(false);
      expect(restarts(commands.calls)).toEqual([]);
      expect(report.findings.find((item) => item.id === "t3:claude-token")?.say).toContain("cannot read");
      expect(JSON.stringify(report)).not.toContain(token);
    });

    test.each([
      ["text it did not write", (path: string) => writeFileSync(path, "garbage")],
      ["a folder", (path: string) => (rmSync(path), mkdirSync(path))],
    ])("keeps a restart owed when its marker holds %s, and the next apply restarts T3 Code with the token", async (_what, spoil) => {
      const home = temp.make("home-");
      const { commands, adapter } = withToken({ reloadFailures: 1 });
      await apply(plan("linux", []), { home, adapters: [adapter] });
      expect(commands.state.systemd.tokenInT3).toBe(false);
      spoil(join(home, ".config/claude-env/restart-pending"));
      const report = await apply(plan("linux", []), { home, adapters: [adapter] });
      expect(commands.state.systemd.tokenInT3).toBe(true);
      expect(report.findings.map((item) => item.id)).not.toContain("t3:claude-token");
    });

    test("a dry run with the token writes nothing, restarts nothing, and says apply gives T3 Code the token", async () => {
      const home = temp.make("home-");
      const { token, commands, adapter } = withToken();
      const report = await apply(plan("linux", []), { home, adapters: [adapter], dryRun: true });
      expect(existsSync(join(home, ".config/claude-env"))).toBe(false);
      expect(existsSync(join(home, dropInFile))).toBe(false);
      expect(commands.calls.filter((line) => line.startsWith("systemctl --user") && !line.includes("show-environment"))).toEqual([]);
      expect(report.findings.find((item) => item.id === "t3:claude-token")?.repair).toBe("apply");
      expect(JSON.stringify(report)).not.toContain(token);
    });

    test("does not restart T3 Code when only T3 Code's port says the apply runs inside it", async () => {
      const home = temp.make("home-");
      const { commands, adapter } = withToken({}, { T3CODE_PORT: "3773" });
      const report = await apply(plan("linux", []), { home, adapters: [adapter] });
      expect(restarts(commands.calls)).toEqual([]);
      expect(report.findings.find((item) => item.id === "t3:claude-token")?.say).toContain("systemctl --user restart t3code.service");
    });

    test("leaves a drop-in with other content alone", async () => {
      const home = temp.make("home-");
      const { commands, adapter } = withToken();
      const theirs = "[Service]\nEnvironmentFile=%h/.config/hedge/box-claude-token.env\n";
      mkdirSync(join(home, ".config/systemd/user/t3code.service.d"), { recursive: true });
      writeFileSync(join(home, dropInFile), theirs);
      await apply(plan("linux", []), { home, adapters: [adapter] });
      expect(readFileSync(join(home, dropInFile), "utf8")).toBe(theirs);
      expect(existsSync(join(home, ".config/claude-env"))).toBe(false);
      expect(restarts(commands.calls)).toEqual([]);
    });

    test("changes nothing when the session has no token", async () => {
      const home = temp.make("home-");
      const { commands, adapter } = setup();
      await apply(plan("linux", []), { home, adapters: [adapter] });
      expect(existsSync(join(home, ".config/claude-env"))).toBe(false);
      expect(existsSync(join(home, dropInFile))).toBe(false);
      expect(restarts(commands.calls)).toEqual([]);
    });
  });

  test("reports a missing user manager with sudo's own reason, and the service stays absent", async () => {
    const home = temp.make("home-");
    const { commands, adapter } = setup({}, { service: "not installed", manager: false });
    const report = await apply(plan("linux", []), { home, adapters: [adapter] });
    expect(commands.state.service).toBe("not installed");
    expect(report.findings).toContainEqual({
      id: "t3:service",
      pack: "engine",
      say: "T3 Code cannot run as a service: systemd's user manager does not answer (systemctl --user). Hedge could not turn on lingering for octo: sudo -n loginctl enable-linger octo failed: sudo: a password is required. Run: sudo loginctl enable-linger octo, then run hedge apply. Without sudo, log in to this machine in a normal session, or install your system's systemd user-session support, then run hedge apply.",
      repair: "human",
    });
  });

  test("names why sudo refused lingering when it is not a password", async () => {
    const home = temp.make("home-");
    const { adapter } = setup({}, { service: "not installed", manager: false, sudoRefusal: "octo is not in the sudoers file.\n" });
    const report = await apply(plan("linux", []), { home, adapters: [adapter] });
    expect(report.findings.find((item) => item.id === "t3:service")?.say).toContain("sudo -n loginctl enable-linger octo failed: octo is not in the sudoers file.");
  });

  test("turns lingering on when the user manager does not answer, as over SSH on a cloud box with no session bus in its environment, and installs a service that answers", async () => {
    const home = temp.make("home-");
    const { commands, adapter } = setup({}, { service: "not installed", manager: false, sudo: true });
    const report = await apply(plan("linux", []), { home, adapters: [adapter] });
    const status = await commands.run(["env", "XDG_RUNTIME_DIR=/run/user/1000", "DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus", "t3", "service", "status"]);
    expect(status.stdout).toContain("Status: installed");
    expect(commands.state.systemd.running).toBeDefined();
    expect(report.findings.map((item) => item.id)).not.toContain("t3:service");
    expect(report.actions.map((action) => action.target)).toContain("t3 linger");
  });

  test("keeps the runtime folder and the bus address the session already has, and starts the service on that bus", async () => {
    const home = temp.make("home-");
    const bus = { runtime: "/run/user/7", address: "unix:path=/tmp/bus" };
    const { commands, adapter } = setup({}, { home, bus, service: "not installed", env: { XDG_RUNTIME_DIR: bus.runtime, DBUS_SESSION_BUS_ADDRESS: bus.address } });
    const report = await apply(plan("linux", []), { home, adapters: [adapter] });
    expect(commands.state.systemd.running).toBeDefined();
    expect(report.findings.map((item) => item.id)).not.toContain("t3:service");
  });

  test("does not touch the service on the Mac", async () => {
    const home = temp.make("home-");
    const { commands, adapter } = setup({}, { service: "not installed" });
    await apply(plan("darwin", []), { home, adapters: [adapter] });
    expect(commands.calls.filter((line) => line.startsWith("t3 service") || line.startsWith("systemctl"))).toEqual([]);
  });
});

describe("T3 adapter guards", () => {
  test("does nothing outside the user's home when no runner is injected", async () => {
    const home = temp.make("home-");
    const server = fakeServer();
    const report = await apply(plan("linux", base, [loop]), { home, adapters: [t3Adapter({ server: server.server })] });
    expect(report.actions).toEqual([]);
    expect(report.findings).toEqual([]);
    expect(server.calls).toEqual([]);
    expect(existsSync(join(home, ".t3"))).toBe(false);
  });

  test("doctor reports each missing piece and writes nothing", async () => {
    const home = temp.make("home-");
    const { server, commands, adapter } = setup({}, { t3: false, service: "not installed" });
    const report = await check(plan("darwin", base, [loop]), { home, adapters: [adapter], run: async () => 0 });
    const linux = await check(plan("linux", base, [loop]), { home, adapters: [adapter], run: async () => 0 });
    expect(report.ok).toBe(false);
    expect(report.findings).toEqual([
      { id: "t3:settings", pack: "engine", say: "T3 Code needs these settings: defaultThreadEnvMode, sidebarAutoSettleAfterDays, storageCleanup.", repair: "apply" },
      { id: `t3:project:${project}`, pack: "engine", say: `T3 Code needs the project ${project}.`, repair: "apply" },
    ]);
    expect(linux.findings.map((finding) => finding.id)).toEqual(["t3:cli", "t3:service", "t3:settings", `t3:project:${project}`]);
    expect(server.tags().filter((tag) => tag !== "server.getConfig" && tag !== "peerLinks.list" && !tag.startsWith("GET "))).toEqual([]);
    expect(commands.calls.filter((line) => line.includes("install") || line.includes("project add"))).toEqual([]);
    expect(existsSync(join(home, ".t3"))).toBe(false);
    expect(existsSync(join(home, ".config"))).toBe(false);
    expect(existsSync(join(home, ".local"))).toBe(false);
  });

  test("runs before the Jobs adapter in the engine", () => {
    expect(engineAdapters().map((adapter) => adapter.name)).toEqual(["fleet", "files", "config", "t3", "jobs", "identity"]);
  });
});
