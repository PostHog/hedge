import { readProviderInstances, settingsScopes, upsertProviderInstance, withT3Session, type T3SessionOptions } from "../../base/lib/t3/index.ts";
import { securityPool } from "./cli-proxy-balance.ts";

export type SecurityModelsContext = { print: (line: string) => void; session?: T3SessionOptions };

export const securityClaudeModels = ["claude-opus-5-5", "claude-fable-5-2", "claude-mythos-5-2"].map((model) => `${securityPool}/${model}`);

export async function securityModelsCommand(args: string[], context: SecurityModelsContext): Promise<number> {
  const [mode] = args;
  if (args.length !== 1 || (mode !== "bind" && mode !== "check")) return context.print("Usage: hedge security-models bind|check"), 2;
  return withT3Session(async (client) => {
    const claude = (await readProviderInstances(client)).claudeAgent ?? { driver: "claudeAgent" };
    const listed: unknown[] = Array.isArray(claude.config?.customModels) ? claude.config.customModels : [];
    const missing = securityClaudeModels.filter((model) => !listed.includes(model));
    if (!missing.length) return 0;
    if (mode === "check") return context.print(`T3's Claude does not offer ${missing.join(", ")}. Run hedge apply.`), 1;
    await upsertProviderInstance(client, "claudeAgent", { ...claude, config: { ...claude.config, customModels: [...listed, ...missing] } });
    context.print(`claudeAgent: T3 offers ${missing.join(", ")}, which only the security pool serves.`);
    return 0;
  }, { ...context.session, scopes: settingsScopes });
}
