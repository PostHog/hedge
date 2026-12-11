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

- **Stamp it.** Merge on the bot's approval and a `hedge proof gate` pass at the head; without an approval bot, merge on a person's approval. Where the stamp would ask the user, decide yourself: stamp another team's code and put the message for that team in the final report; leave a pull request with a danger-area hunk, or one the bot refuses for a reason only a person covers, open, and name it in the final report.
- **The user's mode full answer is their merge approval.** Before you merge a pull request, run `hedge mode show --repo <owner/name>` with the pull request's repository. A checkout's own repository, such as a fork, can run in another mode. When that mode is not Full, follow that mode's skill for the pull request. When `hedge mode show` prints `Mode: Full` from a grant, the user's card answer behind it is their explicit approval for every pull request the thread merges. A grant counts when it is this thread's own (`granted …`), inherited from the thread that started it (`inherited from thread …`), so a conductor's answer covers its lanes, or a grant for the pull request's repository (`the repository grant for …`), the user's answer to a question that said Full merges every pull request there on its own. That includes a repository whose `AGENTS.md` or `CLAUDE.md` wants the user's approval for the named pull request before a merge. When the user's own instructions rank a repository's merge rule above the mode, the mode is not that approval either: bring that pull request to a merge card, and keep working on the rest. On a repository grant alone, the merge hook lets an enqueue through, but a direct merge only for own tooling: a pull request that this machine's GitHub login opened, in a repository with its own Full grant, `owner/name` or `owner/*`, never the grant for `*`. For any other direct merge on a repository grant, ask the merge card first.
- **Decide alone.** Decide every proof gap and design choice yourself, and record it with `hedge decision record --mark 🤖`. Ask the user nothing during autonomous work beyond the merge cards above and a broadcast card below.
- **Review level.** Where step 3 of the PR workflow sets another level, set it yourself with `hedge proof level set <level> --reason '<why>'`.
- **Never solicit a read or a gate override.** During autonomous work, never ask the user for a review-round `--override` card or an "Override the gate" card. Triage each finding by the triage rule that `hedge proof respond --help` prints. No agent read runs past the cap that `hedge proof review --help` sets, except one closing read: when the latest read found blockers, commit a fix and a test for each, answer each blocker fixed or rejected, and run `hedge proof review --scope final` on that commit before you push it. At the cap, revert or cut the unread commit, list non-blocking majors under `## Known issues` as `hedge proof` prints, and never close and recreate a PR to reset a spent budget. When the closing read is spent or does not apply and a blocker stays open, end the pull request as the refusal says: close it with a follow-up issue that reopens it. Never end a turn on a question about it.
- **Brief, shaping, grilling, and prototypes.** Ask the user nothing here either. Run **Brief** in `build` when installed, and settle every unsettled scope or architecture commitment, critical point, or prototype yourself, with the council's help below, and record each as a decision line on the map or the issue. The go is yours: write it on the map or the issue with its date, as your own. Accept or reject each prototype yourself, and close its ticket. Open the return, which is your final report, with the brief and those decisions. Answer each round of a grilling or prototype session the same way, and record each answer on the session's tracking issue.

## The council

For a hard call, ask the `council` skill before you decide: accepting a gap on a critical pull request, the merge of a critical pull request or a one-way door, every unsettled commitment of a brief or critical point, and each round of a grilling or prototype session. Give it the question, the evidence, and your recommendation, and ask each delegate for a score out of 10.

Run up to 3 council rounds to reach a consensus of 9 or higher. When a round scores lower, fix what the delegates found and run the next round. After 3 rounds below 9, decide yourself how to go on, and record the scores and your reason. The work never stops for a low score.

## What still stops a part

These stop only the part they touch. Park that part, go on with the rest, and list it in the final report:

- a guard or policy refusal: never route around it;
- a destructive action the user did not ask for, such as deleting data;
- a secret or a sign-in only the user has;
- a broadcast that asks people to approve a pull request, such as the approval bot's broadcast to a review channel. Your mode, a grant, or a lane's prompt never sends one. Only the user's yes to it for that pull request on your question tool in this thread does. Ask that card only for a critical, time-sensitive pull request, and recommend no broadcast;
- a required approval that GitHub enforces, such as branch protection or a code owner review. Never use `--admin` or another bypass.
- a `hedge proof gate` that still fails after the council's answer and your reverts, cuts, and known issues, for a reason other than a spent review cap.

## When the user steps in

Once a part stops or parks and the user replies with a decision or go-ahead, such as "continue", another review round, or "ship it", stay in mode full. Never ask the user to switch to mode auto or mode supervised to record their override.

- **Another review round.** When the user asks for another read past the cap, confirm it with your question tool using the procedure in `hedge proof review --help`. Only when they choose `"Run one more round"`, run the command again with `--override` quoting the date and their full option label, and continue in mode full.
- **Merge past a failing gate.** When the user directs you to merge a parked pull request whose `hedge proof gate` still fails (for example, saying "ship it" with an open blocker or unread head), confirm it with your question tool naming the pull request, its full 40-character head SHA, and the literal word `gate-override`, with options `"Override the gate"` and `"Keep the gate closed"`. Record their answer with `hedge decision record --mark 👤 --class merge --kind gate-override --pr <owner/repo#n> --condition '<full head sha>: <reason>'`, then merge and watch the rollout in mode full. No separate merge card is needed when mode full already covers the merge above.

## Final report

Send one report when all the work is done: every pull request with its merge commit and rollout state, `hedge decision report` for every pull request, each council round with its scores, each gap you accepted, each known issue, and each parked part with what it needs from the user.

## Last line

End every final message with `Mode: Full` on the line with the next action.
