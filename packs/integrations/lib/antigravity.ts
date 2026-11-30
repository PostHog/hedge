import { withT3Session, type T3Client } from "../../base/lib/t3/index.ts";

type ProviderSnapshot = { instanceId: string; installed: boolean; auth: { status: "authenticated" | "unauthenticated" | "unknown" } };

const signedIn = 0;
const cannotTell = 1;
const usage = 2;
const waitsForPerson = 4;
const instanceId = "antigravity";

export async function antigravitySignIn(client: Pick<T3Client, "call">): Promise<number> {
  const { providers } = await client.call<{ providers: ProviderSnapshot[] }>("server.getConfig", {});
  const instance = providers.find((provider) => provider.instanceId === instanceId);
  if (!instance) return cannotTell;
  if (!instance.installed || instance.auth.status === "unauthenticated") return waitsForPerson;
  return instance.auth.status === "authenticated" ? signedIn : cannotTell;
}

export async function antigravityCommand(args: string[], home: string, print: (line: string) => void): Promise<number> {
  if (args.join(" ") !== "status") return print("Usage: hedge antigravity status"), usage;
  try {
    return await withT3Session(antigravitySignIn, { home, scopes: [] });
  } catch (error) {
    print(`hedge antigravity: ${(error as Error).message}`);
    return cannotTell;
  }
}
