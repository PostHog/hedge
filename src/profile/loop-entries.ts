export const loopsSetting = "orchestration.loops";
export const digestProjectSetting = "orchestration.digestProject";

const oldLoopProject = "orchestration.loopProject";
const oldLoopFields: Record<string, string> = {
  [oldLoopProject]: "project",
  "orchestration.qualityArea": "qualityArea",
  "orchestration.criticalPaths": "criticalPaths",
  "orchestration.signalSource": "signalSource",
};

export const oldLoopValues = (settings: Record<string, unknown>, declared: string[]) =>
  Object.keys(oldLoopFields).flatMap((key) => (typeof settings[key] === "string" && !declared.includes(key) ? [[key, settings[key]] as const] : []));

export function withLoopEntries(settings: Record<string, unknown>, declared: string[]): Record<string, unknown> {
  const old = Object.keys(oldLoopFields).filter((key) => Object.hasOwn(settings, key) && !declared.includes(key));
  if (!old.length) return settings;
  const kept = Object.fromEntries(Object.entries(settings).filter(([key]) => !old.includes(key)));
  const entry = Object.fromEntries(old.flatMap((key) => (typeof settings[key] === "string" ? [[oldLoopFields[key]!, settings[key]]] : [])));
  const project = settings[oldLoopProject];
  return {
    ...kept,
    ...(kept[loopsSetting] === undefined && entry.project !== undefined && entry.qualityArea !== undefined ? { [loopsSetting]: [entry] } : {}),
    ...(kept[digestProjectSetting] === undefined && old.includes(oldLoopProject) && typeof project === "string" ? { [digestProjectSetting]: project } : {}),
  };
}
