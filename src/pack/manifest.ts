import { readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { entriesProblem } from "./entries.ts";
import { recordPack } from "./register.ts";
import { isRowProvider, isT3Slug } from "./t3-slug.ts";
import { handlerSeams, needValues, weekdays, type EntryField, type LoadedPack, type ModelRow, type PackManifest, type Weekday, type Workflow } from "./types.ts";

export class PackError extends Error {}

const settingTypes = ["string", "number", "boolean", "choice", "entries"];
export const packName = /^[a-z][a-z0-9-]*$/;
export const sourceName = /^[a-z0-9][a-z0-9-]*$/;

/** Settings the engine reads, which any pack may declare to set their default. */
export const engineSettings = ["identity.signer", "context.repo", "context.path"];

export async function loadPacks(sourceDir: string): Promise<LoadedPack[]> {
  const root = join(sourceDir, "packs");
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  const dirs = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  const packs: LoadedPack[] = [];
  for (const name of dirs) {
    const dir = join(root, name);
    const loaded = await loadPack(dir);
    if (!loaded) continue;
    if (loaded.manifest.name !== name) throw new PackError(`${loaded.path}: name ${loaded.manifest.name} does not match its directory ${name}`);
    packs.push({ manifest: loaded.manifest, dir, ...(loaded.code ? { code: loaded.code } : {}) });
  }
  return packs;
}

async function loadPack(dir: string) {
  const json = join(dir, "pack.json");
  const ts = join(dir, "pack.ts");
  const [hasJson, hasTs] = await Promise.all([Bun.file(json).exists(), Bun.file(ts).exists()]);
  if (hasJson && hasTs) throw new PackError(`${dir}: has both pack.json and pack.ts; keep one`);
  if (hasJson) {
    const manifest = parseManifest(await Bun.file(json).json(), json);
    if (manifest.served) throw new PackError(`${json}: served services need a pack.ts, because their credential is code`);
    return { path: json, manifest };
  }
  if (!hasTs) return undefined;
  const recorded = await record(ts);
  return { path: ts, manifest: parseManifest(recorded.manifest, ts), code: recorded.code };
}

async function record(path: string) {
  try {
    return recordPack((await import(resolve(path))).default);
  } catch (error) {
    throw new PackError(`${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function parseManifest(raw: unknown, where: string): PackManifest {
  const fail = (message: string): never => {
    throw new PackError(`${where}: ${message}`);
  };
  if (!isRecord(raw)) return fail("not a JSON object");
  if (raw.schema !== 1) return fail(`unknown schema ${String(raw.schema)}`);
  if (typeof raw.name !== "string" || !packName.test(raw.name)) return fail("name must be lowercase words joined by dashes");
  if (raw.name === "profile") return fail("profile is reserved by the engine");
  if (raw.title !== undefined && !filled(raw.title)) return fail("title must be the name people read");
  if (typeof raw.summary !== "string" || raw.summary === "") return fail("summary must be one plain sentence");
  for (const field of ["aliases", "settingPrefixes", "requires", "guides", "skills", "config", "settings", "workflows", "jobs", "human", "steps", "checks", "files", "codexRules", "t3ProjectScripts", "handlers", "served"]) {
    if (raw[field] !== undefined && !Array.isArray(raw[field])) fail(`${field} must be a list`);
  }
  checkShapes(raw, fail);
  const manifest = raw as PackManifest;
  checkSettings(manifest, fail);
  checkWorkflows(manifest, fail);
  return manifest;
}

const oses = ["darwin", "linux"];
const roles = ["mac", "devbox", "linux", "hub", "solo"];
const intervals = ["5m", "15m", "1h", "1d", "1w", "always"];
const runtimeModes = ["full-access", "auto", "approval-required"];
const providers = ["claude", "codex", "t3"];
const plans = ["claude", "codex", "both"];
const efforts = ["low", "medium", "high", "xhigh", "max"];

function scopeProblem(item: Record<string, unknown>) {
  if (item.on !== undefined && !isListOf(item.on, oses)) return "on must list darwin or linux";
  if (item.roles !== undefined && !isListOf(item.roles, roles)) return "roles must list mac, devbox, linux, hub, or solo";
  if (item.oncePerHedge !== undefined && typeof item.oncePerHedge !== "boolean") return "oncePerHedge must be true or false";
  if (item.oncePerFleet !== undefined && typeof item.oncePerFleet !== "boolean") return "oncePerFleet must be true or false";
  if (item.notOnHub !== undefined && typeof item.notOnHub !== "boolean") return "notOnHub must be true or false";
  if (item.besideHub !== undefined && typeof item.besideHub !== "boolean") return "besideHub must be true or false";
  if (item.whenServed !== undefined && !(typeof item.whenServed === "string" && /^[a-z0-9-]+\/[a-z0-9.-]+$/.test(item.whenServed))) return "whenServed must name a served service as pack/id";
  if (item.plans !== undefined && !isListOf(item.plans, plans)) return "plans must list claude, codex, or both";
  if (item.workflow !== undefined && typeof item.workflow !== "string") return "workflow must be an id";
  if (item.unless !== undefined && !isStrings(item.unless)) return "unless must list workflow ids";
  return undefined;
}

/** What is wrong with a config entry from a pack or a profile's overrides, or undefined when it is sound. */
const t3ProjectKeys = ["projectSettingsOverrides", "projectScriptOverrides"];
const filled = (value: unknown) => typeof value === "string" && value.trim().length > 0;

export function configEntryProblem(item: unknown) {
  if (!isRecord(item)) return "must be an object";
  if (!providers.includes(item.provider as string) || typeof item.key !== "string") return "needs a provider and a key";
  if (item.provider === "t3" && t3ProjectKeys.includes(item.key)) return "T3 project settings hold Hedge's worktree scripts, so set those with t3ProjectScripts";
  if (item.provider === "claude" && item.key === "mcpServers") return "a Claude MCP server key names one server, such as mcpServers.<name>";
  if (item.provider === "claude" && item.key.startsWith("mcpServers.") && !isRecord(item.value)) return 'a Claude MCP server must be an object, such as { "type": "stdio", "command": ... }';
  if (item.provider === "t3" && item.key.startsWith("providerInstances")) return providerInstanceProblem(item.key, item.value) ?? scopeProblem(item);
  return scopeProblem(item);
}

const slugRule = "a letter, then letters, digits, - or _, 64 at most";
const instanceFields = ["driver", "enabled", "config"];


function providerInstanceProblem(key: string, value: unknown) {
  if (key === "providerInstances") return "declare one providerInstances.<id> entry per instance, not the whole providerInstances key";
  const id = key.match(/^providerInstances\.(.+)$/)?.[1];
  if (!isT3Slug(id)) return `a T3 provider instance key names one instance, such as providerInstances.<id>, and the id is ${slugRule}`;
  if (id === "claudeAgent") return "Hedge's Claude recovery binds the claudeAgent instance, so give this instance another id";
  if (id === "claude" || id === "codex") return "a model row's provider claude or codex always means T3's claudeAgent or codex instance, so give this instance another id";
  if (!isRecord(value) || !isT3Slug(value.driver) || typeof value.enabled !== "boolean") return `a T3 provider instance needs a driver and enabled, such as { "driver": "antigravity", "enabled": true }, and the driver is ${slugRule}`;
  if (value.driver === "claudeAgent") return "Hedge's Claude recovery owns Claude in T3, so a pack instance takes another driver than claudeAgent";
  if (value.config !== undefined && !(isRecord(value.config) && filled(value.config.binaryPath))) return "config must be an object with a binaryPath that is a path";
  if (Object.keys(value).some((field) => !instanceFields.includes(field)) || (isRecord(value.config) && Object.keys(value.config).some((field) => field !== "binaryPath"))) return "a T3 provider instance holds only driver, enabled and config, and its config only binaryPath, because T3 rewrites or redacts the rest";
  return undefined;
}

/** Checks every nested item's shape before the manifest is trusted as a PackManifest. */
function checkShapes(raw: Record<string, unknown>, fail: (message: string) => never) {
  const need = (ok: boolean, message: string) => {
    if (!ok) fail(message);
  };
  const each = (field: string, check: (item: Record<string, unknown>, label: string) => void) => {
    ((raw[field] as unknown[] | undefined) ?? []).forEach((item, index) => {
      if (!isRecord(item)) return fail(`${field}[${index}] must be an object`);
      const name = typeof item.id === "string" ? item.id : typeof item.key === "string" ? item.key : typeof item.seam === "string" ? item.seam : `[${index}]`;
      check(item, `${field} ${name}`);
    });
  };
  const listed = (field: string) => (Array.isArray(raw[field]) ? (raw[field] as Array<Record<string, unknown>>) : []);
  const waitsWithin = (item: Record<string, unknown>, label: string, orCheck = false) => {
    const human = listed("human").find((step) => step.id === item.after);
    const check = orCheck && !human ? listed("checks").find((step) => step.id === item.after) : undefined;
    const waited = human ?? check;
    need(item.after === undefined || (typeof item.after === "string" && waited !== undefined), `${label}: after must name a human step${orCheck ? " or a check" : ""} of this pack`);
    for (const scope of ["on", "roles", "notOnHub", "besideHub", "plans", "workflow"]) {
      const wider = scope === "notOnHub" || scope === "besideHub" ? waited?.[scope] === true && item[scope] !== true && !(scope === "notOnHub" && item.besideHub === true) : waited?.[scope] !== undefined && (Array.isArray(waited[scope]) ? !(Array.isArray(item[scope]) && (item[scope] as unknown[]).every((value) => (waited[scope] as unknown[]).includes(value))) : item[scope] !== waited[scope]);
      need(!wider, `${label}: runs where its ${check ? "check" : "human step"} ${String(item.after)} does not; give it the same ${scope}`);
    }
  };
  const filters = (item: Record<string, unknown>, label: string) => {
    const problem = scopeProblem(item);
    if (problem) fail(`${label}: ${problem}`);
  };
  for (const field of ["requires", "skills"]) need(raw[field] === undefined || isStrings(raw[field]), `${field} must list names`);
  for (const name of isStrings(raw.requires) ? raw.requires : []) need(packName.test(name), `requires ${JSON.stringify(name)}: must be a pack name in lowercase words joined by dashes`);
  need(raw.onSite === undefined || raw.onSite === false, "onSite must be false when set");
  need(raw.settingPrefixes === undefined || (isStrings(raw.settingPrefixes) && raw.settingPrefixes.every((prefix) => packName.test(prefix))), "settingPrefixes must list pack names");
  each("aliases", (item, label) => {
    need(typeof item.name === "string" && packName.test(item.name) && item.name !== raw.name, `aliases ${String(item.name)}: name must be another pack name in lowercase words joined by dashes`);
    need(isStrings(item.workflows), `${label}: workflows must list the old pack's workflow ids`);
  });
  need(raw.subcommands === undefined || (isRecord(raw.subcommands) && Object.values(raw.subcommands).every((words) => isStrings(words) && words.every((word) => /^[a-z][a-z-]{0,23}$/.test(word)))), "subcommands must map each command to its lowercase first words");
  need(raw.instructions === undefined || typeof raw.instructions === "string", "instructions must be a path");
  need(raw.profileOrg === undefined || (typeof raw.profileOrg === "string" && /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/.test(raw.profileOrg)), "profileOrg must be a GitHub org name");
  each("guides", (item, label) => {
    need(typeof item.guide === "string" && packName.test(item.guide), `${label}: guide must be lowercase words joined by dashes`);
    need(typeof item.path === "string", `${label}: path must be a path`);
    need(item.section === undefined || typeof item.section === "string", `${label}: section must be text`);
  });
  each("config", (item, label) => {
    const problem = configEntryProblem(item);
    if (problem) fail(`${label}: ${problem}`);
    waitsWithin(item, label, item.provider !== "t3");
  });
  each("served", (item, label) => {
    need(typeof item.id === "string" && Number.isInteger(item.port) && typeof item.health === "string", `${label}: needs an id, a port, and a health path`);
    need(item.notOnHub === undefined, `${label}: a served service runs on the hub, so it takes no notOnHub`);
    need(item.besideHub === undefined, `${label}: a served service runs on the hub, so it takes no besideHub`);
    waitsWithin(item, label);
    filters(item, label);
  });
  each("settings", (item, label) => {
    need(typeof item.key === "string" && typeof item.question === "string", `${label}: needs a key and a question`);
    const choices = item.choices;
    need(choices === undefined || (Array.isArray(choices) && choices.every((choice) => isRecord(choice) && isValue(choice.value) && typeof choice.label === "string")), `${label}: choices must list a value and a label each`);
    const fields = item.fields;
    need(item.type !== "entries" || (Array.isArray(fields) && fields.length > 0 && fields.every((field) => isRecord(field) && filled(field.key) && typeof field.question === "string" && [undefined, true].includes(field.optional as true) && [undefined, true].includes(field.unique as true) && (field.fallback === undefined || filled(field.fallback)))), `${label}: an entries setting needs fields, each with a key and a question, and optional, unique and fallback only as true, true and a setting key`);
    need(fields === undefined || item.type === "entries", `${label}: only an entries setting has fields`);
    const fits = (value: unknown) => (item.type === "choice" ? ((choices as Array<{ value: unknown }> | undefined) ?? []).some((choice) => choice.value === value) : item.type === "entries" ? !entriesProblem({ key: String(item.key), fields: fields as EntryField[] }, value) : typeof value === item.type);
    need(item.default === undefined || fits(item.default), `${label}: default does not fit type ${String(item.type)}`);
    const zones = item.defaultByTimeZone;
    need(zones === undefined || (isRecord(zones) && Object.values(zones).every(fits)), `${label}: defaultByTimeZone must map time-zone prefixes to values that fit type ${String(item.type)}`);
    need(zones === undefined || item.ask === "setup", `${label}: defaultByTimeZone needs ask setup, because only setup reads it`);
    const context = item.fromContext;
    need(context === undefined || (item.type === "string" && isRecord(context) && typeof context.value === "string" && (context.unlessSet === undefined || filled(context.unlessSet))), `${label}: fromContext needs type string, a value, and an optional unlessSet key`);
  });
  each("workflows", (item, label) => {
    need(typeof item.name === "string" && typeof item.sentence === "string", `${label}: needs a name and a sentence`);
    need(item.needs === undefined || isStrings(item.needs), `${label}: needs must list needs`);
    need(item.requires === undefined || isStrings(item.requires), `${label}: requires must list workflow ids`);
    need(item.yields === undefined || isStrings(item.yields), `${label}: yields must list workflow ids`);
    need(item.settings === undefined || isStrings(item.settings), `${label}: settings must list keys`);
    need(item.offUntilSet === undefined || (isStrings(item.offUntilSet) && item.offUntilSet.every((key) => (item.settings as string[] | undefined)?.includes(key))), `${label}: offUntilSet must list keys of its own settings`);
    need(item.instructions === undefined || typeof item.instructions === "string", `${label}: instructions must be a path`);
  });
  each("jobs", (item, label) => {
    need(typeof item.id === "string" && isStrings(item.command), `${label}: needs an id and a command list`);
    need(!String(item.id).includes(":"), `${label}: a job id has no colon, which Hedge adds to name each entry's task`);
    need(item.runner === undefined || item.runner === "os" || item.runner === "t3", `${label}: runner must be os or t3`);
    const schedule = isRecord(item.schedule) ? item.schedule : undefined;
    need(intervals.includes(schedule?.every as string), `${label}: schedule.every must be 5m, 15m, 1h, 1d, 1w, or always`);
    need(schedule?.every === "1w" ? weekdays.includes(schedule.weekday as Weekday) : schedule?.weekday === undefined, `${label}: schedule.weekday names the day of a 1w job, such as monday, and only a 1w job has one`);
    need(schedule?.every !== "1w" || item.runner === "t3", `${label}: a job that runs every 1w runs on t3`);
    need(schedule?.at === undefined || /^([01]\d|2[0-3]):[0-5]\d$/.test(String(schedule.at)), `${label}: schedule.at must be HH:MM`);
    need(schedule?.every !== "always" || schedule.at === undefined, `${label}: a job that runs always has no schedule.at`);
    need(schedule?.every !== "always" || (item.runner !== "t3" && item.task === undefined), `${label}: a job that runs always runs on the machine, not on t3`);
    waitsWithin(item, label);
    filters(item, label);
    if (item.task === undefined) return;
    const task = isRecord(item.task) ? item.task : fail(`${label}: task must be an object`);
    need(["prompt", "projectSetting", "modelRole"].every((key) => typeof task[key] === "string"), `${label}: task needs a prompt, a projectSetting, and a modelRole`);
    need(task.workspaceStrategy === "worktree", `${label}: task.workspaceStrategy must be worktree`);
    need(runtimeModes.includes(task.runtimeMode as string), `${label}: task.runtimeMode must be full-access, auto, or approval-required`);
    need(task.id === undefined && task.schedule === undefined, `${label}: the job's id and schedule are the task's; drop task.id and task.schedule`);
  });
  each("files", (item, label) => {
    need(typeof item.path === "string" && typeof item.target === "string", `${label}: needs a path and a target`);
    filters(item, label);
  });
  each("codexRules", (item, label) => {
    need(typeof item.path === "string", `${label}: needs a path`);
    filters(item, label);
  });
  checkModels(raw.models, fail);
  each("human", (item, label) => {
    need(typeof item.id === "string" && typeof item.say === "string" && isStrings(item.probe), `${label}: needs an id, a say, and a probe list`);
    need(item.command === undefined || typeof item.command === "string", `${label}: command must be text`);
    need(item.interactive === undefined || item.interactive === true, `${label}: interactive must be true when set`);
    need(item.interactive === undefined || item.command !== undefined, `${label}: interactive needs a command to run`);
    need(item.repair === undefined || isStrings(item.repair), `${label}: repair must be a command list`);
    need(item.undo === undefined || filled(item.undo), `${label}: undo must say what a person does`);
    need(item.left === undefined || (isStrings(item.left) && item.left.length > 0), `${label}: left must be a command list`);
    need(item.left === undefined || item.undo !== undefined, `${label}: left needs an undo`);
    filters(item, label);
  });
  each("steps", (item, label) => {
    need(typeof item.id === "string" && isStrings(item.run), `${label}: needs an id and a run list`);
    need(item.check === undefined || isStrings(item.check), `${label}: check must be a command list`);
    need(item.undo === undefined || (isStrings(item.undo) && item.undo.length > 0), `${label}: undo must be a command list`);
    need(item.undo === undefined || (isStrings(item.check) && item.check.length > 0), `${label}: undo needs a check`);
    need(item.left === undefined || (isStrings(item.left) && item.left.length > 0), `${label}: left must be a command list`);
    need(item.left === undefined || item.undo !== undefined, `${label}: left needs an undo`);
    const steps = ((raw.steps as unknown[]) ?? []).filter(isRecord);
    const twins = steps.filter((other) => other.id === item.id);
    need(twins.length === 1 || twins.every((other) => other.undo === undefined), `${label}: a step with an undo needs an id no other step of the pack uses`);
    waitsWithin(item, label);
    filters(item, label);
  });
  each("t3ProjectScripts", (item, label) => {
    need(item.projectSetting === undefined || filled(item.projectSetting), `${label}: projectSetting must name a setting`);
    need(typeof item.id === "string" && filled(item.name) && filled(item.command) && isStrings(item.projects) && (item.projects.length > 0 || item.projectSetting !== undefined), `${label}: needs an id, a name, a command, and projects or a projectSetting`);
    need(packName.test(item.id as string), `${label}: id must be lowercase words joined by dashes`);
    need((item.projects as string[]).every((path) => path.startsWith("/") || path.startsWith("~/")), `${label}: each project must be an absolute path or start with ~/`);
    filters(item, label);
  });
  each("handlers", (item, label) => {
    need((handlerSeams as readonly unknown[]).includes(item.seam), `${label}: seam must be one of ${handlerSeams.join(", ")}`);
    need(filled(item.path), `${label}: needs a path`);
    if (item.seam !== "pr-command") need(item.subcommands === undefined, `${label}: only a pr-command handler takes subcommands`);
    else {
      need(isStrings(item.subcommands) && item.subcommands.length > 0, `${label}: needs subcommands, the hedge pr words it runs`);
      need((item.subcommands as string[]).every((word) => packName.test(word)), `${label}: each subcommand must be lowercase words joined by dashes`);
    }
    filters(item, label);
  });
  each("checks", (item, label) => {
    need(typeof item.id === "string" && isStrings(item.run) && typeof item.say === "string", `${label}: needs an id, a run list, and a say`);
    need(item.todo === undefined || filled(item.todo), `${label}: todo must say what the person does`);
    filters(item, label);
  });
}

function checkModels(models: unknown, fail: (message: string) => never) {
  if (models === undefined) return;
  if (!isRecord(models) || !Object.keys(models).every((plan) => plans.includes(plan))) fail("models must map claude, codex, or both to rows");
  for (const [plan, rows] of Object.entries(models as Record<string, unknown>)) {
    if (!Array.isArray(rows)) fail(`models ${plan} must list rows`);
    const roles = new Set<string>();
    for (const row of rows as unknown[]) {
      if (!isModelRow(row)) fail(`models ${plan}: each row needs a role, work, a provider that names a T3 provider instance (claude, not claudeAgent), a model, and an effort`);
      const { role } = row as ModelRow;
      if (roles.has(role)) fail(`models ${plan}: role ${role} is listed twice`);
      roles.add(role);
    }
  }
}

export function isModelRow(row: unknown): row is ModelRow {
  return isRecord(row) && ["role", "work", "model"].every((key) => typeof row[key] === "string") && isRowProvider(row.provider) && efforts.includes(row.effort as string)
    && (row.serviceTier === undefined || (typeof row.serviceTier === "string" && row.serviceTier !== ""));
}

function checkSettings(manifest: PackManifest, fail: (message: string) => never) {
  const prefixes = [manifest.name, ...(manifest.aliases ?? []).map((alias) => alias.name), ...(manifest.settingPrefixes ?? [])];
  for (const setting of manifest.settings ?? []) {
    if (!prefixes.some((prefix) => setting.key?.startsWith(`${prefix}.`)) && !engineSettings.includes(setting.key)) fail(`setting ${setting.key} must start with ${prefixes.map((prefix) => `${prefix}.`).join(" or ")}`);
    if (!settingTypes.includes(setting.type)) fail(`setting ${setting.key} has unknown type ${setting.type}`);
    if (setting.type === "choice" && !setting.choices?.length) fail(`setting ${setting.key} is a choice without choices`);
  }
}

function checkWorkflows(manifest: PackManifest, fail: (message: string) => never) {
  const ids = new Set<string>();
  for (const workflow of manifest.workflows ?? []) {
    if (typeof workflow.id !== "string" || typeof workflow.default !== "boolean") fail("each workflow needs an id and a boolean default");
    if (ids.has(workflow.id)) fail(`workflow ${workflow.id} is declared twice`);
    ids.add(workflow.id);
    for (const need of workflow.needs ?? []) {
      if (!(needValues as readonly string[]).includes(need)) fail(`workflow ${workflow.id} has unknown need ${need}`);
    }
  }
  checkYields(manifest.workflows ?? [], fail);
  for (const alias of manifest.aliases ?? []) {
    const unknown = alias.workflows.find((id) => !ids.has(id));
    if (unknown) fail(`alias ${alias.name} names unknown workflow ${unknown}`);
  }
  const tied = { jobs: manifest.jobs, human: manifest.human, steps: manifest.steps, checks: manifest.checks, config: manifest.config, files: manifest.files, codexRules: manifest.codexRules, t3ProjectScripts: manifest.t3ProjectScripts, handlers: manifest.handlers, served: manifest.served };
  for (const [field, items] of Object.entries(tied)) {
    for (const item of items ?? []) {
      const label = "id" in item ? item.id : "key" in item ? item.key : "seam" in item ? item.seam : "target" in item ? item.target : item.path;
      if (item.workflow !== undefined && !ids.has(item.workflow)) fail(`${field} ${label} names unknown workflow ${item.workflow}`);
    }
  }
  for (const job of manifest.jobs ?? []) {
    if (job.runner === "t3" && !job.task) fail(`job ${job.id} runs on t3 but has no task`);
  }
  const seams = manifest.handlers?.map((handler) => handler.seam) ?? [];
  const twice = seams.find((seam, index) => seams.indexOf(seam) !== index);
  if (twice) fail(`handlers ${twice} is declared twice`);
}

/** A workflow yields only to a workflow of its own pack, so the engine can order yields before it resolves them. A cycle, or a yield to a workflow that needs the yielder, would turn both off. */
function checkYields(workflows: Workflow[], fail: (message: string) => never) {
  const ids = new Set(workflows.map((workflow) => workflow.id));
  const requires = new Map(workflows.map((workflow) => [workflow.id, workflow.requires ?? []]));
  const yields = new Map(workflows.map((workflow) => [workflow.id, workflow.yields ?? []]));
  for (const workflow of workflows) {
    for (const id of workflow.yields ?? []) {
      if (id === workflow.id) fail(`workflow ${workflow.id} yields to itself`);
      if (!ids.has(id)) fail(`workflow ${workflow.id} yields to unknown workflow ${id}`);
      if (pathFrom(requires, id, workflow.id)) fail(`workflow ${workflow.id} yields to ${id}, which needs ${workflow.id}`);
    }
  }
  for (const workflow of workflows) {
    const cycle = pathFrom(yields, workflow.id, workflow.id);
    if (cycle) fail(`workflows yield in a cycle: ${cycle.join(", ")}`);
  }
}

/** The ids from one workflow to another along the edges, or undefined when there is no path. */
function pathFrom(edges: Map<string, string[]>, from: string, to: string, path: string[] = [from], seen = new Set<string>()): string[] | undefined {
  for (const next of edges.get(from) ?? []) {
    if (next === to) return [...path, next];
    if (seen.has(next)) continue;
    seen.add(next);
    const found = pathFrom(edges, next, to, [...path, next], seen);
    if (found) return found;
  }
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStrings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isListOf(value: unknown, allowed: string[]) {
  return isStrings(value) && value.every((item) => allowed.includes(item));
}

function isValue(value: unknown) {
  return ["string", "number", "boolean"].includes(typeof value);
}
