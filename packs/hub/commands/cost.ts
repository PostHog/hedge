import { homedir } from "node:os";
import { runCommand } from "../../base/lib/command.ts";
import { costCommand } from "../lib/cost/collect.ts";
import { peerMachine } from "../lib/machine.ts";

function peers() {
  const machine = peerMachine(Bun.env, homedir());
  return { aliases: machine.peers, ask: (alias: string, command: string) => machine.onPeer(alias, command) };
}

await runCommand(() => costCommand(Bun.argv.slice(2), { home: homedir(), env: Bun.env, fetch, now: Date.now, peers, print: (text) => process.stdout.write(text), warn: (line) => console.error(line), log: (line) => console.log(`${new Date().toISOString()} ${line}`) }), "hedge cost");
