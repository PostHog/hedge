import { existsSync } from "node:fs";
import { homedir, hostname, userInfo } from "node:os";
import { failedExit, runCommand } from "../../base/lib/command.ts";
import { numberSetting, optionalStringSetting, stringSetting } from "../../base/lib/settings.ts";
import { hubHttps, type HttpsMode } from "../lib/https.ts";
import { run } from "../lib/run.ts";
import { remoteHub } from "../lib/hub-transport.ts";

const modes = ["plan", "install", "doctor", "ca", "trusted", "remove", "left"];
const unsetFree = ["remove", "left"];

await runCommand(() => {
  const [mode = "plan", ...rest] = Bun.argv.slice(2);
  if (rest.length || !modes.includes(mode)) return console.error("Usage: hedge hub-https [plan|install|doctor|ca|trusted|remove|left]"), 2;
  const settled = !unsetFree.includes(mode);
  return hubHttps(mode as HttpsMode, {
    home: homedir(), alias: settled ? stringSetting("hub.alias") : "", httpsHost: settled ? optionalStringSetting("hub.httpsHost") : undefined, relayPort: settled ? numberSetting("hub.relayPort") : 0, user: userInfo().username, uid: process.getuid?.() ?? 0,
    caddyInstalled: () => existsSync("/usr/bin/caddy"), remoteHub: () => remoteHub(homedir(), process.env, hostname(), "strict"), run, sleep: (ms) => Bun.sleep(ms), print: (line) => console.log(line),
  });
}, "hedge hub-https", failedExit(Bun.argv[2]));
