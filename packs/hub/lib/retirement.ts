import { Coder } from "../../coder/lib/coder.ts";
import { forget, poolFile, recorded, withPool } from "./pool.ts";
import type { Env } from "./process.ts";

type Retirement = { hold?: string; finish?: () => Promise<void> };

const unknown = { hold: "Hedge could not verify pool retirement. Leaving existing cleanup jobs installed. They cannot manage boxes. Check the hub's pool records and Coder connection, then run hedge apply again." };
const invalid = (id: string) => typeof id !== "string" || !id.trim();

export async function poolRetirement(home: string, env: Env, coderUrl: unknown): Promise<Retirement> {
  const file = poolFile(home);
  try {
    const boxes = Object.entries(recorded(file));
    if (!boxes.length) return {};
    const ids = new Set(boxes.map(([, entry]) => entry.id));
    if ([...ids].some(invalid) || typeof coderUrl !== "string" || !coderUrl.trim()) return unknown;
    const coder = new Coder({ home, env: { ...env, HOME: home }, coderUrl, template: "" });
    const live = await coder.workspaces(10_000);
    if (live.some((box) => invalid(box.id))) return unknown;
    const remaining = live.find((box) => ids.has(box.id));
    if (remaining) return { hold: `Existing cleanup jobs cannot manage boxes. Save your work, unlink ${remaining.name} and retire it in Coder. Then run hedge apply again.` };
    return {
      finish: () => withPool(file, (pool) => {
        for (const [name, { id }] of boxes) forget(pool, name, id);
      }),
    };
  } catch {
    return unknown;
  }
}
