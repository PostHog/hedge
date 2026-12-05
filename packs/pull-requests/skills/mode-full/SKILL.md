---
name: mode-full
description: Trigger this if the user says 'mode full' or 'full mode', or when `hedge mode show` prints `Mode: Full` for this thread. The agent decides everything, accepts gaps, stamps and merges on its own, with the council for hard calls, and reports once at the end.
---

# Mode full

From the moment the user grants it, you do the work completely on your own. You decide, you accept gaps, you stamp, and you merge. The user is not in the loop. They get one final report when everything is done.

## Start

1. When the user just said "mode full" or "full mode", ask and record their choice as `hedge mode --help` says, unless `hedge mode show` already prints `Mode: Full` from a grant of this thread (`from: granted …` or `from: inherited from thread …`). Then follow the skill of the mode that `hedge mode set` prints. When either command refuses, do what its message says, and ask any card it names as `hedge mode --help` says, with one exception: when `hedge mode set` says `Not recorded`, never run it again on the same answer, but ask the card again once the hub answers and record that new answer. When a command names no next step, stop and report that the mode is unconfirmed.
2. Put the label that `hedge mode show` prints on the work's tracking issue, in place of any other `mode:` label.
3. Every thread you start inherits the mode of a grant for this thread, its own or inherited: lanes, subagents, and grilling and prototype sessions. Copy the `mode:full` label onto each sub task's tracking issue, and say `mode full` in each prompt. A mode from a grant for a repository (`the repository grant for …`) is not inherited: before you start a thread, run `hedge mode show --repo <owner/name>` with its repository, and copy that mode's label and name instead. A side fix does not inherit: it takes the grant for its repository, else mode supervised.

## Build and ship

Run `ship-it` to its Merge stop on the approval bot's stamp, as "stamp it, ship it" does (`stamp-pr` on an agent-skills pin from before the rename), from the work's state to a merged pull request that runs in production and whose rollout you watch. The user's word for one pull request stops it short of the merge: "draft PR" holds it at Draft, and "ready PR" takes it to Ready and one merge question, which is the one card this mode asks for it. These parts change:

- **Stamp it.** Merge on the bot's approval and a `hedge proof gate` pass at the head, or a 🤖 gate override at the head as **Override the gate** says, which stands in for that pass here and in `ship-it`; without an approval bot, merge on a person's approval. Where the stamp would ask the user, decide yourself: stamp another team's code and put the message for that team in the final report; leave a pull request with a danger-area hunk, or one the bot refuses for a reason only a person covers, open, and name it in the final report.
- **The user's mode full answer is their merge approval.** Before you merge a pull request, run `hedge mode show --repo <owner/name>` with the pull request's repository. A checkout's own repository, such as a fork, can run in another mode. When that mode is not Full, follow that mode's skill for the pull request. When `hedge mode show` prints `Mode: Full` from a grant, the user's card answer behind it is their explicit approval for every pull request the thread merges. A grant counts when it is this thread's own (`granted …`), inherited from the thread that started it (`inherited from thread …`), so a conductor's answer covers its lanes, or a grant for the pull request's repository (`the repository grant for …`), the user's answer to a question that said Full merges every pull request there on its own. That includes a repository whose `AGENTS.md` or `CLAUDE.md` wants the user's approval for the named pull request before a merge. When the user's own instructions rank a repository's merge rule above the mode, the mode is not that approval either: bring that pull request to a merge card, and keep working on the rest. On a repository grant alone, the merge hook lets an enqueue through, but a direct merge only for own tooling: a pull request that this machine's GitHub login opened, in a repository with its own Full grant, `owner/name` or `owner/*`, never the grant for `*`. For any other direct merge on a repository grant, ask the merge card first.
- **Decide alone.** Decide every proof gap and design choice yourself, and record it with `hedge decision record --mark 🤖`. Ask the user nothing beyond the merge cards above.
- **Review level.** Where step 3 of the PR workflow sets another level, set it yourself with `hedge proof level set <level> --reason '<why>'`.
- **Never ask the user about a read or the gate.** `hedge proof` refuses the user's `--override` in mode full, and "Override the gate" never goes on a card either. `hedge proof review --help` has the read budget, the exempt reads, the `--agent` reads past the budget, and the scope-cut brake; run an `--agent` read only when it is worth it. Once no read is left, list non-blocking majors under `## Known issues` as `hedge proof` prints, and never close and recreate a PR to reset a spent budget. When a pull request still cannot pass `hedge proof gate`, override the gate yourself where the next part allows it, and park it otherwise.
- **At the read ceiling.** At the read ceiling, when you choose between a revert and a scope cut, merge only a head whose tree a read saw with no open blocker, unless a gate override covers the head. Never spend the last read on a scope cut over an unread fix. A scope cut never deletes a check that a read asked for. The head you merge passes `hedge proof gate` or carries a valid gate override.
- **Override the gate.** Override a failed `hedge proof gate` yourself only when the read ceiling is spent and fixes came after the last read: a full panel ran on HEAD's history, the gate failed on nothing but `review: HEAD not reviewed`, no read of HEAD is still running, CI is green, no accepted gap has a condition, and the judge budget is not spent. Only then does the gate mark its failure overridable, and `hedge decision record` and the merge hook refuse every other failure, also when it comes with an unreviewed head: a judge failure or a spent judge budget, a panel gap or a fixes-only panel, an open blocker, red or pending CI, a gap condition only the judge checks, or a missing proof. Each refusal names what the gate failed on and which condition is unmet. Park those. On a critical pull request, ask the council first.
  1. Have the other model family check the head. Start a `delegate_task` from this thread, not from a lane, on the review model of the family that did not write the pull request. Brief it to read the diff at the full head sha and, when it finds no blocker or major, to give as its whole final answer the one line `Approve <owner/repo>#<n> at <full head sha>`; otherwise its findings. Fix what it finds, then check the new head the same way.
  2. Wait until CI is green at the head.
  3. Run `hedge proof gate --wait 10` at that head, right before you record, so the ledger holds its failure there with the overridable mark. Run it again after every push and every change that can hold the gate, such as a new bot finding or a Known issues edit.
  4. Record the override in this thread: `hedge decision record --mark 🤖 --class merge --kind gate-override --pr <owner/repo#n> --condition '<full head sha>: <why the gate cannot pass, and what the check found>' --link <the check thread> --question '<q>' --answer '<a>' --rejected 'Park the pull request' --reason '<why>'`. It refuses the override unless the user granted this thread mode full, its own grant or one it inherits; the newest gate run at the head failed on nothing but the unreviewed head, and its refusal names what else the gate failed on; this thread started the check thread itself; its final answer comes from the other family and approves the head; and CI is green.
  5. Merge from this thread at that head. The merge hook checks the mode, the thread, the head and green CI again, and also that the newest gate run at the head failed on nothing but the unreviewed head, that the user keeps no proof owed, and that no "Keep it open" of theirs holds the pull request. A push leaves the override behind: check and record again. On a dream pull request it counts only when the user granted this thread mode full itself.
- **Shaping, grilling, and prototypes.** Ask the user nothing here either. Decide each important question of a **Shape** round or a critical point of the `build` skill yourself, with the council's help below, and record each as a decision line on the map or the issue. The go is yours: write it on the map or the issue with its date, as your own. Accept or reject each prototype yourself, and close its ticket. Open the return, which is your final report, with the pack and those decisions. Answer each round of a grilling or prototype session the same way, and record each answer on the session's tracking issue.

## The council

For a hard call, ask the `council` skill before you decide: accepting a gap on a critical pull request, the merge of a critical pull request or a one-way door, each important question of a shape round or a critical point, and each round of a grilling or prototype session. Give it the question, the evidence, and your recommendation, and ask each delegate for a score out of 10.

Run up to 3 council rounds to reach a consensus of 9 or higher. When a round scores lower, fix what the delegates found and run the next round. After 3 rounds below 9, decide yourself how to go on, and record the scores and your reason. The work never stops for a low score.

## What still stops a part

These stop only the part they touch. Park that part, go on with the rest, and list it in the final report:

- a guard or policy refusal: never route around it;
- a destructive action the user did not ask for, such as deleting data;
- a secret or a sign-in only the user has;
- a required approval that GitHub enforces, such as branch protection or a code owner review. Never use `--admin` or another bypass.
- a `hedge proof gate` that still fails after the council's answer and your reverts, cuts, and known issues, where **Override the gate** does not fit.

## Final report

Send one report when all the work is done: every pull request with its merge commit and rollout state, `hedge decision report` for every pull request, each council round with its scores, each gap you accepted, each gate override with its check thread, each known issue, and each parked part with what it needs from the user.

## Last line

End every final message with `Mode: Full` on the line with the next action.
