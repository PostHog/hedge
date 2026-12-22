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

Elsewhere, a direct merge that needs the person's word also takes a "ship it"
that they type in the T3 thread that merges. A Slack message, an agent's
message and quoted text never count. The message can name PRs, as
`ship it owner/repo#n`. Without a name it counts only while the thread links
one open PR and the message they answer names that PR and no other. A dream PR
must be named. It survives later pushes. The merge waits, and asks for no card, while a
required check is not green (any check, when the repository requires none),
while a required review is missing and while a reviewer requests changes.

Any newer message or answer from the person in that thread ends it, except
another "ship it" or a "Merge", also when it is about another PR. It also stops
counting after a newer "Keep it open", when an agent accepts a proof gap
that no card showed, and when the PR is graded critical and was not when they
typed it.

A PR that a bot or another person opened, or whose author GitHub does not
show, merges or enters the queue only on the person's word that names it: a
"Merge" on its card or a typed message. No mode or grant replaces that word.
"Another person" means another account than the machine's GitHub login.

Some repositories need the person's own answer before every merge. Put them in
`--set guards.merge-word-repos=<owner/name or owner/*, ...>`. The list is
empty by default. In a listed repository, each open PR of the stack waits for
the person's "Merge" at its current head, or for a typed "ship it" that names
it, for an enqueue and for a direct merge. No mode, grant or exemption
replaces that word. A push needs a new "Merge", but keeps a typed "ship it".
The word counts only in the T3 thread where the person gave it. The person's
gate override at that head also counts, from any thread, though a direct merge
outside mode full can still need its merge card. The setting works only while
`merge-gate` is on. When a listed repository gets a new name on GitHub, put the
new name in the list: the hook refuses a merge that uses the old name, but it
cannot connect the new name to an entry that holds only the old one.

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
