type Env = Record<string, string | undefined>;

export function numberSetting(key: string, env: Env = Bun.env): number {
  return typed(key, "number", env) as number;
}

export function stringSetting(key: string, env: Env = Bun.env): string {
  return typed(key, "string", env) as string;
}

export function optionalStringSetting(key: string, env: Env = Bun.env): string | undefined {
  return resolvedSettings(env)[key] === undefined ? undefined : stringSetting(key, env);
}

function typed(key: string, type: "number" | "string", env: Env) {
  const value = resolvedSettings(env)[key];
  if (value === undefined) throw new Error(`setting ${key} is not declared by an enabled pack`);
  if (typeof value !== type) throw new Error(`setting ${key} is a ${typeof value}, not a ${type}`);
  return value;
}

export function resolvedSettings(env: Env = Bun.env): Record<string, unknown> {
  if (!env.HEDGE_SETTINGS) throw new Error("run this command as hedge <command>, so it gets your settings");
  return JSON.parse(env.HEDGE_SETTINGS);
}
