# The Mac in Hedge

The Mac is a full machine in Hedge: Hedge installs there, and agents run
there ([ADR 0001](adr/0001-the-mac-is-a-full-machine.md)). The install is not
open yet. Until a full install has run on a real Mac, `get.sh` stops on macOS,
and the setup agent sets up cloud boxes from the Mac. This document says what
touches the Mac today, how each part is tested, and which Mac code the
install will use.

A test name is written as `file › describe › test`.

## What runs on the Mac today

| Part | Who | Test |
| --- | --- | --- |
| The T3 Code app, signed in with T3 Connect | The person installs it and signs in. | None. It is not Hedge code. |
| The setup agent's thread in T3 Code | The agent follows `SETUP.md`. It runs the Coder CLI here, to create the hub and the nodes, and SSH. Every `hedge` command and the Hedge install run on the hub. | `scripts/setup-guide.test.ts › the agent setup guide › installs nothing from Hedge on the Mac: every hedge command runs over SSH on a cloud box` |
| The Coder CLI | The agent installs it to `~/.local/bin` with Coder's own script when it is missing. | None. It is not Hedge code. |
| Load balancing in T3 Code | The person turns it on in **Settings → Environments → Load balancing**, with the hub and the Mac set to **Manual only**. The setting lives in the app on each device, and no T3 Connect command writes it. | None. A person step. |

## `get.sh` on macOS

Without the preview switch, `get.sh` installs nothing on `Darwin` and
writes no file. First it reads its flags and checks that it does not run as
root. Then it says that Hedge runs on cloud boxes and points at the setup
page.

On a Mac with an earlier Fleet, it changes launchd settings. It stops each
Fleet launchd job (`dev.fleet.*`, `com.fleet.*`) with `launchctl bootout`,
and turns it off with `launchctl disable`, so that it stays off at the next
login. It keeps their files. To turn a job on again, run
`launchctl enable gui/<uid>/<label>`, then
`launchctl bootstrap gui/<uid> ~/Library/LaunchAgents/<label>.plist`.

It leaves Hedge's own jobs (`dev.hedge.*`) alone, on both paths. Hedge on
a Mac loads them under the same labels, and its apply never turns a job on
again, so a rerun would leave that Mac without its jobs. To stop the jobs
of an earlier Hedge, run `launchctl bootout gui/<uid>/<label>` for each
of them, and move its `~/Library/LaunchAgents/<label>.plist` out of that
folder so that it does not start at the next login. Do not turn it off
with `launchctl disable`: Hedge on a Mac could not load a job under that
label again.

Without the switch and with `-- --dry-run`, it changes nothing. It only
names each job that it would stop and turn off.

With `HEDGE_MAC_PREVIEW=1`, exactly, set on the shell side of the pipe,
`get.sh` goes past the stop. It still stops the Fleet jobs. Then it does
the tools step:

1. It checks Apple's Command Line Tools: `xcode-select -p` must name a
   folder, and the `git` in that folder must run. It never runs
   `/usr/bin/git` to check, because before the tools are installed that
   file only opens Apple's install window. When the tools are missing, it
   runs `xcode-select --install` and stops. The person finishes the window
   and runs the same command again. When macOS refuses the install, as it
   does when the tools are there but their `git` does not run, `get.sh`
   shows macOS's message and says to repair the tools or to choose another
   folder with `xcode-select --switch`.
2. It picks the builds for the chip. On Apple silicon in a Rosetta shell,
   `uname -m` says `x86_64` and `sysctl -n sysctl.proc_translated` says `1`,
   so it takes the `arm64` builds.
3. When `gh` is missing, it installs the pinned `gh` release zip for the
   chip into `~/.local/bin`, after a checksum check. It uses no Homebrew,
   no password, and no `sudo`.
4. When Bun is missing, it installs the pinned Bun for the chip into
   `~/.bun/bin`.

Then it installs the engine, puts `hedge` on the login shell's `PATH`, and
starts `hedge setup`. With `SHELL` empty, a Mac takes zsh, the Mac default,
so the `PATH` line goes into `~/.zprofile`. It installs no `t3`, so setup
needs a `t3` on `PATH` already, and stops without one. Setup's message then
says to install it with `get.sh`, which does not help on a Mac until setup
finds the T3 Code app's own `t3`. This is a preview until the Mac install
is rehearsed.

With the switch, `-- --dry-run` works as on Linux: it does the tools step,
installs the engine and its packages, and the `PATH` line in the login
file. Then it runs no setup. With `--profile <dir>` as well, it previews
the apply.

**Code.** `get.sh`: `retire_mac_jobs` and the `uname -s` check after it,
`machine`, `developer_tools`, `mac_gh`, `direct_bun`, and `login_path`.

**Tests.** `src/get-macos.test.ts`, in `get.sh on macOS` and
`get.sh on Linux with the Mac preview switch`, and
`src/get-macos-tools.test.ts`, in
`get.sh tools step on macOS, behind the preview switch`. `proof/fresh-mac.sh` runs
the preview on a fresh macOS runner in CI as `install-smoke-macos`.

## Mac code for the install

The engine still holds code that runs only on a Mac. Nothing in the setup
path reaches it now. The Mac install will use it again.

| Code | What it did on the Mac |
| --- | --- |
| `src/adapters/jobs/launchd.ts`, `reconcileLaunchd` in `src/adapters/jobs/adapter.ts`, `launchdTimer` in `src/adapters/jobs/schedule.ts` | Ran Hedge's jobs as launchd agents. |
| The `mac` role: `thisMachine` in `src/profile/profile.ts`, the roles in `src/pack/manifest.ts` and `src/pack/types.ts`, the `os` from the role in `src/reconciler/resolve.ts`, and the "Set up this Mac" title and devbox question in `src/setup/setup.ts` | Made a Mac its own kind of machine, with `darwin` items. |
| `balanceThreads` in `src/setup/devbox-balance.ts` | Wrote T3 Code's load balancing weights on the Mac after `hedge devbox add`. |
| `accountHome` with `dscacheutil` in `src/adapters/run.ts` | Looked up the account's home folder. |
| `desktopTarget` and `desktopFields` in `src/adapters/t3/settings.ts`, `serverCli` in `src/adapters/t3/session.ts`, `darwinServerCommand` in `src/integrations/t3/server.ts` | Seeded the T3 Code app's settings, and found its server. |
| The 1Password signer path in `src/adapters/identity/signers.ts` | Signed commits with 1Password's Mac app. |
| `open` in `realMachine.openUrl` in `src/setup/commands.ts` | Opened sign-in pages in the Mac's browser. |
| `packs/hub/lib/hub-tunnel.ts` | Kept the Mac's own tunnel to the hub as a launchd agent. |
| The `darwin` branches in `packs/base/lib/prune.ts`, `packs/guards/lib/package-age.ts`, `src/lock.ts`, and `src/commands/triage.ts` | Used `lsof`, `rm -x`, `~/Library/Preferences`, `libSystem`, and `sw_vers`. |
| The Mac lock in `packs/base/lib/install-codex.sh` | Took the install lock with Python's `fcntl.flock`, because a Mac has no `flock`. |
| The human steps for the `mac` role in `packs/hub/pack.json`, such as trusting the hub's certificate in Keychain Access | Asked the person to do Mac-only steps. |
| The launchd pieces in `src/adapters/fleet/adapter.ts` | Retired an old Fleet's launchd agents. |
| The `needed-you` phases in `src/setup/timings.ts` | Read the Mac install's waits for the person. `get.sh` no longer writes them. |
