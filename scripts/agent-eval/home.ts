import { cpSync, existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { loadPacks } from "../../src/pack/manifest.ts";
import { resolve } from "../../src/reconciler/resolve.ts";
import type { AvailableSource, KnownMachine, Profile } from "../../src/pack/types.ts";
import { skillSources } from "../../src/testing/packs.ts";

const packs = ["base", "guards", "pull-requests", "orchestration", "communication", "memory"];
const machine: KnownMachine = { schema: 1, role: "devbox", os: "linux" };
const settings = { "guards.owners": "acme", "guards.person": "Robin" };

/** Writes the Claude Code files that `hedge apply` would write for `engineDir` into `home`: rules, guides, skills, hooks and settings. */
export async function writeHome(home: string, engineDir: string, standIns: string) {
  const engine: AvailableSource = { ref: { name: "engine", repo: "PostHog/hedge", ref: "main" }, dir: engineDir, packs: await loadPacks(engineDir) };
  const profile = { schema: 1, dir: "/profile", engine: { repo: "PostHog/hedge", ref: "main", channel: "track" }, sources: [], packs, plan: "claude", settings, workflows: {} } as unknown as Profile;
  const plan = resolve(profile, machine, [engine, ...skillSources(standIns, engine)]);
  for (const { target, content, source } of plan.files as { target: string; content?: string; source?: string }[]) {
    if (/^\.(codex|gemini)\//.test(target) || source?.startsWith(standIns)) continue;
    const path = join(home, target);
    mkdirSync(dirname(path), { recursive: true });
    if (source) symlinkSync(source, path);
    else writeFileSync(path, content ?? "");
  }
  const claude: Record<string, unknown> = { hooks: {} };
  for (const { provider, key, value } of plan.config as { provider: string; key: string; value: unknown }[]) {
    if (provider !== "claude") continue;
    const [first, second] = key.split(".");
    if (first === "hooks" && second) (claude.hooks as Record<string, unknown>)[second] = value;
    else claude[key] = value;
  }
  // "wx": a file that a pack links to the same place must fail here, not be overwritten in the checkout.
  writeFileSync(join(home, ".claude/settings.json"), JSON.stringify(claude, null, 2), { flag: "wx" });
  writeFileSync(join(home, ".claude.json"), JSON.stringify({ hasCompletedOnboarding: true }), { flag: "wx" });
  mkdirSync(join(home, ".local/state/hedge"), { recursive: true });
  writeFileSync(join(home, ".local/state/hedge/settings.json"), JSON.stringify(settings), { flag: "wx" });
  mkdirSync(join(home, ".agents/memory"), { recursive: true });
  mkdirSync(join(home, ".local/bin"), { recursive: true });
  writeFileSync(join(home, ".local/bin/hedge"), `#!/bin/sh\nexec sh '${join(engineDir, "hedge")}' "$@"\n`, { mode: 0o755, flag: "wx" });
}

/** Copies what a session may see of the checkout: the tracked files, without this eval's graders. A credential file or an old transcript in the checkout stays behind. */
export function stageCheckout(from: string, to: string) {
  const listed = Bun.spawnSync(["git", "-C", from, "ls-files", "-z"]);
  if (!listed.success) throw new Error(`${from} is no Git checkout`);
  mkdirSync(join(to, "node_modules"), { recursive: true });
  for (const file of listed.stdout.toString().split("\0")) {
    if (file && !file.startsWith("scripts/") && existsSync(join(from, file))) cpSync(join(from, file), join(to, file), { recursive: true, verbatimSymlinks: true });
  }
}
