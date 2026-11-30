import { discoverT3Server, withT3Session, type T3Client, type T3Server } from "../../base/lib/t3/index.ts";

type ProviderSnapshot = { instanceId: string; driver: string; enabled: boolean; installed: boolean; auth: { status: "authenticated" | "unauthenticated" | "unknown" } };

const signedIn = 0;
const cannotRead = 1;
const usage = 2;
const waitsForPerson = 4;
const antigravity = "antigravity";

export async function antigravitySignIn(client: Pick<T3Client, "call">, print: (line: string) => void): Promise<number> {
  const { providers } = await client.call<{ providers: ProviderSnapshot[] }>("server.getConfig", {});
  const instance = providers.find((provider) => provider.instanceId === antigravity && provider.driver === antigravity);
  if (!instance?.enabled) return print("hedge antigravity: T3 Code lists no enabled antigravity instance on the antigravity driver."), cannotRead;
  return instance.installed && instance.auth.status === "authenticated" ? signedIn : waitsForPerson;
}

export async function antigravityCommand(args: string[], home: string, print: (line: string) => void): Promise<number> {
  if (args.join(" ") !== "status") return print("Usage: hedge antigravity status"), usage;
  let server: T3Server;
  try {
    server = discoverT3Server(home);
  } catch (error) {
    print(`hedge antigravity: ${(error as Error).message}`);
    return waitsForPerson;
  }
  try {
    return await withT3Session((client) => antigravitySignIn(client, print), { home, server, scopes: ["orchestration:read"] });
  } catch (error) {
    print(`hedge antigravity: ${(error as Error).message}`);
    return cannotRead;
  }
}
