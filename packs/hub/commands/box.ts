import { homedir } from "node:os";
import { runCommand } from "../../base/lib/command.ts";
import { optionalStringSetting, stringSetting } from "../../base/lib/settings.ts";
import { boxCommand } from "../lib/box-command.ts";
import { Coder } from "../../coder/lib/coder.ts";
import { dreamHooks } from "../../memory/lib/dream/digest.ts";
import { profileFileOf, withoutMacPeers } from "../lib/hub-transport.ts";
import { peerMachine, thisMachine, type Machine } from "../lib/machine.ts";

const coderOf = (here: Machine) => new Coder({ home: homedir(), env: Bun.env, coderUrl: here.settings.coderUrl, template: here.settings.template });

const hubCoder = () => new Coder({ home: homedir(), env: Bun.env, coderUrl: stringSetting("hub.coderUrl"), template: optionalStringSetting("hub.boxTemplate") ?? "" });
const packs = profileFileOf(Bun.env).packs;
await runCommand(() => boxCommand(Bun.argv.slice(2), {
  posthog: Array.isArray(packs) && packs.includes("posthog"),
  home: homedir(),
  peer: () => peerMachine(),
  workspaces: () => hubCoder().workspaces(10_000),
  machine: () => withoutMacPeers(thisMachine()),
  coder: coderOf,
  tokens: () => ({ here: withoutMacPeers(peerMachine()), hub: stringSetting("hub.alias"), coder: hubCoder() }),
  print: (line) => console.log(line),
  readStdin: () => Bun.stdin.text(),
  hooks: dreamHooks(Bun.env, homedir(), () => coderOf(thisMachine())),
}), "hedge box");
