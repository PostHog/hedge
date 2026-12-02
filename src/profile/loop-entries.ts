export const loopsSetting = "orchestration.loops";
export const digestProjectSetting = "orchestration.digestProject";

const oldLoopProject = "orchestration.loopProject";
const oldLoopFields: Record<string, string> = {
  [oldLoopProject]: "project",
  "orchestration.qualityArea": "qualityArea",
  "orchestration.criticalPaths": "criticalPaths",
  "orchestration.signalSource": "signalSource",
};

export function withLoopEntries(settings: Record<string, unknown>): Record<string, unknown> {
  const old = Object.keys(oldLoopFields).filter((key) => Object.hasOwn(settings, key));
  if (!old.length) return settings;
  const kept = Object.fromEntries(Object.entries(settings).filter(([key]) => !old.includes(key)));
  const entry = Object.fromEntries(old.flatMap((key) => (typeof settings[key] === "string" ? [[oldLoopFields[key]!, settings[key]]] : [])));
  const project = settings[oldLoopProject];
  return {
    ...kept,
    ...(kept[loopsSetting] === undefined && entry.project !== undefined && entry.qualityArea !== undefined ? { [loopsSetting]: [entry] } : {}),
    ...(kept[digestProjectSetting] === undefined && typeof project === "string" ? { [digestProjectSetting]: project } : {}),
  };
}

export function withoutDerivedLoopEntries(answers: Record<string, unknown>, saved: Record<string, unknown>): Record<string, unknown> {
  const derived = withLoopEntries(saved);
  return Object.fromEntries(Object.entries(answers).filter(([key, value]) => Object.hasOwn(saved, key) || !Bun.deepEquals(value, derived[key])));
}
