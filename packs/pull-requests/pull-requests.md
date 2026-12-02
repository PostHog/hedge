# PR workflow

The workflow that the mode skills, `full-stop`, `full-send`, and `stamp-pr` follow.

## Steps

1. Build it test-first with the `tdd` skill. Pick the test seams yourself and name them in the pull request description. Before the pull request opens, run the design pass in `PANEL.md` of the `qa-swarm` skill and fix what holds.
2. Open the pull request as a draft. Run the proofs it owes per `PROOF.md` of `qa-swarm`, and write the description with the `pr-description` skill, proof included.
3. Get at least one review round, as the **Rounds** of `qa-swarm` say. With the `hedge` CLI, `hedge proof` records the rounds, answers, and proofs. Without it, the `qa-swarm` ledger does. `hedge proof review` runs the panel of the review tier it picks from the merge-risk grade and the authored lines, and `hedge proof gate` needs that finished panel round, or, for a pull request my rules exempt from the swarm, an accepted panel gap: `hedge decision record --class proof-gap --kind panel --pr <owner/repo#n>`, with the mark the thread's mode allows. Check each finding against the code, fix what holds, and push.
4. Check every comment that other reviewers leave, bot or person, against the code. Fix what holds, or reply with the reason it does not. Resolve each bot thread you answered. `hedge proof gate` fails while a bot thread has no answer from you, and names each one. When `hedge proof` stops the review loop because the latest review found no bug that the pull request introduced, the loop is done: give the fixes a final read, and list each finding the base has too under "## Known issues" with its base lines. When the review budget is spent, or the same finding comes back after its fix, decide or ask as `hedge proof` prints.

With `pull-requests.gateOnCandidate` on, batch, then gate. After a review round, fix every finding of the round locally and push once. Then mark that pushed head with `hedge proof candidate`. Run `hedge proof gate`, wait for the final CI, ask the approval bot, and mark the pull request ready only on a candidate. `hedge proof gate` and its judge refuse every other head, the first gate of a pull request too. To count the heads that a gate checked after the first review, read the rows with `type` `gate` in `~/.local/state/hedge/decisions.jsonl` on the hub, or on the machine without one, by `repository`, `pr`, `commit`, `passed`, `at` (when the gate checked the head), and `landed`, count only the rows with `landed` `false`, and count each `commit` once; a gate that waits can share two rows for one head, and a refused gate writes no row. Compare `repository` in lower case, and start from every reviewed PR, so a PR with no counted head counts as zero. Start both samples once every machine that gates writes `landed`. With the setting off, the default, gate any head as before.

Run `qa-swarm` in place of step 3 when I ask for it, when I ask for `full-send`, or when the diff touches a danger area of the merge-risk rules in `pr-description`.

Decide or ask me about each review round and proof gap as `hedge proof` prints for the thread's mode; `hedge decision record --mark 🤖` and `hedge proof review --agent` refuse where the mode asks me. The mode's skill says what else comes to me. Send me `hedge decision report` when the work is done: its Decisions list and its end table.

Show me a comment before you post it as `pull-requests.commentApproval` says: `people` for comments that a person reads, `all` for every comment, `none` for no comment. This setting replaces the approval rule of `leaving-pr-comments`.

## Who reviews

Cast the reviewer from the review rows of the model table in `~/.agents/AGENTS.md`. The reviewer is always a session that did not write the code.

## Done

The work is done when the **lane gate** is green locally, the repo's **full gate** is green on the pull request's head, and every finding and review comment is fixed or rejected with a reason. With the `hedge` CLI, `hedge proof gate` also passes on the head.

- The **lane gate** is the typecheck, lint, the repo's guard tests, and the tests of every module the diff changes. A repo's own lane gate command replaces this list.
- The **full gate** is the required checks, or every check when the repo marks none required. Push and keep working while it runs. With `pull-requests.gateOnCandidate` on, wait for it only on a candidate. In a repo without CI, it is the full test suite, run locally once on the final head.

## Merging

Merge as the `rollout` skill says. When `pull-requests.mergeCommand` is set, use it in repos that name no other method.

Merge or enqueue without my merge card only in mode full from a grant of this thread, its own or inherited, and for own tooling. Any other merge or enqueue needs my word for it, whether or not the Hedge merge hook runs: my "Merge" on its merge card as `hedge decision --help` gives it, or a merge word the pack's rules name for it. The hook, when it runs, checks every agent merge and enqueue. When it refuses, act on its message once, then merge again: run `hedge proof gate` when it asks for a gate pass, or ask me the merge card it names, record my answer as it says, and merge only on my "Merge"; when it says to try again, that retry is the merge. Keep working on the rest while a card waits. When it refuses again for the same reason, names no such step, or says a time in the ledger cannot be read, stop and report it to me. Never edit the decision ledger by hand.

**Own tooling** is a pull request an agent merges alone in mode auto or full: this machine's GitHub login opened it, in a repository whose most specific grant is Full and is its own, `owner/name` or `owner/*`, never the grant for `*`. Merge it once it is ready, without a card, unless the hook holds it or my "Keep it open" does.

## Specs and ready pull requests

- Before you publish a spec, run the spec pass in `SPEC.md` of `qa-swarm` on the draft.
- When I say a pull request is ready, start with the **First pass** of `babysit-pr`: answer and resolve every review-bot thread before anything else.
