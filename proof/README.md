# Fresh-Linux-user proof

`fresh-linux.sh` proves that a newcomer on a fresh Linux machine gets a working
Hedge from the public one-liner, and that a devbox gets the same setup from
the profile repo. Run it as root on a throwaway Linux box with systemd, cron,
`ss`, and python3. It never touches the box owner's files, accounts, crontab,
or T3 Code. It stops cron while it runs and starts it again at the end, so a
scheduled job cannot change a home between two snapshots or move the engine
off the copy under proof.

```sh
sudo sh proof/fresh-linux.sh
```

## What it does

1. It creates user A with a new home inside the proof's work folder, an empty
   `~/.ssh`, and lingering on. It refuses to start when a user of that name
   exists. It also writes a systemd drop-in for T3 Code's service,
   `t3code.service`, whose `ExecStartPre=` copies
   `~/.t3/userdata/settings.json` into the work folder when the service first
   starts. Hedge does not manage that drop-in folder. A runs the one-liner
   with no environment from the box owner:

   ```sh
   curl -fsSL https://raw.githubusercontent.com/PostHog/hedge/main/get.sh | sh -s -- -- --non-interactive --preset everyday --plan both
   ```

   The first run installs Bun, gh, and T3 Code, then stops at the GitHub
   sign-in.
2. A signs in to GitHub: the proof moves the real gh aside and puts a sandbox
   `gh` (`sandbox-gh.sh`) first on A's PATH. The sandbox is the account
   `hedge-proof`, and its repos are bare repos in the proof's work folder.
   A runs the one-liner again. Setup creates the profile repo, applies it, and
   stops at the Claude sign-in, which stays open on purpose.
3. It creates user B, clones the profile repo A made, and runs its
   `install.sh`, the way a devbox does.
4. It checks each user, and prints `PASS` or `FAIL` per check:
   - the Git author is `hedge-proof`, not the box owner;
   - the Claude and Codex settings hold no hub, tunnel, or proxy key;
   - the crontab holds the Base pack's jobs, `worktree-prune` included;
   - when T3 Code's service first started, `~/.t3/userdata/settings.json`
     held every key Hedge seeds, with Hedge's values, as Hedge records them in
     `~/.config/hedge/t3-settings.json`;
   - a process of the user's `t3code.service` listens on the port in
     `~/.t3/userdata/server-runtime.json`, and no other process listens on
     that port;
   - a new login shell runs `hedge`, from the login file get.sh picks by
     `$SHELL` (`~/.profile` for bash, unless `~/.bash_profile` or
     `~/.bash_login` exists);
   - `codex --version` runs with no `node` on the user's PATH. When the box
     has its own Node, the check runs with a PATH that leaves out that
     folder, and says so;
   - `hedge doctor` exits 0 with nothing open and no kept values. Hedge's
     doctor reports no sign-ins: the Claude and ChatGPT sign-ins are setup
     steps;
   - `hedge apply` again and `install.sh` again exit 0 with `Applied 0
     changes.`, and the one-liner again exits 2 with only sign-ins open. None
     of them changes the home: file contents, modes, and symlink targets stay
     the same. Caches, logs, and Codex's scratch folder `~/.codex/tmp` do not
     count. For the runtime folders `~/.bun` and `~/.local/share/claude`, the
     proof compares the versions and link targets of `bun`, `claude`,
     `codex`, and `t3` instead.
5. It removes both users, their crontabs, and the work folder with their
   homes. The homes live only in the proof's own new work folder, so cleanup
   never deletes a home outside it. Cleanup removes an account only when its
   home is the proof's home for it. When an account cannot be removed, cleanup
   keeps the work folder and the proof exits non-zero.

It exits 1 when a check fails.

## Proving a local copy

CI proves a pull request's tree this way. Set `HEDGE_PROOF_ENGINE` to a Git
repo or bundle of the engine. The proof then serves `get.sh` from that copy
with `curl file://...`, and sets `HEDGE_ENGINE_REPO` so get.sh fetches the
engine from it. User B's `install.sh` downloads get.sh from
`raw.githubusercontent.com`, so the proof puts a `curl` first on each user's
PATH that serves that one URL from the copy and passes every other call to the
real `curl`. The check `get.sh source` fails when B's `install.sh` did not
fetch get.sh through it.

```sh
sudo HEDGE_PROOF_ENGINE=/path/to/hedge sh proof/fresh-linux.sh
```

`HEDGE_PROOF_REF` picks the engine ref, `main` by default. The copy's `main`
points at the same commit, because setup pins the profile's engine at `main`
and user B's `install.sh` fetches get.sh at that ref.

```sh
sudo HEDGE_PROOF_ENGINE=/path/to/engine.bundle HEDGE_PROOF_REF=my-branch sh proof/fresh-linux.sh
```

## What is real

Everything but GitHub: get.sh's downloads, the T3 Code installer, the Claude
Code and Codex installs, cron, systemd, and T3 Code's service. The sandbox
`gh` stands in for one GitHub account, and a Git `insteadOf` rule in the
users' environment sends `https://github.com/hedge-proof/` to its bare repos.
Other GitHub URLs, such as the skill sources, stay real.

# Fresh-Mac proof

`fresh-mac.sh` proves that a newcomer on a Mac gets a working Hedge from the
one-liner. The CI job
`install-smoke-macos` runs it on GitHub's `macos-26` runner for each pull
request. Run it on a throwaway Mac with a GUI login, as the logged-in user
and without sudo:

```sh
HEDGE_PROOF_ENGINE=/path/to/hedge sh proof/fresh-mac.sh
```

A second macOS user has no GUI session, so its LaunchAgents cannot load.
The proof runs as the logged-in user instead, with a new, empty `HOME` in
its work folder and `HEDGE_ACCOUNT_HOME` set to the same folder, so Hedge
manages that home as the account's own.

## What it does

1. It checks that launchd has the user's GUI domain (`launchctl print
   gui/<uid>`) and runs no `dev.hedge.*` job yet, and prints the macOS
   version, the chip, the developer tools, and where each tool is on the
   runner's `PATH` and on the proof's `PATH`. It also prints what `get.sh`
   reads to pick the builds for the chip: `uname -m`, `sysctl -n` for
   `sysctl.proc_translated`, `hw.optional.arm64` and a name that does not
   exist, and the `git` in the folder that `xcode-select -p` names.
2. It serves `get.sh` and the engine from `HEDGE_PROOF_ENGINE` at
   `HEDGE_PROOF_COMMIT` (the repo's `HEAD` by default). CI passes the pull
   request's head commit.
3. Each run starts from a controlled `PATH`: the home's `~/.proof/bin`, then
   `/usr/bin:/bin:/usr/sbin:/sbin`. This `PATH` holds no `gh`, so `get.sh`
   installs `gh` from its pinned release into `~/.local/bin`. No `t3` is
   on this `PATH`. Each home gets a stand-in for the T3 Code app's launcher
   at `~/.t3/bin/t3`, because setup checks for it before the GitHub
   sign-in. The stand-in writes each call to `~/.proof/t3-calls`, with the
   `T3CODE_HOME` and `VITE_DEV_SERVER_URL` it gets and the folder it runs
   in. It also makes the state folder of the T3 home it gets, as T3 Code
   does. `check_t3_app` removes `~/.t3`.
4. The newcomer runs
   `curl -fsSL <get.sh> | sh -s -- -- --non-interactive --preset everyday --plan both`.
   Setup stops at the GitHub sign-in with its instruction. The installed
   engine must be at the tested commit. `~/.local/bin/gh` must be the pinned
   `gh`, and `~/.bun/bin/bun` the pinned Bun.
5. The newcomer signs in: the sandbox `gh` (`sandbox-gh.sh`) goes into
   `~/.proof/bin`, and the `gh` that `get.sh` installed moves to
   `~/.proof/real`, as in the Linux proof. The one-liner runs again. Setup creates
   the profile repo, applies it, and stops at the Claude sign-in.
6. It checks that each LaunchAgent Hedge wrote is loaded in `gui/<uid>`,
   that a fresh `/bin/zsh -lc` without the installer's `PATH` runs
   `~/.local/bin/hedge`, and that launchd runs one Hedge job on
   `launchctl kickstart` and the job writes its log, the marker. The exit
   code and the "no profile on this machine" line must come from one run,
   the run that started after the read before the kickstart. So that read
   must succeed and show a run count and the state `not running`; the
   check waits for that state. The proof empties the marker before the
   kickstart and fails when it cannot. A failed read after the kickstart is
   tried again, and the read that ends the wait must succeed, show the state
   `not running`, and show a larger run count. The run passes with exit 0,
   or with exit 1 when the count grew by exactly one and the marker holds
   the "no profile on this machine" line. A signal or any other exit fails.
   `proof/launchd-run.sh` holds this check, and
   `src/proof-launchd-run.test.ts` tests it with a stubbed `launchctl`.
   Then it runs that job's launcher with the proof's home, which must exit
   0.
7. It runs the one-liner a third time. It must exit 2 with only sign-ins
   open and leave the managed files, the loaded LaunchAgents, and the
   launchd switches of Hedge's labels as they were. Then it checks the
   LaunchAgents and the marker again. Last, it makes `~/.config/fleet`, a
   folder of an earlier Fleet, and runs the one-liner once more. It must exit
   1 with the Fleet stop and change no file, LaunchAgent, or launchd switch
   of Hedge.
8. It calls `check_app_t3` in the same home. With no `t3` on `PATH`, it
   runs `hedge triage --print` with `T3CODE_HOME` set to another folder and
   `VITE_DEV_SERVER_URL` set. Triage must exit 0 and name the stand-in's
   version after a call of `~/.t3/bin/t3 --version`. Every call must run
   from `/`, with `T3CODE_HOME` set to `~/.t3` and no dev server. The other
   folder must stay absent.
   Then it calls `check_untrusted_app_t3` in the same home. It makes
   `~/.t3/bin` writable by the group, and then `~/.t3/bin/t3` writable by
   other accounts, and runs `hedge triage --print` each time. Triage must
   exit 0 and call no `~/.t3/bin/t3`. For the folder, it must name it with
   the `chmod go-w` line and give no step below it. For the launcher, it must say to delete it and
   open the app, with no `chmod`. It removes the write bits after each run.
   Then it calls `check_update_track` in the same home. It adds a stand-in
   `t3` on `PATH` next to the app's launcher, both writing each call to
   `~/.proof/t3-calls`, and runs `hedge agent-update`, the nightly job's
   command. The command must say that the T3 Code app updates itself and
   call neither `t3`. Setup and its reruns must have written no
   `desktop-settings.json`. Then it makes the home look like a Mac from
   before Hedge left the app's update track alone: Hedge's record owns both
   track fields, `updateChannel` still holds the `nightly` that Hedge wrote,
   and `updateChannelConfiguredByUser` no longer matches. `hedge apply` must
   exit 0 and leave `desktop-settings.json` as it was, so it neither removes
   the value it once wrote nor writes back the one it no longer matches. `hedge apply --adopt` of
   that file must exit 1 with "nothing to adopt" and leave the file as it
   was. Last, `hedge packs --workflows t3-tuned=off` must exit 0 and remove
   `defaultThreadEnvMode` from a `settings.json` that still reads as a JSON
   object, which shows that Hedge still owns `settings.json` after the apply
   over the old record.
9. It calls `check_t3_app` and `check_first_run`. Each starts from a new
   home of its own with `fresh_home`, which first boots out the jobs the
   homes before it loaded. `check_t3_app` removes the home's `~/.t3`,
   links the `gh` that `get.sh` installed, signed out, and runs the
   installed `hedge setup` with no `t3` on `PATH`. It must stop at its first
   step with the line to open the T3 Code app once, and leave no
   `~/.local/bin/t3` and no `~/.t3`.
   `check_first_run` signs in to the sandbox GitHub account, which has no
   profile repo yet, and puts a signed-in stand-in `claude` on the `PATH`,
   with no `codex`. It runs the one-liner with `--preset everyday` and no
   `--plan`. Setup must reach its done screen with exit 0, push a profile
   with plan `claude`, ask no ChatGPT sign-in, give the `/build` prompt, and
   install the build skill at `~/.claude/skills/build/SKILL.md`.
10. On exit it prints a failure report when a check failed, boots out each
    launchd job it loaded, and removes its work folder. When launchd still
    runs a Hedge job, it keeps the folder and exits non-zero.

## What is real

Everything but GitHub and T3 Code: get.sh's downloads, the Claude Code and
Codex installs, launchd, and the login shell. `check_first_run` is the one
exception: its `claude` is a stand-in that is signed in and answers a
request, and its home has no `codex`. The `gh` that `get.sh` installed stays
signed out up to the sign-in stop. A launchd job runs with the runner
user's real `HOME`, not the proof's home, so the marker shows that launchd
started Hedge's job, not what the job did. The launcher run with the
proof's home shows what the job does.
