import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { failedExit, runCommand } from "../../base/lib/command.ts";
import { numberSetting, optionalStringSetting, stringSetting } from "../../base/lib/settings.ts";
import { gatewayOn, hubTunnel, type MacTunnelMode } from "../lib/hub-tunnel.ts";
import { macNode } from "../lib/hub-transport.ts";
import { run } from "../lib/run.ts";
import { proxyOn } from "../lib/machine.ts";
import { profileFile } from "../../../src/legacy.ts";

const modes = ["plan", "install", "doctor", "remove", "left"];

await runCommand(() => {
  const [mode = "plan", ...rest] = Bun.argv.slice(2);
  if (rest.length || !modes.includes(mode)) return console.error("Usage: hedge hub-tunnel [plan|install|doctor|remove|left]"), 2;
  const quiet = { home: homedir(), platform: process.platform, uid: process.getuid?.() ?? 0, alias: "", relayPort: 0, gateway: false, proxy: false, run, fetch, sleep: (ms: number) => Bun.sleep(ms), print: (line: string) => console.log(line) };
  if (mode === "remove" || mode === "left") return hubTunnel(mode, quiet);
  const relayPort = numberSetting("hub.relayPort");
  const coder = Bun.which("coder") ?? undefined;
  const profile = Bun.env.HEDGE_PROFILE_DIR ? profileFile(Bun.env.HEDGE_PROFILE_DIR) : undefined;
  const gateway = Boolean(profile && existsSync(profile) && gatewayOn(JSON.parse(readFileSync(profile, "utf8"))));
  const httpsHost = optionalStringSetting("hub.httpsHost") || undefined;
  const node = macNode(homedir(), Bun.env);
  return hubTunnel(mode as MacTunnelMode, {
    home: homedir(), platform: process.platform, uid: process.getuid?.() ?? 0, alias: stringSetting("hub.alias"), relayPort, gateway, proxy: Boolean(node) && proxyOn(Bun.env),
    ...(httpsHost ? { httpsHost } : {}), ...(coder ? { coder } : {}), ...(node ? { node } : {}),
    run, fetch, sleep: (ms) => Bun.sleep(ms), print: (line) => console.log(line),
  });
}, "hedge hub-tunnel", failedExit(Bun.argv[2]));
