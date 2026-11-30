import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { join } from "node:path";
import { t3UserData, withT3Session, type T3Client } from "../../base/lib/t3/index.ts";

type ProviderSnapshot = { instanceId: string; driver: string; installed: boolean; auth: { status: "authenticated" | "unauthenticated" | "unknown" } };

const signedIn = 0;
const cannotTell = 1;
const usage = 2;
const waitsForPerson = 4;
const antigravity = "antigravity";

const antigravityTokenPath = (home: string) =>
  join(t3UserData(home), "providers", antigravity, createHash("sha256").update(antigravity).digest("hex"), "antigravity-acp", "acp_token.json");

const holdsToken = (home: string) => (statSync(antigravityTokenPath(home), { throwIfNoEntry: false })?.size ?? 0) > 0;

export async function antigravitySignIn(client: Pick<T3Client, "call">, home: string): Promise<number> {
  const { providers } = await client.call<{ providers: ProviderSnapshot[] }>("server.getConfig", {});
  const instance = providers.find((provider) => provider.instanceId === antigravity && provider.driver === antigravity);
  if (!instance) return cannotTell;
  if (!instance.installed || instance.auth.status === "unauthenticated") return waitsForPerson;
  return instance.auth.status === "authenticated" || holdsToken(home) ? signedIn : waitsForPerson;
}

export async function antigravityCommand(args: string[], home: string, print: (line: string) => void): Promise<number> {
  if (args.join(" ") !== "status") return print("Usage: hedge antigravity status"), usage;
  try {
    return await withT3Session((client) => antigravitySignIn(client, home), { home, scopes: ["orchestration:read"] });
  } catch (error) {
    print(`hedge antigravity: ${(error as Error).message}`);
    return cannotTell;
  }
}
