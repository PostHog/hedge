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
    a lease, pushes to `main`, a push past a PR's review budget that will not
    carry its last read, an agent's write to the decision ledger, an
    agent's `hedge set` of a `guards.` setting, an agent's `t3 auth` or
    `t3 pair` call that mints a T3 session or pairing token, and an agent's
    shell or edit write in T3's workflows folder. To leave it off, add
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

The T3 guards stop an agent that follows a documented path: a minted T3
client session can answer a question card or a T3 workflow question as a
person, and a file in T3's workflows folder runs as T3 server code outside
every hook. They do not stop a process that runs as the same OS user and
writes T3's database or files with its own code.

Two more guards run only on a Linux devbox and need root and the person's
keyboard there: `git-allowlist`, a signed list of the GitHub owners Git may
use, and `oom-survival`, which stops a runaway build before memory runs out.
Leave them off on a first setup.

## What this pack does for you

Guards are hooks. While `shell-guards` is on, they check each shell command
an agent runs. A risky command gets a refusal, such as code piped from the
network into a shell, or a push past review, also when a prompt injection
slips it in. The refusal names you, so the agent stops and asks you.
