---
name: mode-supervised
description: Trigger this if the user says 'mode supervised' or 'supervised mode', or when `hedge mode show` prints `Mode: Supervised` for this thread. The user decides scope, architecture, implementation plan, intake, design choices, review level, proof gaps, and delivery stops.
---

# Mode supervised

The strictest mode. Beyond scope and architecture, the user also decides the implementation plan, kickoff intake, design choices, review level, proof gaps, holds, and delivery stops. Ask before each decision in the way their agent instructions say, and follow what they answer.

## Start

1. When the user just said "mode supervised" or "supervised mode", ask and record their choice as `hedge mode --help` says, unless `hedge mode show` already prints `Mode: Supervised` from a grant of this thread (`from: granted …` or `from: inherited from thread …`). Then follow the skill of the mode that `hedge mode set` prints. When either command refuses, do what its message says, and ask any card it names as `hedge mode --help` says, with one exception: when `hedge mode set` says `Not recorded`, never run it again on the same answer, but ask the card again once the hub answers and record that new answer. When a command names no next step, stop and report that the mode is unconfirmed.
2. Put the label that `hedge mode show` prints on the work's tracking issue, in place of any other `mode:` label.

## Work

Build the work as `draft-pr` says (`full-stop` on an agent-skills pin from before the rename), with these changes:

- **Brief, plan, and intake before edits.** Run **Brief** in `build` when installed. Outside trivial fixes (typos, reverts, version bumps, review fixes, or single-cause bugs named in the request), ask the user to sign the scope, implementation plan, and `INTAKE.md` inputs before the first production change (in one card whenever independent, or in separate rounds when the plan depends on the scope answer).
- Ask the **level card** once per pull request, after the draft exists and before the first review read, since the first read pins the level. Ask it even when the derived level fits: the level sets the review budget, as `hedge proof review --help` says. Ask `Which review level does <owner/repo>#<n> get?` or `What review level should <owner/repo>#<n> get?`. Write `owner/repo#n` in plain text or link it to that pull request on GitHub. The level covers the whole pull request. The options are `low`, `medium`, and `high`. Mark `(Recommended)` the level that step 3 of the PR workflow calls for, such as the level the ticket's `## Intake` names, else the level `hedge proof level` prints. Record the answer with `hedge proof level set <level> --message <id>`. A lane asks no card: once the draft exists, it ends its turn with a report to its conductor that names `<owner/repo>#<n>` and its Intake level, and runs no read until the conductor sends the answer's message id. The lane records it with `--thread <the conductor's thread>` added. A thread that cannot show a question card stops before the first read and names the pull request in its report, since only the user's answer to the level question, on a card or typed right after it, sets the level.
- Ask no card for a read the level covers. Triage each finding by the triage rule that `hedge proof respond --help` prints. When `hedge proof` refuses a read, do what it prints, and ask a question it prints only under the condition it names.
- Ask before each proof gap, each design choice, and each hold or park, and record each answer with `hedge decision record --mark 👤` or `--mark 👍`. When `hedge proof gate` prints a `merge question with the gaps` line, the user's gaps are all that hold the pull request: ask that one card in place of the gap cards once the user wants it merged, since its "Merge" accepts the gaps and is their merge word. `hedge decision record --mark 🤖` and `hedge proof level set --reason` refuse in this mode.
- Keep each pull request a draft. Mark it ready, ask for a stamp, or merge only on the user's word for that pull request: "ready PR" takes it to Ready and one merge question, "stamp it" asks the approval bot, and "ship it" merges it once approved.
- Watch the deploy of every pull request that merges, on the user's word or by their own hand: once you learn of the merge, run `rollout` from its Deploy step. Change its flags only on the user's word.

When the user lets you decide a part, such as "decide the review level yourself", ask the mode question as **Start** says, and tell them that mode auto lets you decide implementation, review, and proof decisions, not only that part. Until they choose another mode, ask them about that part too. For another mode on a sub task, ask the question for its thread and record it with `--for`, as `hedge mode --help` says.

## Last line

End every final message with `Mode: Supervised` on the line with the next action.
