import { withT3Session, type T3Client } from "../../base/lib/t3/index.ts";

type ProviderSnapshot = {
  instanceId: string;
  driver: string;
  enabled: boolean;
  installed: boolean;
  status: "ready" | "warning" | "error" | "disabled";
  message?: string;
  unavailableReason?: string;
  auth: { status: "authenticated" | "unauthenticated" | "unknown" };
};

const signedIn = 0;
const usage = 2;
const waitsForPerson = 4;
const antigravity = "antigravity";

const because = (reason: string | undefined) => (reason ? `: ${reason}` : "");

export async function antigravityState(client: Pick<T3Client, "call">): Promise<string> {
  const { providers } = await client.call<{ providers: ProviderSnapshot[] }>("server.getConfig", {});
  const instance = providers.find((provider) => provider.instanceId === antigravity && provider.driver === antigravity);
  if (!instance) return "T3 Code lists no antigravity instance on the antigravity driver";
  if (instance.enabled !== true) return `T3 Code's antigravity instance is turned off${because(instance.unavailableReason)}`;
  if (instance.installed !== true) return `Antigravity is not installed${because(instance.message)}`;
  if (instance.status !== "ready" && instance.status !== "warning") return `T3 Code shows Antigravity's status as ${instance.status}${because(instance.message)}`;
  return instance.auth.status === "authenticated" ? "signed in" : `T3 Code shows the sign-in as ${instance.auth.status}`;
}

export async function antigravityCommand(args: string[], home: string, print: (line: string) => void): Promise<number> {
  if (args.join(" ") !== "status") return print("Usage: hedge antigravity status"), usage;
  const state = await withT3Session(antigravityState, { home, scopes: ["orchestration:read"] }).catch((error: Error) => error.message);
  print(`hedge antigravity: ${state}`);
  return state === "signed in" ? signedIn : waitsForPerson;
}
