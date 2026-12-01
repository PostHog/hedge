import { chmodSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnRunner, type CommandRunner } from "../adapters/run.ts";

const script = `#!/bin/sh
bad() { printf 'command-line line 0: Bad configuration option: %s\\n' "$1" >&2; exit 255; }
option=
set -- "$@" --end
while [ "$1" != --end ]; do
  word=$1
  shift
  if [ -n "$option" ]; then
    case "$word" in
      BatchMode=yes|ForwardAgent=no|ExitOnForwardFailure=yes) ;;
      ConnectTimeout=*|ServerAliveInterval=*|ServerAliveCountMax=*)
        value=\${word#*=}
        case "$value" in ''|*[!0-9]*) bad "$word" ;; esac
        [ \${#value} -le 10 ] && [ "$value" -le 2147483647 ] || bad "$word" ;;
      *) bad "$word" ;;
    esac
    option=
    continue
  fi
  case "$word" in
    -o) option=1 ;;
    -T|-N) ;;
    -*) printf 'ssh: unknown option -- %s\\n' "$word" >&2; exit 255 ;;
    *) set -- "$@" "$word" ;;
  esac
done
shift
[ $# -eq 2 ] || { echo "usage: ssh [options] destination command" >&2; exit 255; }
host=$1
line=$2
home="$HEDGE_TEST_SSH_HOSTS/$host"
if [ ! -d "$home/" ]; then printf 'ssh: connect to host %s port 22: Connection refused\\n' "$host" >&2; exit 255; fi
cd "$home/" && HOME="$home" exec sh -c "$line"
`;

/** An ssh on PATH that runs its remote line in sh in the home of the named host, so ssh from that host to another works the same way. A host that is not up answers as ssh does. */
export function sshHosts(root: string) {
  const bin = join(root, "bin");
  const hosts = join(root, "hosts");
  mkdirSync(bin, { recursive: true });
  mkdirSync(hosts, { recursive: true });
  writeFileSync(join(bin, "ssh"), script);
  chmodSync(join(bin, "ssh"), 0o755);
  const env = { HEDGE_TEST_SSH_HOSTS: hosts, PATH: `${bin}:${process.env.PATH}` };
  const runner: CommandRunner = async (command, options) => {
    if (command[0] !== "ssh" || !command.includes("BatchMode=yes")) return { code: 127, stdout: "", stderr: `${command[0]}: not ssh in batch mode\n` };
    return spawnRunner(["env", ...Object.entries(env).map(([name, value]) => `${name}=${value}`), join(bin, "ssh"), ...command.slice(1)], options);
  };
  return {
    runner,
    up: (host: string, home: string) => symlinkSync(home, join(hosts, host)),
    down: (host: string) => rmSync(join(hosts, host), { force: true }),
    ssh: async (host: string, line: string, stdin?: string) => {
      const answer = await runner(["ssh", "-o", "BatchMode=yes", host, line], stdin === undefined ? {} : { input: stdin });
      return { code: answer.code, stdout: answer.stdout, stderr: answer.stderr ?? "" };
    },
  };
}
