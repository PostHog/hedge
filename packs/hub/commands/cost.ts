import { homedir } from "node:os";
import { runCommand, stdoutPrinter } from "../../base/lib/command.ts";
import { costCommand } from "../lib/cost/collect.ts";
import { withoutMacPeers } from "../lib/hub-transport.ts";
import { peerMachine } from "../lib/machine.ts";

function peers() {
  const machine = withoutMacPeers(peerMachine(Bun.env, homedir()));
  return { aliases: machine.peers, ask: (alias: string, command: string) => machine.onPeer(alias, command) };
}

const stdout = stdoutPrinter();
await runCommand(async () => {
  try {
    return await costCommand(Bun.argv.slice(2), { home: homedir(), env: Bun.env, fetch, now: Date.now, peers, print: stdout.print, warn: (line) => console.error(line), log: (line) => console.log(`${new Date().toISOString()} ${line}`) });
  } finally {
    await stdout.written();
  }
}, "hedge cost");
