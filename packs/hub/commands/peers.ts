import { homedir, hostname } from "node:os";
import { failedExit, runCommand } from "../../base/lib/command.ts";
import { withoutMacPeers } from "../lib/hub-transport.ts";
import { peerMachine } from "../lib/machine.ts";
import { peerConfigCommand, peersCommand } from "../lib/peers.ts";

const args = Bun.argv.slice(2);
await runCommand(() => peerConfigCommand(args, homedir(), (line) => console.log(line)) ?? peersCommand(args, withoutMacPeers(peerMachine(Bun.env, homedir(), hostname(), "Hedge peers"))), "hedge peers", failedExit(args[0]));
