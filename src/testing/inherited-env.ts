const inherited = /^(HEDGE_|FLEET_)|^CLAUDE_CONFIG_DIR$/;

export function dropInherited(env: Record<string, string | undefined>) {
  for (const name of Object.keys(env)) if (inherited.test(name)) delete env[name];
}
