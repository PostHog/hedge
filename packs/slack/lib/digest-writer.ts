import { chmod, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { waitLock } from "../../../src/lock.ts";
import type { Secrets } from "../../../src/sdk/index.ts";
import { hubSecretValues } from "./hub-secrets.ts";
import { digestsOf, secretDigestsDir, slackDigestsFile } from "./value-digests.ts";

type Sleep = (ms: number) => Promise<void>;

export const digestsLock = (home: string) => join(home, ".local/state/hedge/secret-digests.lock");
const lockLimitMs = 30_000;
const digestsFile = (home: string) => join(secretDigestsDir(home), slackDigestsFile);

async function locked<T>(home: string, sleep: Sleep, work: () => Promise<T>) {
  const held = await waitLock(digestsLock(home), sleep, lockLimitMs);
  if (!held) throw new Error(`Another Hedge process held ${digestsLock(home)} for ${lockLimitMs / 1000} s. Run this again once it ends.`);
  try {
    return await work();
  } finally {
    held.release();
  }
}

async function publish(home: string) {
  const dir = secretDigestsDir(home);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  const next = `${digestsFile(home)}.${process.pid}.next`;
  await writeFile(next, `${JSON.stringify(digestsOf(hubSecretValues(home, "slack")))}\n`, { mode: 0o600 });
  await rename(next, digestsFile(home));
}

export const writeSlackDigests = (home: string, sleep: Sleep = Bun.sleep) => locked(home, sleep, () => publish(home));

export function digestingSecrets(secrets: Secrets, home: string, sleep: Sleep = Bun.sleep): Secrets {
  return {
    read: (name) => secrets.read(name),
    write: (name, value) => locked(home, sleep, async () => {
      await rm(digestsFile(home), { force: true });
      await secrets.write(name, value);
      await publish(home);
    }),
  };
}
