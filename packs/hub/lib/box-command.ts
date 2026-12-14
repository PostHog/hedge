import { canBeDevbox, isBoxName } from "../../../src/hub/names.ts";
import { checkSession, grant, reap, type Coder } from "../../coder/lib/coder.ts";
import { assertBox, link, restoreForwards, unlink, type BoxCoder } from "./links.ts";
import { quote, requireHub, type Machine, type PeerMachine } from "./machine.ts";
import { LockBusy, userWaitMs, withBoxLock } from "./box-lock.ts";
import { grantSteps, idle, list, lockWait, nightly, nightlySteps, ownership, refreshPool, release, saveToken, spawn, startBox, sweep, threads, type BoxHooks } from "./box.ts";
import * as registry from "./pool.ts";

export type CommandCoder = BoxCoder & Pick<Coder, "env" | "token" | "sessionFrom" | "sessionKey">;
export type TokenCoder = Pick<Coder, "env" | "token" | "sessionFrom" | "sessionKey">;
export type TokenDeps = { here: PeerMachine; hub: string; coder: TokenCoder };
export type BoxDeps = { posthog?: boolean; home: string; workspaces(): Promise<{ name: string; id: string }[]>; peer?(): PeerMachine; machine(): Machine; coder(here: Machine): CommandCoder; tokens(): TokenDeps; print(line: string): void; readStdin(): Promise<string>; hooks: BoxHooks };

const usage = `Usage: hedge box spawn [<name>] [--new]
                                   Claim a stopped box from the pool, or create box-<name>; set it up like a devbox,
                                   link it to T3 on the hub and every devbox, and print "<box> <environmentId>"
       hedge box link <box>        Forward a box's T3 to this machine and link it without an approval
       hedge box unlink <box>      Unlink a box here and stop its forward
       hedge box release <box> [--force] [--delete]
                                   Return a box to the pool and stop it, or, when the pool is full or with
                                   --delete, unlink it everywhere and delete it; refuses while its threads
                                   still run, wait for an answer, or own an open PR, unless forced
       hedge box list              List the boxes
       hedge box run <box> -- <command>
                                   Run a command in a login shell on the box with Hedge's Coder session
       hedge box start <box>       Start a stopped box and reconnect its forwards everywhere
       hedge box idle              On a box: exit 0 when it is idle, 1 when it is at work
       hedge box threads           On a box: list the threads that still run, wait for an answer, or own an open PR
       hedge box restore           Start the T3 forwards of recorded box links again
       hedge box token             Save a Claude token from standard input for new boxes (claude setup-token makes one)
       hedge box sweep             Stop idle boxes, keep busy ones up, and finish what a crashed operation left (hub, every 15 minutes)
       hedge box reap [--days <n>] [--dry-run]
                                   Delete boxes stopped for n days, hub.boxReapDays by default (hub)
       hedge box pool [list | refresh | --check-retired]
                                   The hub's pool of stopped boxes; refresh starts, cleans, warms and stops
                                   each free box (hub)
       hedge box grant <devbox> [--if-expiring]
                                   Mint a Coder token on the hub and give it to a devbox (hub)
       hedge box grants            Check the Coder session, then grant each devbox a token when its token expires soon
                                   (hub, nightly, also while Boxes is off)
       hedge box session           Check that the hub's Coder session does not expire soon, and name the fix when it does (hub)
       hedge box nightly           Check the Coder session, reap, and refresh the pool (hub, nightly)

spawn, start and release change boxes only on the hub. On a devbox they run there over SSH, with --for <this devbox>
so the hub links the box to it.`;

const hubOnly = ["sweep", "reap", "pool", "grant", "grants", "nightly", "session"];
const tokenCommands = ["grant", "grants", "session"];
const onHub = ["spawn", "start", "release"];
const option = (args: string[], flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);

function caller(args: string[]): { plain: string[]; devbox?: string; valid: boolean } {
  const at = args.indexOf("--for");
  if (at < 0) return { plain: args, valid: true };
  const devbox = args[at + 1] ?? "";
  const plain = [...args.slice(0, at), ...args.slice(at + 2)];
  return { plain, devbox, valid: onHub.includes(args[0] ?? "") && canBeDevbox(devbox) && !plain.includes("--for") };
}

function valid(args: string[]): boolean {
  const [command, name, ...rest] = args;
  switch (command) {
    case "list": case "idle": case "threads": case "restore": case "token": case "sweep": case "nightly": case "session": case "grants":
      return args.length === 1;
    case "link": case "unlink": case "start":
      return !!name && !rest.length;
    case "release":
      return !!name && rest.every((flag) => ["--force", "--delete"].includes(flag));
    case "spawn":
      return [name, ...rest].filter((arg) => arg !== undefined).every((arg, index) => arg === "--new" || (index === 0 && !arg.startsWith("--")));
    case "run":
      return !!name && isBoxName(name) && rest[0] === "--" && rest.length > 1;
    case "grant":
      return !!name && !name.startsWith("-") && rest.every((flag) => flag === "--if-expiring");
    case "reap":
      return args.slice(1).every((arg, index, all) => arg === "--dry-run" || (arg === "--days" && /^\d+$/.test(all[index + 1] ?? "")) || all[index - 1] === "--days");
    case "pool":
      return (name === undefined || name === "list" || name === "refresh" || name === "--check-retired") && !rest.length;
    default:
      return false;
  }
}

export async function boxCommand(args: string[], deps: BoxDeps): Promise<number> {
  const [command] = args;
  if (command === "help" || command === "--help" || command === "-h") return deps.print(usage), 0;
  const { plain, devbox, valid: validCaller } = caller(args);
  if (!validCaller || !valid(plain)) return deps.print(usage), 2;
  if (command === "pool" && plain[1] === "--check-retired") {
    try {
      const ids = new Set(Object.values(registry.recorded(registry.poolFile(deps.home))).map((entry) => entry.id));
      if (!ids.size) return 0;
      const workspaces = await deps.workspaces();
      const invalid = (id: string) => typeof id !== "string" || !id.trim();
      if ([...ids].some(invalid) || workspaces.some((box) => invalid(box.id))) throw new Error("Missing workspace ID");
      const remaining = workspaces.find((box) => ids.has(box.id));
      if (!remaining) return 0;
      deps.print(`Retire the old pool workspace in Coder before applying this profile: ${remaining.name}. Save your work and unlink it first. Then run hedge apply again.`);
    } catch {
      deps.print("Hedge could not verify pool retirement. Check the hub's pool records and Coder connection, then run hedge apply again.");
    }
    return 1;
  }
  if (deps.posthog && (command === "grant" || command === "grants")) {
    deps.print("Remote Coder sign-in and token renewal are disabled for PostHog profiles.");
    return 1;
  }
  if (deps.posthog && (["spawn", "start", "release", "sweep", "nightly", "reap"].includes(command!) || (command === "pool" && plain[1] === "refresh"))) {
    deps.print("PostHog manages devboxes through hogli. Use hedge worktree-box or hogli devbox:start. For old pool boxes, run hedge box unlink <box> on each linked machine and retire the workspace in the Coder dashboard.");
    return 1;
  }
  if (tokenCommands.includes(command!)) return tokenCommand(plain, deps.tokens());
  const [, name, ...rest] = plain;
  if (command === "unlink") {
    const peer = deps.peer?.() ?? deps.machine();
    assertBox(name!);
    return (await withBoxLock(peer.home, name!, lockWait(peer, name!, userWaitMs), () => unlink(peer, name!))) ? 0 : 1;
  }
  const here = deps.machine();
  if (onHub.includes(command!) && !here.isHub) return here.toHub(["box", ...plain, "--for", devbox ?? here.self]);
  if (hubOnly.includes(command!)) requireHub(here.home, command!);
  const coder = () => deps.coder(here);
  const by = devbox ? { devbox } : {};
  const holding = <T>(box: string, step: () => Promise<T>) => (assertBox(box), withBoxLock(here.home, box, lockWait(here, box, userWaitMs), step));
  const reapNow = async (days: number, dryRun: boolean) => {
    const pooled = new Set(registry.pooled(registry.poolFile(here.home)));
    for (const box of ownership(await coder().boxes(), here).skipped) here.print(`${box.name}: skipped, not a box this pool made`);
    const unpooled = { boxes: async () => ownership(await coder().boxes(), here).owned.filter((box) => !pooled.has(box.name)) };
    return reap(unpooled, { days, dryRun, now: here.now(), print: here.print }, async (box, stillStale) => {
      try {
        return await release(coder(), here, box, { force: true, stillDoomed: stillStale, hooks: deps.hooks, waitMs: 0 });
      } catch (error) {
        if (!(error instanceof LockBusy)) throw error;
        here.print(`${box}: another operation holds it; skipped`);
        return 0;
      }
    });
  };
  switch (command) {
    case "token": return await saveToken(here.home, await deps.readStdin()), here.say("saved the Claude token for new boxes"), 0;
    case "idle": return idle(here);
    case "threads": return threads(here);
    case "restore": return restoreForwards(coder(), here);
    case "list": return list(coder(), here);
    case "sweep": return sweep(coder(), here, deps.hooks);
    case "pool":
      if (name === "refresh") return refreshPool(coder(), here);
      for (const box of registry.pooled(registry.poolFile(here.home))) here.print(box);
      return 0;
    case "reap": return reapNow(Number(option(plain, "--days") ?? here.settings.reapDays), plain.includes("--dry-run"));
    case "nightly": return nightly(nightlySteps({ session: () => checkSession(coder(), { now: here.now(), print: here.print }), reap: () => reapNow(here.settings.reapDays, false), refresh: () => refreshPool(coder(), here) }), here);
    case "run": return coder().run(name!, `bash -lc ${quote(rest.slice(1).join(" "))}`);
    case "link": return await holding(name!, () => link(coder(), here, name!)), 0;
    case "start": return startBox(coder(), here, name!, by);
    case "spawn": return spawn(coder(), here, name === "--new" ? undefined : name, { reuse: !plain.includes("--new"), ...by });
    default: return release(coder(), here, name!, { force: rest.includes("--force"), recycle: !rest.includes("--delete"), hooks: deps.hooks, ...by });
  }
}

async function tokenCommand([command, name, ...rest]: string[], { here, hub, coder }: TokenDeps): Promise<number> {
  requireHub(here.home, command!);
  const session = () => checkSession(coder, { now: here.now(), print: here.print });
  const grantTo = (devbox: string, ifExpiring: boolean) => grant(coder, devbox, { ifExpiring, now: here.now(), onDevbox: here.onPeer, print: here.print });
  if (command === "session") return session();
  if (command === "grant") return grantTo(name!, rest.includes("--if-expiring"));
  return nightly(grantSteps(here.devboxes, { alias: hub, self: here.self }, { session, grant: (devbox) => grantTo(devbox, true) }), here);
}
