# The Mac in Hedge

The Mac is a full machine in Hedge: Hedge installs there, and agents run
there ([ADR 0001](adr/0001-the-mac-is-a-full-machine.md)). `get.sh` installs
Hedge on every Mac that did not run Fleet. This document says what touches
the Mac, how each part is tested, and which Mac code the install uses.

A test name is written as `file › describe › test`.

## What runs on the Mac today

| Part | Who | Test |
| --- | --- | --- |
| The T3 Code app, signed in with T3 Connect | The person installs it and signs in. | None. It is not Hedge code. |
| The setup agent's thread in T3 Code | The agent follows `SETUP.md`. It runs the Coder CLI here, to create the hub and the nodes, and SSH. Every `hedge` command and the Hedge install run on the hub. | `scripts/setup-guide.test.ts › the agent setup guide › installs nothing from Hedge on the Mac: every hedge command runs over SSH on a cloud box` |
| The Coder CLI | The agent installs it to `~/.local/bin` with Coder's own script when it is missing. | None. It is not Hedge code. |
| Load balancing in T3 Code | The person turns it on in **Settings → Environments → Load balancing**, with the hub and the Mac set to **Manual only**. The setting lives in the app on each device, and no T3 Connect command writes it. | None. A person step. |

## `get.sh` on macOS

First `get.sh` reads its flags and checks that it does not run as root.

Hedge does not move an earlier Fleet on a Mac yet. A Mac ran Fleet when it
has a Fleet launchd job (`dev.fleet.*`, `com.fleet.*`) or one of Fleet's
folders, such as `~/.config/fleet` or `~/.local/share/fleet`. On such a Mac,
`get.sh` takes only `--dry-run` after `--`. It stops each Fleet launchd job
with `launchctl bootout`, and turns it off with `launchctl disable`, so that
it stays off at the next login. It keeps their files. Then it says that it
installed nothing, points at the setup page, and exits: 0 when it stopped a
job, 1 when there was none. When a job does not stop or turn off, it prints
the command for that job and exits 1. To turn a job on again, run
`launchctl enable gui/<uid>/<label>`, then
`launchctl bootstrap gui/<uid> ~/Library/LaunchAgents/<label>.plist`.

It leaves Hedge's own jobs (`dev.hedge.*`) alone. Hedge on a Mac loads them
under the same labels, and its apply never turns a job on again, so a rerun
would leave that Mac without its jobs. To stop the jobs of an earlier
Hedge, run `launchctl bootout gui/<uid>/<label>` for each of them, and move
its `~/Library/LaunchAgents/<label>.plist` out of that folder so that it
does not start at the next login. Do not turn it off with
`launchctl disable`: Hedge on a Mac could not load a job under that label
again.

When `get.sh` cannot run `launchctl list` or read `~/Library/LaunchAgents`,
it cannot rule out Fleet. Then it says so, installs nothing, and exits 1.

With `-- --dry-run` on such a Mac, it changes no launchd job. It only names
each Fleet job that it would stop and turn off.

On a Mac, `get.sh` never moves Fleet. It never runs `retire-fleet` or
`import-fleet`, never relinks Fleet's `~/.local/bin/fleet`, and never
applies a copy of Fleet's profile that an earlier run left pending.

On every other Mac, it does the tools step:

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
so the `PATH` line goes into `~/.zprofile`. It installs no `t3`.

On a Mac, Hedge talks to one T3 home: `~/.t3`, the folder whose
`userdata/server-runtime.json` it reads. It runs the T3 Code app's own
`t3`, `~/.t3/bin/t3`, which the app writes when it opens, and never a `t3`
on `PATH`. It runs it from `/`, with `T3CODE_HOME` set to the real path of
`~/.t3` and without `VITE_DEV_SERVER_URL`, so a launcher written for another T3 home, a
T3 home the session sets, or the `.t3` of a Git worktree still reaches the
T3 Code in `~/.t3`. Setup, the T3 adapter, `hedge triage`, and the devbox
flows all run `t3` this way. The session with T3 Code's server issues and
revokes its token with the same T3 home. Other commands that Hedge runs and
reads the output of drop the session's `T3CODE_HOME` and
`VITE_DEV_SERVER_URL`, and keep `HOME` set, so a read of `~/.t3/userdata`
finds this home. Commands that Hedge runs in the terminal, or starts in the
background, keep the session's environment as it is. A `t3` among them still
runs pinned as above.

Before each run, Hedge checks the launcher and every folder on its way. It
checks each path before the paths below it, so it never looks through a
link:

- `HOME` is the real path of the home folder, spelled as the file system
  resolves it: absolute, with no link, `.` or `..` in it. A trailing slash
  is fine. Hedge does not resolve any other spelling on its own, also not
  one that reaches the same folder, and refuses a `HOME` that names no
  folder: the line says to set `HOME` to the real path, such as
  `/Users/<you>`.
- `~/.t3`, `~/.t3/bin` and `~/.t3/bin/t3` are not links. `~/.t3` and
  `~/.t3/bin` are folders, and `~/.t3/bin/t3` is a regular file that its
  owner may run and that has no other name, which a hard link would give it.
- The home, `~/.t3`, `~/.t3/bin` and `~/.t3/bin/t3` belong to the account
  that Hedge runs as. So `sudo` with your `HOME` runs no `t3`.
- None of them is writable by the group or by other accounts.
- Each folder above the home belongs to root or to the account that Hedge
  runs as, and is not writable by the group or by other accounts. The one
  exception is a folder that root owns with the sticky bit set, such as
  `/tmp`: there, only the owner of an entry can remove or rename it.

The engine's T3 adapter runs the same checks before each session it opens
with T3 Code's server, also the sessions in which `hedge apply` and
`hedge retire-fleet` read and turn off an old Fleet's T3 Code tasks. A
missing launcher does not stop such a session. The sessions that pack
commands open, such as `hedge thread read`, go through `withT3Session` in
`src/integrations/t3/session.ts`, which runs no such check yet.

When a check fails, Hedge runs no `t3` and the adapter opens no session.
Setup's first step stops, and `hedge apply`, `hedge retire-fleet` and
`hedge triage` show the same line. The devbox commands, such as
`hedge machine address`, run no `t3` either, and give their own line. The
lines are:

- Without a `~/.t3/bin/t3` that is a file its owner may run, the line says
  to open the T3 Code app once.
- For a link, it names the link and says to report it, since Hedge does not
  support a linked T3 home.
- When Hedge runs as root on a home that another account owns, it says to
  run Hedge as yourself, not with `sudo`.
- When another account owns `~/.t3/bin/t3`, others can write it, or it is a
  hard link, it says to keep it as it is and report it as a Hedge issue.
  It gives no step to change the file, since another account may have
  changed it already, and a step that makes such a file pass would let
  Hedge run it.
- When others can write `~`, `~/.t3` or `~/.t3/bin`, it says to make that
  folder writable only by you, such as with `chmod go-w <path>`, and gives
  no step below it. Until you fix it, another account could put a link, a
  hard link, or a file or folder of its own below it. The next run refuses
  each of these. The checks cannot tell a file of yours that another
  account moved into place from the launcher, so the line says that another
  account could have changed what is in the folder.
- When another account owns `~`, `~/.t3` or `~/.t3/bin`, it says that
  another account could have changed what is in it, and to keep it as it is
  and report it as a Hedge issue.
- For a folder above the home, it names the folder from the home, such as
  `~/..`, and says that Hedge supports only a home whose folders above it
  only you or root can change.

Hedge checks the owner and the write bits of each path before it checks
whether the path is a folder or a file, and of the launcher before it checks
that its owner may run it. So a path that another account owns or can write
never counts as missing, and a missing launcher means every path on its way
passed. `hedge apply` then changes no T3 Code state.
A missing launcher stops only the project adds. Setup checks the launcher
again on each run, also when it resumes after its first step.

These checks read only the POSIX owner and mode bits. They do not read
macOS access control lists (ACLs), so an ACL that lets another account write
one of these paths passes the checks. They also trust what the volume
reports, so a volume that ignores ownership passes too. Your own account,
and root, can still change the launcher between the check and the run. The
checks cover the launcher, not the T3 Code app that it starts: Hedge trusts
that app as you do when you open it.
Linux runs the `t3` on `PATH`, as before, without these checks.

Hedge runs the launcher from `/`, so on a Mac it adds a task's T3 project
only from an absolute path or one under `~/`, as pack scripts must name
theirs. It names any other task path and does not add it.

**Code.** `t3Command` and `appLauncherState` in
`src/adapters/t3/launcher.ts`, `localMachine` in `src/setup/commands.ts`,
and `t3ServerOn` in `src/adapters/t3/session.ts`.

`-- --dry-run` works as on Linux: it does the tools step,
installs the engine and its packages, and the `PATH` line in the login
file. Then it runs no setup. With `--profile <dir>` as well, it previews
the apply.

**Code.** `get.sh`: `fleet_on_mac`, `retire_mac_jobs`, `chip`, `developer_tools`, `mac_gh`, `direct_bun`, and `login_path`.

**Tests.** `src/get-macos.test.ts`, in `get.sh on macOS`, and
`src/get-macos-tools.test.ts`, in `get.sh tools step on macOS`.
`proof/fresh-mac.sh` runs the install on a fresh macOS runner in CI as
`install-smoke-macos`.

## Mac code for the install

The engine still holds code that runs only on a Mac. Nothing in the setup
path reaches it now. The Mac install will use it again.

| Code | What it did on the Mac |
| --- | --- |
| `src/adapters/jobs/launchd.ts`, `reconcileLaunchd` in `src/adapters/jobs/adapter.ts`, `launchdTimer` in `src/adapters/jobs/schedule.ts` | Ran Hedge's jobs as launchd agents. |
| The `mac` role: `thisMachine` in `src/profile/profile.ts`, the roles in `src/pack/manifest.ts` and `src/pack/types.ts`, the `os` from the role in `src/reconciler/resolve.ts`, and the "Set up this Mac" title and devbox question in `src/setup/setup.ts` | Made a Mac its own kind of machine, with `darwin` items. |
| `balanceThreads` in `src/setup/devbox-balance.ts` | Wrote T3 Code's load balancing weights on the Mac after `hedge devbox add`. |
| `accountHome` with `dscacheutil` in `src/adapters/run.ts` | Looked up the account's home folder. |
| `serverCli` in `src/adapters/t3/session.ts`, `darwinServerCommand` in `src/integrations/t3/server.ts` | Found the T3 Code app's server. |
| The 1Password signer path in `src/adapters/identity/signers.ts` | Signed commits with 1Password's Mac app. |
| `open` in `realMachine.openUrl` in `src/setup/commands.ts` | Opened sign-in pages in the Mac's browser. |
| `packs/hub/lib/hub-tunnel.ts` | Kept the Mac's own tunnel to the hub as a launchd agent. |
| The `darwin` branches in `packs/base/lib/prune.ts`, `packs/guards/lib/package-age.ts`, `src/lock.ts`, and `src/commands/triage.ts` | Used `lsof`, `rm -x`, `~/Library/Preferences`, `libSystem`, and `sw_vers`. |
| The Mac lock in `packs/base/lib/install-codex.sh` | Took the install lock with Python's `fcntl.flock`, because a Mac has no `flock`. |
| The human steps for the `mac` role in `packs/hub/pack.json`, such as trusting the hub's certificate in Keychain Access | Asked the person to do Mac-only steps. |
| The launchd pieces in `src/adapters/fleet/adapter.ts` | Retired an old Fleet's launchd agents. |
| The `needed-you` phases in `src/setup/timings.ts` | Read the Mac install's waits for the person. `get.sh` no longer writes them. |
