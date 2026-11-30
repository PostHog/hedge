import { withT3Session, type T3Client } from "../../base/lib/t3/index.ts";

type ProviderSnapshot = { instanceId: string; driver: string; installed: boolean; auth: { status: "authenticated" | "unauthenticated" | "unknown" } };

const signedIn = 0;
const instanceMissing = 1;
const usage = 2;
const waitsForPerson = 4;
const antigravity = "antigravity";

export async function antigravitySignIn(client: Pick<T3Client, "call">): Promise<number> {
  const { providers } = await client.call<{ providers: ProviderSnapshot[] }>("server.getConfig", {});
  const instance = providers.find((provider) => provider.instanceId === antigravity && provider.driver === antigravity);
  if (!instance) return instanceMissing;
  return instance.installed && instance.auth.status === "authenticated" ? signedIn : waitsForPerson;
}

export async function antigravityCommand(args: string[], home: string, print: (line: string) => void): Promise<number> {
  if (args.join(" ") !== "status") return print("Usage: hedge antigravity status"), usage;
  try {
    return await withT3Session(antigravitySignIn, { home, scopes: ["orchestration:read"] });
  } catch (error) {
    print(`hedge antigravity: ${(error as Error).message}`);
    return waitsForPerson;
  }
}
