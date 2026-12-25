# Setup note: Guards

Read this when the person keeps the Guards pack on or picks it. Base turns
it on by default. To leave the whole pack off, add `--remove guards`.

Guards are hooks that check each shell command an agent runs and refuse the
risky ones, such as code piped from the network into a shell. A refusal tells
the agent whom to ask. Two guards start on with the pack, and the others
start off. Ask with your question tool, in one call:

- **Whether to keep the two guards that start on.** Recommend both:
  - `shell-guards`: refuses network code piped into a shell, code decoded
    from base64 or hex and run, packages the project lacks, GitHub owners
    outside their list, `pkill -f`, skipped Git hooks, force pushes without
    a lease, pushes to `main`, a push past a PR's review budget that will not
    carry its last read, an agent's write to the decision ledger, and an
    agent's `hedge set` of a `guards.` setting. To leave it off, add
    `--workflows shell-guards=off`.
  - `package-age`: sets a three-day minimum age when Bun and pnpm select
    versions. A lockfile can still install a newer version it already pins.
    To leave it off, add `--workflows package-age=off`. Turning it off removes only unchanged entries marked by Hedge.
    On a Mac where a sandbox blocks the global pnpm config, run
    `hedge package-age --skip-pnpm` to keep the rule only for Bun on that Mac.
    Other pnpm projects on that Mac lose Hedge's three-day minimum. Project
    settings and other machines stay the same.
    Hedge moves `~/Library/Preferences/pnpm/config.yaml` into a new
    `hedge-backup-*` folder beside it only if the file contains exactly the
    line Hedge wrote. It leaves personal files and links in place. If the
    sandbox blocks one of those files, pnpm can still fail.
    Turning off the whole workflow still removes unchanged Hedge entries
    from both tools, including a Hedge line in a personal pnpm file.
    Run `hedge package-age --include-pnpm` to manage pnpm again on the next
    run of the workflow. Hedge keeps the backup.
- **Their first name**, for the refusal message. Add
  `--set guards.person=<name>`.
- **Which GitHub owners agents may use**: their login and their orgs,
  separated by commas. Add `--set guards.owners=<owners>`. The shell guards
  then also refuse a gh owner that is not spelled out, such as `$ORG` or
  `$(…)`, because the shell could fill in any owner.
- **Which repositories take pushes straight to `main`**, if any, as
  `owner/name` separated by commas. The shell guards refuse a push to `main`
  or `master` of any other GitHub repository, unless its `AGENTS.md` says to
  push there. Add `--set guards.main-push-repos=<repos>`.

To let a repository use its own workflow, the person can set
`guards.workflow-off-repos` in their profile. Only the person changes it.
List exact GitHub names separated by commas. For example,
`example/project` covers `~/dev/github.com/example/project` and its linked
worktrees. For a clone in another directory under home, write
`example/project=~/dev/project`. Use the actual path with the same case.
Run `hedge update` on each machine after changing the profile.

Hedge checks the clone and its fetch and push destinations. A wildcard,
an unknown checkout or a changed origin keeps the normal workflow. A
matching session follows the repository's rules for building, direct
pushes, review and proof. Run a push to origin or a merge on its own.
Mixed commands keep the usual checks. Secret redaction, machine safeguards,
Git hooks and GitHub's rules still apply. When enabled, the merge gate
still checks the decision ledger for a person's “Keep it open” decision
and requires Slack-started threads to get approval for merges and enqueues.
Direct pushes have no PR approval step.

`merge-gate` makes an agent's Trunk enqueue or merge wait for a
`hedge proof gate` pass at the head of each open layer of the PR's stack, or
for the person's gate override at that head. Turn it on only when the person
proves PRs with the Quality gates pack: add `--workflows merge-gate=on`.
Repositories that merge without the gate, such as their own tooling, go in
`--set guards.merge-gate-exempt=<owner/name or owner/*, ...>`. In every
repository with the project workflow on, these included, a head with a proof gap that an agent accepted
waits for the person's merge word for that head. That word is their "Merge"
answer on a merge card, and it counts only in the T3 thread that asked it, so
that thread merges or enqueues the PR itself.

When the person adds Claude allow rules that let agents request reviewers or
post `/trunk merge` without the auto-mode review, list the same rules, one per
line, in `guards.allow-rules`. The shell guards then refuse each command such a
rule matches that does more than request reviewers or post one bare Trunk
command. The guards refuse every shell call while that list names a rule they
cannot narrow.

`gh-stack` installs GitHub's `gh stack` extension at a pinned version and
checks its digest. The shell guards refuse every other gh extension, and count
the branches a `gh stack push` sends toward the burst limit. Turn it on only
when the person stacks pull requests with `gh stack`: add
`--workflows gh-stack=on`.

Two more guards run only on a Linux devbox and need root and the person's
keyboard there: `git-allowlist`, a signed list of the GitHub owners Git may
use, and `oom-survival`, which stops a runaway build before memory runs out.
Leave them off on a first setup.

## What this pack does for you

Guards are hooks. While `shell-guards` is on, they check each shell command
an agent runs. A risky command gets a refusal, such as code piped from the
network into a shell, or a push past review, also when a prompt injection
slips it in. The refusal names you, so the agent stops and asks you.
