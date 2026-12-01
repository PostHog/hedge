# Setup note: Guards

Read this when the person picks the Guards pack.

Guards are hooks that check each shell command an agent runs and refuse the
risky ones, such as code piped from the network into a shell. A refusal tells
the agent whom to ask. Two guards start on with the pack, and the others
start off. Ask with your question tool, in one call:

- **Whether to keep the two guards that start on.** Recommend both:
  - `shell-guards`: refuses network code piped into a shell, code decoded
    from base64 or hex and run, packages the project lacks, GitHub owners
    outside their list, `pkill -f`, skipped Git hooks, force pushes without
    a lease, pushes to `main`, an agent's write to the decision ledger, and an
    agent's `hedge set` of a `guards.` setting. To leave it off, add
    `--workflows shell-guards=off`.
  - `package-age`: installs only package versions at least three days old.
    To leave it off, add `--workflows package-age=off`.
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

`merge-gate` makes an agent's Trunk enqueue or merge wait for a
`hedge proof gate` pass at the head of each open layer of the PR's stack, or
for the person's gate override at that head. Turn it on only when the person
proves PRs with the Quality gates pack: add `--workflows merge-gate=on`.
Repositories that merge without the gate, such as their own tooling, go in
`--set guards.merge-gate-exempt=<owner/name or owner/*, ...>`. In every
repository, these included, a head with a proof gap that an agent accepted
waits for the person's merge word for that head. That word is their "Merge"
answer on a merge card, and it counts only in the T3 thread that asked it, so
that thread merges or enqueues the PR itself.

`hedge pr merge <owner/repo#number> --head <full head sha>` is the one
command an agent merges with. It merges the PR, or posts `/trunk merge` where
only a merge queue may update the base branch. It refuses when the head
moved, when the person chose "Keep it open" for the PR, when the thread runs
in no mode full and the person chose no "Merge" on a merge card for that head
in that thread, or when the merge gate refuses the head, so outside the
repositories in `guards.merge-gate-exempt` it needs a `hedge proof gate` pass
at the head. A gate override lets a head past the gate, but it does not let
the thread merge. It refuses a repository whose owner the installed, signed
owner list does not name, or `guards.owners` where no list is installed, and
every other argument. An agent records the person's "Keep it open" with
`hedge decision record --mark 👤 --class merge --pr <owner/repo#number>` and
no `--condition`; it holds the PR until their later "Merge" on a merge card
at that head. A Trunk enqueue cannot bind the head: Trunk takes the head it
finds. To let agents run it without the
auto-mode review, add `Bash(hedge pr merge *)` to Claude's
`permissions.allow`. Codex runs it without asking. The `merge-gate` hook refuses the command unless it runs alone
and spelled out, with no wrapper, variable or shell around it.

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
