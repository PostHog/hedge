import { randomBytes } from "node:crypto";
import { homedir, hostname, userInfo } from "node:os";
import { failedExit, runCommand } from "../../base/lib/command.ts";
import { cliProxy, type Agent, type AiPlan, type Panel, type ProxyMode, type Release } from "../lib/cli-proxy.ts";
import { panelDays, peerMachine, proxyOn } from "../lib/machine.ts";
import { run } from "../lib/run.ts";
import { macNode, profileMembers, withoutMacNodes } from "../lib/hub-transport.ts";
import { isMacMember } from "../../../src/profile/profile.ts";
import { tunnelTargets } from "../lib/tunnels.ts";
import { numberSetting, stringSetting } from "../../base/lib/settings.ts";

const modes = ["plan", "install", "doctor", "accounts", "usage", "catalog", "connect", "disconnect", "check", "key", "remove", "left"];
const plans = ["claude", "codex", "both"];
const version = "8.1.11";
const archives: Record<string, [string, string]> = {
  x64: ["linux_amd64", "413014c2c65798a49ba4d2727c981da440fb856a8416ca92cd0a0b96aaa65af2"],
  arm64: ["linux_aarch64", "18ae208ace5df35ddf8ecfca82ef5dbf4aadedb02042ce4c836b5d7161934547"],
};

const pageVersion = "1.27.3-fleet.3";
const pluginVersion = "0.1.0";
const plugins: Record<string, [string, string]> = {
  x64: ["linux_amd64", "ed9247c71eae7571b8cbd6b088a78ab6c5fe6508670e9602a40dfdbecc0167ee"],
  arm64: ["linux_arm64", "2b10369f585597308c788df7549f21ed0350fcf98c94b60b27e059597d84f5fa"],
};

function release(): Release {
  const [asset, sha256] = archives[process.arch] ?? ["unsupported", ""];
  return { version, url: `https://github.com/router-for-me/CLIProxyAPI/releases/download/v${version}/CLIProxyAPI_${version}_${asset}.tar.gz`, sha256 };
}

function panel(historyDays: number): Panel {
  const [asset, sha256] = plugins[process.arch] ?? ["unsupported", ""];
  return {
    historyDays,
    page: { version: pageVersion, url: `https://github.com/Silthus/Cli-Proxy-API-Management-Center/releases/download/v${pageVersion}/management.html`, sha256: "59b4e3c5e97188f3a301835a7bf6f3274725dc20f10f3f59fec43860d79c564b" },
    plugin: { version: pluginVersion, url: `https://github.com/Silthus/cliproxy-quota-ledger/releases/download/v${pluginVersion}/quota-ledger_${pluginVersion}_${asset}.so`, sha256 },
  };
}

function macMembers() {
  const members = profileMembers(Bun.env);
  const names = (members.devboxes ?? []).filter((name) => isMacMember(members, name));
  return members.hub && names.length ? { hub: members.hub, names } : undefined;
}

await runCommand(() => {
  const [mode = "plan", ...rest] = Bun.argv.slice(2);
  const named = rest.length === 1 && (rest[0] === "codex" || (mode === "key" && rest[0] === "claude")) ? rest[0] : undefined;
  const agent = !rest.length ? "claude" : mode === "check" || mode === "key" ? named : undefined;
  if (!agent || !modes.includes(mode)) return console.error("Usage: hedge cli-proxy [plan|install|doctor|accounts|usage|catalog|check [codex]|key [claude|codex]|disconnect|remove|left], or hedge cli-proxy connect < key file"), 2;
  const days = panelDays(Bun.env);
  const macHub = process.platform === "darwin" && proxyOn(Bun.env) ? macNode(homedir(), Bun.env) : undefined;
  const macs = mode === "doctor" ? macMembers() : undefined;
  return cliProxy(mode as ProxyMode, {
    home: homedir(), env: Bun.env, uid: process.getuid?.() ?? 0, user: userInfo().username, ...(plans.includes(Bun.env.HEDGE_PLAN ?? "") ? { plan: Bun.env.HEDGE_PLAN as AiPlan } : {}), ...(proxyOn(Bun.env) ? { accounts: numberSetting("hub.proxyAccounts") } : {}), ...(days === undefined ? {} : { panel: panel(days) }),
    devboxes: mode === "doctor" ? tunnelTargets(stringSetting("hub.alias"), withoutMacNodes(peerMachine().devboxes), hostname()) : [],
    ...(macHub ? { macHub } : {}), ...(macs ? { macMembers: macs } : {}),
    release: release(), run, fetch, now: Date.now, sleep: (ms) => Bun.sleep(ms), readStdin: () => Bun.stdin.text(), randomKey: () => randomBytes(32).toString("hex"), print: (line) => console.log(line),
  }, agent as Agent);
}, "hedge cli-proxy", failedExit(Bun.argv[2]));
