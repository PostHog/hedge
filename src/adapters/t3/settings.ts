import { join } from "node:path";
import type { Finding, Plan } from "../../pack/types.ts";
import type { AdapterResult } from "../../reconciler/apply.ts";
import { readFieldRecord, type FieldRecord } from "../provider-config/adapter.ts";
import { checkPath, get, isDocument, json, samePath, type Document, type Field } from "../provider-config/fields.ts";
import { readState, writeWithBackups, type Write } from "../provider-config/store.ts";
import { holds, isProjectProviderOverride, isProviderInstance, reconcileKeys, sameInstance, type Reconciled } from "./keys.ts";
import type { T3Rpc } from "./port.ts";

export const settingsTarget = ".t3/userdata/settings.json";
export const recordTarget = ".config/hedge/t3-settings.json";

type Options = { adopt: string[]; dryRun: boolean; outage: boolean; released?: (pack: string | undefined) => boolean; rpc?: T3Rpc };

const finding = (id: string, say: string, repair?: Finding["repair"]): Finding => ({ id, pack: "engine", say, ...(repair ? { repair } : {}) });

const instancesKey = "providerInstances.";

export function settingsFields(plan: Plan): Field[] {
  return plan.config.filter((entry) => entry.provider === "t3").map((entry) => {
    const path = entry.key.startsWith(instancesKey) ? ["providerInstances", entry.key.slice(instancesKey.length)] : [entry.key];
    return { path: checkPath(path, `t3 key ${entry.key}`), value: entry.value, pack: entry.pack };
  });
}

function underHome(field: Field, home: string): Field {
  const value = field.value as { config?: { binaryPath?: unknown } };
  const binary = isProviderInstance(field.path) ? value.config?.binaryPath : undefined;
  if (typeof binary !== "string" || !binary.startsWith("~/")) return field;
  return { ...field, value: { ...value, config: { ...value.config, binaryPath: join(home, binary.slice(2)) } } };
}

export async function readT3Settings(rpc: T3Rpc): Promise<Document> {
  return (await rpc.call<{ settings: Document }>("server.getConfig", {})).settings;
}

export async function hasHeldT3Settings(home: string, released: (pack: string | undefined) => boolean): Promise<boolean> {
  const previous = await readFieldRecord(home, recordTarget).catch(() => undefined);
  if (!previous) return true;
  return (previous[settingsTarget] ?? []).some((field) => released(field.pack));
}

export async function reconcileSettings(plan: Plan, home: string, options: Options): Promise<AdapterResult> {
  const result: AdapterResult = { actions: [], findings: [] };
  const previous = await readFieldRecord(home, recordTarget);
  const { record, write } = await reconcileSettingsFile(plan, home, previous[settingsTarget] ?? [], options, result);
  if (record.some((field) => isProviderInstance(field.path) && field.value === null && plan.packs.some((pack) => pack.name === field.pack && pack.origin?.trustClass === "third-party"))) {
    result.unconfirmed = true;
  }
  const next: FieldRecord = record.length ? { [settingsTarget]: record } : {};
  if (options.dryRun) {
    if (write) result.findings.push(finding(`t3:${settingsTarget}`, `${settingsTarget} needs an update: ${write.reason}.`, "apply"));
    return result;
  }
  const writes = write ? [write] : [];
  const recordBefore = await readState(home, recordTarget);
  const recordText = `${JSON.stringify(next, null, 2)}\n`;
  const recordChanged = recordBefore !== recordText && !(recordBefore === undefined && !Object.keys(next).length);
  await writeWithBackups(home, recordChanged ? [...writes, { target: recordTarget, before: recordBefore, after: recordText }] : writes);
  result.actions.push(...writes.map((write) => ({ target: write.target, operation: write.before === undefined ? ("create" as const) : ("replace" as const), reason: write.reason })));
  return result;
}

type Outcome = { record: Field[]; write?: Write & { reason: string } };

async function reconcileSettingsFile(plan: Plan, home: string, old: Field[], options: Options, result: AdapterResult): Promise<Outcome> {
  const fields = settingsFields(plan).map((field) => underHome(field, home));
  let before: string | undefined;
  let current: Document;
  try {
    before = await readState(home, settingsTarget);
    current = before === undefined ? {} : json.decode(before);
  } catch (error) {
    const held = old.some((field) => options.released?.(field.pack));
    if (held) result.failed = true;
    result.findings.push({ ...finding(`kept:${settingsTarget}`, `Kept ${settingsTarget} as it is: Hedge cannot read it (${(error as Error).message}). Fix the file, then run hedge apply.`, "human"), ...(held ? { todo: true as const } : {}) });
    return { record: old };
  }
  const adopt = options.adopt.includes(settingsTarget);
  if (options.rpc) {
    const effective = await readT3Settings(options.rpc);
    const merged = reconcileKeys(effectiveView(current, old, effective), old, fields, { adopt, outage: options.outage, ...(options.released ? { released: options.released } : {}), matches: holds });
    keptFinding(settingsTarget, merged, result);
    const refused = await throughServer(options.rpc, merged, effective, options.dryRun, result);
    const refusedReleased = (field: Field) =>
      merged.disabled.includes(field) ||
      (isProviderInstance(field.path) && old.some((item) => samePath(item.path, field.path) && options.released?.(item.pack)));
    if (refused.some(refusedReleased)) result.failed = true;
    const refusedInstance = (id: string) =>
      refused.some((field) => (isProviderInstance(field.path) && field.path[1] === id) || (isProjectProviderOverride(field.path) && field.path[3] === id));
    const retained = merged.record.flatMap((field) => {
      if (isProviderInstance(field.path) ? !refusedInstance(field.path[1]!) : !refused.some((item) => samePath(item.path, field.path))) return [field];
      return isProviderInstance(field.path) ? old.filter((item) => samePath(item.path, field.path)) : heldBefore(field, effective);
    });
    const retryDisabled = old.filter(
      (item) =>
        isProviderInstance(item.path) &&
        refusedInstance(item.path[1]!) &&
        !retained.some((field) => samePath(field.path, item.path)),
    );
    return { record: [...retained, ...retryDisabled] };
  }
  const merged = reconcileKeys(current, old, fields, { adopt, outage: options.outage, ...(options.released ? { released: options.released } : {}) });
  keptFinding(settingsTarget, merged, result);
  const reason = [merged.changed.length ? `set ${merged.changed.join(", ")}` : "", merged.removed.length ? `remove ${merged.removed.join(", ")}` : ""].filter(Boolean).join("; ");
  return { record: merged.record, ...(reason ? { write: { target: settingsTarget, before, after: json.encode(merged.document), reason } } : {}) };
}

function effectiveView(file: Document, old: Field[], effective: Document): Document {
  const keys = new Set([...Object.keys(file), ...old.map((field) => field.path[0]!), ...("projectSettingsOverrides" in effective ? ["projectSettingsOverrides"] : [])]);
  return Object.fromEntries([...keys].map((key) => [key, key in effective ? effective[key] : file[key]]).filter(([, value]) => value !== undefined));
}

const name = (field: Field) => field.path.join(".");
const instanceId = (field: Field) => field.path[1]!;

function heldBefore(field: Field, effective: Document): Field[] {
  const value = get(effective, field.path);
  return value === undefined ? [] : [{ ...field, value }];
}

function keptFinding(target: string, merged: Reconciled, result: AdapterResult) {
  if (merged.kept.length) result.findings.push(finding(`kept:${target}`, `Kept your ${merged.kept.join(", ")} in ${target}. Run hedge apply --adopt ${target} to take Hedge's value.`));
}

const takes = (field: Field, actual: unknown) => (isProviderInstance(field.path) ? sameInstance : holds)(actual, field.value);

async function throughServer(rpc: T3Rpc, merged: Reconciled, effective: Document, dryRun: boolean, result: AdapterResult): Promise<Field[]> {
  if (merged.removed.length) result.findings.push(finding("t3:dropped", `Hedge no longer sets ${merged.removed.join(", ")} in T3 Code. T3 Code keeps the current value; change it in T3 Code's settings if you like.`));
  const changed = merged.applied.filter((field) => !takes(field, get(effective, field.path)));
  if (dryRun) {
    if (changed.length) result.findings.push(finding("t3:settings", `T3 Code needs these settings: ${changed.map(name).join(", ")}.`, "apply"));
    return [];
  }
  if (!changed.length) return [];
  const patch = changed.filter((field) => !isProviderInstance(field.path) && !isProjectProviderOverride(field.path));
  const projectOverrides = changed.filter((field) => isProjectProviderOverride(field.path));
  const sent: Field[] = [];
  let failure: unknown;
  try {
    if (patch.length) {
      await rpc.call("server.updateSettings", { patch: Object.fromEntries(patch.map((field) => [name(field), field.value])) });
      sent.push(...patch);
    }
    if (projectOverrides.length) {
      const updated = isDocument(merged.document.projectSettingsOverrides) ? merged.document.projectSettingsOverrides : {};
      const ids = [...new Set(projectOverrides.map((field) => field.path[1]!))];
      await rpc.call("server.updateSettings", { patch: { projectSettingsOverrides: Object.fromEntries(ids.map((projectId) => [projectId, updated[projectId]])) } });
      sent.push(...projectOverrides);
    }
    for (const field of changed.filter((item) => isProviderInstance(item.path))) {
      await upsertInstance(rpc, instanceId(field), field.value);
      sent.push(field);
    }
  } catch (error) {
    failure = error;
  }
  let lost: unknown;
  const after = await readT3Settings(rpc).catch((error: unknown) => {
    lost = error;
    return undefined;
  });
  const refused = changed.filter((field) => (after ? !takes(field, get(after, field.path)) : !sent.includes(field) || merged.disabled.includes(field)));
  const taken = changed.filter((field) => !refused.includes(field));
  if (taken.length) result.actions.push({ target: "t3 settings", operation: "replace", reason: `set ${taken.map(name).join(", ")}` });
  if (refused.length) result.findings.push(finding("t3:settings", `T3 Code did not take ${refused.map(name).join(", ")}. Run hedge apply again; if it stays, set it in T3 Code's settings.`, "apply"));
  if (failure !== undefined || lost !== undefined) {
    result.failed = true;
    result.findings.push(finding("t3:server", failure !== undefined ? `T3 Code refused a settings write (${(failure as Error).message}). Run hedge apply again.` : `Hedge could not read back the settings T3 Code took (${(lost as Error).message}). Run hedge apply again.`, "apply"));
  }
  return refused;
}

async function upsertInstance(rpc: T3Rpc, instanceId: string, instance: unknown) {
  await rpc.call("server.updateSettings", { patch: {}, providerInstanceMutation: { operation: "upsert", instanceId, instance } });
}
