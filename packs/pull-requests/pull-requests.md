# PR workflow

The workflow that the mode skills and the delivery path in `ship-it` follow.

## Mode selection

Only the user switches modes. For an explicit switch, ask "Which mode should thread <id> run in?" with the question tool and record the choice as `hedge mode --help` says. Skip the switch when the requested mode already comes from a grant of this thread or its parent. Follow the mode that `hedge mode set` prints. On refusal, follow the printed instructions. If it says `Not recorded`, ask again once the hub answers. Never reuse that answer. If no next step is given, stop and report the unconfirmed mode.

In each destination thread, run `hedge mode show --repo <owner/name>` for its target repository. Use the mode and tracking issue label it prints. Children inherit a thread grant. Independent threads and side fixes take the most specific repository grant, otherwise Supervised.

## Shaping in Auto and Supervised

When `build` is installed, follow its **Brief** and **Shape**. Use the question cards from the T3 guide for grilling rounds. The user's choice to proceed with the settled scope confirms the brief. Skip a separate confirmation.

**Trivial fixes** include typos, reverts, version bumps, review fixes and single-cause bugs whose cause and fix the request names. Skip product questions if these leave scope and behavior settled.

### Without Build

Grill the user before planning a new capability or a substantial product or architecture change, even for one PR. Skip grilling only when the request or an approved brief settles the outcome, scope and major trade-offs. For other changes, bring back any open scope, architecture, contract or user-visible choice.

Check facts yourself. If the goal changes the options, ask who needs the change and why, then wait. Save scope and design for the next round. For example, learn what someone needs a CSV for before asking which rows to export.

Offer the smallest useful scope and explain each trade-off. A familiar pattern can inform your recommendation. Only the user can accept a narrower outcome. Group independent choices, up to four per card, with a recommendation for each. Settle the brief before editing. A request to explore ends with the agreed direction.

## Steps

1. Build it test-first with the `tdd` skill. Pick the test seams yourself and name them in the pull request description. Before the draft, follow **Design pass** in `PANEL.md` of `qa-swarm`. Use its **Combined design check** when that section exists and all its conditions hold. Otherwise run the separate pass and fix what holds.
2. Open the pull request as a draft. Run the proofs it owes per `PROOF.md` of `qa-swarm`, and write the description with the `pr-description` skill, proof included. Before the first counted `hedge proof gate`, declare every kind the pull request owes with `hedge proof require --kinds`, such as `prod-shape` and `cross-version` for a reader of saved data and `ui-walk` for a UI change, and capture each kind's evidence on HEAD. Then run `hedge proof gate --preview-judge` until it passes. Each failed counted gate spends one judge run of the `pull-requests.reviewCeiling` budget on the pull request, and a preview spends none.
3. Review it at the pull request's **review level**. Once the draft and its merge-risk callout exist, run `hedge proof level` before the first read, which pins the level. Set another level before that read only to raise it: to the level the work's ticket names in its `## Intake` when that one is higher, or to high when I asked for a QA swarm or when a hunk in a danger area of the merge-risk rules in `pr-description` needs more review than the level gives. Only my answer sets a level below the derived one. The mode's skill says who sets it. The level picks the panel's lenses, how many reads run, and when the loop ends; `hedge proof review --help` has its rules. Run the reads as the **Rounds** of `qa-swarm` say, with its prune pass after the last planned panel round's fixes while `pull-requests.antiOverengineering` is on. `hedge proof` records the reads, answers, and proofs. `hedge proof gate` needs the level's finished panel round, or, for a pull request my rules exempt from the swarm, an accepted panel gap: `hedge decision record --class proof-gap --kind panel --pr <owner/repo#n>`, with the mark the thread's mode allows. Check each finding against the code, and fix what holds in local commits.
4. Check every comment that other reviewers leave, bot or person, against the code. Fix what holds, or reply with the reason it does not. Resolve each bot thread you answered. `hedge proof gate` fails while a bot thread has no answer from you, and names each one. When `hedge proof` ends the loop or refuses a read, do what it prints, such as a final read of the fixes, a cut, or a revert. List each finding the base has too under "## Known issues" with its base lines.

Batch each round locally, so CI runs once per round and not once per fix. After the draft opens, run the `qa-swarm` panel and each later read on local commits: `hedge proof review` reads a HEAD that adds unpushed commits to the pull request's head. Fix every finding of the round in local commits, answer each with `hedge proof respond`, and push once when the round is done. With the shell guards on, Hedge refuses a push of the branch while its round has no findings yet, or leaves a finding unanswered that is not minor or nit. After the pull request is ready, fix every bot comment of a pass in local commits, and push them together once.

With `pull-requests.gateOnCandidate` on, batch, then gate. After a review round, fix every finding of the round locally and push once. Then mark that pushed head with `hedge proof candidate`. Run `hedge proof gate`, wait for the final CI, ask the approval bot, and mark the pull request ready only on a candidate. `hedge proof gate` and its judge refuse every other head, the first gate of a pull request too. To count the heads that a gate checked after the first review, print the gate rows of the decision ledger with `hedge decision gates --since <start> --json`, which reads them from the shared ledger, or on the machine without a hub, and read them by `repository`, `pr`, `commit`, `passed`, `at` (when the gate checked the head), and `landed`, count only the rows with `landed` `false`, and count each `commit` once; a gate that waits can share two rows for one head, and a refused gate writes no row. Compare `repository` in lower case, and start from every reviewed PR, so a PR with no counted head counts as zero. Start both samples once every machine that gates writes `landed`. With the setting off, the default, gate any head as before.

Decide or ask me about the review level and each proof gap, as the thread's mode says; `hedge decision record --mark 🤖` refuses where the mode asks me. The mode's skill says what else comes to me. Send me `hedge decision report` when the work is done: its Decisions list and its end table.

Show me a comment before you post it as `pull-requests.commentApproval` says: `people` for comments that a person reads, `all` for every comment, `none` for no comment. This setting replaces the approval rule of `leaving-pr-comments`.

## Review decisions

Follow `hedge proof respond --help` for triage and `hedge proof review --help` for the current limits. Follow refusals. Never recreate a PR or split a small fix into a stack to reset the budget.

- **Supervised** asks only the override questions the refusal names, under the conditions it gives. Ask before cutting scope.
- **Auto and Full** set a higher level when step 3 requires it with `hedge proof level set <level> --reason '<why>'`. Do not solicit overrides. At the cap, cut scope, revert unread work or record eligible non-blocking issues.
- **Closing read in Auto and Full.** For a blocker fix and its test, run `hedge proof review --scope final --base <last-reviewed-sha>` on the original branch before pushing. This also works on existing PRs after an upgrade. Leave a late review bot finding open until you push the verified fix. See `hedge proof review --help` for eligibility and retries. If a blocker remains, Auto holds the PR and reports the reason. Full closes the PR and files a follow-up.

## Who reviews

Cast the reviewer from the review rows of the model table in `~/.agents/AGENTS.md`. The reviewer is always a session that did not write the code.

## Done

The work is done when the **lane gate** is green locally, the repo's **full gate** is green on the pull request's head, and every finding and review comment is fixed or rejected with a reason, and `hedge proof gate` passes on the head.

- The **lane gate** is the typecheck, lint, the repo's guard tests, and the tests of every module the diff changes. A repo's own lane gate command replaces this list.
- The **full gate** is the required checks, or every check when the repo marks none required. Push and keep working while it runs. With `pull-requests.gateOnCandidate` on, wait for it only on a candidate. In a repo without CI, it is the full test suite, run locally once on the final head.

## Merging

A thread started from Slack runs in mode auto at most until the user
changes it by card. A Slack start never raises a mode. That thread and its descendants need a T3 merge card for each
pull request, even in mode full, in exempt repositories, and for an
enqueue. A message in Slack never approves a merge. Ask the exact question
from `hedge decision --help` in the thread that will merge. Record the answer
there. Merge only on "Merge" for the current head. Ask again after a push.
For a stack, ask one card with the exact question of each open layer that
needs an answer, lowest first, as `hedge proof gate` prints it. Each answer
counts only for its own pull request and head.
Submit the queue command on its own. A delegation from another machine
also needs a card when Hedge cannot check the remote parent.
Keep Slack work in this thread or a child with a T3 parent link.

In any other thread, "ship it" that I type there is my merge word: merge without a card once the checks and the
required reviews pass. The merge hook reads the message itself. A later push keeps it. My next message or answer in
that thread ends it, unless that is another "ship it" or a "Merge". Without a PR name it counts only while the
thread links one open pull request and your message before it ends with the line `Ship it owner/repo#n?` for that one. End
the message with that line when a PR is ready and you ask no card. The "ship it" itself
must name the PR in a repository that `guards.merge-word-repos` lists, for a dream PR, and for a PR
that a bot or another person opened. Such a PR merges or enters the queue only on my word that names it, in every
mode. When the word does not count, the hook's refusal says why, and names the card to ask. When it says to wait, wait
and ask no card.

Merge as the `rollout` skill says. When `pull-requests.mergeCommand` is set, use it in repos that name no other method.

## Plans and ready pull requests

- Before you publish a spec, and before the shape round of an issue or a map, run the plan pass in `SPEC.md` of `qa-swarm` on the draft while `pull-requests.antiOverengineering` is on.
- When I say a pull request is ready, start with the **First pass** of `babysit-pr`: answer and resolve every review-bot thread before anything else.
